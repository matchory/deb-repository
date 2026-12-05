import { describe, expect, it, vi } from "vitest";
import { ProvenanceError, verifyProvenance } from "../src/provenance";
import { ARM, ARM_SHA, bundles, REPO } from "./helpers";

const policies: unknown[] = vi.hoisted(() => []);

// Statements with another type cannot be signed for a test, so the signature check is stubbed out here to reach the
// statement checks; provenance.test.ts covers the real verifier.
vi.mock("@sigstore/verify", async (original) => {
  const real = await original<typeof import("@sigstore/verify")>();
  return {
    ...real,
    Verifier: class {
      verify(_entity: unknown, policy: unknown) {
        policies.push(policy);
        return {};
      }
    },
  };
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

  it("pins Build Config URI and Source Repository URI as exact DER UTF8String values", async () => {
    policies.length = 0;
    const other = { repository: "acme/tool", workflow: ".github/workflows/release.yml", ref: "refs/tags/v1.0.0" };
    await verifyProvenance(withStatement(() => {}), ARM_SHA, other).catch(() => {});
    const oids = (policies[0] as { oids: { oid: { id: number[] }; value: Uint8Array }[] }).oids;
    const der = (s: string) => [0x0c, s.length, ...new TextEncoder().encode(s)];
    expect(oids.map((o) => ({ oid: o.oid.id.join("."), value: [...o.value] }))).toEqual([
      { oid: "1.3.6.1.4.1.57264.1.18", value: der("https://github.com/acme/tool/.github/workflows/release.yml@refs/tags/v1.0.0") },
      { oid: "1.3.6.1.4.1.57264.1.12", value: der("https://github.com/acme/tool") },
    ]);
  });
});
