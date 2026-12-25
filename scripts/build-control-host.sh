#!/usr/bin/env bash

# Builds the Mac helper for remote control: dist/Commando Control Host.app

set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
package="$root/apps/control-host"
app="$root/dist/Commando Control Host.app"
contents="$app/Contents"
build_args=(--package-path "$package" -c release)
if [[ -n "${CONTROL_HOST_BUILD_DIR:-}" ]]; then
    build_args+=(--scratch-path "$CONTROL_HOST_BUILD_DIR")
fi

# macOS ties the Screen Recording and Accessibility permissions to the signature. Whoever signed
# the first build has to sign every later one, or the user has to grant them again, so the choice
# is written down. The name is kept too, because a renewed certificate has a new hash.
identity_file="${COMMANDO_CONTROL_HOST_IDENTITY_FILE:-$HOME/.commando/control-host-identity}"

pick_identity() {
    local available line kind
    available="$(security find-identity -v -p codesigning 2>/dev/null | sed -n 's/^ *[0-9]*) \([0-9A-F]\{40\}\) "\(.*\)"$/\1 \2/p')"
    if [[ -f "$identity_file" ]]; then
        local remembered_hash remembered_name
        read -r remembered_hash remembered_name < "$identity_file" || true
        line="$(grep -m 1 -F -- "$remembered_hash" <<< "$available" || true)"
        if [[ -z "$line" && -n "$remembered_name" ]]; then
            line="$(grep -m 1 -F -- " $remembered_name" <<< "$available" || true)"
        fi
    fi
    if [[ -z "${line:-}" ]]; then
        for kind in 'Developer ID Application' 'Apple Development'; do
            line="$(grep -m 1 -F -- " $kind: " <<< "$available" || true)"
            [[ -n "$line" ]] && break
        done
    fi
    [[ -n "$line" ]] || return 0
    mkdir -p "$(dirname "$identity_file")"
    printf '%s\n' "$line" > "$identity_file"
    printf '%s' "${line%% *}"
}

identity="${COMMANDO_CODESIGN_IDENTITY:-$(pick_identity)}"

swift build "${build_args[@]}" --product CommandoControlHost
bin_path="$(swift build "${build_args[@]}" --show-bin-path)"

# Its loopback server only exists in development builds, which would do as any program says.
if grep -q 'Serving ws://' "$bin_path/CommandoControlHost"; then
    printf 'This is a development build of the helper; it must not be signed and installed\n' >&2
    exit 1
fi

rm -rf "$app"
mkdir -p "$contents/MacOS" "$contents/Resources"
cp "$bin_path/CommandoControlHost" "$contents/MacOS/CommandoControlHost"
cp "$package/Resources/Info.plist" "$contents/Info.plist"
# The daemon replaces a running helper whose version differs from the installed one.
plutil -replace CFBundleVersion -string "$(date +%Y%m%d.%H%M%S)" "$contents/Info.plist"

# The icon people see next to the permission switches is the Commando Control app's.
icon="$root/apps/control/CommandoControl/Assets.xcassets/AppIcon.appiconset/icon.png"
if [[ -f "$icon" ]]; then
    iconset="$(mktemp -d)/AppIcon.iconset"
    mkdir "$iconset"
    for size in 16 32 128 256 512; do
        sips -z "$size" "$size" "$icon" --out "$iconset/icon_${size}x${size}.png" > /dev/null
        sips -z "$((size * 2))" "$((size * 2))" "$icon" --out "$iconset/icon_${size}x${size}@2x.png" > /dev/null
    done
    iconutil -c icns "$iconset" -o "$contents/Resources/AppIcon.icns"
    rm -rf "$(dirname "$iconset")"
fi

# The hardened runtime keeps other programs from loading code into an app that may control the Mac.
if [[ -z "$identity" || "$identity" == "-" ]]; then
    codesign --force --options runtime --sign - --timestamp=none "$app"
    printf 'Warning: no signing identity found. macOS will ask for Screen Recording and Accessibility again after every update of Commando Control Host.\n' >&2
else
    codesign --force --options runtime --sign "$identity" --timestamp=none "$app"
fi
codesign --verify --strict "$app"

printf 'Built %s\n' "$app"
