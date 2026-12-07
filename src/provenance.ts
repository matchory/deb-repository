import { bundleFromJSON } from "@sigstore/bundle";
import { TrustedRoot } from "@sigstore/protobuf-specs";
import { Verifier, toSignedEntity, toTrustMaterial } from "@sigstore/verify";
import { sha256Hex } from "./bytes";
import { readCapped } from "./http";
import { ISSUER } from "./oidc";
import trustedRoot from "./trusted_root.json";

export class ProvenanceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProvenanceError";
  }
}

// The signing workflow's file could not be read from GitHub: worth a retry.
export class SignerUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignerUnavailableError";
  }
}

const IN_TOTO_PAYLOAD = "application/vnd.in-toto+json";
const STATEMENT_TYPE = "https://in-toto.io/Statement/v1";
const SLSA_PROVENANCE = "https://slsa.dev/provenance/v1";

const verifier = new Verifier(toTrustMaterial(TrustedRoot.fromJSON(trustedRoot)));

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

// The trusted signer: this repository's reusable attest workflow, in the versions whose SHA-256 is listed here. Build
// steps of a producer's workflow never hold the signing identity, so they cannot forge provenance (SLSA Build L3).
//
// Trust goes by the file's contents, at whatever commit the producer called it: attest.yml runs no code from this
// repository and only uses actions pinned by commit SHA, so the same bytes behave the same at any commit, even one
// outside main or in a fork. That stops holding once attest.yml uses a local action (./…) or reads files of this
// repository: then a commit's other files change what it does, and contents are no longer enough.
//
// A test fails until the current attest.yml's hash is listed, so a change to the file lists its own hash and deploys
// with it. Remove a hash only once no release attested with that version still needs to be published.
export type Signer = { workflow: string; contents: readonly string[] };
export const SIGNER: Signer = {
  workflow: "matchory/deb-repository/.github/workflows/attest.yml",
  contents: [
    "63cfbd138a80722e98f5d9d4903077a775c6edc0581bfa1435c91406eff4cc74", // v2.0.0
    "226c742d146c73dc5126ecda9d2569109ed962975607e154c2177805b6a81f6d", // header names trust by contents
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

// The commit a Fulcio certificate's Build Signer Digest names: a DER UTF8String of 40 hex digits.
function signerCommit(value: Buffer | undefined): string {
  const commit = value && value[0] === 0x0c && value[1] === 40 && value.length === 42 ? value.subarray(2).toString("latin1") : "";
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error("certificate names no signer commit");
  return commit;
}

// A workflow file is a few KiB; the producer picks the commit, so the size is capped.
const MAX_SIGNER_BYTES = 64 * 1024;

// SHA-256 of the signing workflow's file at a commit, by raw URL. Cached per fetch function: one per isolate in the
// Worker, one per stub in tests. Only successes are kept; a commit's contents never change.
const signerHashes = new WeakMap<typeof fetch, Map<string, string>>();

async function signerHash(fetcher: typeof fetch, workflow: string, commit: string): Promise<string> {
  const [owner, repo, ...path] = workflow.split("/");
  const url = `https://raw.githubusercontent.com/${owner}/${repo}/${commit}/${path.join("/")}`;
  let cache = signerHashes.get(fetcher);
  if (!cache) signerHashes.set(fetcher, (cache = new Map()));
  const cached = cache.get(url);
  if (cached) return cached;
  const unavailable = () => new SignerUnavailableError(`could not read ${workflow} at ${commit}, retry`);
  let res: Response;
  try {
    res = await fetcher(url);
  } catch {
    throw unavailable();
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {});
    // The commit exists (the certificate names it), so a 404 lasts: no file there, or the commit is gone.
    if (res.status === 404) throw new ProvenanceError(`${workflow} does not exist at ${commit}`);
    throw unavailable();
  }
  const tooLarge = () => new ProvenanceError(`${workflow} at ${commit} exceeds ${MAX_SIGNER_BYTES} bytes`);
  let hash: string;
  try {
    hash = await sha256Hex(await readCapped(res.body, MAX_SIGNER_BYTES, tooLarge));
  } catch (e) {
    if (e instanceof ProvenanceError) throw e;
    throw unavailable();
  }
  cache.set(url, hash);
  return hash;
}

export async function verifyProvenance(
  bundle: unknown,
  sha256: string,
  expect: { repository: string; workflow: string; ref: string },
  deps: { fetch: typeof fetch },
  signer: Signer = SIGNER,
): Promise<void> {
  const buildConfig = `https://github.com/${expect.repository}/${expect.workflow}@${expect.ref}`;
  let payload: Buffer;
  let commit: string;
  try {
    const parsed = bundleFromJSON(bundle);
    if (parsed.content.$case !== "dsseEnvelope") throw new Error("bundle is not a DSSE attestation");
    const envelope = parsed.content.dsseEnvelope;
    if (envelope.payloadType !== IN_TOTO_PAYLOAD) throw new Error(`unexpected payload type ${envelope.payloadType}`);
    // Checks signature, Fulcio chain, transparency log entry and the certificate identity. The SAN names the signing
    // workflow at the ref the producer called it by, and is matched as a regular expression, hence anchored and
    // escaped; the file at the commit behind that ref is checked below. Issuer and OIDs match exactly: the producer's workflow at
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
    commit = signerCommit(identity?.oids?.find((o) => o.oid?.id.join(".") === BUILD_SIGNER_DIGEST.join("."))?.value);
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

  // Last: the only check that needs the network, so a bundle that fails a local check gets its final 422.
  const hash = await signerHash(deps.fetch, signer.workflow, commit);
  if (!signer.contents.includes(hash)) {
    throw new ProvenanceError(`signed by ${signer.workflow} at ${commit}, a version the publisher does not accept (SHA-256 ${hash})`);
  }
}
