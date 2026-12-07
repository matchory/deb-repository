import { describe, expect, it } from "vitest";
import { ORGANIZATION_ID, authorize } from "../src/authorize";
import type { GithubClaims } from "../src/oidc";
import { adminClaims, producerClaims } from "./helpers";

const producer = (over: Partial<GithubClaims> = {}) => authorize({ ...producerClaims("v1.2.3", "matchory/tool", "77"), ...over });

describe("authorize", () => {
  it("lets any public repository of the organization publish from a version tag, with the workflow its token names", () => {
    expect(producer()).toEqual({
      kind: "producer",
      repository: "matchory/tool",
      repositoryId: "77",
      workflow: ".github/workflows/release.yml",
      tag: "v1.2.3",
    });
    expect(producer({ job_workflow_ref: "matchory/tool/.github/workflows/ship.yaml@refs/tags/v1.2.3" })).toMatchObject({
      workflow: ".github/workflows/ship.yaml",
    });
  });

  it("refuses another organization, a private repository, an unprotected tag, a branch, another event or a malformed tag", () => {
    expect(producer({ repository_owner_id: "1" })).toBeNull();
    expect(producer({ repository_visibility: "private" })).toBeNull();
    expect(producer({ repository_visibility: "internal" })).toBeNull();
    expect(producer({ ref_protected: "false" })).toBeNull();
    expect(producer({ ref: "refs/heads/main", job_workflow_ref: "matchory/tool/.github/workflows/release.yml@refs/heads/main" })).toBeNull();
    expect(producer({ event_name: "workflow_dispatch" })).toBeNull();
    expect(producer({ ref: "refs/tags/v1.2", job_workflow_ref: "matchory/tool/.github/workflows/release.yml@refs/tags/v1.2" })).toBeNull();
  });

  it("refuses a workflow from another repository, another ref, or outside .github/workflows", () => {
    expect(producer({ job_workflow_ref: "matchory/other/.github/workflows/release.yml@refs/tags/v1.2.3" })).toBeNull();
    expect(producer({ job_workflow_ref: "matchory/tool/.github/workflows/release.yml@refs/heads/main" })).toBeNull();
    expect(producer({ job_workflow_ref: "matchory/tool/scripts/release.yml@refs/tags/v1.2.3" })).toBeNull();
    expect(producer({ job_workflow_ref: "matchory/tool/.github/workflows/sub/release.yml@refs/tags/v1.2.3" })).toBeNull();
  });

  it("grants admin to this repository's admin workflow on main in the admin environment only", () => {
    expect(authorize(adminClaims())).toEqual({ kind: "admin" });
    expect(authorize({ ...adminClaims(), environment: "production" })).toBeNull();
    expect(authorize({ ...adminClaims(), environment: undefined })).toBeNull();
    expect(authorize({ ...adminClaims(), ref: "refs/heads/other" })).toBeNull();
    expect(authorize({ ...adminClaims(), event_name: "push" })).toBeNull();
    expect(authorize({ ...adminClaims(), repository_id: "1" })).toBeNull();
    expect(authorize({ ...adminClaims(), job_workflow_ref: "matchory/deb-repository/.github/workflows/ci.yml@refs/heads/main" })).toBeNull();
  });

  it("pins the matchory organization", () => {
    expect(ORGANIZATION_ID).toBe("70134311");
  });
});
