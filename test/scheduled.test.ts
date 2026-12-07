import { beforeEach, describe, expect, it } from "vitest";
import { SUITES } from "../src/deb";
import worker from "../src/worker";
import { clearBucket, testEnv, text, wrapBucket } from "./helpers";

beforeEach(clearBucket);

describe("scheduled", () => {
  it("re-signs every suite with a Valid-Until one day after its Date", async () => {
    await worker.scheduled({} as ScheduledController, testEnv());
    for (const s of SUITES) {
      const release = await text(`dists/${s}/Release`);
      const date = Date.parse(/^Date: (.+)$/m.exec(release)![1]);
      const validUntil = Date.parse(/^Valid-Until: (.+)$/m.exec(release)![1]);
      expect(validUntil - date).toBe(24 * 60 * 60 * 1000);
      expect(Math.abs(date - Date.now())).toBeLessThan(60_000);
    }
  });

  it("prunes before it re-signs, and a failed prune does not stop the re-signing", async () => {
    const e = testEnv();
    let failed = false;
    // The first read of an InRelease is the prune's; failing it must leave the rebuild that follows untouched.
    const get = (key: string, options?: R2GetOptions) => {
      if (!failed && key.endsWith("/InRelease")) {
        failed = true;
        throw new Error("R2 unavailable");
      }
      return e.BUCKET.get(key, options);
    };
    await worker.scheduled({} as ScheduledController, { ...e, BUCKET: wrapBucket({ get }) });
    expect(failed).toBe(true);
    for (const s of SUITES) expect(await text(`dists/${s}/Release`)).toContain(`Codename: ${s}\n`);
  });
});
