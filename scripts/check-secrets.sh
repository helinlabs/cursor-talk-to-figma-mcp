#!/bin/bash
# Fails when a tracked file contains a secret (key, token, private key).
# CI runs this on every pull request, and it runs unchanged on a laptop.
# This repository is public, so a leaked value is exposed the moment it is
# pushed — treat a hit on a pushed commit as compromised and rotate it.
# Findings are printed with --redact, so the CI log never repeats the value.
set -euo pipefail
cd "$(dirname "$0")/.."
VER=8.30.1
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)  PLATFORM=linux_x64;    SUM=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb ;;
  Linux-aarch64) PLATFORM=linux_arm64;  SUM=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080 ;;
  Darwin-arm64)  PLATFORM=darwin_arm64; SUM=b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5 ;;
  *) echo "unsupported platform: $(uname -s)-$(uname -m)" >&2; exit 2 ;;
esac
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
curl -fsSL --retry 3 -o "$WORK/gitleaks.tgz" "https://github.com/gitleaks/gitleaks/releases/download/v$VER/gitleaks_${VER}_$PLATFORM.tar.gz"
if command -v sha256sum >/dev/null; then GOT="$(sha256sum "$WORK/gitleaks.tgz")"; else GOT="$(shasum -a 256 "$WORK/gitleaks.tgz")"; fi
[[ "${GOT%% *}" == "$SUM" ]] || { echo "gitleaks checksum mismatch" >&2; exit 2; }
tar -xzf "$WORK/gitleaks.tgz" -C "$WORK" gitleaks
# Tracked files only: local .env files and node_modules are not in scope.
mkdir "$WORK/tree"
git ls-files -z | tar --null -cf - -T - | tar -xf - -C "$WORK/tree"
"$WORK/gitleaks" dir "$WORK/tree" --redact --no-banner --verbose --max-target-megabytes 5
