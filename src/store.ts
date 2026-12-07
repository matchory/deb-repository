import { sha256Hex } from "./bytes";
import { SUITES, isArch, type Arch, type Suite } from "./deb";
import type { Env } from "./env";
import { compareVersions, withoutEpoch } from "./version";

export type PackageRecord = {
  package: string;
  version: string;
  architecture: Arch;
  sha256: string;
  size: number;
  filename: string;
  suites: Suite[];
  control: [string, string][];
  yanked: boolean;
  publishedAt: string;
  publishedBy: string;
};

export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}

export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotFoundError";
  }
}

// One object per package holding all its records, so a rebuild reads one object per package, not per release.
const PACKAGES_PREFIX = "state/packages/";
const MAX_ATTEMPTS = 5;

// deb.matchory.net serves the bucket through Cloudflare, which caches some extensions (.gz, .deb) by default. A file
// whose key names its content may be cached for good; any other must not be, or a client gets an index that no
// longer matches the InRelease.
export const IMMUTABLE: R2HTTPMetadata = { cacheControl: "public, max-age=31536000, immutable" };
export const MUTABLE: R2HTTPMetadata = { cacheControl: "no-cache" };

// Content-addressed, so a publish that loses the record race never overwrites the bytes the index points at.
export function poolKey(pkg: string, version: string, arch: Arch, sha256: string): string {
  const prefix = pkg.startsWith("lib") && pkg.length > 3 ? pkg.slice(0, 4) : pkg.slice(0, 1);
  // Debian drops the epoch from file names; the record key keeps the full version (":" is legal in R2 keys).
  return `pool/main/${prefix}/${pkg}/${sha256}/${pkg}_${withoutEpoch(version)}_${arch}.deb`;
}

export function packageKey(pkg: string): string {
  return `${PACKAGES_PREFIX}${pkg}.json`;
}

// dpkg's equality, not the string's: "0:1.0" and "1.0" (or "1.0-01" and "1.0-1") are one version.
const sameRecord = (r: PackageRecord, version: string, arch: Arch) =>
  r.architecture === arch && compareVersions(r.version, version) === 0;

function assertKeyParts(...parts: string[]): void {
  for (const part of parts) {
    if (part === "" || part.includes("/")) throw new Error(`invalid key component: ${part}`);
  }
}

function parseRecord(key: string, raw: unknown): PackageRecord {
  const r = raw as Partial<Record<keyof PackageRecord, unknown>> | null;
  const str = (v: unknown) => typeof v === "string";
  const ok =
    r !== null &&
    typeof r === "object" &&
    str(r.package) &&
    str(r.version) &&
    isArch(r.architecture) &&
    str(r.sha256) &&
    typeof r.size === "number" &&
    str(r.filename) &&
    Array.isArray(r.suites) &&
    r.suites.every((s) => SUITES.includes(s as Suite)) &&
    Array.isArray(r.control) &&
    r.control.every((c) => Array.isArray(c) && c.length === 2 && str(c[0]) && str(c[1])) &&
    typeof r.yanked === "boolean" &&
    str(r.publishedAt) &&
    str(r.publishedBy);
  if (!ok) throw new Error(`malformed record in ${key}`);
  return r as unknown as PackageRecord;
}

function parsePackage(key: string, raw: unknown): PackageRecord[] {
  if (!Array.isArray(raw)) throw new Error(`malformed record in ${key}`);
  const records = raw.map((r) => parseRecord(key, r));
  records.forEach((rec, i) => {
    if (key !== packageKey(rec.package)) throw new Error(`record in ${key} does not match its contents`);
    if (records.findIndex((o) => sameRecord(o, rec.version, rec.architecture)) !== i) {
      throw new Error(`duplicate record ${rec.version} ${rec.architecture} in ${key}`);
    }
  });
  return records;
}

// All records of one package, validated, with the etag to write them back conditionally; null when there are none.
async function readPackage(env: Env, pkg: string): Promise<{ records: PackageRecord[]; etag: string } | null> {
  const key = packageKey(pkg);
  const obj = await env.BUCKET.get(key);
  return obj && { records: parsePackage(key, await obj.json()), etag: obj.etag };
}

// The repositories that published `pkg`'s records ("owner/name" from publishedBy); empty when it has none.
export async function publishersOf(env: Env, pkg: string): Promise<string[]> {
  const current = await readPackage(env, pkg);
  return [...new Set((current?.records ?? []).map((r) => r.publishedBy.slice(0, r.publishedBy.lastIndexOf("@"))))];
}

// Writes only if the package object is still the one read (or still absent); false when another writer came first.
async function writePackage(env: Env, pkg: string, records: PackageRecord[], etag: string | undefined): Promise<boolean> {
  const written = await env.BUCKET.put(packageKey(pkg), JSON.stringify(records), {
    onlyIf: etag ? { etagMatches: etag } : { etagDoesNotMatch: "*" },
  });
  return written !== null;
}

export async function getRecord(env: Env, pkg: string, version: string, arch: Arch): Promise<PackageRecord | null> {
  assertKeyParts(pkg, version, arch);
  return (await readPackage(env, pkg))?.records.find((r) => sameRecord(r, version, arch)) ?? null;
}

// `record` is the stored one: on "unchanged" it is the earlier publish's, which may differ from `rec` in suites.
export async function putPackage(
  env: Env,
  rec: PackageRecord,
  body: Uint8Array,
): Promise<{ status: "created" | "unchanged"; record: PackageRecord }> {
  assertKeyParts(rec.package, rec.version, rec.architecture);
  if (rec.size !== body.length) throw new Error("record size does not match the body");
  if (rec.sha256 !== (await sha256Hex(body))) throw new Error("record sha256 does not match the body");
  if (rec.filename !== poolKey(rec.package, rec.version, rec.architecture, rec.sha256)) {
    throw new Error("record filename is not the content-addressed pool key");
  }

  let pooled = false;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const current = await readPackage(env, rec.package);
    const existing = current?.records.find((r) => sameRecord(r, rec.version, rec.architecture));
    if (existing) {
      if (existing.sha256 === rec.sha256) return { status: "unchanged", record: existing };
      throw new ConflictError(`${rec.package} ${rec.version} ${rec.architecture} already exists with another digest`);
    }
    if (!pooled) await env.BUCKET.put(rec.filename, body, { httpMetadata: IMMUTABLE });
    pooled = true;
    if (await writePackage(env, rec.package, [...(current?.records ?? []), rec], current?.etag)) {
      return { status: "created", record: rec };
    }
  }
  throw new Error(`could not record ${rec.package}: too many concurrent writers`);
}

export async function setYanked(
  env: Env,
  pkg: string,
  version: string,
  arch: Arch,
  yanked: boolean,
): Promise<PackageRecord> {
  assertKeyParts(pkg, version, arch);
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const current = await readPackage(env, pkg);
    const existing = current?.records.find((r) => sameRecord(r, version, arch));
    if (!current || !existing) throw new NotFoundError(`no record for ${pkg} ${version} ${arch}`);
    const rec = { ...existing, yanked };
    if (await writePackage(env, pkg, current.records.map((r) => (r === existing ? rec : r)), current.etag)) return rec;
  }
  throw new Error(`could not update ${packageKey(pkg)}: too many concurrent writers`);
}

// One get per package (serial), however many versions each has.
export async function listRecords(env: Env): Promise<PackageRecord[]> {
  const records: PackageRecord[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.BUCKET.list({ prefix: PACKAGES_PREFIX, cursor });
    for (const o of page.objects) {
      const obj = await env.BUCKET.get(o.key);
      if (!obj) throw new Error(`${o.key} disappeared while listing`);
      records.push(...parsePackage(o.key, await obj.json()));
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return records;
}
