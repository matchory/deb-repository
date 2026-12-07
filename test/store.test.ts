import { beforeEach, describe, expect, it } from "vitest";
import {
  ConflictError,
  NotFoundError,
  getRecord,
  listRecords,
  packageKey,
  poolKey,
  putPackage,
  setYanked,
  type PackageRecord,
} from "../src/store";
import { SUITES } from "../src/deb";
import { clearBucket, record, testEnv, text, wrapBucket } from "./helpers";

const enc = new TextEncoder();
const e = testEnv();
const storedRecord = async (pkg: string) => (await getRecord(e, pkg, "1.0", "amd64"))!;

beforeEach(clearBucket);

describe("keys", () => {
  it("uses the Debian pool prefix and a digest directory", () => {
    expect(poolKey("foo", "1.0", "amd64", "ab")).toBe("pool/main/f/foo/ab/foo_1.0_amd64.deb");
    expect(poolKey("libfoo", "1.0", "arm64", "ab")).toBe("pool/main/libf/libfoo/ab/libfoo_1.0_arm64.deb");
    expect(poolKey("lib", "1.0", "amd64", "ab")).toBe("pool/main/l/lib/ab/lib_1.0_amd64.deb");
    expect(poolKey("foo", "1:2.0", "amd64", "ab")).toBe("pool/main/f/foo/ab/foo_2.0_amd64.deb");
    expect(packageKey("foo")).toBe("state/packages/foo.json");
  });
});

describe("putPackage", () => {
  it("creates, then reports unchanged for the same digest", async () => {
    const body = enc.encode("one");
    const r = await record("pa", "1.0", body);
    expect(await putPackage(e, r, body)).toEqual({ status: "created", record: r });
    expect(await text(r.filename)).toBe("one");
    expect(await storedRecord("pa")).toEqual(r);
    expect(await putPackage(e, r, body)).toEqual({ status: "unchanged", record: r });
  });

  it("reports the stored record, not the new one, when unchanged", async () => {
    const body = enc.encode("kind");
    const r = await record("pk", "1.0", body, { suites: ["noble"] });
    await putPackage(e, r, body);
    const again = { ...r, suites: [...SUITES], publishedBy: "retry" };
    expect(await putPackage(e, again, body)).toEqual({ status: "unchanged", record: r });
  });

  it("keeps both versions when two versions of one package are put at once", async () => {
    const a = enc.encode("v1");
    const b = enc.encode("v2");
    const ra = await record("pv", "1.0", a);
    const rb = await record("pv", "2.0", b);
    await Promise.all([putPackage(e, ra, a), putPackage(e, rb, b)]);
    expect((await listRecords(e)).map((r) => r.version).sort()).toEqual(["1.0", "2.0"]);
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

  it("treats versions dpkg considers equal as one: no republish under 0:1.0 or 1.0-01", async () => {
    const a = enc.encode("eq-a");
    const b = enc.encode("eq-b");
    await putPackage(e, await record("pq", "1.0-1", a), a);
    await setYanked(e, "pq", "0:1.0-1", "amd64", true);
    expect((await getRecord(e, "pq", "1.0-01", "amd64"))!.yanked).toBe(true);
    await expect(putPackage(e, await record("pq", "0:1.0-1", b), b)).rejects.toBeInstanceOf(ConflictError);
    await expect(putPackage(e, await record("pq", "1.0-01", b), b)).rejects.toBeInstanceOf(ConflictError);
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
      const key = packageKey(competing.package);
      let raced = false;
      const put = async (k: string, value: string, options?: R2PutOptions) => {
        if (k === key && !raced) await e.BUCKET.put(k, JSON.stringify([competing]));
        raced ||= k === key;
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
      expect(await putPackage(racing({ ...r, publishedBy: "other" }), r, a)).toMatchObject({ status: "unchanged" });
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
  it("paginates past one page of packages", async () => {
    const body = enc.encode("l");
    for (let i = 0; i < 1005; i++) {
      await e.BUCKET.put(packageKey(`pg${i}`), JSON.stringify([await record(`pg${i}`, "1.0", body)]));
    }
    expect(await listRecords(e)).toHaveLength(1005);
  }, 60000);

  it("reads one object per package, however many versions it has", async () => {
    const body = enc.encode("n");
    const many = await Promise.all(Array.from({ length: 300 }, (_, i) => record("pn", `1.${i}`, body)));
    await e.BUCKET.put(packageKey("pn"), JSON.stringify(many));
    let gets = 0;
    const get = (k: string) => (gets++, e.BUCKET.get(k));
    expect(await listRecords({ ...e, BUCKET: wrapBucket({ get }) })).toHaveLength(300);
    expect(gets).toBe(1);
  });

  it("fails closed on a valid record that disagrees with its key", async () => {
    await e.BUCKET.put(packageKey("liar"), JSON.stringify([await record("other", "1.0", enc.encode("m"))]));
    await expect(listRecords(e)).rejects.toThrow(/does not match its contents/);
  });

  it("fails closed on a version recorded twice", async () => {
    const r = await record("twice", "1.0", enc.encode("t"));
    await e.BUCKET.put(packageKey("twice"), JSON.stringify([r, { ...r, sha256: "0".repeat(64) }]));
    await expect(listRecords(e)).rejects.toThrow(/duplicate record/);
  });

  it.each([
    ["an unparsable package object", "{nope"],
    ["a package object that is not a list", JSON.stringify({ package: "bad" })],
    ["a record missing fields", JSON.stringify([{ package: "bad" }])],
  ])("fails closed on %s", async (_name, raw) => {
    await e.BUCKET.put(packageKey("bad"), raw);
    await expect(listRecords(e)).rejects.toThrow();
  });

  it.each([
    ["an unknown architecture", { architecture: "i386" }],
    ["an unknown suite", { suites: ["focal"] }],
  ])("fails closed on %s", async (_name, over) => {
    const r = { ...(await record("bad", "1.0", enc.encode("b"))), ...over };
    await e.BUCKET.put(packageKey("bad"), JSON.stringify([r]));
    await expect(listRecords(e)).rejects.toThrow(/malformed record/);
  });
});
