import { beforeEach, describe, expect, it, vi } from "vitest";
import { SUITES } from "../src/deb";
import { putPackage } from "../src/store";
import {
  ARM,
  ARM_SHA,
  ARM_VERSION,
  adminClaims,
  bundles,
  call,
  clearBucket,
  deb,
  mint,
  producerClaims,
  record,
  stubFetch,
  testEnv,
  text,
} from "./helpers";

// The fixtures were signed by pam-entra-sudo's release workflow, which the publisher refuses as a signer. Not imported
// from helpers: helpers loads the Worker, which waits for this mock.
vi.mock("../src/provenance", async (original) => {
  const real = await original<typeof import("../src/provenance")>();
  const signer = { workflow: "matchory/pam-entra-sudo/.github/workflows/release.yml", digests: ["11ba65631350d22712cc4fc75019c0cbb0bbbc36"] };
  return { ...real, verifyProvenance: (...a: Parameters<typeof real.verifyProvenance>) => real.verifyProvenance(a[0], a[1], a[2], signer) };
});

async function publishArm(): Promise<Response> {
  const stub = stubFetch("v0.1.1", { [ARM]: deb(ARM) });
  const token = await mint(producerClaims());
  return call("/v1/publish", { tag: "v0.1.1", assets: [{ name: ARM, bundle: bundles[ARM] }] }, { token, fetch: stub.fetch });
}

async function nobleArm64(): Promise<string> {
  const hex = / ([0-9a-f]{64}) \d+ main\/binary-arm64\/Packages$/m.exec(await text("dists/noble/InRelease"))![1];
  return text(`dists/noble/main/binary-arm64/by-hash/SHA256/${hex}`);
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
    await putPackage(testEnv(), await record("pam-entra-sudo", ARM_VERSION, other, { architecture: "arm64" }), other);
    expect((await yank(true)).status).toBe(200);
    expect((await publishArm()).status).toBe(409);
  });

  it("404 for an unknown record", async () => {
    expect((await yank(true, { version: "9.9.9" })).status).toBe(404);
  });

  it("400 for a bad body", async () => {
    const token = await mint(adminClaims());
    const good = { package: "pam-entra-sudo", version: ARM_VERSION, architecture: "arm64", yanked: true };
    const bad = [
      null,
      {},
      { ...good, yanked: "yes" },
      { ...good, version: "a/b" },
      { ...good, package: "" },
      { ...good, package: "Upper" },
      { ...good, architecture: "i386" },
    ];
    for (const body of bad) {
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
    for (const suite of SUITES) {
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
