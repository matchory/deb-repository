import type { Grant } from "./authorize";
import type { Env } from "./env";
import { HttpError, isObject, type Deps } from "./http";
import { publishersOf } from "./store";

type Producer = Extract<Grant, { kind: "producer" }>;
type Owner = { repository_id: string; repository: string; claimedAt: string };

// A package name belongs to the repository that first published it, by id, so a rename keeps it. Create-only, so
// two first publishes of the same name cannot both claim it.
const ownerKey = (pkg: string) => `state/owners/${pkg}.json`;

// Launchpad's exact match over every binary Ubuntu has published: a name there could shadow an Ubuntu package.
const launchpad = (pkg: string) =>
  `https://api.launchpad.net/1.0/ubuntu/+archive/primary?ws.op=getPublishedBinaries&exact_match=true&ws.size=1&binary_name=${encodeURIComponent(pkg)}`;

async function readOwner(env: Env, pkg: string): Promise<Owner | null> {
  const obj = await env.BUCKET.get(ownerKey(pkg));
  if (!obj) return null;
  const raw: unknown = await obj.json();
  if (!isObject(raw) || typeof raw.repository_id !== "string" || typeof raw.repository !== "string") {
    throw new Error(`malformed owner record for ${pkg}`);
  }
  return raw as Owner;
}

// Launchpad answers in well under a second, but now and then not at all: each attempt gets a time limit, and a failed
// one is tried again after a pause. Named, since many Workers share Cloudflare's addresses.
const LOOKUP_ATTEMPTS = 3;
const LOOKUP_TIMEOUT_MS = 10_000;
const LOOKUP_PAUSE_MS = 500;
const USER_AGENT = "deb-publisher (https://deb.matchory.net)";

// The entries Launchpad lists for `pkg`, or null when it gave no usable answer.
async function lookUp(deps: Deps, pkg: string): Promise<unknown[] | null> {
  try {
    const res = await deps.fetch(launchpad(pkg), {
      headers: { accept: "application/json", "user-agent": USER_AGENT },
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const body: unknown = await res.json();
    return isObject(body) && Array.isArray(body.entries) ? body.entries : null;
  } catch {
    return null;
  }
}

async function inUbuntu(deps: Deps, pkg: string): Promise<boolean> {
  for (let attempt = 1; attempt <= LOOKUP_ATTEMPTS; attempt++) {
    const entries = await lookUp(deps, pkg);
    if (entries) return entries.length > 0;
    if (attempt < LOOKUP_ATTEMPTS) await new Promise((r) => setTimeout(r, LOOKUP_PAUSE_MS * attempt));
  }
  throw new HttpError(502, `could not check ${pkg} against Ubuntu's archive, retry`);
}

// A repository publishes packages named after it: the name itself (matchory/crawl-signer publishes crawl-signer) or
// the name and a "-" (reboot-orchestrator also publishes reboot-orchestrator-docker). Accepted risk: a repository
// named "crawl" could claim crawl-signer before crawl-signer's first publish; after that, the owner record holds it.
export function namedAfter(pkg: string, repository: string): boolean {
  const name = repository.slice(repository.indexOf("/") + 1).toLowerCase();
  return pkg === name || pkg.startsWith(`${name}-`);
}

// Lets `grant`'s repository publish `pkg`, claiming the name if no repository holds it yet; otherwise 403.
export async function claimPackage(env: Env, deps: Deps, pkg: string, grant: Producer): Promise<void> {
  if (!namedAfter(pkg, grant.repository)) {
    throw new HttpError(403, `package ${pkg} is not named after ${grant.repository}`);
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const owner = await readOwner(env, pkg);
    if (owner) {
      if (owner.repository_id !== grant.repositoryId) throw new HttpError(403, `package ${pkg} belongs to ${owner.repository}`);
      return;
    }
    // Published before owners were recorded: its records name the repository.
    const publishers = await publishersOf(env, pkg);
    if (publishers.some((r) => r !== grant.repository)) {
      throw new HttpError(403, `package ${pkg} was published by ${publishers.join(", ")}`);
    }
    if (publishers.length === 0 && (await inUbuntu(deps, pkg))) {
      throw new HttpError(403, `package ${pkg} is an Ubuntu package name`);
    }
    const claim: Owner = { repository_id: grant.repositoryId, repository: grant.repository, claimedAt: deps.now().toISOString() };
    if (await env.BUCKET.put(ownerKey(pkg), JSON.stringify(claim), { onlyIf: { etagDoesNotMatch: "*" } })) return;
    // Another publish claimed it first: the next round reads its claim.
  }
  throw new Error(`could not claim ${pkg}`);
}
