import { errors, jwtVerify, type JWTVerifyGetKey } from "jose";

export const ISSUER = "https://token.actions.githubusercontent.com";
export const JWKS_URL = `${ISSUER}/.well-known/jwks`;
export const AUDIENCE = "deb.matchory.net";

export type GithubClaims = {
  repository: string;
  repository_id: string;
  repository_owner_id: string;
  repository_visibility: string;
  ref_protected: string;
  job_workflow_ref: string;
  ref: string;
  event_name: string;
  environment?: string;
};

// GitHub's key set could not be fetched or read: not the token's fault, so the caller may retry.
export class KeySetUnavailableError extends Error {
  constructor(cause: unknown) {
    super("GitHub's token signing keys are unavailable", { cause });
    this.name = "KeySetUnavailableError";
  }
}

const REQUIRED = [
  "repository",
  "repository_id",
  "repository_owner_id",
  "repository_visibility",
  "ref_protected",
  "job_workflow_ref",
  "ref",
  "event_name",
] as const;

export async function verifyGithubToken(
  token: string,
  jwks: JWTVerifyGetKey,
  now: Date = new Date(),
): Promise<GithubClaims> {
  const keys: JWTVerifyGetKey = async (header, input) => {
    try {
      return await jwks(header, input);
    } catch (e) {
      // A key the set does not hold, or cannot pick, is the token's fault; a failed fetch or bad response is not.
      if (
        e instanceof errors.JWKSNoMatchingKey ||
        e instanceof errors.JWKSMultipleMatchingKeys ||
        e instanceof errors.JOSENotSupported
      ) {
        throw e;
      }
      throw new KeySetUnavailableError(e);
    }
  };
  const { payload } = await jwtVerify(token, keys, {
    issuer: ISSUER,
    audience: AUDIENCE,
    currentDate: now,
    algorithms: ["RS256"],
    requiredClaims: ["exp", "iat"],
    // Runner and Worker clocks may drift by a few seconds.
    clockTolerance: 30,
  });
  for (const name of REQUIRED) {
    if (typeof payload[name] !== "string") throw new Error(`token claim ${name} missing`);
  }
  if (payload.environment !== undefined && typeof payload.environment !== "string") {
    throw new Error("token claim environment malformed");
  }
  return payload as unknown as GithubClaims;
}
