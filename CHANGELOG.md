# Changelog

Changes to the `publish` action that producers use, in the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format. The version follows [semver](https://semver.org/) for producers; see [Releases](README.md#releases). Changes to the Worker that do not affect producers are not listed.

## [Unreleased]

### Added

- The `attest` reusable workflow, `.github/workflows/attest.yml`: attests the `.deb` artifacts of the run that calls it.

### Changed

- The publisher accepts only provenance signed by the `attest` workflow, at a commit it lists, on a GitHub-hosted runner. Attestations that a producer's own workflow signs with `actions/attest-build-provenance` are refused. Call `attest` after the build jobs instead.

## [1.0.0] - 2026-12-07

### Added

- The `publish` action: sends a release's attested `.deb` assets to the publisher at `publish.deb.matchory.net`. It fails the job on an error status and prints the publisher's message.
- Inputs `tag` (the tag the workflow runs for by default), `patterns` (globs of the `.deb` assets to send, `*.deb` by default) and `github-token`.
- Output `results`: the publisher's results array, one `created` or `unchanged` per asset.
