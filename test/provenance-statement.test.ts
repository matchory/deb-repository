import { describe, expect, it, vi } from "vitest";
import { ProvenanceError, verifyProvenance } from "../src/provenance";
import { ARM, ARM_SHA, bundles, REPO } from "./helpers";

// Statements with another type cannot be signed for a test, so the signature check is stubbed out here to reach the
// statement checks; provenance.test.ts covers the real verifier.
vi.mock("@sigstore/verify", async (original) => {
  const real = await original<typeof import("@sigstore/verify")>();
  return { ...real, Verifier: class { verify() { return {}; } } };
});

const expectOk = { repository: REPO, workflow: ".github/workflows/release.yml", ref: "refs/tags/v0.1.1" };

function withStatement(edit: (s: Record<string, unknown>) => void) {
  const b = structuredClone(bundles[ARM]) as { dsseEnvelope: { payload: string } };
  const statement = JSON.parse(atob(b.dsseEnvelope.payload));
  edit(statement);
  b.dsseEnvelope.payload = btoa(JSON.stringify(statement));
  return b;
}

describe("verifyProvenance statement checks", () => {
  it("accepts the unmodified statement", async () => {
    await expect(verifyProvenance(withStatement(() => {}), ARM_SHA, expectOk)).resolves.toBeUndefined();
  });

  it("requires SLSA provenance v1", async () => {
    const b = withStatement((s) => (s.predicateType = "https://slsa.dev/provenance/v0.2"));
    await expect(verifyProvenance(b, ARM_SHA, expectOk)).rejects.toThrow(ProvenanceError);
    await expect(verifyProvenance(b, ARM_SHA, expectOk)).rejects.toThrow(/SLSA/);
  });

  it("requires an in-toto statement", async () => {
    const b = withStatement((s) => (s._type = "https://example.invalid/other"));
    await expect(verifyProvenance(b, ARM_SHA, expectOk)).rejects.toThrow(/in-toto/);
  });
});
