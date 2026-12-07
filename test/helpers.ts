import { env } from "cloudflare:test";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { inject } from "vitest";
import { concat, sha256Hex } from "../src/bytes";
import type { Arch } from "../src/deb";
import type { Env } from "../src/env";
import type { Deps } from "../src/http";
import { ORGANIZATION_ID } from "../src/authorize";
import { AUDIENCE, ISSUER } from "../src/oidc";
import { poolKey, type PackageRecord } from "../src/store";
import { handle } from "../src/worker";
import { signerFetch } from "./signer";
import armBundle from "./fixtures/pam-entra-sudo_0.1.1.ubuntu24.04_arm64.deb.sigstore.json";
import amdBundle from "./fixtures/pam-entra-sudo_0.1.1.ubuntu26.04_amd64.deb.sigstore.json";

// Fixtures: real pam-entra-sudo 0.1.1 release assets with their public-good attestations, and an unattested
// reboot-orchestrator-dpkg build with a gzip control archive.
const binaries = import.meta.glob("./fixtures/*.deb", { import: "default", eager: true }) as Record<string, Uint8Array>;
export const deb = (name: string): Uint8Array => binaries[`./fixtures/${name}`];

export const REPO = "matchory/pam-entra-sudo";
export const ARM = "pam-entra-sudo_0.1.1.ubuntu24.04_arm64.deb";
export const AMD = "pam-entra-sudo_0.1.1.ubuntu26.04_amd64.deb";
export const ARM_SHA = "8166cd1010f18f71436ffb36462e677365086eb17cb36c3b33bf5e68003b64a4";
export const AMD_SHA = "cf509053c3bb3551af614f4aaa536192f688f5931894a6ab0185dbfb4854319a";
export const ARM_VERSION = "0.1.1~ubuntu24.04";
export const AMD_VERSION = "0.1.1~ubuntu26.04";
export const REBOOT = "reboot-orchestrator-dpkg_0.1.1_amd64.deb";
export const bundles: Record<string, unknown> = { [ARM]: armBundle, [AMD]: amdBundle };
// The identity the fixture attestations were made with.
export const RELEASE_IDENTITY = { repository: REPO, workflow: ".github/workflows/release.yml", ref: "refs/tags/v0.1.1" };
export { FIXTURE_SIGNER, FIXTURE_SIGNER_FILE, FIXTURE_SIGNER_URL, signerFetch } from "./signer";

export const testEnv = (): Env => ({
  BUCKET: (env as unknown as { BUCKET: R2Bucket }).BUCKET,
  SIGNING_KEY: inject("testKeySecretSubkey"),
});

export async function clearBucket(): Promise<void> {
  const bucket = testEnv().BUCKET;
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ cursor });
    if (page.objects.length) await bucket.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

export async function bucketKeys(): Promise<string[]> {
  const page = await testEnv().BUCKET.list();
  return page.objects.map((o) => o.key);
}

export async function text(key: string): Promise<string> {
  const o = await testEnv().BUCKET.get(key);
  if (!o) throw new Error(`missing ${key}`);
  return o.text();
}

// The test bucket with some methods replaced; every other member passes through.
export function wrapBucket(overrides: Record<string, (...args: never[]) => unknown>): R2Bucket {
  return new Proxy(testEnv().BUCKET, {
    get(target, prop) {
      if (typeof prop === "string" && Object.hasOwn(overrides, prop)) return overrides[prop];
      const v = Reflect.get(target, prop) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

// A valid record for `body`; amd64 in noble unless `over` says otherwise.
export async function record(
  pkg: string,
  version: string,
  body: Uint8Array,
  over: Partial<PackageRecord> = {},
): Promise<PackageRecord> {
  const sha256 = await sha256Hex(body);
  const architecture: Arch = over.architecture ?? "amd64";
  return {
    package: pkg,
    version,
    architecture,
    sha256,
    size: body.length,
    filename: poolKey(pkg, version, architecture, sha256),
    suites: ["noble"],
    control: [
      ["Package", pkg],
      ["Version", version],
      ["Architecture", architecture],
    ],
    yanked: false,
    publishedAt: "2026-12-05T10:00:00Z",
    publishedBy: "matchory/example@v1",
    ...over,
  };
}

const enc = new TextEncoder();

export function ar(members: [string, Uint8Array][]): Uint8Array {
  const parts: Uint8Array[] = [enc.encode("!<arch>\n")];
  for (const [name, data] of members) {
    parts.push(enc.encode(`${name.padEnd(16)}0           0     0     100644  ${String(data.length).padEnd(10)}\`\n`), data);
    if (data.length % 2) parts.push(enc.encode("\n"));
  }
  return concat(parts);
}

// A ustar archive; `claimedSize` overrides the size in every header, `typeflag` the entry type.
export function tar(entries: [string, Uint8Array][], claimedSize?: number, typeflag = "0"): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const [name, data] of entries) {
    const header = new Uint8Array(512);
    header.set(enc.encode(name));
    header.set(enc.encode(`${(claimedSize ?? data.length).toString(8).padStart(11, "0")}\0`), 124);
    header[156] = typeflag.charCodeAt(0);
    parts.push(header, data, new Uint8Array((512 - (data.length % 512)) % 512));
  }
  parts.push(new Uint8Array(1024));
  return concat(parts);
}

export async function gzip(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
}

// A .deb with `controlTar` as its gzip control archive.
export async function debWith(controlTar: Uint8Array): Promise<Uint8Array> {
  return ar([
    ["debian-binary", enc.encode("2.0\n")],
    ["control.tar.gz", await gzip(controlTar)],
    ["data.tar.gz", enc.encode("x")],
  ]);
}

// A .deb carrying `control` as its control file.
export const makeDeb = (control: string): Promise<Uint8Array> => debWith(tar([["./control", enc.encode(control)]]));

const pair = await generateKeyPair("RS256");
const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), alg: "RS256" }] });

export const producerClaims = (tag = "v0.1.1", repository = REPO, repository_id = "1454270496") => ({
  repository,
  repository_id,
  repository_owner_id: ORGANIZATION_ID,
  repository_visibility: "public",
  ref_protected: "true",
  job_workflow_ref: `${repository}/.github/workflows/release.yml@refs/tags/${tag}`,
  ref: `refs/tags/${tag}`,
  event_name: "push",
});

export const adminClaims = () => ({
  repository: "matchory/deb-repository",
  repository_id: "1484987804",
  repository_owner_id: ORGANIZATION_ID,
  repository_visibility: "public",
  ref_protected: "true",
  job_workflow_ref: "matchory/deb-repository/.github/workflows/admin.yml@refs/heads/main",
  ref: "refs/heads/main",
  event_name: "workflow_dispatch",
  environment: "admin",
});

export const mint = (claims: Record<string, unknown>) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(pair.privateKey);

// Serves `files` only at the release download URL of `tag`, and Launchpad's binary lookup, which finds the names in
// `ubuntu` (or answers `launchpadStatus`, for every lookup or for the first `launchpadFailures`); any other URL fails
// the test. `calls` holds the downloads, `lookups` the names looked up, `lookupHeaders` their request headers.
export function stubFetch(
  tag: string,
  files: Record<string, Uint8Array>,
  opts: {
    ubuntu?: string[];
    launchpadStatus?: number;
    launchpadFailures?: number;
    repository?: string;
    signerStatus?: number;
  } = {},
) {
  const calls: string[] = [];
  const lookups: string[] = [];
  const lookupHeaders: Headers[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://api.launchpad.net/")) {
      const name = new URL(url).searchParams.get("binary_name") ?? "";
      lookups.push(name);
      lookupHeaders.push(new Headers(init?.headers));
      const failing = opts.launchpadFailures === undefined || lookups.length <= opts.launchpadFailures;
      if (opts.launchpadStatus && failing) return new Response("unavailable", { status: opts.launchpadStatus });
      return Response.json({ total_size: 0, entries: (opts.ubuntu ?? []).includes(name) ? [{ binary_package_name: name }] : [] });
    }
    if (url.startsWith("https://raw.githubusercontent.com/")) return signerFetch(opts.signerStatus)(url);
    calls.push(url);
    const prefix = `https://github.com/${opts.repository ?? REPO}/releases/download/${tag}/`;
    if (!url.startsWith(prefix)) throw new Error(`unexpected fetch ${url}`);
    const body = files[decodeURIComponent(url.slice(prefix.length))];
    if (!body) return new Response("not found", { status: 404 });
    return new Response(body, { headers: { "content-length": String(body.length) } });
  }) as typeof globalThis.fetch;
  return { fetch, calls, lookups, lookupHeaders };
}

export const deps = (fetch: typeof globalThis.fetch): Deps => ({
  fetch,
  jwks,
  now: () => new Date("2026-12-05T12:00:00Z"),
});

// A request through the Worker's entry point; `env` and `jwks` replace the test defaults.
export async function call(
  path: string,
  body: unknown,
  opts: { token?: string; fetch?: typeof globalThis.fetch; method?: string; env?: Env; jwks?: Deps["jwks"] } = {},
): Promise<Response> {
  const method = opts.method ?? "POST";
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  const req = new Request(`https://publish.example/${path.replace(/^\//, "")}`, {
    method,
    headers,
    body: method === "POST" ? JSON.stringify(body) : undefined,
  });
  const fail = (async () => {
    throw new Error("no fetch expected");
  }) as unknown as typeof globalThis.fetch;
  const d = deps(opts.fetch ?? fail);
  return handle(req, opts.env ?? testEnv(), opts.jwks ? { ...d, jwks: opts.jwks } : d);
}
