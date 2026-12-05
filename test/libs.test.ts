import * as openpgp from "openpgp";
import { bundleFromJSON } from "@sigstore/bundle";
import { TrustedRoot } from "@sigstore/protobuf-specs";
import { Verifier, toSignedEntity, toTrustMaterial } from "@sigstore/verify";
import { decompress } from "fzstd";
import { describe, expect, inject, it } from "vitest";
import trustedRoot from "../src/trusted_root.json";

const fixtures = import.meta.glob("./fixtures/*.json", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const binaries = import.meta.glob("./fixtures/*.deb", {
  import: "default",
  eager: true,
}) as Record<string, Uint8Array>;

const deb = (name: string) => binaries[`./fixtures/${name}`];

// Minimal ar reader: member name -> bytes.
function arMembers(buf: Uint8Array): Map<string, Uint8Array> {
  const text = new TextDecoder("latin1");
  const out = new Map<string, Uint8Array>();
  let off = 8;
  while (off + 60 <= buf.length) {
    const name = text.decode(buf.subarray(off, off + 16)).trim().replace(/\/$/, "");
    const size = parseInt(text.decode(buf.subarray(off + 48, off + 58)).trim(), 10);
    out.set(name, buf.subarray(off + 60, off + 60 + size));
    off += 60 + size + (size % 2);
  }
  return out;
}

const ustarNames = (tar: Uint8Array) => {
  const names: string[] = [];
  for (let off = 0; off + 512 <= tar.length; ) {
    const name = new TextDecoder().decode(tar.subarray(off, off + 100)).replace(/\0.*$/, "");
    if (!name) break;
    names.push(name);
    const size = parseInt(new TextDecoder().decode(tar.subarray(off + 124, off + 136)).replace(/\0.*$/, "").trim() || "0", 8);
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
};

describe("openpgp in workerd", () => {
  it("reads a subkey-only export and clearsigns with it", async () => {
    const key = await openpgp.readPrivateKey({
      armoredKey: inject("testKeySecretSubkey"),
    });
    const message = await openpgp.createCleartextMessage({ text: "Origin: test\n" });
    const signed = await openpgp.sign({ message, signingKeys: key });
    expect(signed).toContain("BEGIN PGP SIGNED MESSAGE");

    const pub = await openpgp.readKey({ armoredKey: inject("testKeyPublic") });
    const result = await openpgp.verify({
      message: await openpgp.readCleartextMessage({ cleartextMessage: signed }),
      verificationKeys: pub,
    });
    await expect(result.signatures[0].verified).resolves.toBe(true);
  });
});

describe("@sigstore/verify in workerd", () => {
  it("verifies the pam-entra-sudo 0.1.1 24.04 arm64 attestation", async () => {
    const name = "pam-entra-sudo_0.1.1.ubuntu24.04_arm64.deb";
    const bytes = deb(name);
    const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    expect(digest).toBe("8166cd1010f18f71436ffb36462e677365086eb17cb36c3b33bf5e68003b64a4");

    const bundle = bundleFromJSON(JSON.parse(fixtures[`./fixtures/${name}.sigstore.json`]));
    const verifier = new Verifier(toTrustMaterial(TrustedRoot.fromJSON(trustedRoot)));
    const signer = verifier.verify(toSignedEntity(bundle, Buffer.from(bytes)));
    expect(signer.identity?.subjectAlternativeName).toContain("matchory/pam-entra-sudo");
  });

  // Verifier.verify() checks the signature, certificate and log entry of a DSSE bundle but not
  // that the artifact is a subject of the statement: the caller must compare digests itself.
  it("a DSSE bundle vouches for the right digest only, not for altered bytes", async () => {
    const name = "pam-entra-sudo_0.1.1.ubuntu24.04_arm64.deb";
    const bundle = JSON.parse(fixtures[`./fixtures/${name}.sigstore.json`]);
    const statement = JSON.parse(atob(bundle.dsseEnvelope.payload));
    const subjects: string[] = statement.subject.map((s: any) => s.digest.sha256).filter(Boolean);

    const sha256 = async (bytes: Uint8Array) =>
      [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    const altered = deb(name).slice();
    altered[altered.length - 1] ^= 0xff;

    expect(subjects).toContain(await sha256(deb(name)));
    expect(subjects).not.toContain(await sha256(altered));
  });
});

describe("fzstd in workerd", () => {
  it("reads the zstd control member (24.04)", () => {
    const members = arMembers(deb("pam-entra-sudo_0.1.1.ubuntu24.04_arm64.deb"));
    const tar = decompress(members.get("control.tar.zst")!);
    expect(ustarNames(tar)).toContain("./control");
  });
});
