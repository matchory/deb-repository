import type { Arch, Suite } from "./deb";
import type { Env } from "./env";
import { signRelease } from "./sign";
import { listRecords, type PackageRecord } from "./store";

const ARCHS: Arch[] = ["amd64", "arm64"];
const MAX_ATTEMPTS = 5;
// Checksums and location come from the stored record, never from the uploaded control file.
const DERIVED = new Set(["filename", "size", "md5sum", "sha1", "sha256", "sha512"]);

const enc = new TextEncoder();

export function buildPackages(records: PackageRecord[], suite: Suite, arch: Arch): string {
  return records
    .filter((r) => !r.yanked && r.architecture === arch && r.suites.includes(suite))
    .sort((a, b) => (a.package < b.package ? -1 : a.package > b.package ? 1 : a.version < b.version ? -1 : a.version > b.version ? 1 : 0))
    .map((r) => {
      const lines = r.control.filter(([k]) => !DERIVED.has(k.toLowerCase())).map(([k, v]) => `${k}: ${v}`);
      lines.push(`Filename: ${r.filename}`, `Size: ${r.size}`, `SHA256: ${r.sha256}`);
      return lines.join("\n") + "\n";
    })
    .join("\n");
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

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
      `Date: ${date.toUTCString().replace("GMT", "UTC")}`,
      `Architectures: ${ARCHS.join(" ")}`,
      "Components: main",
      "Acquire-By-Hash: yes",
      "SHA256:",
      ...lines,
    ].join("\n") + "\n"
  );
}

async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function rebuildSuite(env: Env, suite: Suite, now: Date): Promise<boolean> {
  const dists = `dists/${suite}`;
  const previous = await env.BUCKET.head(`${dists}/InRelease`);

  const records = await listRecords(env);
  const files: { path: string; bytes: Uint8Array }[] = [];
  for (const arch of ARCHS) {
    const packages = enc.encode(buildPackages(records, suite, arch));
    files.push({ path: `main/binary-${arch}/Packages`, bytes: packages });
    files.push({ path: `main/binary-${arch}/Packages.gz`, bytes: await gzip(packages) });
  }

  // By-hash first, never deleted: clients holding an older Release still fetch its digests.
  for (const f of files) {
    await env.BUCKET.put(`${dists}/${f.path.replace(/[^/]+$/, "")}by-hash/SHA256/${await sha256Hex(f.bytes)}`, f.bytes);
  }
  for (const f of files) await env.BUCKET.put(`${dists}/${f.path}`, f.bytes);

  const release = await buildRelease(suite, files, now);
  const { inRelease, releaseGpg } = await signRelease(release, env.SIGNING_KEY);
  await env.BUCKET.put(`${dists}/Release`, release);
  await env.BUCKET.put(`${dists}/Release.gpg`, releaseGpg);

  // The swap: InRelease is what apt reads first, so it goes last and only if nobody else swapped meanwhile.
  const written = await env.BUCKET.put(`${dists}/InRelease`, inRelease, {
    onlyIf: previous ? { etagMatches: previous.etag } : { etagDoesNotMatch: "*" },
  });
  return written !== null;
}

export async function rebuild(env: Env, suites: Suite[], now: Date = new Date()): Promise<void> {
  for (const suite of suites) {
    let done = false;
    for (let attempt = 0; attempt < MAX_ATTEMPTS && !done; attempt++) {
      done = await rebuildSuite(env, suite, now);
    }
    if (!done) throw new Error(`could not publish ${suite}: too many concurrent rebuilds`);
  }
}
