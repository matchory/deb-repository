import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { verifyGithubToken } from "../src/oidc";

const ISSUER = "https://token.actions.githubusercontent.com";
const claims = {
  repository: "matchory/pam-entra-sudo",
  repository_id: "1454270496",
  job_workflow_ref: "matchory/pam-entra-sudo/.github/workflows/release.yml@refs/tags/v0.1.2",
  ref: "refs/tags/v0.1.2",
  event_name: "push",
};

let privateKey: CryptoKey;
let jwks: ReturnType<typeof createLocalJWKSet>;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey;
  jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), alg: "RS256" }] });
});

const sign = (opts: { iss?: string; aud?: string; exp?: string | number; key?: CryptoKey } = {}) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(opts.iss ?? ISSUER)
    .setAudience(opts.aud ?? "deb.matchory.net")
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? "5m")
    .sign(opts.key ?? privateKey);

describe("verifyGithubToken", () => {
  it("returns the claims of a valid token", async () => {
    expect(await verifyGithubToken(await sign(), jwks)).toMatchObject(claims);
  });

  it("rejects a wrong audience", async () => {
    await expect(verifyGithubToken(await sign({ aud: "other" }), jwks)).rejects.toThrow();
  });

  it("rejects a wrong issuer", async () => {
    await expect(verifyGithubToken(await sign({ iss: "https://evil.example" }), jwks)).rejects.toThrow();
  });

  it("rejects an expired token", async () => {
    const past = Math.floor(Date.now() / 1000) - 3600;
    await expect(verifyGithubToken(await sign({ exp: past }), jwks)).rejects.toThrow();
  });

  it("rejects a token signed by another key", async () => {
    const other = await generateKeyPair("RS256");
    await expect(verifyGithubToken(await sign({ key: other.privateKey }), jwks)).rejects.toThrow();
  });

  it("rejects a token missing a required claim", async () => {
    const token = await new SignJWT({ repository: "matchory/pam-entra-sudo" })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(ISSUER)
      .setAudience("deb.matchory.net")
      .setExpirationTime("5m")
      .sign(privateKey);
    await expect(verifyGithubToken(token, jwks)).rejects.toThrow();
  });
});
