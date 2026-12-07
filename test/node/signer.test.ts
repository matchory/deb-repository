import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SIGNER } from "../../src/provenance";

// A change to attest.yml must list its own hash, so the Worker trusts the new version from the deploy that merges it.
describe("SIGNER", () => {
  it("lists the SHA-256 of the current .github/workflows/attest.yml", () => {
    const hash = createHash("sha256").update(readFileSync(".github/workflows/attest.yml")).digest("hex");
    expect(SIGNER.contents).toContain(hash);
  });
});
