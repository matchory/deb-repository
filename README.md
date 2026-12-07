# deb-publisher

A Cloudflare Worker that publishes a signed apt repository of an organisation's own packages. Reads are static files served from R2 at `https://deb.matchory.net`. Publishes come from producers' release workflows, which call the Worker at `https://publish.deb.matchory.net`. The Worker checks the caller's GitHub OIDC identity against an allowlist, verifies each `.deb`'s build provenance attestation, writes the files and signs the new index.

## Using the repository

```
deb [signed-by=/etc/apt/keyrings/matchory.asc] https://deb.matchory.net <codename> main
```

Codenames: `noble` (24.04), `resolute` (26.04). Architectures: `amd64`, `arm64`.

The public key is published at `https://deb.matchory.net/matchory.asc`; save it as `/etc/apt/keyrings/matchory.asc`.

## Publishing from a producer

A release workflow must meet these requirements, after it has built the `.deb` files and published them as release assets:

1. The `.deb` files carry authoritative control data. `Package` must be granted to the repository (see below) and be at least two characters long (Debian policy), and the upstream part of `Version` (epoch, Debian revision and everything from the first `~` removed) must equal the tag without the leading `v`. Tags must look like `vMAJOR.MINOR.PATCH`. A package of kind `per-release` must have a version ending in `~ubuntuNN.NN` (24.04 or 26.04) and goes to that release's suite only. A package of kind `any-release` goes to all suites.
2. Each `.deb` must be attested by this repository's `attest` reusable workflow, called from the allowlisted workflow file at `refs/tags/<tag>`, on a GitHub-hosted runner: any run of that workflow at that tag counts. The Worker accepts `attest.yml` only at the commits listed in `SIGNER` in `src/provenance.ts`; see [Trusted signer](#trusted-signer).
3. A job must call `POST /v1/publish` with a GitHub OIDC token for audience `deb.matchory.net`. The Worker downloads the assets itself from the release (`https://github.com/<repository>/releases/download/<tag>/<name>`), so the release must be published and readable without credentials.

The Worker checks that the token's workflow is the one in the allowlist, running from a tag push (`job_workflow_ref` must be that workflow file at the tag). The publish job must therefore live in the allowlisted workflow file itself, not in a reusable workflow.

Attest job, after the jobs that build the packages. They upload the `.deb` files as artifacts of the run and get no `id-token` permission; the `attest` workflow downloads the artifacts whose names match `artifacts` and attests every `.deb` in them. Pin it to a commit that `SIGNER` lists, with the version in a comment:

```yaml
attest:
  needs: build
  permissions:
    id-token: write
    attestations: write
  uses: matchory/deb-repository/.github/workflows/attest.yml@<sha> # vX.Y.Z
  with:
    artifacts: deb-*
```

Publish job, after the release exists. The `publish` action of this repository sends every `.deb` of the release with its attestation. Pin it to the commit SHA of a [release](https://github.com/matchory/deb-repository/releases), with the version in a comment, so Dependabot can propose updates:

```yaml
publish-deb:
  needs: release   # the job that publishes the GitHub release
  runs-on: ubuntu-latest
  timeout-minutes: 10
  permissions:
    contents: read       # download the release assets
    id-token: write      # OIDC token for the publisher
    attestations: read   # fetch the attestations
  steps:
    - uses: matchory/deb-repository/publish@<sha> # v1.0.0
      with:
        # Optional; every .deb of the release by default. Leave out builds for releases the repository does not serve:
        # one of them fails the whole request.
        patterns: |
          *.ubuntu24.04_*.deb
          *.ubuntu26.04_*.deb
```

The action runs as a step of this job, so the token still names the allowlisted workflow. It fails the job on any non-200 answer and prints the publisher's error; its `results` output holds the results array. `publish/action.yml` shows the requests it makes, if a producer needs to make them another way.

Request body: `{"tag": "v1.2.3", "assets": [{"name": "<file>.deb", "bundle": <Sigstore bundle>}]}`. 1 to 32 assets, names matching `[A-Za-z0-9._+~-]+.deb`, `tag` equal to the tag in the token. Each `.deb` may be up to 32 MiB, all together 48 MiB, and the request body up to 4 MiB. The Worker rejects the whole request if any asset fails; nothing is written then, except when a concurrent publish of the same version wins the race (409): the assets before it stay published. The same version and architecture can be published again only with the same digest (reported as `unchanged`), so a retry is safe.

Success is `200` with `{"results": [{"name", "status": "created" | "unchanged"}]}`. Errors are `{"error": "<message>"}`:

| Status | Meaning | Retry |
| --- | --- | --- |
| 400 | Malformed body, invalid or duplicate asset name, too many assets | no |
| 401 | Missing, invalid or expired token | yes, with a fresh token |
| 403 | Caller not in the allowlist, tag not matching the token, or a package not granted to the repository | no |
| 409 | The version already exists with another digest | no; ship a new version |
| 413 | The request body is over 4 MiB, or a `.deb` or the set of assets is too large | no |
| 422 | Asset missing from the release, provenance does not verify (see [Sigstore trust root](#sigstore-trust-root) if every attestation fails), malformed `.deb`, version does not match the tag, or the same package, version and architecture twice | no, after fixing the cause; a release that was not yet readable can be retried |
| 502 | Download from GitHub failed or returned no `Content-Length`, or GitHub's token signing keys could not be fetched | yes |

## Adding a producer

Add an entry to `producers` in `allowlist.json` and open a pull request:

```json
{
  "repository_id": "123456789",
  "repository": "owner/name",
  "workflow": ".github/workflows/release.yml",
  "packages": { "my-package": "per-release", "my-other-package": "any-release" }
}
```

- `repository_id` is the numeric GitHub repository id (`gh api repos/owner/name --jq .id`); both it and `repository` must match the token.
- `workflow` is the path of the workflow file that runs the publish job.
- `packages` maps each package name the repository may publish to `per-release` or `any-release`.
- Package names match `^[a-z0-9][a-z0-9+.-]+$` (two characters at least), a `(repository_id, workflow)` pair appears once, and a package name belongs to exactly one producer. The file fails to parse otherwise and the Worker will not start.
- `admins` lists the workflows that may yank and rebuild. An entry needs the same three fields plus `environment`, and is accepted only for a `workflow_dispatch` run on `refs/heads/main` in that environment:

```json
{
  "repository_id": "123456789",
  "repository": "owner/name",
  "workflow": ".github/workflows/admin.yml",
  "environment": "admin"
}
```

The Worker deploys on every push to `main` from the `production` environment, which needs approval.

## Yanking

A yank hides a version from the package index and rebuilds the affected suites. The file stays in the pool, and the version can never be reused: a publish with another digest is still a 409. Ship the fix as a new version. An unyank makes the version visible again.

Run the `admin` workflow (Actions, "Run workflow", on `main`) and approve the `admin` environment deployment:

- `yank` / `unyank`: `package`, the full `version` (for example `1.2.3~ubuntu24.04`) and `architecture`.
- `rebuild`: regenerates the indexes of all suites; the other inputs are ignored. Use it if an index was left behind by a failed publish.

Admin endpoints answer 400 for a bad body (including a package name, version or architecture the repository could not hold), 403 for a token that is not an admin token, and 404 when no such record exists (yank). An unknown path is 404 and a non-POST request 405.

## Keys

The repository is signed with an ed25519 key. The primary key is kept in escrow and never given to the Worker. A signing subkey is stored as the Worker secret `SIGNING_KEY`, so a compromised Worker exposes the subkey only. Clients trust the primary key, which `matchory.asc` carries along with its current subkeys.

Each `Release` is valid for one day (`Valid-Until`), and a cron trigger rebuilds and re-signs every suite hourly, so a frozen or replayed index goes stale within a day. If the Worker stops re-signing for a day, apt refuses this repository until it signs again; an admin rebuild does that at once. Before re-signing, the same cron deletes `by-hash` index files that no `Release` of the last two days names.

Rotating the subkey: add a new signing subkey to the escrowed primary and publish `matchory.asc` with it. Only once clients have that file, `npx wrangler secret put SIGNING_KEY` with the new subkey, then rebuild. apt rejects a signature from a subkey its keyring file lacks, so the order matters. Rotating the primary key means a new key file that every client has to install.

## Ubuntu releases

The suites are the entries of `SUITE_FOR_RELEASE` in `src/deb.ts`.

Adding a release (for example `"28.04": "<codename>"`): add the entry, update the codenames under [Using the repository](#using-the-repository), and deploy. The next hourly run, or an admin `rebuild`, writes empty signed indexes for the new suite, so `apt-get update` works there before any package is published. Producers then ship `~ubuntu28.04` builds of their `per-release` packages. An `any-release` package reaches the new suite with its next version only: a record keeps the suites it was first published to, and publishing the same version again changes nothing.

Retiring a release: do not just remove its entry. Every stored record that names the suite would then fail to load, and every rebuild and publish would fail with it. Retiring needs a code change that keeps such records valid while no longer building the suite. Remove the `apt` source from the fleet first: once the Worker stops re-signing a suite, apt refuses it a day later.

## Releases

Releases version the `publish` action. The Worker does not follow them: it deploys from `main`, after the `production` approval.

The version follows semver for producers: a major version for a change a producer has to act on (an input, the request the action sends, a requirement on the release), a minor version for a new capability, a patch version for a fix.

[`CHANGELOG.md`](CHANGELOG.md) lists what changed for producers. A pull request that changes something producers notice adds a line under `## [Unreleased]`; Worker-internal changes and dependency updates stay out.

To release:

1. Open a pull request that renames `## [Unreleased]` to `## [1.2.3] - <date>` and adds a new, empty `## [Unreleased]` above it. Merge it.
2. In Releases, draft a new release: tag `v1.2.3`, created on publish from `main`. Leave the notes empty and publish.
3. The `release` workflow checks that the tag has the form `vMAJOR.MINOR.PATCH` and that its commit is on `main`, then sets the release's title to the tag and its notes to the version's section of `CHANGELOG.md` at that commit.

If the workflow fails, its log names the cause, and the release keeps its notes. Releases are immutable: a published version's tag can be neither moved nor deleted, and only the Infrastructure team can create `v*` tags. Fix a broken release by publishing the next version.

## Trusted signer

The Worker accepts provenance signed by `.github/workflows/attest.yml` of this repository only. That workflow runs nothing from the producer: the build steps that make a `.deb` never hold the identity that signs its provenance, so a compromised build cannot forge it (SLSA Build L3). The certificate must also name the producer's workflow at the tag as the run's workflow, and a GitHub-hosted runner.

The Worker trusts `attest.yml` at the commits in `SIGNER.digests` in `src/provenance.ts`, not at a tag: a `v*` tag can be created on any commit, while a commit gets into that list only through a reviewed pull request. After a release whose `attest.yml` producers should use, open a pull request that adds the release's commit, and merge it before producers move to that release: until it is deployed, their publishes fail with 422 `at a commit the publisher does not accept`. Remove a commit only once no producer calls it and no release attested with it still needs to be published: removing it also refuses a retry of such a release, and releases are immutable.

## Sigstore trust root

`src/trusted_root.json` is a snapshot of Sigstore's public-good trust root (Fulcio certificate authorities, Rekor transparency logs, CT logs) that the Worker verifies attestations against. When Sigstore adds a log or a certificate authority that the snapshot lacks, every publish fails with 422 `attestation does not verify`, even for correct attestations. Refresh it and deploy:

```
gh attestation trusted-root | head -n 1 | jq . > src/trusted_root.json
```

`gh` fetches the root through Sigstore's TUF repository, which verifies it; the first line of its output is the public-good root (the second is GitHub's own, which these attestations do not use). Review the diff, run the tests, and open a pull request.

The `trusted-root` workflow does this every Monday and opens a signed pull request (`chore/trusted-root`) when the root has changed; run it by hand to check at once.

## Development

```
npm ci
npm run typecheck
npm test
```

The tests need `gpg` and `gpgv` on `PATH`.
