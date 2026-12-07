#!/usr/bin/env bash
# Audits deb.matchory.net from outside the Worker, with nothing but public data and GH_TOKEN for GitHub's API. For
# every suite: the InRelease signature must come from the escrowed primary key and still be valid, each Packages file
# must match the hash Release names, and every package it lists must match its digest and carry provenance the
# publisher would accept: signed by attest.yml in a version SIGNER in src/provenance.ts lists, on a GitHub-hosted
# runner, from the repository named after the package, at the tag of its version. A compromised Worker, signing key or
# bucket can put a package in front of apt; it cannot make this pass. Run from the repository root.
set -euo pipefail

BASE=https://deb.matchory.net
PRIMARY=66D739800A0CCBEB13794E328CC95FC53745028A
# The suites and architectures the Worker serves, as main defines them in src/deb.ts.
read -ra SUITES <<<"$(sed -n 's/^const SUITE_FOR_RELEASE = {\(.*\)} as const;$/\1/p' src/deb.ts | grep -oE ': "[a-z]+"' | tr -d ':" ' | xargs)"
read -ra ARCHES <<<"$(sed -n 's/^export const ARCHS = \[\(.*\)\] as const;$/\1/p' src/deb.ts | tr -d '",' | xargs)"
SIGNER=matchory/deb-repository/.github/workflows/attest.yml
# Published before the publisher required attest.yml (matchory/deb-repository#13): attested by their repository's own
# release workflow, which the publisher accepted then. Remove an entry once its version is yanked.
LEGACY=(
  7a543b909391de52223120c581057e7924b6de1ce615f47790aa20a35e3fac7d # pam-entra-sudo 0.1.3~ubuntu24.04 amd64
  4a6419312667a5b8c2b0c0d5bfe805d8e70e17c69c437f0b267eb6294ca3d3e7 # pam-entra-sudo 0.1.3~ubuntu24.04 arm64
  38a075f088dcd6e615250c11de38df4aa36725d62fd0d8c08c83a481e4083a82 # pam-entra-sudo 0.1.3~ubuntu26.04 amd64
  51fef048182e12a39d24463c29cfeb40a5a855b050c0f6cc75e7895f2f4fda3a # pam-entra-sudo 0.1.3~ubuntu26.04 arm64
)

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
failed=0
problem() {
  echo "::error::$*"
  failed=1
}

# The versions of attest.yml the publisher trusts, as main lists them.
mapfile -t contents < <(sed -n '/^export const SIGNER/,/^};/p' src/provenance.ts | grep -oE '"[0-9a-f]{64}"' | tr -d '"')
[ "${#contents[@]}" -gt 0 ] || { echo "::error::no SIGNER.contents found in src/provenance.ts"; exit 1; }
[ "${#SUITES[@]}" -gt 0 ] && [ "${#ARCHES[@]}" -gt 0 ] || { echo "::error::no suites or architectures found in src/deb.ts"; exit 1; }
declare -A signer_ok=() # commit -> 1 if attest.yml there is a listed version

signer_listed() {
  local commit=$1 hash
  if [ -z "${signer_ok[$commit]+x}" ]; then
    hash=$(curl -fsS "https://raw.githubusercontent.com/$(cut -d/ -f1,2 <<<"$SIGNER")/$commit/$(cut -d/ -f3- <<<"$SIGNER")" | sha256sum | cut -d' ' -f1)
    signer_ok[$commit]=0
    for c in "${contents[@]}"; do [ "$c" = "$hash" ] && signer_ok[$commit]=1; done
  fi
  [ "${signer_ok[$commit]}" = 1 ]
}

# The tag a version belongs to: epoch, Debian revision and everything from the first ~ removed, as the publisher does.
upstream() {
  local v=$1
  [[ "$v" == *:* ]] && v=${v#*:}
  v=${v%%\~*}
  [[ "$v" == *-* ]] && v=${v%-*}
  printf '%s' "$v"
}

verify_package() {
  local pkg=$1 version=$2 sha=$3 file=$4 tag commits commit ok=0
  for l in "${LEGACY[@]}"; do
    if [ "$l" = "$sha" ]; then
      gh attestation verify "$file" --repo "matchory/$pkg" --deny-self-hosted-runners \
        --signer-workflow "matchory/$pkg/.github/workflows/release.yml" >/dev/null 2>&1 ||
        problem "$pkg $version ($sha): legacy attestation does not verify"
      return
    fi
  done
  tag="v$(upstream "$version")"
  # --repo pins the source repository to the one named after the package; --source-ref to the version's tag.
  if ! commits=$(gh attestation verify "$file" --repo "matchory/$pkg" --source-ref "refs/tags/$tag" \
    --signer-workflow "$SIGNER" --deny-self-hosted-runners --format json \
    --jq '.[].verificationResult.signature.certificate.buildSignerDigest' 2>"$work/err"); then
    problem "$pkg $version ($sha): no attestation by $SIGNER from matchory/$pkg at $tag: $(tail -n 1 "$work/err")"
    return
  fi
  while read -r commit; do
    [[ "$commit" =~ ^[0-9a-f]{40}$ ]] && signer_listed "$commit" && ok=1
  done < <(sort -u <<<"$commits")
  [ "$ok" = 1 ] || problem "$pkg $version ($sha): signed by $SIGNER at $(sort -u <<<"$commits" | tr '\n' ' ')- a version SIGNER does not list"
}

curl -fsS "$BASE/matchory.asc" | gpg --dearmor >"$work/key.gpg"
declare -A seen=() # pool file digest -> verified already
checked=0

for suite in "${SUITES[@]}"; do
  for f in InRelease Release Release.gpg; do curl -fsS "$BASE/dists/$suite/$f" -o "$work/$f"; done
  # apt reads InRelease, or Release with Release.gpg: both must be signed by a key of the primary, and carry the same
  # text. VALIDSIG's tenth field is the primary key of the signing (sub)key.
  signed_by() { gpgv --status-fd 1 --keyring "$work/key.gpg" "$@" 2>/dev/null | awk '$2 == "VALIDSIG" { print $12 }'; }
  if [ "$(signed_by "$work/InRelease")" != "$PRIMARY" ] || [ "$(signed_by "$work/Release.gpg" "$work/Release")" != "$PRIMARY" ]; then
    problem "$suite: InRelease or Release.gpg is not validly signed by a key of $PRIMARY"
    continue
  fi
  # The cleartext of InRelease: between the header's blank line and the signature, with dash-escaping, CRLF line ends
  # and the line break before the signature undone, as the cleartext format defines them.
  cleartext() {
    awk '/^-----BEGIN PGP SIGNATURE/ { exit } body { sub(/\r$/, ""); sub(/^- /, ""); line[++n] = $0 }
      /^\r?$/ && !body { body = 1 }
      END { if (n && line[n] == "") n--; for (i = 1; i <= n; i++) print line[i] }' "$1"
  }
  if [ "$(grep -c '^-----BEGIN PGP' "$work/InRelease")" != 2 ] ||
    ! diff -q <(cleartext "$work/InRelease") "$work/Release" >/dev/null; then
    problem "$suite: InRelease does not carry the text of Release"
    continue
  fi
  until=$(sed -n 's/^Valid-Until: //p' "$work/Release")
  if [ -z "$until" ] || [ "$(date -d "$until" +%s)" -le "$(date +%s)" ]; then
    problem "$suite: Release has expired (Valid-Until: ${until:-none}): the Worker has stopped re-signing"
  fi

  for arch in "${ARCHES[@]}"; do
    path="main/binary-$arch/Packages"
    want=$(awk -v p="$path" '/^SHA256:/ { in256 = 1; next } /^[^ ]/ { in256 = 0 } in256 && $3 == p { print $1 }' "$work/Release")
    curl -fsS "$BASE/dists/$suite/$path" -o "$work/Packages"
    if [ -z "$want" ] || [ "$(sha256sum "$work/Packages" | cut -d' ' -f1)" != "$want" ]; then
      problem "$suite/$path does not match the hash in Release"
      continue
    fi
    # One line per stanza: Package, Version, SHA256, Filename.
    while IFS=$'\t' read -r pkg version sha filename; do
      checked=$((checked + 1))
      [ -n "${seen[$sha]+x}" ] && continue
      seen[$sha]=1
      file="$work/$sha.deb"
      if ! curl -fsS "$BASE/$filename" -o "$file" || [ "$(sha256sum "$file" | cut -d' ' -f1)" != "$sha" ]; then
        problem "$suite $arch: $filename does not match its SHA256 $sha"
        continue
      fi
      verify_package "$pkg" "$version" "$sha" "$file"
      rm -f "$file"
    done < <(awk '
      /^Package: / { p = $2 } /^Version: / { v = $2 } /^SHA256: / { s = $2 } /^Filename: / { f = $2 }
      /^$/ { if (p != "") print p "\t" v "\t" s "\t" f; p = v = s = f = "" }
      END { if (p != "") print p "\t" v "\t" s "\t" f }' "$work/Packages")
  done
done

echo "Checked ${#SUITES[@]} suites, $checked index entries, ${#seen[@]} distinct packages."
exit "$failed"
