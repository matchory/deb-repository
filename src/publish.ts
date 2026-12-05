import type { Grant, PackageKind } from "./allowlist";
import { DebFormatError, readControl, suitesFor, type Control, type Suite } from "./deb";
import type { Env } from "./env";
import { HttpError, isObject, readCapped, sha256Hex, type Deps, type LogFields } from "./http";
import { rebuild } from "./indexes";
import { ProvenanceError, verifyProvenance } from "./provenance";
import { ConflictError, poolKey, putPackage, recordKey, type PackageRecord } from "./store";

type Producer = Extract<Grant, { kind: "producer" }>;
type Asset = { name: string; bundle: unknown };
type Verified = { name: string; record: PackageRecord; body: Uint8Array };

const MAX_ASSETS = 32;
const MAX_DEB_BYTES = 64 * 1024 * 1024;
const ASSET_NAME = /^[A-Za-z0-9._+~-]+\.deb$/;
const WORKFLOW = ".github/workflows/release.yml";

// Own properties only: "constructor" is a valid package name.
const kindOf = (grant: Producer, pkg: string): PackageKind | undefined =>
  Object.hasOwn(grant.packages, pkg) ? grant.packages[pkg] : undefined;

// Version minus epoch and Debian revision, cut at the first "~": "1:0.1.1-2~ubuntu24.04" -> "0.1.1".
export function upstreamVersion(version: string): string {
  let v = version.slice(version.indexOf(":") + 1);
  const dash = v.lastIndexOf("-");
  if (dash >= 0) v = v.slice(0, dash);
  const tilde = v.indexOf("~");
  return tilde >= 0 ? v.slice(0, tilde) : v;
}

function parseBody(raw: unknown): { tag: string; assets: Asset[] } {
  if (!isObject(raw) || typeof raw.tag !== "string" || !Array.isArray(raw.assets)) {
    throw new HttpError(400, "body must be {tag, assets}");
  }
  if (raw.assets.length === 0 || raw.assets.length > MAX_ASSETS) {
    throw new HttpError(400, `between 1 and ${MAX_ASSETS} assets required`);
  }
  const names = new Set<string>();
  const assets = raw.assets.map((a) => {
    if (!isObject(a) || typeof a.name !== "string" || !isObject(a.bundle)) {
      throw new HttpError(400, "each asset must be {name, bundle}");
    }
    if (!ASSET_NAME.test(a.name)) throw new HttpError(400, `invalid asset name ${JSON.stringify(a.name.slice(0, 80))}`);
    if (names.has(a.name)) throw new HttpError(400, `duplicate asset ${a.name}`);
    names.add(a.name);
    return { name: a.name, bundle: a.bundle };
  });
  return { tag: raw.tag, assets };
}

async function download(deps: Deps, grant: Producer, name: string): Promise<Uint8Array> {
  const url = `https://github.com/${grant.repository}/releases/download/${grant.tag}/${encodeURIComponent(name)}`;
  const tooLarge = () => new HttpError(422, `${name} exceeds ${MAX_DEB_BYTES} bytes`);
  const res = await deps.fetch(url);
  if (!res.ok) {
    await res.body?.cancel();
    throw new HttpError(422, `${name}: download failed with ${res.status}`);
  }
  if (Number(res.headers.get("content-length") ?? 0) > MAX_DEB_BYTES) {
    await res.body?.cancel();
    throw tooLarge();
  }
  return readCapped(res.body, MAX_DEB_BYTES, tooLarge);
}

async function verifyAsset(deps: Deps, grant: Producer, asset: Asset, log: { name: string; sha256?: string }) {
  const body = await download(deps, grant, asset.name);
  const sha256 = await sha256Hex(body);
  log.sha256 = sha256;
  try {
    await verifyProvenance(asset.bundle, sha256, {
      repository: grant.repository,
      workflow: WORKFLOW,
      ref: `refs/tags/${grant.tag}`,
    });
  } catch (e) {
    if (e instanceof ProvenanceError) throw new HttpError(422, `${asset.name}: ${e.message}`);
    throw e;
  }
  let control: Control;
  let suites: Suite[];
  try {
    control = await readControl(body);
    const kind = kindOf(grant, control.package);
    if (!kind) throw new HttpError(403, `${asset.name}: package ${control.package} is not granted`);
    if (upstreamVersion(control.version) !== grant.tag.slice(1)) {
      throw new HttpError(422, `${asset.name}: version ${control.version} does not match tag ${grant.tag}`);
    }
    suites = suitesFor(control, kind);
  } catch (e) {
    if (e instanceof DebFormatError) throw new HttpError(422, `${asset.name}: ${e.message}`);
    throw e;
  }
  const record: PackageRecord = {
    package: control.package,
    version: control.version,
    architecture: control.architecture,
    sha256,
    size: body.length,
    filename: poolKey(control.package, control.version, control.architecture, sha256),
    suites,
    control: control.fields,
    yanked: false,
    publishedAt: deps.now().toISOString(),
    publishedBy: `${grant.repository}@${grant.tag}`,
  };
  return { name: asset.name, record, body };
}

export async function publish(env: Env, deps: Deps, grant: Grant, raw: unknown, log: LogFields): Promise<Response> {
  if (grant.kind !== "producer") throw new HttpError(403, "not a producer");
  log.repository = grant.repository;
  log.tag = grant.tag;
  const { tag, assets } = parseBody(raw);
  if (tag !== grant.tag) throw new HttpError(403, `token is for ${grant.tag}, not ${tag}`);
  const logged = assets.map((a) => ({ name: a.name }) as { name: string; sha256?: string });
  log.assets = logged;
  // Debian package names cannot contain "_": the name's first field is the package it claims to be.
  for (const a of assets) {
    if (!kindOf(grant, a.name.split("_")[0])) throw new HttpError(403, `${a.name}: package not granted`);
  }

  const verified: Verified[] = [];
  for (const [i, a] of assets.entries()) verified.push(await verifyAsset(deps, grant, a, logged[i]));

  const keys = new Set<string>();
  for (const { name, record: r } of verified) {
    const key = recordKey(r.package, r.version, r.architecture);
    if (keys.has(key)) throw new HttpError(422, `${name}: ${r.package} ${r.version} ${r.architecture} appears twice`);
    keys.add(key);
    const existing = await env.BUCKET.get(key);
    if (existing && ((await existing.json()) as PackageRecord).sha256 !== r.sha256) {
      throw new HttpError(409, `${r.package} ${r.version} ${r.architecture} already exists with another digest`);
    }
  }

  const results: { name: string; status: "created" | "unchanged" }[] = [];
  for (const { name, record, body } of verified) {
    try {
      results.push({ name, status: await putPackage(env, record, body) });
    } catch (e) {
      if (e instanceof ConflictError) throw new HttpError(409, e.message);
      throw e;
    }
  }
  // Always, even if nothing changed: recovers a publish that crashed between its writes and its rebuild.
  await rebuild(env, [...new Set(verified.flatMap((v) => v.record.suites))], deps.now);
  return Response.json({ results });
}
