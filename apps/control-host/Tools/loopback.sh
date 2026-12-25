#!/usr/bin/env bash
# Serves the helper's session socket on ws://127.0.0.1:<port>/ without a daemon, for developing
# viewers. It controls nothing but a small demo app that it starts, on a virtual display beside
# the real ones. Stops everything on Ctrl-C, or after LOOPBACK_SECONDS. LOOPBACK_NO_BUILD=1 runs
# the last build as it is.
#
#   apps/control-host/Tools/loopback.sh [port] [demo options: --move --scroll --tone]
#
# `kill -USR1 <demo pid>` starts and stops the movement in the demo app.
set -euo pipefail

port="${1:-4501}"
shift || true
package="$(dirname "$(dirname "$(realpath "${BASH_SOURCE[0]}")")")"
scratch="${CONTROL_HOST_BUILD_DIR:-$package/.build}"

if [ -z "${LOOPBACK_NO_BUILD:-}" ]; then
  swift build --package-path "$package" --scratch-path "$scratch" -c release -Xswiftc -DDEVELOPMENT
fi
bin="$(swift build --package-path "$package" --scratch-path "$scratch" -c release --show-bin-path)"

# A bundle gives the demo a name, an icon slot and a bundle id, like any app.
demo="$scratch/Control Demo.app"
mkdir -p "$demo/Contents/MacOS"
cp "$bin/ControlDemo" "$demo/Contents/MacOS/ControlDemo"
cat > "$demo/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.commando.control-demo</string>
<key>CFBundleName</key><string>Control Demo</string>
<key>CFBundleExecutable</key><string>ControlDemo</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST

"$demo/Contents/MacOS/ControlDemo" "$@" &
demo_pid=$!
host_pid=""
stop() {
  trap - EXIT INT TERM
  # The helper first: it puts the demo's windows back.
  if [ -n "$host_pid" ]; then
    kill "$host_pid" 2>/dev/null || true
    # It gives up by itself after 10 seconds. A build that hangs must not keep its display.
    (sleep 12 && kill -9 "$host_pid" 2>/dev/null) &
    guard_pid=$!
    wait "$host_pid" 2>/dev/null || true
    kill "$guard_pid" 2>/dev/null || true
  fi
  kill "$demo_pid" 2>/dev/null || true
}
trap stop EXIT INT TERM
sleep 1

"$bin/CommandoControlHost" --loopback "$port" --sandbox "$demo_pid" --stats &
host_pid=$!
echo "Demo app: $demo_pid, helper: $host_pid" >&2
if [ -n "${LOOPBACK_SECONDS:-}" ]; then
  sleep "$LOOPBACK_SECONDS" &
  wait $! || true
else
  wait "$host_pid" || true
fi
