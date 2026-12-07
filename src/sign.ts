import * as openpgp from "openpgp";

// SHA-512 explicitly: openpgp's default preference must not decide what apt has to trust.
const config = { preferredHashAlgorithm: openpgp.enums.hash.sha512 };

// The clearsigned InRelease. Its signature is a text-mode signature over Release, so syncPlainFiles cuts Release.gpg
// out of it instead of signing twice.
export async function signRelease(release: string, armoredSubkey: string): Promise<string> {
  return openpgp.sign({
    message: await openpgp.createCleartextMessage({ text: release }),
    signingKeys: await openpgp.readPrivateKey({ armoredKey: armoredSubkey }),
    config,
  });
}
