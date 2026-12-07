import { describe, expect, it } from "vitest";
import { ProvenanceError, SIGNER, verifyProvenance } from "../src/provenance";
import { AMD, AMD_SHA, ARM, ARM_SHA, FIXTURE_SIGNER, RELEASE_IDENTITY, REPO, bundles } from "./helpers";

const verify = (bundle: unknown, sha256: string, expect = RELEASE_IDENTITY, signer = FIXTURE_SIGNER) =>
  verifyProvenance(bundle, sha256, expect, signer);

describe("verifyProvenance", () => {
  it("accepts the release bundle for each fixture digest", async () => {
    await expect(verify(bundles[ARM], ARM_SHA)).resolves.toBeUndefined();
    await expect(verify(bundles[AMD], AMD_SHA)).resolves.toBeUndefined();
  });

  it("refuses by default an attestation the producer's workflow signed itself", async () => {
    const p = verifyProvenance(bundles[ARM], ARM_SHA, RELEASE_IDENTITY);
    await expect(p).rejects.toBeInstanceOf(ProvenanceError);
    await expect(p).rejects.toThrow(/certificate identity error.*attest/);
  });

  it("lists signer commits as full lowercase SHAs, the form the certificate holds", () => {
    for (const d of SIGNER.digests) expect(d).toMatch(/^[0-9a-f]{40}$/);
  });

  it("rejects the signing workflow at a commit that is not listed", async () => {
    const p = verify(bundles[ARM], ARM_SHA, RELEASE_IDENTITY, { ...FIXTURE_SIGNER, digests: ["0".repeat(40)] });
    await expect(p).rejects.toThrow(/at a commit the publisher does not accept/);
  });

  it("rejects another signing workflow", async () => {
    const p = verify(bundles[ARM], ARM_SHA, RELEASE_IDENTITY, { ...FIXTURE_SIGNER, workflow: `${REPO}/.github/workflows/other.yml` });
    await expect(p).rejects.toBeInstanceOf(ProvenanceError);
  });

  it("rejects a digest that is not among the statement's subjects", async () => {
    const other = "0".repeat(64);
    await expect(verify(bundles[ARM], other)).rejects.toBeInstanceOf(ProvenanceError);
  });

  it("rejects another workflow in the Build Config URI", async () => {
    const p = verify(bundles[ARM], ARM_SHA, { ...RELEASE_IDENTITY, workflow: ".github/workflows/other.yml" });
    await expect(p).rejects.toBeInstanceOf(ProvenanceError);
  });

  it("rejects another ref in the Build Config URI", async () => {
    const p = verify(bundles[ARM], ARM_SHA, { ...RELEASE_IDENTITY, ref: "refs/tags/v0.1.2" });
    await expect(p).rejects.toBeInstanceOf(ProvenanceError);
  });

  it("rejects another repository in the Build Config URI", async () => {
    const p = verify(bundles[ARM], ARM_SHA, { ...RELEASE_IDENTITY, repository: "matchory/other" });
    await expect(p).rejects.toBeInstanceOf(ProvenanceError);
  });

  it("does not treat the signing workflow as a pattern", async () => {
    // "." would match any character if the SAN were compared as an unescaped regular expression.
    const p = verify(bundles[ARM], ARM_SHA, RELEASE_IDENTITY, { ...FIXTURE_SIGNER, workflow: `${REPO}/.github/workflows/release.ym.` });
    await expect(p).rejects.toBeInstanceOf(ProvenanceError);
  });

  it("rejects a bundle whose signed payload was altered", async () => {
    const b = structuredClone(bundles[ARM]) as { dsseEnvelope: { payload: string } };
    const statement = JSON.parse(atob(b.dsseEnvelope.payload));
    statement.subject.push({ name: "x.deb", digest: { sha256: "1".repeat(64) } });
    b.dsseEnvelope.payload = btoa(JSON.stringify(statement));
    await expect(verify(b, "1".repeat(64))).rejects.toBeInstanceOf(ProvenanceError);
  });

  it("rejects malformed bundles", async () => {
    for (const b of [null, "x", {}, { mediaType: "nope" }]) {
      await expect(verify(b, ARM_SHA)).rejects.toBeInstanceOf(ProvenanceError);
    }
  });
});
