// The signer of the fixture attestations: pam-entra-sudo's release workflow at its v0.1.1 commit. The publisher refuses
// it, so tests that verify the fixtures pass it as the signer, and serve FIXTURE_SIGNER_FILE as its file at that
// commit. No imports, so test mocks can load it without the Worker.
export const FIXTURE_SIGNER_URL =
  "https://raw.githubusercontent.com/matchory/pam-entra-sudo/11ba65631350d22712cc4fc75019c0cbb0bbbc36/.github/workflows/release.yml";
export const FIXTURE_SIGNER_FILE = "name: Release\n";
export const FIXTURE_SIGNER = {
  workflow: "matchory/pam-entra-sudo/.github/workflows/release.yml",
  contents: ["12eef9030d0c7029010c4635689f58328d109e6a85ed1a9245b20f3955b7db39"], // FIXTURE_SIGNER_FILE
};

// Serves FIXTURE_SIGNER_FILE at its URL, or answers `status` there; refuses any other URL.
export const signerFetch = (status = 200) =>
  (async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== FIXTURE_SIGNER_URL) throw new Error(`unexpected fetch ${url}`);
    return status === 200 ? new Response(FIXTURE_SIGNER_FILE) : new Response("unavailable", { status });
  }) as typeof globalThis.fetch;
