import { bundleFromJSON } from "@sigstore/bundle";
import { TrustedRoot } from "@sigstore/protobuf-specs";
import { Verifier, toSignedEntity, toTrustMaterial } from "@sigstore/verify";
import { ISSUER } from "./oidc";
import trustedRoot from "./trusted_root.json";

export class ProvenanceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProvenanceError";
  }
}

const IN_TOTO_PAYLOAD = "application/vnd.in-toto+json";
const STATEMENT_TYPE = "https://in-toto.io/Statement/v1";
const SLSA_PROVENANCE = "https://slsa.dev/provenance/v1";

const verifier = new Verifier(toTrustMaterial(TrustedRoot.fromJSON(trustedRoot)));

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

// The trusted signer: this repository's reusable attest workflow, at the commits listed here. Build steps of a producer's
// workflow never hold the signing identity, so they cannot forge provenance (SLSA Build L3). A commit is listed only
// once it is on main: a v* tag can name any commit. Add a release's commit when it is published; remove one once no
// producer calls it.
export type Signer = { workflow: string; digests: readonly string[] };
export const SIGNER: Signer = {
  workflow: "matchory/deb-repository/.github/workflows/attest.yml",
  digests: [
    "873752a3ed715dfb1774dcc8c3e34d295996d79a", // v2.0.0
  ],
};

// Fulcio's v2 extensions hold a DER UTF8String; the verifier compares those bytes exactly.
const BUILD_SIGNER_DIGEST = [1, 3, 6, 1, 4, 1, 57264, 1, 10];
const RUNNER_ENVIRONMENT = [1, 3, 6, 1, 4, 1, 57264, 1, 11];
const SOURCE_REPOSITORY_URI = [1, 3, 6, 1, 4, 1, 57264, 1, 12];
const BUILD_CONFIG_URI = [1, 3, 6, 1, 4, 1, 57264, 1, 18];

function derUtf8(s: string): Buffer {
  const bytes = Buffer.from(s, "utf8");
  const n = bytes.length;
  const length = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
  return Buffer.concat([Buffer.from([0x0c, ...length]), bytes]);
}

export async function verifyProvenance(
  bundle: unknown,
  sha256: string,
  expect: { repository: string; workflow: string; ref: string },
  signer: Signer = SIGNER,
): Promise<void> {
  const buildConfig = `https://github.com/${expect.repository}/${expect.workflow}@${expect.ref}`;
  let payload: Buffer;
  try {
    const parsed = bundleFromJSON(bundle);
    if (parsed.content.$case !== "dsseEnvelope") throw new Error("bundle is not a DSSE attestation");
    const envelope = parsed.content.dsseEnvelope;
    if (envelope.payloadType !== IN_TOTO_PAYLOAD) throw new Error(`unexpected payload type ${envelope.payloadType}`);
    // Checks signature, Fulcio chain, transparency log entry and the certificate identity. The SAN names the signing
    // workflow at the ref the producer called it by, and is matched as a regular expression, hence anchored and
    // escaped; the commit behind that ref is checked below. Issuer and OIDs match exactly: the producer's workflow at
    // the tag started the run, on a GitHub-hosted runner.
    const { identity } = verifier.verify(toSignedEntity(parsed), {
      subjectAlternativeName: new RegExp(`^${escapeRegExp(`https://github.com/${signer.workflow}@`)}.+$`),
      extensions: { issuer: ISSUER },
      oids: [
        { oid: { id: BUILD_CONFIG_URI }, value: derUtf8(buildConfig) },
        { oid: { id: SOURCE_REPOSITORY_URI }, value: derUtf8(`https://github.com/${expect.repository}`) },
        { oid: { id: RUNNER_ENVIRONMENT }, value: derUtf8("github-hosted") },
      ],
    });
    const digest = identity?.oids?.find((o) => o.oid?.id.join(".") === BUILD_SIGNER_DIGEST.join("."))?.value;
    if (!digest || !signer.digests.some((d) => derUtf8(d).equals(digest))) {
      throw new Error(`signed by ${signer.workflow} at a commit the publisher does not accept`);
    }
    payload = envelope.payload;
  } catch (e) {
    throw new ProvenanceError(`attestation does not verify: ${(e as Error).message}`);
  }

  // Verifier does not bind a DSSE bundle to artifact bytes: the statement's subjects must name the digest.
  let statement: { _type?: unknown; predicateType?: unknown; subject?: unknown };
  try {
    statement = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(payload));
  } catch {
    throw new ProvenanceError("attestation payload is not JSON");
  }
  if (statement._type !== STATEMENT_TYPE) throw new ProvenanceError("attestation is not an in-toto statement");
  if (statement.predicateType !== SLSA_PROVENANCE) throw new ProvenanceError("attestation is not SLSA provenance");
  const subjects = Array.isArray(statement.subject) ? statement.subject : [];
  const covered = subjects.some((s) => (s as { digest?: { sha256?: unknown } })?.digest?.sha256 === sha256);
  if (!covered) throw new ProvenanceError(`attestation does not cover digest ${sha256}`);
}
