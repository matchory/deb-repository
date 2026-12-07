import { beforeEach, describe, expect, it } from "vitest";
import type { Grant } from "../src/authorize";
import { claimPackage } from "../src/owners";
import { clearBucket, deps, stubFetch, testEnv, wrapBucket } from "./helpers";

beforeEach(clearBucket);

const grant = (repositoryId: string): Extract<Grant, { kind: "producer" }> => ({
  kind: "producer",
  repository: `matchory/repo-${repositoryId}`,
  repositoryId,
  workflow: ".github/workflows/release.yml",
  tag: "v1.0.0",
});

describe("claimPackage", () => {
  it("of two first claims racing for a name, exactly one wins", async () => {
    const e = testEnv();
    // Both read "no owner" before either writes.
    let reads = 0;
    let release: () => void = () => {};
    const bothRead = new Promise<void>((r) => (release = r));
    const get = async (key: string, options?: R2GetOptions) => {
      const obj = await e.BUCKET.get(key, options);
      if (key.startsWith("state/owners/") && ++reads === 2) release();
      if (key.startsWith("state/owners/") && reads <= 2) await bothRead;
      return obj;
    };
    const env = { ...e, BUCKET: wrapBucket({ get }) };
    const d = deps(stubFetch("v1.0.0", {}).fetch);
    const results = await Promise.allSettled([claimPackage(env, d, "tool", grant("1")), claimPackage(env, d, "tool", grant("2"))]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toMatchObject([{ reason: { status: 403 } }]);
  });
});
