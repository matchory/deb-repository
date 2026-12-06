import { beforeEach, describe, expect, it } from "vitest";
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
import { clearBucket, record, testEnv, text, wrapBucket } from "./helpers";

const enc = new TextEncoder();
const e = testEnv();
const storedRecord = async (pkg: string) => JSON.parse(await text(recordKey(pkg, "1.0", "amd64"))) as PackageRecord;

beforeEach(clearBucket);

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
    const r = await record("pa", "1.0", body);
    expect(await putPackage(e, r, body)).toBe("created");
    expect(await text(r.filename)).toBe("one");
    expect(await storedRecord("pa")).toEqual(r);
    expect(await putPackage(e, r, body)).toBe("unchanged");
  });

  it("refuses another digest and writes nothing", async () => {
    const a = enc.encode("a");
    const b = enc.encode("b");
    const ra = await record("pb", "1.0", a);
    await putPackage(e, ra, a);
    const rb = await record("pb", "1.0", b);
    await expect(putPackage(e, rb, b)).rejects.toBeInstanceOf(ConflictError);
    expect(await e.BUCKET.head(rb.filename)).toBeNull();
    expect(await text(ra.filename)).toBe("a");
    expect((await storedRecord("pb")).sha256).toBe(ra.sha256);
  });

  it("refuses another digest after a yank", async () => {
    const a = enc.encode("ya");
    const b = enc.encode("yb");
    await putPackage(e, await record("pc", "1.0", a), a);
    await setYanked(e, "pc", "1.0", "amd64", true);
    await expect(putPackage(e, await record("pc", "1.0", b), b)).rejects.toBeInstanceOf(ConflictError);
  });

  it("lets exactly one of two concurrent first puts win", async () => {
    const a = enc.encode("ca");
    const b = enc.encode("cb");
    const ra = await record("pd", "1.0", a);
    const rb = await record("pd", "1.0", b);
    const results = await Promise.allSettled([putPackage(e, ra, a), putPackage(e, rb, b)]);
    const ok = results.filter((r) => r.status === "fulfilled");
    const bad = results.filter((r) => r.status === "rejected");
    expect(ok).toHaveLength(1);
    expect(bad).toHaveLength(1);
    expect((bad[0] as PromiseRejectedResult).reason).toBeInstanceOf(ConflictError);
    const stored = await storedRecord("pd");
    const [win, lose] = stored.sha256 === ra.sha256 ? [[ra, a], [rb, b]] as const : [[rb, b], [ra, a]] as const;
    expect(stored.sha256).toBe(win[0].sha256);
    expect(await text(win[0].filename)).toBe(new TextDecoder().decode(win[1]));
    expect(await e.BUCKET.head(lose[0].filename)).not.toBeNull();
  });

  describe("lost create-only race", () => {
    // A competitor writes its record just before ours.
    const racing = (competing: PackageRecord) => {
      const key = recordKey(competing.package, competing.version, competing.architecture);
      const put = async (k: string, value: string, options?: R2PutOptions) => {
        if (k === key) await e.BUCKET.put(k, JSON.stringify(competing));
        return e.BUCKET.put(k, value, options);
      };
      return { ...e, BUCKET: wrapBucket({ put }) };
    };

    it("conflicts when the competitor has another digest", async () => {
      const a = enc.encode("ra");
      const b = enc.encode("rb");
      await expect(putPackage(racing(await record("ph", "1.0", b)), await record("ph", "1.0", a), a)).rejects.toBeInstanceOf(ConflictError);
    });

    it("is unchanged when the competitor has the same digest", async () => {
      const a = enc.encode("rs");
      const r = await record("pi", "1.0", a);
      expect(await putPackage(racing({ ...r, publishedBy: "other" }), r, a)).toBe("unchanged");
    });
  });

  it("the create-only condition refuses an existing key in this runtime", async () => {
    await e.BUCKET.put("probe", "1");
    const second = await e.BUCKET.put("probe", "2", { onlyIf: { etagDoesNotMatch: "*" } });
    expect(second).toBeNull();
    expect(await text("probe")).toBe("1");
  });

  it("guards digest, size and slashes", async () => {
    const body = enc.encode("g");
    await expect(putPackage(e, await record("pe", "1.0", body, { sha256: "0".repeat(64) }), body)).rejects.toThrow();
    await expect(putPackage(e, await record("pe", "1.0", body, { size: 99 }), body)).rejects.toThrow();
    await expect(setYanked(e, "", "1.0", "amd64", true)).rejects.toThrow();
    await expect(setYanked(e, "pe", "1/0", "amd64", true)).rejects.toThrow();
    await expect(putPackage(e, await record("pe/x", "1.0", body), body)).rejects.toThrow();
  });
});

describe("setYanked", () => {
  it("flips the flag and leaves the pool object alone", async () => {
    const body = enc.encode("y");
    const r = await record("pf", "1.0", body);
    await putPackage(e, r, body);
    expect(await setYanked(e, "pf", "1.0", "amd64", true)).toEqual({ ...r, yanked: true });
    expect((await storedRecord("pf")).yanked).toBe(true);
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
      const r = await record("pg", `1.${i}`, body);
      await e.BUCKET.put(recordKey("pg", `1.${i}`, "amd64"), JSON.stringify(r));
    }
    expect(await listRecords(e)).toHaveLength(1005);
  }, 60000);

  it("fails closed on a valid record that disagrees with its key", async () => {
    await e.BUCKET.put("state/records/liar/1.0/amd64.json", JSON.stringify(await record("other", "1.0", enc.encode("m"))));
    await expect(listRecords(e)).rejects.toThrow(/does not match its contents/);
  });

  it.each([
    ["an unparsable record", "{nope"],
    ["a record missing fields", JSON.stringify({ package: "bad" })],
  ])("fails closed on %s", async (_name, raw) => {
    await e.BUCKET.put("state/records/bad/1.0/amd64.json", raw);
    await expect(listRecords(e)).rejects.toThrow();
  });

  it.each([
    ["an unknown architecture", { architecture: "i386" }],
    ["an unknown suite", { suites: ["focal"] }],
  ])("fails closed on %s", async (_name, over) => {
    const r = { ...(await record("bad", "1.0", enc.encode("b"))), ...over };
    await e.BUCKET.put("state/records/bad/1.0/amd64.json", JSON.stringify(r));
    await expect(listRecords(e)).rejects.toThrow(/malformed record/);
  });
});
