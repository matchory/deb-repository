import type { GithubClaims } from "./oidc";

export type PackageKind = "per-release" | "any-release";

export type Grant =
  | { kind: "producer"; repository: string; tag: string; packages: Record<string, PackageKind> }
  | { kind: "admin" };

type Entry = { repository_id: string; repository: string; workflow: string };
export type Allowlist = {
  producers: (Entry & { packages: Record<string, PackageKind> })[];
  admins: (Entry & { environment: string })[];
};

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function entry(v: unknown, where: string): Entry {
  if (!isObject(v)) throw new Error(`${where}: not an object`);
  for (const key of ["repository_id", "repository", "workflow"]) {
    if (typeof v[key] !== "string" || v[key] === "") throw new Error(`${where}: ${key} missing`);
  }
  return v as Entry;
}

export function parseAllowlist(raw: unknown): Allowlist {
  if (!isObject(raw) || !Array.isArray(raw.producers) || !Array.isArray(raw.admins)) {
    throw new Error("allowlist: producers and admins must be arrays");
  }
  raw.producers.forEach((p, i) => {
    const where = `producers[${i}]`;
    entry(p, where);
    const packages = (p as Record<string, unknown>).packages;
    if (!isObject(packages)) throw new Error(`${where}: packages missing`);
    for (const [name, kind] of Object.entries(packages)) {
      if (kind !== "per-release" && kind !== "any-release") {
        throw new Error(`${where}: package ${name} has unknown kind`);
      }
    }
  });
  raw.admins.forEach((a, i) => {
    const where = `admins[${i}]`;
    entry(a, where);
    const environment = (a as Record<string, unknown>).environment;
    if (typeof environment !== "string" || environment === "") {
      throw new Error(`${where}: environment missing`);
    }
  });
  return raw as Allowlist;
}

const VERSION_TAG = /^refs\/tags\/(v\d+\.\d+\.\d+)$/;
const ADMIN_REF = "refs/heads/main";

export function authorize(claims: GithubClaims, list: Allowlist): Grant | null {
  const matches = (e: Entry) => e.repository_id === claims.repository_id && e.repository === claims.repository;
  const workflowRef = (e: Entry, ref: string) => `${e.repository}/${e.workflow}@${ref}`;

  const tag = VERSION_TAG.exec(claims.ref)?.[1];
  if (tag && claims.event_name === "push") {
    const p = list.producers.find((e) => matches(e) && claims.job_workflow_ref === workflowRef(e, claims.ref));
    if (p) return { kind: "producer", repository: p.repository, tag, packages: { ...p.packages } };
  }

  if (claims.event_name === "workflow_dispatch" && claims.environment !== undefined) {
    const a = list.admins.find(
      (e) =>
        matches(e) &&
        e.environment === claims.environment &&
        claims.ref === ADMIN_REF &&
        claims.job_workflow_ref === workflowRef(e, ADMIN_REF),
    );
    if (a) return { kind: "admin" };
  }
  return null;
}
