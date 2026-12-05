import { beforeEach, describe, expect, it, vi } from "vitest";
import { poolKey, putPackage } from "../src/store";
import {
  ARM,
  ARM_SHA,
  adminClaims,
  bundles,
  call,
  clearBucket,
  deb,
  mint,
  producerClaims,
  sha256,
  stubFetch,
  testEnv,
} from "./helpers";

const ARM_VERSION = "0.1.1~ubuntu24.04";

async function publishArm(): Promise<Response> {
  const stub = stubFetch("v0.1.1", { [ARM]: deb(ARM) });
  const token = await mint(producerClaims());
  return call("/v1/publish", { tag: "v0.1.1", assets: [{ name: ARM, bundle: bundles[ARM] }] }, { token, fetch: stub.fetch });
}

async function nobleArm64(): Promise<string> {
  const bucket = testEnv().BUCKET;
  const inRelease = await (await bucket.get("dists/noble/InRelease"))!.text();
  const hex = / ([0-9a-f]{64}) \d+ main\/binary-arm64\/Packages$/m.exec(inRelease)![1];
  return (await bucket.get(`dists/noble/main/binary-arm64/by-hash/SHA256/${hex}`))!.text();
}

const yank = async (yanked: boolean, over: object = {}) =>
  call(
    "/v1/yank",
    { package: "pam-entra-sudo", version: ARM_VERSION, architecture: "arm64", yanked, ...over },
    { token: await mint(adminClaims()) },
  );

beforeEach(clearBucket);

describe("POST /v1/yank", () => {
  it("hides a version from Packages and shows it again when unyanked", async () => {
    expect((await publishArm()).status).toBe(200);
    expect(await nobleArm64()).toContain(ARM_SHA);

    expect((await yank(true)).status).toBe(200);
    expect(await nobleArm64()).not.toContain(ARM_SHA);

    // Re-running the release does not resurrect it.
    expect((await publishArm()).status).toBe(200);
    expect(await nobleArm64()).not.toContain(ARM_SHA);

    expect((await yank(false)).status).toBe(200);
    expect(await nobleArm64()).toContain(ARM_SHA);
  });

  it("a yanked version refuses other bytes: 409", async () => {
    const other = new TextEncoder().encode("other bytes");
    const sha = await sha256(other);
    await putPackage(
      testEnv(),
      {
        package: "pam-entra-sudo",
        version: ARM_VERSION,
        architecture: "arm64",
        sha256: sha,
        size: other.length,
        filename: poolKey("pam-entra-sudo", ARM_VERSION, "arm64", sha),
        suites: ["noble"],
        control: [],
        yanked: false,
        publishedAt: "2026-12-01T00:00:00Z",
        publishedBy: "seed",
      },
      other,
    );
    expect((await yank(true)).status).toBe(200);
    expect((await publishArm()).status).toBe(409);
  });

  it("404 for an unknown record", async () => {
    expect((await yank(true, { version: "9.9.9" })).status).toBe(404);
  });

  it("400 for a bad body", async () => {
    const token = await mint(adminClaims());
    const good = { package: "pam-entra-sudo", version: ARM_VERSION, architecture: "arm64", yanked: true };
    for (const body of [null, {}, { ...good, yanked: "yes" }, { ...good, version: "a/b" }, { ...good, package: "" }]) {
      expect((await call("/v1/yank", body, { token })).status, JSON.stringify(body)).toBe(400);
    }
  });

  it("403 for a producer token", async () => {
    expect((await publishArm()).status).toBe(200);
    const token = await mint(producerClaims());
    const res = await call(
      "/v1/yank",
      { package: "pam-entra-sudo", version: ARM_VERSION, architecture: "arm64", yanked: true },
      { token },
    );
    expect(res.status).toBe(403);
    expect(await nobleArm64()).toContain(ARM_SHA);
  });
});

describe("POST /v1/rebuild", () => {
  it("rebuilds all three suites", async () => {
    const res = await call("/v1/rebuild", {}, { token: await mint(adminClaims()) });
    expect(res.status).toBe(200);
    for (const suite of ["jammy", "noble", "resolute"]) {
      expect(await testEnv().BUCKET.head(`dists/${suite}/InRelease`)).not.toBeNull();
    }
  });

  it("403 for a producer token", async () => {
    const res = await call("/v1/rebuild", {}, { token: await mint(producerClaims()) });
    expect(res.status).toBe(403);
  });
});

describe("admin token on /v1/publish", () => {
  it("403", async () => {
    const res = await call("/v1/publish", { tag: "v0.1.1", assets: [{ name: ARM, bundle: bundles[ARM] }] }, {
      token: await mint(adminClaims()),
    });
    expect(res.status).toBe(403);
  });
});

describe("admin logging", () => {
  it("logs the caller's workflow ref and environment", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await call("/v1/rebuild", {}, { token: await mint(adminClaims()) });
      expect(JSON.parse(String(log.mock.calls[0][0]))).toMatchObject({
        repository: "matchory/deb-repository",
        job_workflow_ref: "matchory/deb-repository/.github/workflows/admin.yml@refs/heads/main",
        environment: "admin",
        action: "rebuild",
        status: 200,
      });
    } finally {
      log.mockRestore();
    }
  });
});
