import { describe, expect, it } from "vitest";
import list from "../allowlist.json";
import { authorize, parseAllowlist } from "../src/allowlist";
import type { GithubClaims } from "../src/oidc";

const producer: GithubClaims = {
  repository: "matchory/pam-entra-sudo",
  repository_id: "1454270496",
  job_workflow_ref: "matchory/pam-entra-sudo/.github/workflows/release.yml@refs/tags/v0.1.2",
  ref: "refs/tags/v0.1.2",
  event_name: "push",
};
const admin: GithubClaims = {
  repository: "matchory/deb-repository",
  repository_id: "1484987804",
  job_workflow_ref: "matchory/deb-repository/.github/workflows/admin.yml@refs/heads/main",
  ref: "refs/heads/main",
  event_name: "workflow_dispatch",
  environment: "admin",
};
const allowlist = parseAllowlist(list);

describe("authorize producers", () => {
  it("grants the release workflow on a version tag", () => {
    expect(authorize(producer, allowlist)).toEqual({
      kind: "producer",
      repository: "matchory/pam-entra-sudo",
      workflow: ".github/workflows/release.yml",
      tag: "v0.1.2",
      packages: { "pam-entra-sudo": "per-release" },
    });
  });

  it("refuses a branch ref", () => {
    const ref = "refs/heads/main";
    expect(authorize({ ...producer, ref, job_workflow_ref: `${producer.job_workflow_ref.split("@")[0]}@${ref}` }, allowlist)).toBeNull();
  });

  it("refuses a non-version tag", () => {
    const ref = "refs/tags/v1.2";
    expect(authorize({ ...producer, ref, job_workflow_ref: `${producer.job_workflow_ref.split("@")[0]}@${ref}` }, allowlist)).toBeNull();
  });

  it("refuses another workflow file", () => {
    const job_workflow_ref = "matchory/pam-entra-sudo/.github/workflows/other.yml@refs/tags/v0.1.2";
    expect(authorize({ ...producer, job_workflow_ref }, allowlist)).toBeNull();
  });

  it("refuses a matching name with a different repository_id", () => {
    expect(authorize({ ...producer, repository_id: "999" }, allowlist)).toBeNull();
  });

  it("refuses a matching repository_id with a different name", () => {
    expect(authorize({ ...producer, repository: "evil/pam-entra-sudo" }, allowlist)).toBeNull();
  });

  it.each([
    "refs/tags/v1.2.3-rc1",
    "refs/tags/v1.2.3/x",
    "refs/heads/refs/tags/v1.2.3",
    "refs/tags/xv1.2.3",
  ])("refuses the ref %s", (ref) => {
    const job_workflow_ref = `${producer.job_workflow_ref.split("@")[0]}@${ref}`;
    expect(authorize({ ...producer, ref, job_workflow_ref }, allowlist)).toBeNull();
  });

  it("refuses an event other than push", () => {
    expect(authorize({ ...producer, event_name: "workflow_dispatch" }, allowlist)).toBeNull();
  });
});

describe("authorize admins", () => {
  it("grants the admin workflow from main in environment admin", () => {
    expect(authorize(admin, allowlist)).toEqual({ kind: "admin" });
  });

  it("refuses outside environment admin", () => {
    expect(authorize({ ...admin, environment: undefined }, allowlist)).toBeNull();
    expect(authorize({ ...admin, environment: "staging" }, allowlist)).toBeNull();
  });

  it("refuses a ref other than main", () => {
    const ref = "refs/heads/feature";
    expect(authorize({ ...admin, ref, job_workflow_ref: `${admin.job_workflow_ref.split("@")[0]}@${ref}` }, allowlist)).toBeNull();
  });

  it("refuses an event other than workflow_dispatch", () => {
    expect(authorize({ ...admin, event_name: "push" }, allowlist)).toBeNull();
  });

  it("refuses a different repository_id", () => {
    expect(authorize({ ...admin, repository_id: "1" }, allowlist)).toBeNull();
  });
});

describe("parseAllowlist", () => {
  const prod = (over: object = {}) => ({
    repository_id: "1",
    repository: "a/b",
    workflow: "w.yml",
    packages: { pp: "per-release" },
    ...over,
  });

  it("throws when a package is owned by two producers", () => {
    const value = { producers: [prod(), prod({ repository_id: "2", repository: "a/c" })], admins: [] };
    expect(() => parseAllowlist(value)).toThrow(/package pp/);
  });

  it("throws when two entries share repository_id and workflow", () => {
    const value = { producers: [prod(), prod({ packages: { qq: "per-release" } })], admins: [] };
    expect(() => parseAllowlist(value)).toThrow(/duplicate/);
    const admin = { repository_id: "1", repository: "a/b", workflow: "w.yml", environment: "admin" };
    expect(() => parseAllowlist({ producers: [], admins: [admin, admin] })).toThrow(/duplicate/);
  });

  it.each(["", "a", "a/b", "..", "Upper", "-lead", "sp ace"])("throws on package name %j", (name) => {
    expect(() => parseAllowlist({ producers: [prod({ packages: { [name]: "per-release" } })], admins: [] })).toThrow(/package name/);
  });

  it("returns only the known fields", () => {
    const value = { producers: [prod({ extra: 1 })], admins: [], more: true };
    const parsed = parseAllowlist(value);
    expect(parsed).toEqual({ producers: [prod()], admins: [] });
    expect(Object.keys(parsed.producers[0]!)).not.toContain("extra");
  });

  it("accepts the shipped list", () => {
    expect(() => parseAllowlist(list)).not.toThrow();
  });

  it.each([
    ["not an object", null],
    ["missing producers", { admins: [] }],
    ["producer without repository_id", { producers: [{ repository: "a/b", workflow: "w", packages: {} }], admins: [] }],
    ["unknown package kind", { producers: [{ repository_id: "1", repository: "a/b", workflow: "w", packages: { pp: "sometimes" } }], admins: [] }],
    ["admin without environment", { producers: [], admins: [{ repository_id: "1", repository: "a/b", workflow: "w" }] }],
  ])("throws on %s", (_name, value) => {
    expect(() => parseAllowlist(value)).toThrow();
  });
});
