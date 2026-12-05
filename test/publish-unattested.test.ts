import { beforeEach, describe, expect, it, vi } from "vitest";
import { AMD, ARM, REBOOT, makeDeb, bucketKeys, bundles, call, clearBucket, deb, mint, producerClaims, stubFetch } from "./helpers";

// Real attestations cannot be made for a test: the fixtures are attested for v0.1.1 and for pam-entra-sudo only, so
// with the real verifier these requests fail provenance first. Accepting any attestation reaches the later checks.
vi.mock("../src/provenance", () => ({
  ProvenanceError: class extends Error {},
  verifyProvenance: async () => {},
}));

beforeEach(clearBucket);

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

  it("refuses a .deb whose control names a package outside the grant: 403, nothing written", async () => {
    const name = "pam-entra-sudo_0.1.1_amd64.deb";
    const stub = stubFetch("v0.1.1", { [name]: deb(REBOOT) });
    const res = await call(
      "/v1/publish",
      { tag: "v0.1.1", assets: [{ name, bundle: bundles[ARM] }] },
      { token: await mint(producerClaims()), fetch: stub.fetch },
    );
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toMatch(/reboot-orchestrator-dpkg is not granted/);
    expect(await bucketKeys()).toEqual([]);
  });

  it("does not grant inherited object properties as packages: 403", async () => {
    const name = "constructor_0.1.1_amd64.deb";
    const body = await makeDeb("Package: constructor\nVersion: 0.1.1~ubuntu24.04\nArchitecture: amd64\n");
    const stub = stubFetch("v0.1.1", { [name]: body });
    const res = await call(
      "/v1/publish",
      { tag: "v0.1.1", assets: [{ name, bundle: bundles[ARM] }] },
      { token: await mint(producerClaims()), fetch: stub.fetch },
    );
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toMatch(/constructor is not granted/);
  });
});
