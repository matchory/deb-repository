import { describe, expect, it } from "vitest";
import { ProvenanceError, verifyProvenance } from "../src/provenance";
import { AMD, AMD_SHA, ARM, ARM_SHA, bundles, REPO } from "./helpers";

const expectOk = { repository: REPO, workflow: ".github/workflows/release.yml", ref: "refs/tags/v0.1.1" };

describe("verifyProvenance", () => {
  it("accepts the release bundle for each fixture digest", async () => {
    await expect(verifyProvenance(bundles[ARM], ARM_SHA, expectOk)).resolves.toBeUndefined();
    await expect(verifyProvenance(bundles[AMD], AMD_SHA, expectOk)).resolves.toBeUndefined();
  });

  it("rejects a digest that is not among the statement's subjects", async () => {
    const other = "0".repeat(64);
    await expect(verifyProvenance(bundles[ARM], other, expectOk)).rejects.toBeInstanceOf(ProvenanceError);
  });

  it("rejects another workflow in the certificate SAN", async () => {
    const p = verifyProvenance(bundles[ARM], ARM_SHA, { ...expectOk, workflow: ".github/workflows/other.yml" });
    await expect(p).rejects.toBeInstanceOf(ProvenanceError);
  });

  it("rejects another ref in the certificate SAN", async () => {
    const p = verifyProvenance(bundles[ARM], ARM_SHA, { ...expectOk, ref: "refs/tags/v0.1.2" });
    await expect(p).rejects.toBeInstanceOf(ProvenanceError);
  });

  it("rejects another repository in the certificate SAN", async () => {
    const p = verifyProvenance(bundles[ARM], ARM_SHA, { ...expectOk, repository: "matchory/other" });
    await expect(p).rejects.toBeInstanceOf(ProvenanceError);
  });

  it("does not treat the expected identity as a pattern", async () => {
    // "." would match any character if the SAN were compared as an unescaped regular expression.
    const p = verifyProvenance(bundles[ARM], ARM_SHA, { ...expectOk, workflow: ".github/workflows/release.ym." });
    await expect(p).rejects.toBeInstanceOf(ProvenanceError);
  });

  it("rejects a bundle whose signed payload was altered", async () => {
    const b = structuredClone(bundles[ARM]) as { dsseEnvelope: { payload: string } };
    const statement = JSON.parse(atob(b.dsseEnvelope.payload));
    statement.subject.push({ name: "x.deb", digest: { sha256: "1".repeat(64) } });
    b.dsseEnvelope.payload = btoa(JSON.stringify(statement));
    await expect(verifyProvenance(b, "1".repeat(64), expectOk)).rejects.toBeInstanceOf(ProvenanceError);
  });

  it("rejects malformed bundles", async () => {
    for (const b of [null, "x", {}, { mediaType: "nope" }]) {
      await expect(verifyProvenance(b, ARM_SHA, expectOk)).rejects.toBeInstanceOf(ProvenanceError);
    }
  });
});
