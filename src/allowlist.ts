import type { GithubClaims } from "./oidc";

export type PackageKind = "per-release" | "any-release";

export type Grant =
  | { kind: "producer"; repository: string; workflow: string; tag: string; packages: Record<string, PackageKind> }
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
  return {
    repository_id: v.repository_id as string,
    repository: v.repository as string,
    workflow: v.workflow as string,
  };
}

// Debian policy: at least two characters, as readControl enforces.
const PACKAGE_NAME = /^[a-z0-9][a-z0-9+.-]+$/;

function unique(entries: Entry[], where: string): void {
  const seen = new Set<string>();
  for (const e of entries) {
    const key = `${e.repository_id}\0${e.workflow}`;
    if (seen.has(key)) throw new Error(`${where}: duplicate entry for ${e.repository} ${e.workflow}`);
    seen.add(key);
  }
}

export function parseAllowlist(raw: unknown): Allowlist {
  if (!isObject(raw) || !Array.isArray(raw.producers) || !Array.isArray(raw.admins)) {
    throw new Error("allowlist: producers and admins must be arrays");
  }
  const owners = new Map<string, string>();
  const producers = raw.producers.map((p, i) => {
    const where = `producers[${i}]`;
    const base = entry(p, where);
    const rawPackages = (p as Record<string, unknown>).packages;
    if (!isObject(rawPackages)) throw new Error(`${where}: packages missing`);
    const packages: Record<string, PackageKind> = {};
    for (const [name, kind] of Object.entries(rawPackages)) {
      if (!PACKAGE_NAME.test(name)) throw new Error(`${where}: invalid package name ${JSON.stringify(name)}`);
      if (kind !== "per-release" && kind !== "any-release") {
        throw new Error(`${where}: package ${name} has unknown kind`);
      }
      const owner = owners.get(name);
      if (owner !== undefined) throw new Error(`${where}: package ${name} already owned by ${owner}`);
      owners.set(name, base.repository);
      packages[name] = kind;
    }
    return { ...base, packages };
  });
  const admins = raw.admins.map((a, i) => {
    const where = `admins[${i}]`;
    const base = entry(a, where);
    const environment = (a as Record<string, unknown>).environment;
    if (typeof environment !== "string" || environment === "") {
      throw new Error(`${where}: environment missing`);
    }
    return { ...base, environment };
  });
  unique(producers, "producers");
  unique(admins, "admins");
  return { producers, admins };
}

const VERSION_TAG = /^refs\/tags\/(v\d+\.\d+\.\d+)$/;
const ADMIN_REF = "refs/heads/main";

export function authorize(claims: GithubClaims, list: Allowlist): Grant | null {
  const matches = (e: Entry) => e.repository_id === claims.repository_id && e.repository === claims.repository;
  const workflowRef = (e: Entry, ref: string) => `${e.repository}/${e.workflow}@${ref}`;

  const tag = VERSION_TAG.exec(claims.ref)?.[1];
  if (tag && claims.event_name === "push") {
    const p = list.producers.find((e) => matches(e) && claims.job_workflow_ref === workflowRef(e, claims.ref));
    if (p) return { kind: "producer", repository: p.repository, workflow: p.workflow, tag, packages: { ...p.packages } };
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
