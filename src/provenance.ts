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

// Fulcio's v2 extensions hold a DER UTF8String; the verifier compares those bytes exactly.
const BUILD_CONFIG_URI = [1, 3, 6, 1, 4, 1, 57264, 1, 18];
const SOURCE_REPOSITORY_URI = [1, 3, 6, 1, 4, 1, 57264, 1, 12];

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
): Promise<void> {
  const san = `https://github.com/${expect.repository}/${expect.workflow}@${expect.ref}`;
  let payload: Buffer;
  try {
    const parsed = bundleFromJSON(bundle);
    if (parsed.content.$case !== "dsseEnvelope") throw new Error("bundle is not a DSSE attestation");
    const envelope = parsed.content.dsseEnvelope;
    if (envelope.payloadType !== IN_TOTO_PAYLOAD) throw new Error(`unexpected payload type ${envelope.payloadType}`);
    // Checks signature, Fulcio chain, transparency log entry and the certificate identity. The policy's SAN is
    // matched as a regular expression, hence anchored and escaped; issuer and OIDs match exactly.
    verifier.verify(toSignedEntity(parsed), {
      subjectAlternativeName: new RegExp(`^${escapeRegExp(san)}$`),
      extensions: { issuer: ISSUER },
      oids: [
        { oid: { id: BUILD_CONFIG_URI }, value: derUtf8(san) },
        { oid: { id: SOURCE_REPOSITORY_URI }, value: derUtf8(`https://github.com/${expect.repository}`) },
      ],
    });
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
