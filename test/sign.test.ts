import * as openpgp from "openpgp";
import { describe, expect, inject, it } from "vitest";
import { signRelease } from "../src/sign";

const release = "Origin: Matchory\nSuite: noble\n";

async function verifies(message: openpgp.Message<string> | openpgp.CleartextMessage, signature?: openpgp.Signature) {
  const res = await openpgp.verify({
    message: message as never,
    signature,
    verificationKeys: await openpgp.readKey({ armoredKey: inject("testKeyPublic") }),
  });
  return res.signatures[0].verified.then(
    () => true,
    () => false,
  );
}

// openpgp.js sets `signature` at runtime but its typings omit it.
const signatureOf = (clear: openpgp.CleartextMessage) => (clear as unknown as { signature: openpgp.Signature }).signature;

describe("signRelease", () => {
  it("clearsigns with SHA-512, verifiable with the public key only", async () => {
    const inRelease = await signRelease(release, inject("testKeySecretSubkey"));
    expect(inRelease).toContain("-----BEGIN PGP SIGNED MESSAGE-----\nHash: SHA512\n");
    const clear = await openpgp.readCleartextMessage({ cleartextMessage: inRelease });
    expect(clear.getText()).toBe(release);
    expect(await verifies(clear)).toBe(true);
  });

  it("its signature also verifies Release as a detached signature (Release.gpg)", async () => {
    const clear = await openpgp.readCleartextMessage({ cleartextMessage: await signRelease(release, inject("testKeySecretSubkey")) });
    expect(await verifies(await openpgp.createMessage({ text: clear.getText() }), signatureOf(clear))).toBe(true);
  });

  it("fails verification for a tampered Release", async () => {
    const inRelease = await signRelease(release, inject("testKeySecretSubkey"));
    const clear = await openpgp.readCleartextMessage({ cleartextMessage: inRelease });
    expect(await verifies(await openpgp.createMessage({ text: release + "Valid-Until: x\n" }), signatureOf(clear))).toBe(false);
    const tampered = await openpgp.readCleartextMessage({ cleartextMessage: inRelease.replace("noble", "resolute") });
    expect(await verifies(tampered)).toBe(false);
  });
});
