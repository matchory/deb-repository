import { jwtVerify, type JWTVerifyGetKey } from "jose";

export const ISSUER = "https://token.actions.githubusercontent.com";
export const JWKS_URL = `${ISSUER}/.well-known/jwks`;
export const AUDIENCE = "deb.matchory.net";

export type GithubClaims = {
  repository: string;
  repository_id: string;
  job_workflow_ref: string;
  ref: string;
  event_name: string;
  environment?: string;
};

const REQUIRED = ["repository", "repository_id", "job_workflow_ref", "ref", "event_name"] as const;

export async function verifyGithubToken(
  token: string,
  jwks: JWTVerifyGetKey,
  now: Date = new Date(),
): Promise<GithubClaims> {
  const { payload } = await jwtVerify(token, jwks, {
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
