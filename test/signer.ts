// The signer of the fixture attestations: pam-entra-sudo's release workflow at its v0.1.1 commit. The publisher refuses
// it, so tests that verify the fixtures pass it as the signer. No imports, so test mocks can load it without the Worker.
export const FIXTURE_SIGNER = {
  workflow: "matchory/pam-entra-sudo/.github/workflows/release.yml",
  digests: ["11ba65631350d22712cc4fc75019c0cbb0bbbc36"],
};
