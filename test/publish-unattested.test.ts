import { beforeEach, describe, expect, it, vi } from "vitest";
import { putPackage } from "../src/store";
import { AMD, ARM, REBOOT, REPO, bucketKeys, bundles, call, clearBucket, deb, mint, producerClaims, record, stubFetch, testEnv, text } from "./helpers";

// Real attestations cannot be made for a test: the fixtures are attested for v0.1.1 and for pam-entra-sudo only, so
// with the real verifier these requests fail provenance first. Accepting any attestation reaches the later checks.
vi.mock("../src/provenance", () => ({
  ProvenanceError: class extends Error {},
  verifyProvenance: async () => {},
}));

beforeEach(clearBucket);

const REBOOT_PKG = "reboot-orchestrator-dpkg";
// The fixture package, published from a repository named after it.
const REBOOT_REPO = "matchory/reboot-orchestrator-dpkg";
const owner = `state/owners/${REBOOT_PKG}.json`;

async function publishReboot(opts: Parameters<typeof stubFetch>[2] = {}, claims = producerClaims("v0.1.1", REBOOT_REPO, "1111")) {
  const stub = stubFetch("v0.1.1", { [REBOOT]: deb(REBOOT) }, { repository: claims.repository, ...opts });
  const res = await call(
    "/v1/publish",
    { tag: "v0.1.1", assets: [{ name: REBOOT, bundle: bundles[ARM] }] },
    { token: await mint(claims), fetch: stub.fetch },
  );
  return { res, lookups: stub.lookups, error: res.status === 200 ? undefined : ((await res.json()) as { error: string }).error };
}

describe("POST /v1/publish checks after provenance", () => {
  it("refuses a tag whose version differs from the .deb's: 422, nothing written", async () => {
    const stub = stubFetch("v0.1.2", { [ARM]: deb(ARM), [AMD]: deb(AMD) });
    const res = await call(
      "/v1/publish",
      { tag: "v0.1.2", assets: [{ name: ARM, bundle: bundles[ARM] }, { name: AMD, bundle: bundles[AMD] }] },
      { token: await mint(producerClaims("v0.1.2")), fetch: stub.fetch },
    );
    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: string }).error).toMatch(/version 0\.1\.1~ubuntu24\.04 does not match tag v0\.1\.2/);
    expect(await bucketKeys()).toEqual([]);
  });
});

describe("package names", () => {
  it("gives a new name to the repository that publishes it first, after checking Ubuntu has no such package", async () => {
    const { res, lookups } = await publishReboot();
    expect(res.status).toBe(200);
    expect(lookups).toEqual([REBOOT_PKG]);
    expect(JSON.parse(await text(owner))).toMatchObject({ repository_id: "1111", repository: REBOOT_REPO });
  });

  it("refuses a package not named after the repository: 403, nothing written", async () => {
    const { res, error, lookups } = await publishReboot({}, producerClaims("v0.1.1", REPO, "1454270496"));
    expect(res.status).toBe(403);
    expect(error).toMatch(/reboot-orchestrator-dpkg is not named after matchory\/pam-entra-sudo/);
    expect(lookups).toEqual([]);
    expect(await bucketKeys()).toEqual([]);
  });

  it("puts a version without ~ubuntuNN.NN in every suite", async () => {
    expect((await publishReboot()).res.status).toBe(200);
    for (const s of ["noble", "resolute"]) expect(await text(`dists/${s}/main/binary-amd64/Packages`)).toContain(REBOOT_PKG);
  });

  it("lets the owner publish again without asking Ubuntu", async () => {
    await publishReboot();
    const again = await publishReboot();
    expect(again.res.status).toBe(200);
    expect(again.lookups).toEqual([]);
  });

  it("refuses a name another repository owns, even a new repository under the same name: 403, nothing written", async () => {
    await publishReboot({}, producerClaims("v0.1.1", REBOOT_REPO, "999"));
    const before = await bucketKeys();
    const { res, error } = await publishReboot();
    expect(res.status).toBe(403);
    expect(error).toMatch(/reboot-orchestrator-dpkg belongs to /);
    expect(await bucketKeys()).toEqual(before);
  });

  it("refuses a name Ubuntu's archive has: 403, nothing written", async () => {
    const { res, error } = await publishReboot({ ubuntu: [REBOOT_PKG] });
    expect(res.status).toBe(403);
    expect(error).toMatch(/is an Ubuntu package name/);
    expect(await bucketKeys()).toEqual([]);
  });

  it("answers 502 when Launchpad cannot answer three times, nothing written", async () => {
    const { res, lookups } = await publishReboot({ launchpadStatus: 503 });
    expect(res.status).toBe(502);
    expect(lookups).toEqual([REBOOT_PKG, REBOOT_PKG, REBOOT_PKG]);
    expect(await bucketKeys()).toEqual([]);
  });

  it("retries a lookup Launchpad failed, and names the publisher in it", async () => {
    const stub = stubFetch("v0.1.1", { [REBOOT]: deb(REBOOT) }, { repository: REBOOT_REPO, launchpadStatus: 503, launchpadFailures: 2 });
    const res = await call(
      "/v1/publish",
      { tag: "v0.1.1", assets: [{ name: REBOOT, bundle: bundles[ARM] }] },
      { token: await mint(producerClaims("v0.1.1", REBOOT_REPO, "1111")), fetch: stub.fetch },
    );
    expect(res.status).toBe(200);
    expect(stub.lookups).toHaveLength(3);
    expect(stub.lookupHeaders[0].get("user-agent")).toMatch(/^deb-publisher /);
  });

  it("takes the owner of a package published before owners were recorded from its records", async () => {
    const body = new TextEncoder().encode("older build");
    await putPackage(testEnv(), await record(REBOOT_PKG, "0.1.0", body, { publishedBy: "matchory/someone-else@v0.1.0" }), body);
    expect((await publishReboot()).res.status).toBe(403);
    await clearBucket();
    await putPackage(testEnv(), await record(REBOOT_PKG, "0.1.0", body, { publishedBy: `${REBOOT_REPO}@v0.1.0` }), body);
    const { res, lookups } = await publishReboot();
    expect(res.status).toBe(200);
    expect(lookups).toEqual([]);
    expect(JSON.parse(await text(owner))).toMatchObject({ repository: REBOOT_REPO });
  });
});
