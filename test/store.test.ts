import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  ConflictError,
  NotFoundError,
  listRecords,
  poolKey,
  putPackage,
  recordKey,
  setYanked,
  type PackageRecord,
} from "../src/store";

const enc = new TextEncoder();

async function sha256(b: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", b));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}

async function rec(pkg: string, version: string, body: Uint8Array, over: Partial<PackageRecord> = {}): Promise<PackageRecord> {
  const sha = await sha256(body);
  return {
    package: pkg,
    version,
    architecture: "amd64",
    sha256: sha,
    size: body.length,
    filename: poolKey(pkg, version, "amd64", sha),
    suites: ["noble"],
    control: [["Package", pkg]],
    yanked: false,
    publishedAt: "2026-12-05T10:00:00Z",
    publishedBy: "matchory/example@v1",
    ...over,
  };
}

const e = env as unknown as { BUCKET: R2Bucket; SIGNING_KEY: string };

describe("keys", () => {
  it("uses the Debian pool prefix and a digest directory", () => {
    expect(poolKey("foo", "1.0", "amd64", "ab")).toBe("pool/main/f/foo/ab/foo_1.0_amd64.deb");
    expect(poolKey("libfoo", "1.0", "arm64", "ab")).toBe("pool/main/libf/libfoo/ab/libfoo_1.0_arm64.deb");
    expect(poolKey("lib", "1.0", "amd64", "ab")).toBe("pool/main/l/lib/ab/lib_1.0_amd64.deb");
    expect(poolKey("foo", "1:2.0", "amd64", "ab")).toBe("pool/main/f/foo/ab/foo_2.0_amd64.deb");
    expect(recordKey("foo", "1.0", "amd64")).toBe("state/records/foo/1.0/amd64.json");
  });
});

describe("putPackage", () => {
  it("creates, then reports unchanged for the same digest", async () => {
    const body = enc.encode("one");
    const r = await rec("pa", "1.0", body);
    expect(await putPackage(e, r, body)).toBe("created");
    expect(await (await e.BUCKET.get(r.filename))!.text()).toBe("one");
    expect(JSON.parse(await (await e.BUCKET.get(recordKey("pa", "1.0", "amd64")))!.text())).toEqual(r);
    expect(await putPackage(e, r, body)).toBe("unchanged");
  });

  it("refuses another digest and writes nothing", async () => {
    const a = enc.encode("a");
    const b = enc.encode("b");
    const ra = await rec("pb", "1.0", a);
    await putPackage(e, ra, a);
    const rb = await rec("pb", "1.0", b);
    await expect(putPackage(e, rb, b)).rejects.toBeInstanceOf(ConflictError);
    expect(await e.BUCKET.head(rb.filename)).toBeNull();
    expect(await (await e.BUCKET.get(ra.filename))!.text()).toBe("a");
    expect(JSON.parse(await (await e.BUCKET.get(recordKey("pb", "1.0", "amd64")))!.text()).sha256).toBe(ra.sha256);
  });

  it("refuses another digest after a yank", async () => {
    const a = enc.encode("ya");
    const b = enc.encode("yb");
    await putPackage(e, await rec("pc", "1.0", a), a);
    await setYanked(e, "pc", "1.0", "amd64", true);
    await expect(putPackage(e, await rec("pc", "1.0", b), b)).rejects.toBeInstanceOf(ConflictError);
  });

  it("lets exactly one of two concurrent first puts win", async () => {
    const a = enc.encode("ca");
    const b = enc.encode("cb");
    const ra = await rec("pd", "1.0", a);
    const rb = await rec("pd", "1.0", b);
    const results = await Promise.allSettled([putPackage(e, ra, a), putPackage(e, rb, b)]);
    const ok = results.filter((r) => r.status === "fulfilled");
    const bad = results.filter((r) => r.status === "rejected");
    expect(ok).toHaveLength(1);
    expect(bad).toHaveLength(1);
    expect((bad[0] as PromiseRejectedResult).reason).toBeInstanceOf(ConflictError);
    const stored = JSON.parse(await (await e.BUCKET.get(recordKey("pd", "1.0", "amd64")))!.text());
    const [win, lose] = stored.sha256 === ra.sha256 ? [[ra, a], [rb, b]] as const : [[rb, b], [ra, a]] as const;
    expect(stored.sha256).toBe(win[0].sha256);
    expect(await (await e.BUCKET.get(win[0].filename))!.text()).toBe(new TextDecoder().decode(win[1]));
    expect(await e.BUCKET.head(lose[0].filename)).not.toBeNull();
  });

  describe("lost create-only race", () => {
    const racing = (competing: PackageRecord) => {
      const key = recordKey(competing.package, competing.version, competing.architecture);
      const bucket = new Proxy(e.BUCKET, {
        get(target, prop) {
          if (prop === "put") {
            return async (k: string, ...rest: unknown[]) => {
              if (k === key) await target.put(k, JSON.stringify(competing));
              return (target.put as (...a: unknown[]) => Promise<unknown>)(k, ...rest);
            };
          }
          const v = Reflect.get(target, prop);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      return { BUCKET: bucket as R2Bucket, SIGNING_KEY: "" };
    };

    it("conflicts when the competitor has another digest", async () => {
      const a = enc.encode("ra");
      const b = enc.encode("rb");
      await expect(putPackage(racing(await rec("ph", "1.0", b)), await rec("ph", "1.0", a), a)).rejects.toBeInstanceOf(ConflictError);
    });

    it("is unchanged when the competitor has the same digest", async () => {
      const a = enc.encode("rs");
      const r = await rec("pi", "1.0", a);
      expect(await putPackage(racing({ ...r, publishedBy: "other" }), r, a)).toBe("unchanged");
    });
  });

  it("the create-only condition refuses an existing key in this runtime", async () => {
    await e.BUCKET.put("probe", "1");
    const second = await e.BUCKET.put("probe", "2", { onlyIf: { etagDoesNotMatch: "*" } });
    expect(second).toBeNull();
    expect(await (await e.BUCKET.get("probe"))!.text()).toBe("1");
  });

  it("guards digest, size and slashes", async () => {
    const body = enc.encode("g");
    await expect(putPackage(e, await rec("pe", "1.0", body, { sha256: "0".repeat(64) }), body)).rejects.toThrow();
    await expect(putPackage(e, await rec("pe", "1.0", body, { size: 99 }), body)).rejects.toThrow();
    await expect(setYanked(e, "", "1.0", "amd64", true)).rejects.toThrow();
    await expect(setYanked(e, "p", "1/0", "amd64", true)).rejects.toThrow();
    await expect(putPackage(e, await rec("pe/x", "1.0", body), body)).rejects.toThrow();
  });
});

describe("setYanked", () => {
  it("flips the flag and leaves the pool object alone", async () => {
    const body = enc.encode("y");
    const r = await rec("pf", "1.0", body);
    await putPackage(e, r, body);
    expect(await setYanked(e, "pf", "1.0", "amd64", true)).toEqual({ ...r, yanked: true });
    const got = JSON.parse(await (await e.BUCKET.get(recordKey("pf", "1.0", "amd64")))!.text());
    expect(got.yanked).toBe(true);
    expect(await e.BUCKET.head(r.filename)).not.toBeNull();
    await setYanked(e, "pf", "1.0", "amd64", false);
    expect((await listRecords(e)).find((x) => x.package === "pf")!.yanked).toBe(false);
  });

  it("throws NotFoundError for an unknown record", async () => {
    await expect(setYanked(e, "nope", "1.0", "amd64", true)).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("listRecords", () => {
  it("paginates past one page", async () => {
    const body = enc.encode("l");
    for (let i = 0; i < 1005; i++) {
      const r = await rec("pg", `1.${i}`, body);
      await e.BUCKET.put(recordKey("pg", `1.${i}`, "amd64"), JSON.stringify(r));
    }
    const all = await listRecords(e);
    expect(all.filter((x) => x.package === "pg")).toHaveLength(1005);
  }, 60000);

  it("fails closed on a valid record that disagrees with its key", async () => {
    const r = await rec("other", "1.0", enc.encode("m"));
    await e.BUCKET.put("state/records/liar/1.0/amd64.json", JSON.stringify(r));
    await expect(listRecords(e)).rejects.toThrow();
    await e.BUCKET.put("state/records/liar/1.0/amd64.json", JSON.stringify({ package: "liar" }));
    await expect(listRecords(e)).rejects.toThrow();
    await e.BUCKET.delete("state/records/liar/1.0/amd64.json");
  });

  it("fails closed on an unparsable record", async () => {
    await e.BUCKET.put("state/records/bad/1.0/amd64.json", "{nope");
    await expect(listRecords(e)).rejects.toThrow();
    await e.BUCKET.delete("state/records/bad/1.0/amd64.json");
  });
});
