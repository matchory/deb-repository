import * as openpgp from "openpgp";
import { beforeEach, describe, expect, inject, it } from "vitest";
import { sha256Hex } from "../src/bytes";
import { ARCHS, SUITES } from "../src/deb";
import { buildPackages, buildRelease, pruneByHash, rebuild, syncPlainFiles } from "../src/indexes";
import { putPackage, setYanked, type PackageRecord } from "../src/store";
import { clearBucket, record, testEnv, text, wrapBucket } from "./helpers";

const e = testEnv();
const enc = new TextEncoder();

// A record whose control carries stale Filename and SHA256 fields, which the index must replace.
async function rec(pkg: string, version: string, over: Partial<PackageRecord> = {}): Promise<{ r: PackageRecord; body: Uint8Array }> {
  const body = enc.encode(`${pkg}_${version}`);
  const base = await record(pkg, version, body, over);
  const control: [string, string][] = [
    ["Package", pkg],
    ["Version", version],
    ["Architecture", base.architecture],
    ["Filename", "bogus"],
    ["SHA256", "bogus"],
    ["Description", "short\n long line"],
  ];
  return { body, r: { ...base, control: over.control ?? control } };
}

async function publish(pkg: string, version: string, over: Partial<PackageRecord> = {}) {
  const { r, body } = await rec(pkg, version, over);
  await putPackage(e, r, body);
  return r;
}

async function gunzip(b: Uint8Array): Promise<string> {
  return new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
}

beforeEach(clearBucket);

describe("buildPackages", () => {
  it("emits stanzas without stale checksum fields, excluding yanked and other suites/arches, sorted", async () => {
    const b = (await rec("beta", "1.0")).r;
    const a2 = (await rec("alpha", "2.0")).r;
    const a1 = (await rec("alpha", "1.0")).r;
    const yanked = (await rec("gone", "1.0", { yanked: true })).r;
    const other = (await rec("resoluteonly", "1.0", { suites: ["resolute"] })).r;
    const arm = (await rec("armpkg", "1.0", { architecture: "arm64" })).r;
    const out = buildPackages([b, a2, a1, yanked, other, arm], "noble", "amd64");
    expect(out).toBe(
      [a1, a2, b]
        .map(
          (r) =>
            `Package: ${r.package}\nVersion: ${r.version}\nArchitecture: amd64\nDescription: short\n long line\n` +
            `Filename: ${r.filename}\nSize: ${r.size}\nSHA256: ${r.sha256}\n`,
        )
        .join("\n"),
    );
  });

  it("is empty when nothing matches", () => {
    expect(buildPackages([], "noble", "amd64")).toBe("");
  });

  it("never lists a ~ubuntu26.04 record under noble", async () => {
    const r = (await rec("tool", "1.0~ubuntu26.04", { suites: ["resolute"] })).r;
    expect(buildPackages([r], "noble", "amd64")).not.toContain("tool");
    expect(buildPackages([r], "resolute", "amd64")).toContain("Package: tool");
  });
});

describe("buildRelease", () => {
  it("lists files with sha256 and size, fixed field order, valid for a day", async () => {
    const bytes = enc.encode("hello");
    const out = await buildRelease("noble", [{ path: "main/binary-amd64/Packages", bytes }], new Date("2026-12-05T12:00:00Z"));
    expect(out).toBe(
      "Origin: Matchory\nLabel: Matchory\nSuite: noble\nCodename: noble\n" +
        "Date: Sat, 05 Dec 2026 12:00:00 UTC\nValid-Until: Sun, 06 Dec 2026 12:00:00 UTC\nArchitectures: amd64 arm64\nComponents: main\nAcquire-By-Hash: yes\n" +
        `SHA256:\n ${await sha256Hex(bytes)} 5 main/binary-amd64/Packages\n`,
    );
  });
});

describe("rebuild", () => {

  it("writes complete signed indexes for every suite, even empty ones", async () => {
    const good = await publish("good", "1.0");
    await publish("ghost", "1.0");
    await setYanked(e, "ghost", "1.0", "amd64", true);
    await publish("tool", "1.0~ubuntu26.04", { suites: ["resolute"] });
    await rebuild(e, SUITES, () => new Date("2026-12-05T12:00:00Z"));

    for (const s of SUITES) {
      const release = await text(`dists/${s}/Release`);
      expect(release).toContain("Valid-Until: Sun, 06 Dec 2026 12:00:00 UTC\n");
      for (const a of ARCHS) {
        const dir = `dists/${s}/main/binary-${a}`;
        const plain = await e.BUCKET.get(`${dir}/Packages`);
        const gz = await e.BUCKET.get(`${dir}/Packages.gz`);
        const plainBytes = new Uint8Array(await plain!.arrayBuffer());
        const gzBytes = new Uint8Array(await gz!.arrayBuffer());
        expect(await gunzip(gzBytes)).toBe(new TextDecoder().decode(plainBytes));
        for (const [name, bytes] of [["Packages", plainBytes], ["Packages.gz", gzBytes]] as const) {
          const hex = await sha256Hex(bytes);
          expect(release).toContain(` ${hex} ${bytes.length} main/binary-${a}/${name}\n`);
          const byHash = await e.BUCKET.get(`${dir}/by-hash/SHA256/${hex}`);
          expect(new Uint8Array(await byHash!.arrayBuffer())).toEqual(bytes);
        }
      }
    }
    const noble = await text("dists/noble/main/binary-amd64/Packages");
    expect(noble).toContain("Package: good");
    expect(noble).not.toContain("ghost");
    expect(noble).not.toContain("tool");
    expect(await text("dists/resolute/main/binary-amd64/Packages")).toContain("Package: tool");
    expect(await text("dists/noble/main/binary-arm64/Packages")).toBe("");
    expect(good.filename).toBeTruthy();

    const publicKey = await openpgp.readKey({ armoredKey: inject("testKeyPublic") });
    const release = await text("dists/noble/Release");
    const clear = await openpgp.readCleartextMessage({ cleartextMessage: await text("dists/noble/InRelease") });
    expect(clear.getText()).toBe(release);
    const v1 = await openpgp.verify({ message: clear, verificationKeys: publicKey });
    await expect(v1.signatures[0].verified).resolves.toBe(true);
    const v2 = await openpgp.verify({
      message: await openpgp.createMessage({ text: release }),
      signature: await openpgp.readSignature({ armoredSignature: await text("dists/noble/Release.gpg") }),
      verificationKeys: publicKey,
    });
    await expect(v2.signatures[0].verified).resolves.toBe(true);
  });

  // Records every put's key and runs `onPut` before the write.
  function recording(onPut?: (key: string) => Promise<void>) {
    const puts: string[] = [];
    const put = async (key: string, value: string | Uint8Array, options?: R2PutOptions) => {
      puts.push(key);
      await onPut?.(key);
      return e.BUCKET.put(key, value, options);
    };
    return { puts, env: { ...e, BUCKET: wrapBucket({ put }) } };
  }

  // The amd64 Packages that the live InRelease names, fetched through by-hash.
  async function livePackages(suite: string): Promise<string> {
    const clear = await openpgp.readCleartextMessage({ cleartextMessage: await text(`dists/${suite}/InRelease`) });
    const hex = clear.getText().match(/^ ([0-9a-f]{64}) \d+ main\/binary-amd64\/Packages$/m)![1];
    return text(`dists/${suite}/main/binary-amd64/by-hash/SHA256/${hex}`);
  }

  async function releaseGpgVerifies(suite: string): Promise<boolean> {
    const res = await openpgp.verify({
      message: await openpgp.createMessage({ text: await text(`dists/${suite}/Release`) }),
      signature: await openpgp.readSignature({ armoredSignature: await text(`dists/${suite}/Release.gpg`) }),
      verificationKeys: await openpgp.readKey({ armoredKey: inject("testKeyPublic") }),
    });
    return res.signatures[0].verified.then(
      () => true,
      () => false,
    );
  }

  it("writes only by-hash files before the InRelease swap, and everything else after it", async () => {
    await publish("good", "1.0");
    const { puts, env: renv } = recording();
    await rebuild(renv, ["noble"]);
    const lastSwap = puts.lastIndexOf("dists/noble/InRelease");
    puts.forEach((k, i) => {
      if (k.includes("/by-hash/SHA256/")) expect(puts.indexOf("dists/noble/InRelease", i)).toBeGreaterThan(i);
      else if (k !== "dists/noble/InRelease") expect(i).toBeGreaterThan(lastSwap);
    });
    expect(puts.some((k) => k.includes("/by-hash/"))).toBe(true);
    for (const k of ["Release", "Release.gpg", "main/binary-amd64/Packages", "main/binary-amd64/Packages.gz"]) {
      expect(puts).toContain(`dists/noble/${k}`);
    }
  });

  it("a rebuild that loses the swap to a complete concurrent rebuild retries and ends with both packages", async () => {
    await publish("one", "1.0");
    let raced = false;
    const { puts, env: renv } = recording(async (key) => {
      if (raced || !key.includes("/by-hash/")) return;
      raced = true;
      await publish("two", "1.0");
      await rebuild(e, ["noble"]);
    });
    await rebuild(renv, ["noble"]);

    const packages = await livePackages("noble");
    expect(packages).toContain("Package: one");
    expect(packages).toContain("Package: two");
    expect(puts.filter((k) => k === "dists/noble/InRelease")).toHaveLength(2);
    expect(await text("dists/noble/main/binary-amd64/Packages")).toBe(packages);
    expect(await releaseGpgVerifies("noble")).toBe(true);
  });

  it("retries after a lost swap and stamps the retry with a fresh clock reading", async () => {
    await publish("one", "1.0");
    await rebuild(e, ["noble"]);
    await publish("two", "1.0");
    let raced = false;
    const { puts, env: renv } = recording(async (key) => {
      if (key === "dists/noble/InRelease" && !raced) {
        raced = true;
        await e.BUCKET.put(key, "competing writer");
      }
    });
    let calls = 0;
    await rebuild(renv, ["noble"], () => new Date(Date.UTC(2026, 11, 5, 12, 0, calls++)));
    // One reading per attempt, plus the index page's.
    expect(calls).toBe(3);
    expect(puts.filter((k) => k === "dists/noble/InRelease")).toHaveLength(2);
    expect(await text("dists/noble/Release")).toContain("Date: Sat, 05 Dec 2026 12:00:01 UTC");
    expect(await livePackages("noble")).toContain("Package: two");
    expect(await releaseGpgVerifies("noble")).toBe(true);
  });

  it("refuses to copy a by-hash object that does not match the InRelease", async () => {
    await publish("good", "1.0");
    await rebuild(e, ["noble"]);
    const clear = await openpgp.readCleartextMessage({ cleartextMessage: await text("dists/noble/InRelease") });
    const hex = clear.getText().match(/^ ([0-9a-f]{64}) \d+ main\/binary-amd64\/Packages$/m)![1];
    await e.BUCKET.put(`dists/noble/main/binary-amd64/by-hash/SHA256/${hex}`, "Package: evil\n");
    await expect(syncPlainFiles(e, "noble")).rejects.toThrow(/does not match the InRelease/);
  });

  it("gives up after five lost swaps", async () => {
    const { puts, env: renv } = recording(async (key) => {
      if (key === "dists/noble/InRelease") await e.BUCKET.put(key, crypto.randomUUID());
    });
    await expect(rebuild(renv, ["noble"])).rejects.toThrow(/could not publish noble: too many concurrent rebuilds/);
    expect(puts.filter((k) => k === "dists/noble/InRelease")).toHaveLength(5);
  });

  it("lists the records once for all suites when no swap is lost", async () => {
    await publish("one", "1.0");
    let lists = 0;
    const list = (options?: R2ListOptions) => (lists++, e.BUCKET.list(options));
    await rebuild({ ...e, BUCKET: wrapBucket({ list }) }, SUITES);
    expect(lists).toBe(1);
  });

  it("a record published after the listing reaches a later suite's index: only the lost suite goes round again", async () => {
    await publish("one", "1.0");
    let raced = false;
    const { puts, env: renv } = recording(async (key) => {
      // While resolute is being written, after the shared listing, a racer publishes to noble and rebuilds it.
      if (raced || !key.startsWith("dists/resolute/") || !key.includes("/by-hash/")) return;
      raced = true;
      await publish("two", "1.0");
      await rebuild(e, ["noble"]);
    });
    await rebuild(renv, ["resolute", "noble"]);

    expect(await livePackages("noble")).toContain("Package: two");
    expect(puts.filter((k) => k === "dists/resolute/InRelease")).toHaveLength(1);
    expect(puts.filter((k) => k === "dists/noble/InRelease")).toHaveLength(2);
    expect(await releaseGpgVerifies("noble")).toBe(true);
  });
});

describe("pruneByHash", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const STRAY = `dists/noble/main/binary-amd64/by-hash/SHA256/${"0".repeat(64)}`;
  const byHashKeys = async (suite: string) =>
    (await e.BUCKET.list({ prefix: `dists/${suite}/` })).objects.map((o) => o.key).filter((k) => k.includes("/by-hash/"));

  beforeEach(async () => {
    await publish("one", "1.0");
    await rebuild(e, SUITES);
    await e.BUCKET.put(STRAY, "Package: old\n");
  });

  it("keeps a by-hash file younger than two days, which a still-valid Release may name", async () => {
    await pruneByHash(e, SUITES, () => new Date(Date.now() + 2 * DAY - 60_000));
    expect(await e.BUCKET.head(STRAY)).not.toBeNull();
  });

  it("deletes an unreferenced by-hash file older than two days", async () => {
    await pruneByHash(e, SUITES, () => new Date(Date.now() + 2 * DAY + 60_000));
    expect(await e.BUCKET.head(STRAY)).toBeNull();
  });

  it("never deletes what the live InRelease names, or anything outside by-hash, however old", async () => {
    const before = (await e.BUCKET.list()).objects.map((o) => o.key).filter((k) => k !== STRAY);
    await pruneByHash(e, SUITES, () => new Date(Date.now() + 30 * DAY));
    expect((await e.BUCKET.list()).objects.map((o) => o.key)).toEqual(before);
    for (const s of SUITES) expect(await byHashKeys(s)).toHaveLength(2 * ARCHS.length);
  });

  it("leaves a suite without an InRelease alone", async () => {
    await e.BUCKET.delete("dists/noble/InRelease");
    await pruneByHash(e, SUITES, () => new Date(Date.now() + 30 * DAY));
    expect(await e.BUCKET.head(STRAY)).not.toBeNull();
  });
});

describe("Cache-Control", () => {
  // deb.matchory.net serves the bucket through Cloudflare, which caches .gz and .deb by default: a cached Packages.gz
  // outlives the index it belongs to.
  it("lets nothing cache the files that change, and everything cache the content-addressed ones", async () => {
    const r = await publish("one", "1.0");
    await rebuild(e, SUITES);
    const all = (await e.BUCKET.list({ include: ["httpMetadata"] })).objects;
    const byKey = new Map(all.map((o) => [o.key, o.httpMetadata?.cacheControl]));

    expect(byKey.get(r.filename)).toBe("public, max-age=31536000, immutable");
    for (const s of SUITES) {
      for (const f of ["InRelease", "Release", "Release.gpg"]) expect(byKey.get(`dists/${s}/${f}`)).toBe("no-cache");
      for (const a of ARCHS) {
        for (const f of ["Packages", "Packages.gz"]) expect(byKey.get(`dists/${s}/main/binary-${a}/${f}`)).toBe("no-cache");
      }
    }
    const byHash = all.filter((o) => o.key.includes("/by-hash/"));
    expect(byHash.length).toBeGreaterThan(0);
    for (const o of byHash) expect(o.httpMetadata?.cacheControl).toBe("public, max-age=31536000, immutable");
  });
});
