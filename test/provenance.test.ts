import { describe, expect, it } from "vitest";
import { ProvenanceError, SIGNER, SignerUnavailableError, verifyProvenance } from "../src/provenance";
import { AMD, AMD_SHA, ARM, ARM_SHA, FIXTURE_SIGNER, FIXTURE_SIGNER_URL, RELEASE_IDENTITY, REPO, bundles, signerFetch } from "./helpers";

const verify = (bundle: unknown, sha256: string, expect = RELEASE_IDENTITY, signer = FIXTURE_SIGNER, fetch = signerFetch()) =>
  verifyProvenance(bundle, sha256, expect, { fetch }, signer);

describe("verifyProvenance", () => {
  it("accepts the release bundle for each fixture digest", async () => {
    await expect(verify(bundles[ARM], ARM_SHA)).resolves.toBeUndefined();
    await expect(verify(bundles[AMD], AMD_SHA)).resolves.toBeUndefined();
  });

  it("refuses by default an attestation the producer's workflow signed itself", async () => {
    const p = verifyProvenance(bundles[ARM], ARM_SHA, RELEASE_IDENTITY, { fetch: signerFetch() });
    await expect(p).rejects.toBeInstanceOf(ProvenanceError);
    await expect(p).rejects.toThrow(/certificate identity error.*attest/);
  });

  it("lists signer versions as lowercase SHA-256 hex, the form it computes", () => {
    for (const c of SIGNER.contents) expect(c).toMatch(/^[0-9a-f]{64}$/);
  });

  it("reads the signing workflow's file at the certificate's commit, once per fetch function", async () => {
    const urls: string[] = [];
    const inner = signerFetch();
    const fetch = (async (input: RequestInfo | URL) => (urls.push(String(input)), inner(input))) as typeof globalThis.fetch;
    await verify(bundles[ARM], ARM_SHA, RELEASE_IDENTITY, FIXTURE_SIGNER, fetch);
    await verify(bundles[AMD], AMD_SHA, RELEASE_IDENTITY, FIXTURE_SIGNER, fetch);
    expect(urls).toEqual([FIXTURE_SIGNER_URL]);
  });

  it("refuses a signing workflow whose contents are not listed", async () => {
    const p = verify(bundles[ARM], ARM_SHA, RELEASE_IDENTITY, { ...FIXTURE_SIGNER, contents: ["0".repeat(64)] });
    await expect(p).rejects.toBeInstanceOf(ProvenanceError);
    await expect(p).rejects.toThrow(/at 11ba65631350d22712cc4fc75019c0cbb0bbbc36, a version the publisher does not accept/);
  });

  it("refuses a signing workflow file that does not exist at the commit, or is too large", async () => {
    const p = verify(bundles[ARM], ARM_SHA, RELEASE_IDENTITY, FIXTURE_SIGNER, signerFetch(404));
    await expect(p).rejects.toBeInstanceOf(ProvenanceError);
    await expect(p).rejects.toThrow(/does not exist at 11ba6563/);
    const huge = (async () => new Response(new Uint8Array(64 * 1024 + 1))) as typeof globalThis.fetch;
    const q = verify(bundles[ARM], ARM_SHA, RELEASE_IDENTITY, FIXTURE_SIGNER, huge);
    await expect(q).rejects.toBeInstanceOf(ProvenanceError);
    await expect(q).rejects.toThrow(/exceeds 65536 bytes/);
  });

  it("runs every local check before reading the signing workflow", async () => {
    const p = verify(bundles[ARM], "0".repeat(64), RELEASE_IDENTITY, FIXTURE_SIGNER, signerFetch(503));
    await expect(p).rejects.toThrow(/does not cover digest/);
  });

  it("reports an unreadable signing workflow as retryable, not as bad provenance", async () => {
    for (const status of [429, 500, 503]) {
      const p = verify(bundles[ARM], ARM_SHA, RELEASE_IDENTITY, FIXTURE_SIGNER, signerFetch(status));
      await expect(p, String(status)).rejects.toBeInstanceOf(SignerUnavailableError);
    }
    const failing = (async () => {
      throw new TypeError("network");
    }) as typeof globalThis.fetch;
    await expect(verify(bundles[ARM], ARM_SHA, RELEASE_IDENTITY, FIXTURE_SIGNER, failing)).rejects.toBeInstanceOf(SignerUnavailableError);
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
