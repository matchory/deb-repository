import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, inject } from "vitest";
import * as openpgp from "openpgp";
import { buildPackages, buildRelease, rebuild } from "../src/indexes";
import { poolKey, putPackage, setYanked, type PackageRecord } from "../src/store";
import type { Arch, Suite } from "../src/deb";

const e = env as unknown as { BUCKET: R2Bucket; SIGNING_KEY: string };
const enc = new TextEncoder();

async function sha256(b: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", b));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}

async function rec(pkg: string, version: string, over: Partial<PackageRecord> = {}): Promise<{ r: PackageRecord; body: Uint8Array }> {
  const body = enc.encode(`${pkg}_${version}`);
  const sha = await sha256(body);
  const arch = (over.architecture ?? "amd64") as Arch;
  return {
    body,
    r: {
      package: pkg,
      version,
      architecture: arch,
      sha256: sha,
      size: body.length,
      filename: poolKey(pkg, version, arch, sha),
      suites: ["noble"],
      control: [
        ["Package", pkg],
        ["Version", version],
        ["Architecture", arch],
        ["Filename", "bogus"],
        ["SHA256", "bogus"],
        ["Description", "short\n long line"],
      ],
      yanked: false,
      publishedAt: "2026-12-05T10:00:00Z",
      publishedBy: "matchory/example@v1",
      ...over,
    },
  };
}

async function publish(pkg: string, version: string, over: Partial<PackageRecord> = {}) {
  const { r, body } = await rec(pkg, version, over);
  await putPackage(e, r, body);
  return r;
}

async function text(key: string): Promise<string> {
  const o = await e.BUCKET.get(key);
  if (!o) throw new Error(`missing ${key}`);
  return o.text();
}

async function gunzip(b: ArrayBuffer): Promise<string> {
  const s = new Blob([b]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(s).text();
}

beforeEach(async () => {
  let cursor: string | undefined;
  do {
    const page = await e.BUCKET.list({ cursor });
    if (page.objects.length) await e.BUCKET.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
});

const envWith = () => ({ BUCKET: e.BUCKET, SIGNING_KEY: inject("testKeySecretSubkey") });

describe("buildPackages", () => {
  it("emits stanzas without stale checksum fields, excluding yanked and other suites/arches, sorted", async () => {
    const b = (await rec("beta", "1.0")).r;
    const a2 = (await rec("alpha", "2.0")).r;
    const a1 = (await rec("alpha", "1.0")).r;
    const yanked = (await rec("gone", "1.0", { yanked: true })).r;
    const other = (await rec("jammyonly", "1.0", { suites: ["jammy"] })).r;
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
  it("lists files with sha256 and size, fixed field order, no Valid-Until", async () => {
    const bytes = enc.encode("hello");
    const out = await buildRelease("noble", [{ path: "main/binary-amd64/Packages", bytes }], new Date("2026-12-05T12:00:00Z"));
    expect(out).toBe(
      "Origin: Matchory\nLabel: Matchory\nSuite: noble\nCodename: noble\n" +
        "Date: Sat, 05 Dec 2026 12:00:00 UTC\nArchitectures: amd64 arm64\nComponents: main\nAcquire-By-Hash: yes\n" +
        `SHA256:\n ${await sha256(bytes)} 5 main/binary-amd64/Packages\n`,
    );
    expect(out).not.toContain("Valid-Until");
  });
});

describe("rebuild", () => {
  const suites: Suite[] = ["jammy", "noble", "resolute"];
  const archs: Arch[] = ["amd64", "arm64"];

  it("writes complete signed indexes for every suite, even empty ones", async () => {
    const good = await publish("good", "1.0");
    await publish("ghost", "1.0");
    await setYanked(e, "ghost", "1.0", "amd64", true);
    await publish("tool", "1.0~ubuntu26.04", { suites: ["resolute"] });
    await rebuild(envWith(), suites, new Date("2026-12-05T12:00:00Z"));

    for (const s of suites) {
      const release = await text(`dists/${s}/Release`);
      expect(release).not.toContain("Valid-Until");
      for (const a of archs) {
        const dir = `dists/${s}/main/binary-${a}`;
        const plain = await e.BUCKET.get(`${dir}/Packages`);
        const gz = await e.BUCKET.get(`${dir}/Packages.gz`);
        const plainBytes = new Uint8Array(await plain!.arrayBuffer());
        const gzBytes = new Uint8Array(await gz!.arrayBuffer());
        expect(await gunzip(gzBytes.buffer as ArrayBuffer)).toBe(new TextDecoder().decode(plainBytes));
        for (const [name, bytes] of [["Packages", plainBytes], ["Packages.gz", gzBytes]] as const) {
          const hex = await sha256(bytes);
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
    expect(await text("dists/jammy/main/binary-amd64/Packages")).toBe("");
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

  function recording(onPut?: (key: string) => Promise<void>) {
    const puts: string[] = [];
    const bucket = new Proxy(e.BUCKET, {
      get(target, prop) {
        if (prop === "put") {
          return async (key: string, ...rest: unknown[]) => {
            puts.push(key);
            await onPut?.(key);
            return (target.put as (...a: unknown[]) => unknown)(key, ...rest);
          };
        }
        const v = Reflect.get(target, prop) as unknown;
        return typeof v === "function" ? v.bind(target) : v;
      },
    }) as R2Bucket;
    return { puts, env: { BUCKET: bucket, SIGNING_KEY: inject("testKeySecretSubkey") } };
  }

  it("writes by-hash copies and Release before InRelease, and InRelease last", async () => {
    await publish("good", "1.0");
    const { puts, env: renv } = recording();
    await rebuild(renv, ["noble"]);
    const inRelease = puts.indexOf("dists/noble/InRelease");
    expect(inRelease).toBe(puts.length - 1);
    const byHash = puts.map((k, i) => (k.includes("/by-hash/SHA256/") ? i : -1)).filter((i) => i >= 0);
    expect(byHash).toHaveLength(4);
    expect(Math.max(...byHash)).toBeLessThan(puts.indexOf("dists/noble/Release"));
    expect(puts.indexOf("dists/noble/Release.gpg")).toBeLessThan(inRelease);
  });

  it("two concurrent rebuilds after two publishes both end with both packages", async () => {
    await publish("one", "1.0");
    await publish("two", "1.0");
    await Promise.all([rebuild(envWith(), ["noble"]), rebuild(envWith(), ["noble"])]);
    const clear = await openpgp.readCleartextMessage({ cleartextMessage: await text("dists/noble/InRelease") });
    const hex = (await sha256(enc.encode(await text("dists/noble/main/binary-amd64/Packages"))));
    expect(clear.getText()).toContain(` ${hex} `);
    const packages = await text("dists/noble/main/binary-amd64/Packages");
    expect(packages).toContain("Package: one");
    expect(packages).toContain("Package: two");
  });

  it("retries from scratch after a lost InRelease swap", async () => {
    await publish("one", "1.0");
    await rebuild(envWith(), ["noble"]);
    await publish("two", "1.0");
    let raced = false;
    const { puts, env: renv } = recording(async (key) => {
      if (key === "dists/noble/InRelease" && !raced) {
        raced = true;
        await e.BUCKET.put(key, "competing writer");
      }
    });
    await rebuild(renv, ["noble"]);
    expect(puts.filter((k) => k === "dists/noble/InRelease")).toHaveLength(2);
    expect(await text("dists/noble/InRelease")).toContain("BEGIN PGP SIGNED MESSAGE");
    expect(await text("dists/noble/main/binary-amd64/Packages")).toContain("Package: two");
  });

  it("gives up after five lost swaps", async () => {
    const { env: renv } = recording(async (key) => {
      if (key === "dists/noble/InRelease") await e.BUCKET.put(key, crypto.randomUUID());
    });
    await expect(rebuild(renv, ["noble"])).rejects.toThrow();
  });
});
