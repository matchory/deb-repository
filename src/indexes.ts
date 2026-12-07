import * as openpgp from "openpgp";
import { sha256Hex } from "./bytes";
import { ARCHS, type Arch, type Suite } from "./deb";
import type { Env } from "./env";
import { buildIndexPage, keyInfo } from "./page";
import { signRelease } from "./sign";
import { IMMUTABLE, MUTABLE, listRecords, type PackageRecord } from "./store";
import { compareVersions } from "./version";

const MAX_ATTEMPTS = 5;
// apt refuses a Release past its Valid-Until, so a frozen or replayed index goes stale within a day. The hourly cron
// re-signs every suite, which leaves the rest of the day as slack for missed runs.
const VALIDITY_MS = 24 * 60 * 60 * 1000;
// Every run re-puts the by-hash files the new InRelease names, refreshing their upload time. A Release that names a file
// was therefore signed at most moments after the file's last upload, so one not uploaded for two validity periods is
// named only by Releases apt already refuses.
const PRUNE_AFTER_MS = 2 * VALIDITY_MS;
// An index file line in a Release's SHA256 list.
const INDEX_LINE = /^ ([0-9a-f]{64}) (\d+) (main\/binary-[^/]+\/Packages(?:\.gz)?)$/gm;
// Checksums and location come from the stored record, never from the uploaded control file.
const DERIVED = new Set(["filename", "size", "md5sum", "sha1", "sha256", "sha512"]);

const enc = new TextEncoder();

export function buildPackages(records: PackageRecord[], suite: Suite, arch: Arch): string {
  return records
    .filter((r) => !r.yanked && r.architecture === arch && r.suites.includes(suite))
    .sort((a, b) => (a.package < b.package ? -1 : a.package > b.package ? 1 : compareVersions(a.version, b.version)))
    .map((r) => {
      const lines = r.control.filter(([k]) => !DERIVED.has(k.toLowerCase())).map(([k, v]) => `${k}: ${v}`);
      lines.push(`Filename: ${r.filename}`, `Size: ${r.size}`, `SHA256: ${r.sha256}`);
      return lines.join("\n") + "\n";
    })
    .join("\n");
}

const aptDate = (d: Date) => d.toUTCString().replace("GMT", "UTC");

export async function buildRelease(
  suite: Suite,
  files: { path: string; bytes: Uint8Array }[],
  date: Date,
): Promise<string> {
  const lines = await Promise.all(
    files.map(async (f) => ` ${await sha256Hex(f.bytes)} ${f.bytes.length} ${f.path}`),
  );
  return (
    [
      "Origin: Matchory",
      "Label: Matchory",
      `Suite: ${suite}`,
      `Codename: ${suite}`,
      `Date: ${aptDate(date)}`,
      `Valid-Until: ${aptDate(new Date(date.getTime() + VALIDITY_MS))}`,
      `Architectures: ${ARCHS.join(" ")}`,
      "Components: main",
      "Acquire-By-Hash: yes",
      "SHA256:",
      ...lines,
    ].join("\n") + "\n"
  );
}

const byHashKey = (suite: Suite, path: string, hex: string) =>
  `dists/${suite}/${path.replace(/[^/]+$/, "")}by-hash/SHA256/${hex}`;

async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// One attempt writes only content-addressed files, then tries the swap; a loser leaves nothing visible behind.
// `previous` must have been read before `records`, so a record written after the listing changes the etag.
async function attemptSuite(
  env: Env,
  suite: Suite,
  previous: R2Object | null,
  records: PackageRecord[],
  now: () => Date,
): Promise<boolean> {
  const dists = `dists/${suite}`;
  const files: { path: string; bytes: Uint8Array }[] = [];
  for (const arch of ARCHS) {
    const packages = enc.encode(buildPackages(records, suite, arch));
    files.push({ path: `main/binary-${arch}/Packages`, bytes: packages });
    files.push({ path: `main/binary-${arch}/Packages.gz`, bytes: await gzip(packages) });
  }

  // Only pruneByHash deletes these: clients holding an older Release still fetch its digests.
  for (const f of files) {
    await env.BUCKET.put(byHashKey(suite, f.path, await sha256Hex(f.bytes)), f.bytes, { httpMetadata: IMMUTABLE });
  }

  const inRelease = await signRelease(await buildRelease(suite, files, now()), env.SIGNING_KEY);
  const written = await env.BUCKET.put(`${dists}/InRelease`, inRelease, {
    httpMetadata: MUTABLE,
    onlyIf: previous ? { etagMatches: previous.etag } : { etagDoesNotMatch: "*" },
  });
  return written !== null;
}

// Release, Release.gpg and the plain index files are derived from the live InRelease, never from an attempt's own data,
// so concurrent rebuilds cannot leave them disagreeing with it.
export async function syncPlainFiles(env: Env, suite: Suite): Promise<void> {
  const dists = `dists/${suite}`;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const live = await env.BUCKET.get(`${dists}/InRelease`);
    if (!live) throw new Error(`${suite} has no InRelease`);
    const clear = await openpgp.readCleartextMessage({ cleartextMessage: await live.text() });
    const release = clear.getText();
    await env.BUCKET.put(`${dists}/Release`, release, { httpMetadata: MUTABLE });
    // openpgp.js sets `signature` at runtime but its typings omit it.
    const signature = (clear as unknown as { signature: openpgp.Signature }).signature.armor();
    await env.BUCKET.put(`${dists}/Release.gpg`, signature, { httpMetadata: MUTABLE });
    for (const [, hex, size, path] of release.matchAll(INDEX_LINE)) {
      const byHash = await env.BUCKET.get(byHashKey(suite, path, hex));
      if (!byHash) throw new Error(`by-hash object for ${path} is missing`);
      const bytes = new Uint8Array(await byHash.arrayBuffer());
      if (bytes.length !== Number(size) || (await sha256Hex(bytes)) !== hex) {
        throw new Error(`by-hash object for ${path} does not match the InRelease`);
      }
      await env.BUCKET.put(`${dists}/${path}`, bytes, { httpMetadata: MUTABLE });
    }
    const now = await env.BUCKET.head(`${dists}/InRelease`);
    if (now?.etag === live.etag) return;
  }
  throw new Error(`could not sync ${suite}: InRelease keeps changing`);
}

// The records are listed once per round for all pending suites; only suites that lost their swap go round again.
export async function rebuild(env: Env, suites: readonly Suite[], now: () => Date = () => new Date()): Promise<void> {
  let pending = [...suites];
  let records: PackageRecord[] = [];
  for (let attempt = 0; attempt < MAX_ATTEMPTS && pending.length > 0; attempt++) {
    const previous: (R2Object | null)[] = [];
    for (const suite of pending) previous.push(await env.BUCKET.head(`dists/${suite}/InRelease`));
    records = await listRecords(env);
    const lost: Suite[] = [];
    for (const [i, suite] of pending.entries()) {
      if (!(await attemptSuite(env, suite, previous[i], records, now))) lost.push(suite);
    }
    pending = lost;
  }
  if (pending.length > 0) throw new Error(`could not publish ${pending.join(", ")}: too many concurrent rebuilds`);
  for (const suite of suites) await syncPlainFiles(env, suite);
  // From the last listing; the hourly rebuild of every suite catches up with anything it missed.
  if (suites.length > 0) {
    await env.BUCKET.put("index.html", buildIndexPage(records, await keyInfo(env.SIGNING_KEY), now()), {
      httpMetadata: { ...MUTABLE, contentType: "text/html; charset=utf-8" },
    });
  }
}

// Deletes by-hash files that only expired Releases name; those the live InRelease names are kept regardless. Not atomic:
// a publish that brings back an old file while this runs can lose it, so run a rebuild of the same suites right after.
export async function pruneByHash(env: Env, suites: readonly Suite[], now: () => Date = () => new Date()): Promise<void> {
  const cutoff = now().getTime() - PRUNE_AFTER_MS;
  for (const suite of suites) {
    const live = await env.BUCKET.get(`dists/${suite}/InRelease`);
    if (!live) continue;
    const release = (await openpgp.readCleartextMessage({ cleartextMessage: await live.text() })).getText();
    const named = new Set([...release.matchAll(INDEX_LINE)].map(([, hex, , path]) => byHashKey(suite, path, hex)));
    let cursor: string | undefined;
    do {
      const page = await env.BUCKET.list({ prefix: `dists/${suite}/main/`, cursor });
      const stale = page.objects
        .filter((o) => o.key.includes("/by-hash/SHA256/") && !named.has(o.key) && o.uploaded.getTime() < cutoff)
        .map((o) => o.key);
      if (stale.length > 0) await env.BUCKET.delete(stale);
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }
}
