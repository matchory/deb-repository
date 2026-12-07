# deb-publisher

A Cloudflare Worker that publishes a signed apt repository of an organisation's own packages. Reads are static files served from R2 at `https://deb.matchory.net`. Publishes come from producers' release workflows, which call the Worker at `https://publish.deb.matchory.net`. The Worker checks the caller's GitHub OIDC identity, verifies each `.deb`'s build provenance attestation, writes the files and signs the new index.

## Using the repository

```
deb [signed-by=/etc/apt/keyrings/matchory.asc] https://deb.matchory.net <codename> main
```

Codenames: `noble` (24.04), `resolute` (26.04). Architectures: `amd64`, `arm64`.

The public key is published at `https://deb.matchory.net/matchory.asc`; save it as `/etc/apt/keyrings/matchory.asc`.

## Publishing from a producer

A release workflow must meet these requirements, after it has built the `.deb` files and published them as release assets:

1. The repository is a public repository of the matchory organization, and publishes packages named after it (see [Package names](#package-names)). No registration is needed.
2. Its `v*` tags are protected: a tag ruleset limits who may create them and forbids moving or deleting them. The token's `ref_protected` claim must be `true`; without it, anyone with write access could tag an unreviewed commit whose workflow they changed, and publish from it.
3. The `.deb` files carry authoritative control data. `Package` must be at least two characters long (Debian policy), and the upstream part of `Version` (epoch, Debian revision and everything from the first `~` removed) must equal the tag without the leading `v`. Tags must look like `vMAJOR.MINOR.PATCH`. A version ending in `~ubuntuNN.NN` (24.04 or 26.04) is a build for that release and goes to its suite only; any other version goes to all suites.
4. Each `.deb` must be attested by this repository's `attest` reusable workflow, called from the repository's own release workflow at `refs/tags/<tag>`, on a GitHub-hosted runner: any run of that workflow at that tag counts. The Worker accepts only the versions of `attest.yml` whose SHA-256 `SIGNER` in `src/provenance.ts` lists; see [Trusted signer](#trusted-signer).
5. A job must call `POST /v1/publish` with a GitHub OIDC token for audience `deb.matchory.net`. The Worker downloads the assets itself from the release (`https://github.com/<repository>/releases/download/<tag>/<name>`), so the release must be published and readable without credentials.

The Worker takes the workflow from the token, which must come from a tag push of a file under `.github/workflows/` in the repository itself (`job_workflow_ref` is that file at the tag), and checks that each attestation's run was started by that same file. The publish job must therefore live in that workflow file itself, not in a reusable workflow; only the attest step is the reusable `attest` workflow.

Attest job, after the jobs that build the packages. They upload the `.deb` files as artifacts of the run and get no `id-token` permission; the `attest` workflow downloads the artifacts whose names match `artifacts` and attests every `.deb` in them. Pin it to the commit SHA of a release, with the version in a comment:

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
    - uses: matchory/deb-repository/publish@<sha> # v2.0.0
      with:
        # Optional; every .deb of the release by default. Leave out builds for releases the repository does not serve:
        # one of them fails the whole request.
        patterns: |
          *.ubuntu24.04_*.deb
          *.ubuntu26.04_*.deb
```

The action runs as a step of this job, so the token still names this workflow. It fails the job on any non-200 answer and prints the publisher's error; its `results` output holds the results array. `publish/action.yml` shows the requests it makes, if a producer needs to make them another way.

Request body: `{"tag": "v1.2.3", "assets": [{"name": "<file>.deb", "bundle": <Sigstore bundle>}]}`. 1 to 32 assets, names matching `[A-Za-z0-9._+~-]+.deb`, `tag` equal to the tag in the token. Each `.deb` may be up to 32 MiB, all together 48 MiB, and the request body up to 4 MiB. The Worker rejects the whole request if any asset fails; nothing is written then, except when a concurrent publish of the same version wins the race (409): the assets before it stay published. The same version and architecture can be published again only with the same digest (reported as `unchanged`), so a retry is safe.

Success is `200` with `{"results": [{"name", "status": "created" | "unchanged"}]}`. Errors are `{"error": "<message>"}`:

| Status | Meaning | Retry |
| --- | --- | --- |
| 400 | Malformed body, invalid or duplicate asset name, too many assets | no |
| 401 | Missing, invalid or expired token | yes, with a fresh token |
| 403 | Token not from a public repository of the organization at a protected version tag, tag not matching the token, a package not named after the repository, a package another repository owns, or a new name Ubuntu already uses | no |
| 409 | The version already exists with another digest | no; ship a new version |
| 413 | The request body is over 4 MiB, or a `.deb` or the set of assets is too large | no |
| 422 | Asset missing from the release, provenance does not verify (see [Sigstore trust root](#sigstore-trust-root) if every attestation fails), malformed `.deb`, version does not match the tag, or the same package, version and architecture twice | no, after fixing the cause; a release that was not yet readable can be retried |
| 502 | Download from GitHub failed or returned no `Content-Length`, GitHub's token signing keys or the signing workflow's file could not be fetched, or Launchpad could not be asked about a new name | yes |

## Package names

A repository publishes packages named after it, in lower case: the name itself (`matchory/crawl-signer` publishes `crawl-signer`) or the name and a `-` (`matchory/reboot-orchestrator` also publishes `reboot-orchestrator-docker`). The prefix form has one accepted risk: a repository whose name is the start of another project's package name (`crawl` for `crawl-signer`) could claim that name before the project's first publish. Once a name is published, its owner record holds it.

The first publish also records the owner by repository id in `state/owners/<package>.json`. A repository deleted and created again under the same name by someone else has another id, and is refused with 403. Names match `^[a-z0-9][a-z0-9+.-]+$`. A name published before owners were recorded belongs to the repository its records name, until its next publish records the owner.

A new name must not be one Ubuntu has published: the Worker asks Launchpad once, when the name is first claimed. That keeps this repository from offering a newer `sudo` or `openssh-server`. The fleet also pins this source below Ubuntu's archive, so apt takes a package from it only when no Ubuntu source has one, or when a version is asked for explicitly.

To move a name to another repository, replace its owner file in the bucket by hand (`npx wrangler r2 object put deb-matchory-net/state/owners/<package>.json --remote --file owner.json`, with the new `repository_id` and `repository`).

## Admin

Yank and rebuild are open to one workflow: `.github/workflows/admin.yml` of this repository, run by hand (`workflow_dispatch`) on `refs/heads/main` in the `admin` environment, which requires a reviewer.

The Worker deploys on pushes to `main` that change it, from the `production` environment, which needs approval.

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

Adding a release (for example `"28.04": "<codename>"`): add the entry, update the codenames under [Using the repository](#using-the-repository), and deploy. The next hourly run, or an admin `rebuild`, writes empty signed indexes for the new suite, so `apt-get update` works there before any package is published. Producers then ship `~ubuntu28.04` builds of their per-release packages. A package built for every release reaches the new suite with its next version only: a record keeps the suites it was first published to, and publishing the same version again changes nothing.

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

The Worker trusts `attest.yml` by its contents: `SIGNER.contents` in `src/provenance.ts` lists the SHA-256 of each reviewed version. For each attestation it reads the file at the commit the certificate names (`https://raw.githubusercontent.com/matchory/deb-repository/<commit>/.github/workflows/attest.yml`), hashes it, and accepts the attestation only if that hash is listed. A version that is not listed, a file missing at that commit (404) or one over 64 KiB is a 422; any other failure to read the file is a 502, worth a retry. The file is read only after every other check has passed.

This is sound because `attest.yml` runs no code from this repository and uses only actions pinned by commit SHA: the same bytes do the same thing at any commit, including one that is not on `main`. A change that gives `attest.yml` a local action or makes it read files of this repository ends that, and needs trust by commit instead.

A test fails until the current `attest.yml`'s hash is listed, so a pull request that changes the file adds its hash, and its merge deploys the Worker that trusts the new version before any release ships it. A release that leaves `attest.yml` unchanged needs no follow-up. Remove a hash only once no release attested with that version still needs to be published: removing it also refuses a retry of such a release, and releases are immutable.

## Audit

The `audit` workflow checks the published repository every day from outside the Worker, with `.github/audit.sh` and public data only:

- `InRelease`, and `Release` with `Release.gpg`, of every suite must be validly signed by a subkey of the escrowed primary key `66D739800A0CCBEB13794E328CC95FC53745028A`, carry the same text, and not have expired.
- Each `Packages` file must match the hash its `Release` names, and each package it lists must match its `SHA256`.
- Each package must carry provenance the Worker would accept: `gh attestation verify` with `attest.yml` as the signer, the repository named after the package as the source, its version's tag as the ref, and a GitHub-hosted runner, with `attest.yml` in a version `SIGNER` lists.

The suites, architectures and `SIGNER` come from `main`. A compromised Worker, signing subkey or bucket can put a package in front of apt, but it cannot make this audit pass. A failure opens the issue "deb.matchory.net audit failed", or comments on the open one; treat it as a possible compromise until the log explains it. Run the workflow by hand to check at once.

`LEGACY` in `.github/audit.sh` lists, by digest, the packages published before the Worker required `attest.yml`; they are checked against their own repository's release workflow instead. Remove an entry once its version is yanked.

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
