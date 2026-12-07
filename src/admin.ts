import type { Grant } from "./allowlist";
import { PACKAGE_NAME, SUITES, VERSION, isArch } from "./deb";
import type { Env } from "./env";
import { HttpError, isObject, type Deps, type LogFields } from "./http";
import { rebuild } from "./indexes";
import { NotFoundError, setYanked, type PackageRecord } from "./store";

function requireAdmin(grant: Grant): void {
  if (grant.kind !== "admin") throw new HttpError(403, "admin only");
}

export async function yank(env: Env, deps: Deps, grant: Grant, raw: unknown, log: LogFields): Promise<Response> {
  requireAdmin(grant);
  log.action = "yank";
  if (!isObject(raw) || typeof raw.yanked !== "boolean") throw new HttpError(400, "body must be {package, version, architecture, yanked}");
  const { package: pkg, version, architecture, yanked } = raw;
  if (typeof pkg !== "string" || !PACKAGE_NAME.test(pkg)) throw new HttpError(400, "invalid package name");
  if (typeof version !== "string" || !VERSION.test(version)) throw new HttpError(400, "invalid version");
  if (!isArch(architecture)) throw new HttpError(400, "architecture must be amd64 or arm64");
  Object.assign(log, { package: pkg, version, architecture, yanked });
  let record: PackageRecord;
  try {
    record = await setYanked(env, pkg, version, architecture, yanked);
  } catch (e) {
    if (e instanceof NotFoundError) throw new HttpError(404, e.message);
    throw e;
  }
  await rebuild(env, record.suites, deps.now);
  return Response.json({ ok: true });
}

export async function rebuildAll(env: Env, deps: Deps, grant: Grant, raw: unknown, log: LogFields): Promise<Response> {
  requireAdmin(grant);
  log.action = "rebuild";
  if (!isObject(raw)) throw new HttpError(400, "body must be {}");
  await rebuild(env, SUITES, deps.now);
  return Response.json({ ok: true });
}
