import { env } from "cloudflare:test";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { inject } from "vitest";
import type { Env } from "../src/env";
import type { Deps } from "../src/http";
import { handle } from "../src/worker";
import armBundle from "./fixtures/pam-entra-sudo_0.1.1.ubuntu24.04_arm64.deb.sigstore.json";
import amdBundle from "./fixtures/pam-entra-sudo_0.1.1.ubuntu26.04_amd64.deb.sigstore.json";

const binaries = import.meta.glob("./fixtures/*.deb", { import: "default", eager: true }) as Record<string, Uint8Array>;

export const ARM = "pam-entra-sudo_0.1.1.ubuntu24.04_arm64.deb";
export const AMD = "pam-entra-sudo_0.1.1.ubuntu26.04_amd64.deb";
export const ARM_SHA = "8166cd1010f18f71436ffb36462e677365086eb17cb36c3b33bf5e68003b64a4";
export const AMD_SHA = "cf509053c3bb3551af614f4aaa536192f688f5931894a6ab0185dbfb4854319a";
export const REBOOT = "reboot-orchestrator-dpkg_0.1.1_amd64.deb";
export const bundles: Record<string, unknown> = { [ARM]: armBundle, [AMD]: amdBundle };
export const deb = (name: string): Uint8Array => binaries[`./fixtures/${name}`];

export const REPO = "matchory/pam-entra-sudo";
export const ISSUER = "https://token.actions.githubusercontent.com";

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

const pair = await generateKeyPair("RS256");
const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), alg: "RS256" }] });

export const producerClaims = (tag = "v0.1.1", repository = REPO, repository_id = "1454270496") => ({
  repository,
  repository_id,
  job_workflow_ref: `${repository}/.github/workflows/release.yml@refs/tags/${tag}`,
  ref: `refs/tags/${tag}`,
  event_name: "push",
});

export const adminClaims = () => ({
  repository: "matchory/deb-repository",
  repository_id: "1484987804",
  job_workflow_ref: "matchory/deb-repository/.github/workflows/admin.yml@refs/heads/main",
  ref: "refs/heads/main",
  event_name: "workflow_dispatch",
  environment: "admin",
});

export const mint = (claims: Record<string, unknown>) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(ISSUER)
    .setAudience("deb.matchory.net")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(pair.privateKey);

// Serves `files` only at the release download URL of `tag`; any other URL fails the test.
export function stubFetch(tag: string, files: Record<string, Uint8Array>) {
  const calls: string[] = [];
  const fetch = (async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    const prefix = `https://github.com/${REPO}/releases/download/${tag}/`;
    if (!url.startsWith(prefix)) throw new Error(`unexpected fetch ${url}`);
    const body = files[decodeURIComponent(url.slice(prefix.length))];
    if (!body) return new Response("not found", { status: 404 });
    return new Response(body, { headers: { "content-length": String(body.length) } });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

export const deps = (fetch: typeof globalThis.fetch): Deps => ({
  fetch,
  jwks,
  now: () => new Date("2026-12-05T12:00:00Z"),
});

export async function call(
  path: string,
  body: unknown,
  opts: { token?: string; fetch?: typeof globalThis.fetch; method?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  const req = new Request(`https://publish.example/${path.replace(/^\//, "")}`, {
    method: opts.method ?? "POST",
    headers,
    body: (opts.method ?? "POST") === "POST" ? JSON.stringify(body) : undefined,
  });
  const fail = (async () => {
    throw new Error("no fetch expected");
  }) as unknown as typeof globalThis.fetch;
  return handle(req, testEnv(), deps(opts.fetch ?? fail));
}

export const sha256 = async (b: Uint8Array) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", b))].map((x) => x.toString(16).padStart(2, "0")).join("");

// A minimal .deb (gzip control archive) carrying `control` as its control file.
export async function makeDeb(control: string): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const concat = (parts: Uint8Array[]) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let off = 0;
    for (const p of parts) (out.set(p, off), (off += p.length));
    return out;
  };
  const data = enc.encode(control);
  const header = new Uint8Array(512);
  header.set(enc.encode("./control"));
  header.set(enc.encode(`${data.length.toString(8).padStart(11, "0")}\0`), 124);
  header[156] = "0".charCodeAt(0);
  const tar = concat([header, data, new Uint8Array((512 - (data.length % 512)) % 512), new Uint8Array(1024)]);
  const gz = new Uint8Array(
    await new Response(new Blob([tar]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer(),
  );
  const member = (name: string, body: Uint8Array) => {
    const h = enc.encode(`${name.padEnd(16)}0           0     0     100644  ${String(body.length).padEnd(10)}\`\n`);
    return body.length % 2 ? [h, body, enc.encode("\n")] : [h, body];
  };
  return concat([
    enc.encode("!<arch>\n"),
    ...member("debian-binary", enc.encode("2.0\n")),
    ...member("control.tar.gz", gz),
    ...member("data.tar.gz", enc.encode("x")),
  ]);
}
