import { createRemoteJWKSet } from "jose";
import allowlistJson from "../allowlist.json";
import { rebuildAll, yank } from "./admin";
import { SUITES } from "./deb";
import { authorize, parseAllowlist, type Grant } from "./allowlist";
import type { Env } from "./env";
import { HttpError, readJson, type Deps, type LogFields } from "./http";
import { pruneByHash, rebuild } from "./indexes";
import { JWKS_URL, KeySetUnavailableError, verifyGithubToken } from "./oidc";
import { publish } from "./publish";

const MAX_BODY_BYTES = 4 * 1024 * 1024;

const allowlist = parseAllowlist(allowlistJson);

type Handler = (env: Env, deps: Deps, grant: Grant, body: unknown, log: LogFields) => Promise<Response>;
const routes: Record<string, Handler> = {
  "/v1/publish": publish,
  "/v1/yank": yank,
  "/v1/rebuild": rebuildAll,
};

const error = (status: number, message: string) => Response.json({ error: message }, { status });

export async function handle(request: Request, env: Env, deps: Deps): Promise<Response> {
  const path = new URL(request.url).pathname;
  const route = Object.hasOwn(routes, path) ? routes[path] : undefined;
  if (!route) return error(404, "not found");
  if (request.method !== "POST") return error(405, "method not allowed");

  const log: LogFields = { path };
  let response: Response;
  try {
    const token = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
    if (!token) throw new HttpError(401, "bearer token required");
    const claims = await verifyGithubToken(token, deps.jwks, deps.now()).catch((e) => {
      if (e instanceof KeySetUnavailableError) throw new HttpError(502, "token keys unavailable, retry");
      throw new HttpError(401, "invalid token");
    });
    log.repository = claims.repository;
    log.job_workflow_ref = claims.job_workflow_ref;
    if (claims.environment !== undefined) log.environment = claims.environment;
    const grant = authorize(claims, allowlist);
    if (!grant) throw new HttpError(403, "not allowed");
    response = await route(env, deps, grant, await readJson(request, MAX_BODY_BYTES), log);
  } catch (e) {
    if (e instanceof HttpError) {
      log.error = e.message;
      response = error(e.status, e.message);
    } else {
      console.error(e);
      log.error = "internal error";
      response = error(500, "internal error");
    }
  }
  console.log(JSON.stringify({ ...log, status: response.status }));
  return response;
}

const production: Deps = {
  fetch: (input, init) => fetch(input, init),
  jwks: createRemoteJWKSet(new URL(JWKS_URL)),
  now: () => new Date(),
};

export default {
  fetch: (request: Request, env: Env) => handle(request, env, production),
  // Drops index files no valid Release names, then re-signs every suite so its Valid-Until keeps moving. Pruning first:
  // a concurrent publish can bring back an old file the prune is deleting, and the rebuild re-puts every file the new
  // InRelease names. A failed run is retried by the next one; a failed prune never stops the re-signing.
  scheduled: async (_controller: ScheduledController, env: Env) => {
    try {
      await pruneByHash(env, SUITES, production.now);
    } catch (e) {
      console.error(JSON.stringify({ pruneFailed: String(e) }));
    }
    await rebuild(env, SUITES, production.now);
  },
} satisfies ExportedHandler<Env>;
