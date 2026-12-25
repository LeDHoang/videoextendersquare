#!/usr/bin/env bash
# Walks through the installed app on the booted iOS simulator or Android emulator, with Maestro.
#
#   mobile/e2e/maestro/run.sh [flow.yaml ...]     default: all of them
#
# The app must be a build for the server of mobile/scripts/sim-backend.sh (EXPO_PUBLIC_API_ORIGIN), filled with its demo
# data. On Android, `adb reverse tcp:8787 tcp:8787` lets the phone reach it. A report, the screenshots and Maestro's
# logs go to mobile/sim-output/maestro. MAESTRO names the program when it is not on the PATH; without either, the
# version in MAESTRO_VERSION is downloaded to maestro-program next to it.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
mobile=$(cd "$here/../.." && pwd)
out=$mobile/sim-output/maestro
program=$mobile/sim-output/maestro-program
mkdir -p "$out/shots"

maestro=${MAESTRO:-$(command -v maestro || true)}
if [ -z "$maestro" ]; then
  maestro=$program/maestro/bin/maestro
  if [ ! -x "$maestro" ]; then
    release=https://github.com/mobile-dev-inc/Maestro/releases/download/cli-${MAESTRO_VERSION:?no maestro on the PATH}
    mkdir -p "$program"
    (
      cd "$program"
      curl -fsSL --retry 3 -O "$release/maestro.zip"
      curl -fsSL --retry 3 "$release/checksums_sha256.txt" | shasum -a 256 -c -
      unzip -q maestro.zip
      rm maestro.zip
    )
  fi
fi

[ $# -gt 0 ] || set -- "$here"/*.yaml
# Maestro takes screenshots into the folder it runs in.
cd "$out/shots"
exec "$maestro" test --format junit --output "$out/report.xml" --debug-output "$out/logs" --flatten-debug-output "$@"
