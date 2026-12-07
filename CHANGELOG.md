# Changelog

Changes to the `publish` action that producers use, in the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format. The version follows [semver](https://semver.org/) for producers; see [Releases](README.md#releases). Changes to the Worker that do not affect producers are not listed.

## [Unreleased]

### Changed

- A repository may also publish packages named after it with a suffix: `<name>-*`, besides `<name>`. A repository with several packages (a main package and its plugins) can publish them all.

## [2.0.0] - 2026-12-07

### Added

- The `attest` reusable workflow, `.github/workflows/attest.yml`: attests the `.deb` artifacts of the run that calls it.

### Changed

- The publisher accepts only provenance signed by the `attest` workflow, at a commit it lists, on a GitHub-hosted runner. Attestations that a producer's own workflow signs with `actions/attest-build-provenance` are refused. Call `attest` after the build jobs instead.
- Any public repository of the organization can publish, without registering. A repository publishes only the package named exactly after it, and the first publish of a name records the repository as its owner; a name Ubuntu's archive already has is refused.
- The release tag must be protected: a tag ruleset on `v*` (the token's `ref_protected` claim). An unprotected tag is refused with 403.
- Whether a package goes to one Ubuntu release or to all comes from its version: one ending in `~ubuntuNN.NN` goes to that release only.

## [1.0.0] - 2026-12-07

### Added

- The `publish` action: sends a release's attested `.deb` assets to the publisher at `publish.deb.matchory.net`. It fails the job on an error status and prints the publisher's message.
- Inputs `tag` (the tag the workflow runs for by default), `patterns` (globs of the `.deb` assets to send, `*.deb` by default) and `github-token`.
- Output `results`: the publisher's results array, one `created` or `unchanged` per asset.
