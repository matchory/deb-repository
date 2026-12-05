import type { Suite } from "./deb";
import type { Env } from "./env";

export type PackageRecord = {
  package: string;
  version: string;
  architecture: string;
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

const RECORDS_PREFIX = "state/records/";
const YANK_ATTEMPTS = 5;

export function poolKey(pkg: string, version: string, arch: string, sha256: string): string {
  const prefix = pkg.startsWith("lib") ? pkg.slice(0, 4) : pkg.slice(0, 1);
  return `pool/main/${prefix}/${pkg}/${sha256}/${pkg}_${version}_${arch}.deb`;
}

export function recordKey(pkg: string, version: string, arch: string): string {
  return `${RECORDS_PREFIX}${pkg}/${version}/${arch}.json`;
}

async function sha256Hex(body: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", body));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function putPackage(
  env: Env,
  rec: PackageRecord,
  body: Uint8Array,
): Promise<"created" | "unchanged"> {
  for (const part of [rec.package, rec.version, rec.architecture]) {
    if (part === "" || part.includes("/")) throw new Error(`invalid key component: ${part}`);
  }
  if (rec.size !== body.length) throw new Error("record size does not match the body");
  if (rec.sha256 !== (await sha256Hex(body))) throw new Error("record sha256 does not match the body");
  if (rec.filename !== poolKey(rec.package, rec.version, rec.architecture, rec.sha256)) {
    throw new Error("record filename is not the content-addressed pool key");
  }

  const key = recordKey(rec.package, rec.version, rec.architecture);
  const verdict = async (): Promise<"unchanged" | "absent"> => {
    const existing = await env.BUCKET.get(key);
    if (!existing) return "absent";
    const current = (await existing.json()) as PackageRecord;
    if (current.sha256 === rec.sha256) return "unchanged";
    throw new ConflictError(`${rec.package} ${rec.version} ${rec.architecture} already exists with another digest`);
  };

  if ((await verdict()) === "unchanged") return "unchanged";
  await env.BUCKET.put(rec.filename, body);
  const written = await env.BUCKET.put(key, JSON.stringify(rec), {
    onlyIf: { etagDoesNotMatch: "*" },
  });
  if (written) return "created";
  if ((await verdict()) === "unchanged") return "unchanged";
  throw new Error("record vanished during publish");
}

export async function setYanked(
  env: Env,
  pkg: string,
  version: string,
  arch: string,
  yanked: boolean,
): Promise<void> {
  const key = recordKey(pkg, version, arch);
  for (let attempt = 0; attempt < YANK_ATTEMPTS; attempt++) {
    const obj = await env.BUCKET.get(key);
    if (!obj) throw new NotFoundError(`no record for ${pkg} ${version} ${arch}`);
    const rec = (await obj.json()) as PackageRecord;
    const written = await env.BUCKET.put(key, JSON.stringify({ ...rec, yanked }), {
      onlyIf: { etagMatches: obj.etag },
    });
    if (written) return;
  }
  throw new Error(`could not update ${key}: too many concurrent writers`);
}

export async function listRecords(env: Env): Promise<PackageRecord[]> {
  const records: PackageRecord[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.BUCKET.list({ prefix: RECORDS_PREFIX, cursor });
    for (const o of page.objects) {
      const obj = await env.BUCKET.get(o.key);
      if (!obj) throw new Error(`record ${o.key} disappeared while listing`);
      records.push((await obj.json()) as PackageRecord);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return records;
}
