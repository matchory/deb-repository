import type { Grant } from "./allowlist";
import type { Suite } from "./deb";
import type { Env } from "./env";
import { HttpError, isObject, type Deps, type LogFields } from "./http";
import { rebuild } from "./indexes";
import { NotFoundError, recordKey, setYanked, type PackageRecord } from "./store";

const ALL_SUITES: Suite[] = ["jammy", "noble", "resolute"];
const KEY_PART = /^[^/]+$/;

function requireAdmin(grant: Grant): void {
  if (grant.kind !== "admin") throw new HttpError(403, "admin only");
}

export async function yank(env: Env, deps: Deps, grant: Grant, raw: unknown, log: LogFields): Promise<Response> {
  requireAdmin(grant);
  log.action = "yank";
  if (!isObject(raw) || typeof raw.yanked !== "boolean") throw new HttpError(400, "body must be {package, version, architecture, yanked}");
  const parts = [raw.package, raw.version, raw.architecture];
  if (!parts.every((p): p is string => typeof p === "string" && KEY_PART.test(p))) {
    throw new HttpError(400, "package, version and architecture must be non-empty strings without /");
  }
  const [pkg, version, arch] = parts;
  Object.assign(log, { package: pkg, version, architecture: arch, yanked: raw.yanked });
  try {
    await setYanked(env, pkg, version, arch, raw.yanked);
  } catch (e) {
    if (e instanceof NotFoundError) throw new HttpError(404, e.message);
    throw e;
  }
  const record = (await (await env.BUCKET.get(recordKey(pkg, version, arch)))!.json()) as PackageRecord;
  await rebuild(env, record.suites, deps.now);
  return Response.json({ ok: true });
}

export async function rebuildAll(env: Env, deps: Deps, grant: Grant, raw: unknown, log: LogFields): Promise<Response> {
  requireAdmin(grant);
  log.action = "rebuild";
  if (!isObject(raw)) throw new HttpError(400, "body must be {}");
  await rebuild(env, ALL_SUITES, deps.now);
  return Response.json({ ok: true });
}
