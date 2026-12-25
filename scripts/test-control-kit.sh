#!/usr/bin/env bash

# Runs the tests of packages/control-kit on an iOS simulator: most of the kit needs UIKit, so
# `swift test`, which builds for the Mac, cannot build it.
#
#   scripts/test-control-kit.sh <simulator udid>

set -euo pipefail

if [[ $# -ne 1 ]]; then
    printf 'Usage: npm run control-kit:test -- <simulator udid>\n' >&2
    exit 64
fi

cd "$(dirname "${BASH_SOURCE[0]}")/../packages/control-kit"
exec xcodebuild test -quiet -scheme CommandoControlKit-Package \
    -destination "platform=iOS Simulator,id=$1" -derivedDataPath .build/ios
