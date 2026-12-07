import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, inject, it } from "vitest";
import type { Env } from "../../src/env";
import { rebuild } from "../../src/indexes";

// Just enough of R2 for rebuild with no records: list, head, get, conditional put.
function memoryBucket() {
  const objects = new Map<string, { bytes: Uint8Array; etag: string }>();
  let n = 0;
  const object = (key: string) => {
    const o = objects.get(key);
    if (!o) return null;
    return {
      etag: o.etag,
      text: async () => new TextDecoder().decode(o.bytes),
      arrayBuffer: async () => o.bytes.slice().buffer,
    };
  };
  const bucket = {
    list: async () => ({ objects: [], truncated: false }),
    head: async (key: string) => object(key),
    get: async (key: string) => object(key),
    put: async (key: string, value: string | Uint8Array, opts?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) => {
      const current = objects.get(key);
      if (opts?.onlyIf?.etagDoesNotMatch === "*" && current) return null;
      if (opts?.onlyIf?.etagMatches !== undefined && current?.etag !== opts.onlyIf.etagMatches) return null;
      const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
      objects.set(key, { bytes, etag: String(++n) });
      return {};
    },
  };
  return { bucket: bucket as unknown as R2Bucket, objects };
}

const dir = mkdtempSync(join(tmpdir(), "gpgv-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function gpgv(...files: string[]): string {
  const keyring = join(dir, "keyring.gpg");
  writeFileSync(keyring, execFileSync("gpg", ["--dearmor"], { input: inject("testKeyPublic") }));
  return execFileSync("gpgv", ["--keyring", keyring, ...files.map((f) => join(dir, f))], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

describe("signatures as apt checks them", () => {
  it("InRelease and the derived Release.gpg over Release both verify with gpgv", async () => {
    const { bucket, objects } = memoryBucket();
    const env: Env = { BUCKET: bucket, SIGNING_KEY: inject("testKeySecretSubkey") };
    await rebuild(env, ["noble"]);
    for (const name of ["InRelease", "Release", "Release.gpg"]) {
      writeFileSync(join(dir, name), objects.get(`dists/noble/${name}`)!.bytes);
    }
    expect(() => gpgv("InRelease")).not.toThrow();
    expect(() => gpgv("Release.gpg", "Release")).not.toThrow();
  });

  it("gpgv refuses a Release altered after signing", async () => {
    const { bucket, objects } = memoryBucket();
    await rebuild({ BUCKET: bucket, SIGNING_KEY: inject("testKeySecretSubkey") }, ["noble"]);
    writeFileSync(join(dir, "Release.gpg"), objects.get("dists/noble/Release.gpg")!.bytes);
    const release = new TextDecoder().decode(objects.get("dists/noble/Release")!.bytes);
    writeFileSync(join(dir, "Release"), release.replace("Suite: noble", "Suite: resolute"));
    expect(() => gpgv("Release.gpg", "Release")).toThrow();
  });
});
