import { SignJWT, createLocalJWKSet, errors, exportJWK, generateKeyPair } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { KeySetUnavailableError, verifyGithubToken } from "../src/oidc";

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

const signRaw = (payload: Record<string, unknown>) =>
  new SignJWT(payload)
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(ISSUER)
    .setAudience("deb.matchory.net")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);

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

  it.each(Object.keys(claims))("rejects a token missing %s", async (name) => {
    const { [name as keyof typeof claims]: _omitted, ...rest } = claims;
    await expect(verifyGithubToken(await signRaw(rest), jwks)).rejects.toThrow(`token claim ${name} missing`);
  });

  it("rejects a numeric repository_id", async () => {
    const token = await signRaw({ ...claims, repository_id: 1454270496 });
    await expect(verifyGithubToken(token, jwks)).rejects.toThrow("repository_id");
  });

  it("rejects a non-string environment", async () => {
    const token = await signRaw({ ...claims, environment: 5 });
    await expect(verifyGithubToken(token, jwks)).rejects.toThrow("environment");
  });

  it("rejects a token without iat", async () => {
    const token = await new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(ISSUER)
      .setAudience("deb.matchory.net")
      .setExpirationTime("5m")
      .sign(privateKey);
    await expect(verifyGithubToken(token, jwks)).rejects.toThrow("iat");
  });

  it("rejects a token without exp", async () => {
    const token = await new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(ISSUER)
      .setAudience("deb.matchory.net")
      .setIssuedAt()
      .sign(privateKey);
    await expect(verifyGithubToken(token, jwks)).rejects.toThrow("exp");
  });

  // Fixed verification times keep the 30s tolerance boundary deterministic.
  const exp = Math.floor(Date.now() / 1000) + 300;
  const at = (secondsAfterExp: number) => new Date((exp + secondsAfterExp) * 1000);

  it("accepts a token that expired 29s ago", async () => {
    expect(await verifyGithubToken(await sign({ exp }), jwks, at(29))).toMatchObject(claims);
  });

  it("rejects a token that expired 31s ago", async () => {
    await expect(verifyGithubToken(await sign({ exp }), jwks, at(31))).rejects.toMatchObject({
      code: "ERR_JWT_EXPIRED",
    });
  });

  it("rejects an HS256-signed token", async () => {
    const secret = new TextEncoder().encode("0123456789abcdef0123456789abcdef");
    const token = await new SignJWT(claims)
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(ISSUER)
      .setAudience("deb.matchory.net")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(secret);
    // The key lookup succeeds, so only the algorithm pin can reject it.
    await expect(verifyGithubToken(token, async () => secret)).rejects.toMatchObject({
      code: "ERR_JOSE_ALG_NOT_ALLOWED",
    });
  });

  it("rejects an alg:none token", async () => {
    const b64 = (o: object) => btoa(JSON.stringify(o)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
    const now = Math.floor(Date.now() / 1000);
    const token = `${b64({ alg: "none" })}.${b64({ ...claims, iss: ISSUER, aud: "deb.matchory.net", iat: now, exp: now + 300 })}.`;
    await expect(verifyGithubToken(token, async () => privateKey)).rejects.toMatchObject({
      code: "ERR_JOSE_ALG_NOT_ALLOWED",
    });
  });

  it("reports a key set that cannot be fetched as unavailable, not as a bad token", async () => {
    const down = async () => {
      throw new TypeError("network connection lost");
    };
    await expect(verifyGithubToken(await sign(), down)).rejects.toBeInstanceOf(KeySetUnavailableError);
    const timeout = async () => {
      throw new errors.JWKSTimeout();
    };
    await expect(verifyGithubToken(await sign(), timeout)).rejects.toBeInstanceOf(KeySetUnavailableError);
  });

  it("treats a key the set does not hold as a bad token", async () => {
    const empty = async () => {
      throw new errors.JWKSNoMatchingKey();
    };
    await expect(verifyGithubToken(await sign(), empty)).rejects.toBeInstanceOf(errors.JWKSNoMatchingKey);
  });
});
