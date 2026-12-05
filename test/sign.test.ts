import { describe, expect, it, inject } from "vitest";
import * as openpgp from "openpgp";
import { signRelease } from "../src/sign";

const release = "Origin: Matchory\nSuite: noble\n";

async function verifies(message: openpgp.Message<string> | openpgp.CleartextMessage, signature?: string) {
  const publicKey = await openpgp.readKey({ armoredKey: inject("testKeyPublic") });
  const res = await openpgp.verify({
    message: message as never,
    signature: signature ? await openpgp.readSignature({ armoredSignature: signature }) : undefined,
    verificationKeys: publicKey,
  });
  try {
    await res.signatures[0].verified;
    return true;
  } catch {
    return false;
  }
}

describe("signRelease", () => {
  it("makes a clearsigned InRelease and a detached Release.gpg that verify with the public key only", async () => {
    const { inRelease, releaseGpg } = await signRelease(release, inject("testKeySecretSubkey"));
    expect(inRelease).toContain("-----BEGIN PGP SIGNED MESSAGE-----");
    expect(inRelease).toContain("Hash: SHA512");
    expect(releaseGpg).toContain("-----BEGIN PGP SIGNATURE-----");

    const clear = await openpgp.readCleartextMessage({ cleartextMessage: inRelease });
    expect(clear.getText()).toBe(release);
    expect(await verifies(clear)).toBe(true);
    expect(await verifies(await openpgp.createMessage({ text: release }), releaseGpg)).toBe(true);
  });

  it("the clearsign signature also verifies Release as a detached text signature", async () => {
    const { inRelease } = await signRelease(release, inject("testKeySecretSubkey"));
    const clear = await openpgp.readCleartextMessage({ cleartextMessage: inRelease });
    expect(await verifies(await openpgp.createMessage({ text: clear.getText() }), (clear as unknown as { signature: openpgp.Signature }).signature.armor())).toBe(true);
  });

  it("fails verification for a tampered Release", async () => {
    const { inRelease, releaseGpg } = await signRelease(release, inject("testKeySecretSubkey"));
    expect(await verifies(await openpgp.createMessage({ text: release + "Valid-Until: x\n" }), releaseGpg)).toBe(false);
    const tampered = inRelease.replace("noble", "jammy");
    expect(await verifies(await openpgp.readCleartextMessage({ cleartextMessage: tampered }))).toBe(false);
  });
});
