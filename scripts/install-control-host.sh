#!/usr/bin/env bash

# Builds and installs the Mac helper for remote control. The Commando daemon starts it when a
# phone connects, and replaces a running one after an update.
#
#   scripts/install-control-host.sh [--no-build]     --no-build installs what is in dist/

set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
install_root="${COMMANDO_CONTROL_HOST_APP_DIR:-$HOME/.commando/apps}"
source_app="$root/dist/Commando Control Host.app"
installed_app="$install_root/Commando Control Host.app"

if [[ "${1:-}" != '--no-build' ]]; then
    bash "$root/scripts/build-control-host.sh"
elif [[ ! -d "$source_app" ]]; then
    printf 'Nothing to install: run scripts/build-control-host.sh first\n' >&2
    exit 1
fi

# Swapped in by renaming, so the daemon never finds half an app. A helper that is running keeps
# the files it has open.
mkdir -p "$install_root"
staging="$(mktemp -d "$install_root/.control-host.XXXXXX")"
trap 'rm -rf "$staging"' EXIT
cp -R "$source_app" "$staging/new.app"
if [[ -e "$installed_app" ]]; then
    mv "$installed_app" "$staging/old.app"
fi
mv "$staging/new.app" "$installed_app"

printf 'Installed %s\n' "$installed_app"
