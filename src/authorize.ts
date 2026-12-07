import type { GithubClaims } from "./oidc";

// Producers: any public repository of the organization, publishing from a protected version tag with the workflow the
// token names. The tag must be protected (a ruleset limits who creates, moves or deletes it), or anyone with write
// access could tag an unreviewed commit whose workflow they changed. Which packages a repository may publish: those
// named after it, each owned by the first repository to publish it (owners.ts).
export const ORGANIZATION_ID = "70134311";
// Yank and rebuild: this repository's admin workflow, started by hand on main, in its `admin` environment, which
// requires a reviewer.
const ADMIN = {
  repository_id: "1484987804",
  job_workflow_ref: "matchory/deb-repository/.github/workflows/admin.yml@refs/heads/main",
  environment: "admin",
};

export type Grant =
  | { kind: "producer"; repository: string; repositoryId: string; workflow: string; tag: string }
  | { kind: "admin" };

const VERSION_TAG = /^refs\/tags\/(v\d+\.\d+\.\d+)$/;
const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;

export function authorize(c: GithubClaims): Grant | null {
  const tag = VERSION_TAG.exec(c.ref)?.[1];
  if (
    tag &&
    c.event_name === "push" &&
    c.ref_protected === "true" &&
    c.repository_owner_id === ORGANIZATION_ID &&
    c.repository_visibility === "public"
  ) {
    // The repository's own workflow file at the tag: a reusable workflow from elsewhere has another prefix.
    const prefix = `${c.repository}/`;
    const suffix = `@${c.ref}`;
    if (c.job_workflow_ref.startsWith(prefix) && c.job_workflow_ref.endsWith(suffix)) {
      const workflow = c.job_workflow_ref.slice(prefix.length, -suffix.length);
      if (WORKFLOW.test(workflow)) {
        return { kind: "producer", repository: c.repository, repositoryId: c.repository_id, workflow, tag };
      }
    }
  }
  if (
    c.event_name === "workflow_dispatch" &&
    c.ref === "refs/heads/main" &&
    c.repository_id === ADMIN.repository_id &&
    c.job_workflow_ref === ADMIN.job_workflow_ref &&
    c.environment === ADMIN.environment
  ) {
    return { kind: "admin" };
  }
  return null;
}
