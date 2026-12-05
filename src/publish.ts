import type { Grant, PackageKind } from "./allowlist";
import { DebFormatError, readControl, suitesFor, type Control, type Suite } from "./deb";
import type { Env } from "./env";
import { HttpError, isObject, sha256Hex, type Deps, type LogFields } from "./http";
import { rebuild } from "./indexes";
import { ProvenanceError, verifyProvenance } from "./provenance";
import { ConflictError, poolKey, putPackage, recordKey, type PackageRecord } from "./store";

type Producer = Extract<Grant, { kind: "producer" }>;
type Asset = { name: string; bundle: unknown };
type Verified = { name: string; record: PackageRecord; body: Uint8Array };

const MAX_ASSETS = 32;
// Every asset stays in memory until all are verified; the Worker has 128 MB.
const MAX_DEB_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 48 * 1024 * 1024;
const ASSET_NAME = /^[A-Za-z0-9._+~-]+\.deb$/;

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

async function download(deps: Deps, grant: Producer, name: string, budget: { left: number }): Promise<Uint8Array> {
  const url = `https://github.com/${grant.repository}/releases/download/${grant.tag}/${encodeURIComponent(name)}`;
  const upstream = () => new HttpError(502, `${name}: upstream download failed`);
  let res: Response;
  try {
    res = await deps.fetch(url);
  } catch {
    throw upstream();
  }
  const refuse = async (e: HttpError) => {
    await res.body?.cancel().catch(() => {});
    return e;
  };
  if (res.status === 404 || res.status === 410) throw await refuse(new HttpError(422, `${name}: not in the release`));
  if (res.status >= 500 || res.status === 429) throw await refuse(upstream());
  if (!res.ok) throw await refuse(new HttpError(422, `${name}: download failed with ${res.status}`));
  const header = res.headers.get("content-length");
  if (header === null || !/^\d+$/.test(header)) throw await refuse(new HttpError(502, `${name}: upstream sent no Content-Length`));
  const length = Number(header);
  if (length > MAX_DEB_BYTES) throw await refuse(new HttpError(413, `${name} exceeds ${MAX_DEB_BYTES} bytes`));
  if (length > budget.left) throw await refuse(new HttpError(413, `assets exceed ${MAX_TOTAL_BYTES} bytes in total`));
  budget.left -= length;

  const out = new Uint8Array(length);
  const mismatch = () => new HttpError(422, `${name}: body does not match its Content-Length ${length}`);
  let off = 0;
  const reader = res.body?.getReader();
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array> | undefined;
    try {
      chunk = await reader?.read();
    } catch {
      throw upstream();
    }
    if (!chunk || chunk.done) break;
    if (off + chunk.value.length > length) {
      await reader!.cancel().catch(() => {});
      throw mismatch();
    }
    out.set(chunk.value, off);
    off += chunk.value.length;
  }
  if (off !== length) throw mismatch();
  return out;
}

async function verifyAsset(
  deps: Deps,
  grant: Producer,
  asset: Asset,
  body: Uint8Array,
  log: { name: string; sha256?: string },
): Promise<Verified> {
  const sha256 = await sha256Hex(body);
  log.sha256 = sha256;
  try {
    await verifyProvenance(asset.bundle, sha256, {
      repository: grant.repository,
      workflow: grant.workflow,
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

  const budget = { left: MAX_TOTAL_BYTES };
  const bodies: Uint8Array[] = [];
  for (const a of assets) bodies.push(await download(deps, grant, a.name, budget));
  const verified: Verified[] = [];
  for (const [i, a] of assets.entries()) verified.push(await verifyAsset(deps, grant, a, bodies[i], logged[i]));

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
  const written: PackageRecord[] = [];
  let conflict: ConflictError | undefined;
  for (const { name, record, body } of verified) {
    try {
      results.push({ name, status: await putPackage(env, record, body) });
      written.push(record);
    } catch (e) {
      if (!(e instanceof ConflictError)) throw e;
      conflict = e;
      break;
    }
  }
  // Always, even if nothing changed (recovers a publish that crashed before its rebuild), and also when a conflict
  // raced in after the pre-check, so the assets already written reach the index.
  const suites = [...new Set(written.flatMap((r) => r.suites))];
  if (!conflict) {
    await rebuild(env, suites, deps.now);
    return Response.json({ results });
  }
  try {
    await rebuild(env, suites, deps.now);
  } catch (e) {
    // The conflict is the answer the caller acts on; an admin /v1/rebuild brings the index up to date.
    console.error(JSON.stringify({ rebuildFailed: suites, error: String(e) }));
  }
  throw new HttpError(409, conflict.message);
}
