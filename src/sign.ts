import * as openpgp from "openpgp";

// SHA-512 explicitly: openpgp's default preference must not decide what apt has to trust.
const config = { preferredHashAlgorithm: openpgp.enums.hash.sha512 };

export async function signRelease(
  release: string,
  armoredSubkey: string,
): Promise<{ inRelease: string; releaseGpg: string }> {
  const signingKeys = await openpgp.readPrivateKey({ armoredKey: armoredSubkey });
  const inRelease = await openpgp.sign({
    message: await openpgp.createCleartextMessage({ text: release }),
    signingKeys,
    config,
  });
  const releaseGpg = await openpgp.sign({
    message: await openpgp.createMessage({ text: release }),
    signingKeys,
    detached: true,
    format: "armored",
    config,
  });
  return { inRelease, releaseGpg };
}
