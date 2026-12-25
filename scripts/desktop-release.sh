#!/usr/bin/env bash
# Run Commando day to day as a Release build: a launchd agent keeps a production
# daemon serving the built web UI, the Release desktop app lives in
# /Applications, and a Desktop "Rebuild Commando" icon (or the UI's update
# banner) rebuilds both from this checkout's local main.
#
#   desktop-release.sh install   build and install everything, then start it
#   desktop-release.sh rebuild   build local main as a new release, switch to it, restart
#   desktop-release.sh rollback  switch back to the previous release and restart
#   desktop-release.sh start     start the daemon agent and open the app
#   desktop-release.sh stop      quit the app and disable the daemon agent (e.g. before npm run desktop:dev)
#   desktop-release.sh daemon    run the production daemon in the foreground (what the agent executes)
#
# Each release is built in its own folder, ~/.commando/releases/<commit>, and
# `current` links to the one the daemon runs. A build never touches the running
# release or this checkout, so npm ci is safe and a failed build changes nothing.

set -euo pipefail

script="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
root="$(cd "$(dirname "$script")/.." && pwd)"
label="${COMMANDO_RELEASE_LABEL:-dev.commando.daemon}"
state_dir="${COMMANDO_RELEASE_STATE_DIR:-$HOME/.commando}"
env_file="${COMMANDO_RELEASE_ENV_FILE:-$state_dir/desktop-release.env}"
log_dir="$state_dir/logs"
# Hub overrides apply only to the headless entry points. Desktop commands must
# ignore them, including values sourced later from desktop-release.env.
hub_command=0
case "${1:-}" in
    agent-plist|daemon-install|daemon-uninstall)
        hub_command=1
        log_dir="${COMMANDO_HUB_LOG_DIR:-$log_dir}"
        ;;
esac
install_dir="${COMMANDO_DESKTOP_INSTALL_DIR:-/Applications}"
icon_dir="${COMMANDO_RELEASE_ICON_DIR:-$HOME/Desktop}"
app="$install_dir/Commando.app"
rebuild_icon="$icon_dir/Rebuild Commando.app"
agent_plist="$HOME/Library/LaunchAgents/$label.plist"
service="gui/$(id -u)/$label"
rebuild_lock="$state_dir/desktop-release.lock"
rebuild_log="$log_dir/rebuild.log"
web_staging="$root/.dist-staging"
releases_dir="$state_dir/releases"
current_link="$releases_dir/current"
previous_link="$releases_dir/previous"
# The commit whose apps/desktop the installed app was built from.
app_commit_file="$state_dir/desktop-app.commit"
# Remote control's helper app: the same for apps/control-host and packages/control-kit.
control_host_app="${COMMANDO_CONTROL_HOST_APP_DIR:-$HOME/.commando/apps}/Commando Control Host.app"
control_host_commit_file="$state_dir/control-host.commit"
lsregister=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister

log() { printf '[desktop-release] %s\n' "$*"; }
fail() { printf '[desktop-release] %s\n' "$*" >&2; exit 1; }

notify() {
    osascript -e 'on run argv' -e 'display notification (item 1 of argv) with title "Commando"' -e 'end run' "$1" >/dev/null 2>&1 || true
}

# The env file is the daemon's configuration: it is created once, seeded from
# the caller's COMMANDO_PORT/COMMANDO_TOKEN so agents already running in panes
# keep a token the daemon accepts, and may gain any other daemon variables.
ensure_env_file() {
    [[ -f "$env_file" ]] && return 0
    local token="${COMMANDO_TOKEN:-$(openssl rand -hex 24)}"
    mkdir -p "$(dirname "$env_file")"
    # %q keeps the values literal when load_env sources the file.
    (umask 077 && printf 'COMMANDO_PORT=%q\nCOMMANDO_TOKEN=%q\n' "${COMMANDO_PORT:-4310}" "$token" >"$env_file")
    # Same rule as npm run desktop:dev: reachable over Tailscale when this Mac is
    # on a tailnet (a 100.64.0.0/10 address). Edit the file to change it later.
    if [[ -n "${COMMANDO_TAILSCALE:-}" ]]; then
        printf 'COMMANDO_TAILSCALE=%q\n' "$COMMANDO_TAILSCALE" >>"$env_file"
    elif ifconfig 2>/dev/null | grep -qE 'inet 100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.'; then
        printf 'COMMANDO_TAILSCALE=true\n' >>"$env_file"
    fi
    log "Created $env_file"
}

load_env() {
    [[ -f "$env_file" ]] || fail "Missing $env_file; run: $script install"
    set -a
    # shellcheck disable=SC1090
    source "$env_file"
    set +a
    if (( hub_command )); then log_dir="${COMMANDO_HUB_LOG_DIR:-$log_dir}"; fi
    port="${COMMANDO_PORT:-4310}"
    [[ -n "${COMMANDO_TOKEN:-}" ]] || fail "COMMANDO_TOKEN is not set in $env_file"
}

# The agent and the Rebuild icon point at this checkout, so it must outlive
# them: a worktree is normally removed once its branch merges.
require_main_checkout() {
    [[ "$(git -C "$root" rev-parse --git-dir)" == "$(git -C "$root" rev-parse --git-common-dir)" ]] && return 0
    [[ -n "${COMMANDO_RELEASE_ALLOW_WORKTREE:-}" ]] && return 0
    fail "$root is a git worktree; run this from the main checkout, which the agent and Rebuild icon use"
}

agent_pid() {
    launchctl print "$service" 2>/dev/null | awk '$1 == "pid" { print $3; exit }'
}

agent_loaded() {
    launchctl print "$service" >/dev/null 2>&1
}

unload_agent() {
    agent_loaded || return 0
    launchctl bootout "$service" 2>/dev/null || true
    for _ in {1..50}; do
        agent_loaded || return 0
        sleep 0.2
    done
    fail "Could not unload $service"
}

ensure_port_free() {
    local listener
    listener="$(lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null | head -1 || true)"
    [[ -z "$listener" ]] || fail "Port $port is already in use (pid $listener). Stop npm run desktop:dev first."
}

# pgrep -f takes an extended regex, so escape the path to match it literally.
app_pid() {
    local pattern
    pattern="$(printf '%s' "$app/Contents/MacOS/CommandoDesktop" | sed 's/[][\\.^$*+?(){}|]/\\&/g')"
    pgrep -f -- "^$pattern" | head -1 || true
}

quit_app() {
    local pid
    pid="$(app_pid)"
    [[ -n "$pid" ]] || return 0
    osascript -e 'on run argv' -e 'tell application (item 1 of argv) to quit' -e 'end run' "$app" >/dev/null 2>&1 || true
    for _ in {1..50}; do
        kill -0 "$pid" 2>/dev/null || return 0
        sleep 0.2
    done
    kill "$pid" 2>/dev/null || true
}

build_web() {
    log "Building the web UI"
    (cd "$root" && node_modules/.bin/tsc -b && node_modules/.bin/vite build --outDir "$web_staging" --emptyOutDir)
}

# The app gets no shell environment when opened from Finder or the Dock, so the
# daemon URL and token go into its Info.plist as LSEnvironment. That happens on
# a private copy: dist/ is served over HTTP without authentication.
build_app() {
    local source="${1:-$root}"
    log "Building the Release desktop app"
    COMMANDO_DESKTOP_BUILD_MODE=release bash "$source/scripts/build-desktop-app.sh"
    app_staging="$(mktemp -d)/Commando.app"
    mv "$source/dist/Commando.app" "$app_staging"
    # SwiftPM's build folder is only needed for this build, and it is large.
    [[ "$source" == "$root" ]] || rm -rf "$source/apps/desktop/.build"
    chmod -R go-rwx "$(dirname "$app_staging")"
    local launch_env
    launch_env="$(COMMANDO_PORT="$port" node -e '
        const port = process.env.COMMANDO_PORT
        const token = encodeURIComponent(process.env.COMMANDO_TOKEN)
        process.stdout.write(JSON.stringify({
            COMMANDO_PORT: port,
            COMMANDO_DESKTOP_URL: `http://127.0.0.1:${port}/#token=${token}`,
        }))')"
    plutil -replace LSEnvironment -json "$launch_env" "$app_staging/Contents/Info.plist"
    local identity="${COMMANDO_CODESIGN_IDENTITY:--}"
    local sign_args=(--force --deep --sign "$identity")
    [[ "$identity" == "-" ]] && sign_args+=(--timestamp=none)
    codesign "${sign_args[@]}" "$app_staging"
}

# Swaps in the app built by build_app. The daemon serving the matching web UI is
# already running, so the app never talks to a mismatched build for long.
install_app() {
    quit_app
    mkdir -p "$install_dir"
    rm -rf "$app"
    mv "$app_staging" "$app"
    rmdir "$(dirname "$app_staging")"
    "$lsregister" -f "$app" >/dev/null 2>&1 || true
    printf '%s\n' "$1" >"$app_commit_file"
    log "Installed $app"
}

# Runs a command and everything it starts, but not for ever: ends them after the given seconds.
with_time_limit() {
    /usr/bin/perl -e '
        my $seconds = shift;
        my $pid = fork() // exit 1;
        if (!$pid) { setpgrp(0, 0); exec @ARGV or exit 127 }
        $SIG{ALRM} = sub { kill "TERM", -$pid; sleep 2; kill "KILL", -$pid; waitpid $pid, 0; exit 124 };
        $SIG{$_} = sub { kill "TERM", -$pid; exit 130 } for "INT", "TERM";
        alarm $seconds;
        waitpid $pid, 0;
        exit($? & 127 ? 1 : $? >> 8);
    ' "$@"
}

# Builds and installs the helper app behind remote control when its source changed.
# Commando works without it, so a failure is reported and tried again by the next
# rebuild; it never undoes a release that is already running.
update_control_host() {
    local commit="$1" installer="$release_dir/scripts/install-control-host.sh" source_commit
    [[ -f "$installer" ]] || return 0
    source_commit="$(git -C "$root" log -1 --format=%H "$commit" -- \
        apps/control-host packages/control-kit scripts/build-control-host.sh scripts/install-control-host.sh)"
    [[ -d "$control_host_app" && "$(cat "$control_host_commit_file" 2>/dev/null)" == "$source_commit" ]] && return 0
    log "Building the remote control app"
    # The release lock is held here, and signing can wait for a password nobody is there to type.
    if with_time_limit "${COMMANDO_CONTROL_HOST_BUILD_SECONDS:-900}" bash "$installer" 9>&-; then
        printf '%s\n' "$source_commit" >"$control_host_commit_file"
        log "Installed $control_host_app"
        # Asking for the status makes the daemon notice the new version and quit an idle old helper
        # (server/control/hub.ts); one that is in use is replaced when its session ends.
        printf 'Authorization: Bearer %s' "$COMMANDO_TOKEN" |
            curl -s --max-time 5 -o /dev/null -H @- "http://127.0.0.1:$port/api/control/status" || true
    else
        log "The remote control app could not be built; Commando itself is up to date"
        notify "Commando is updated, but its remote control app is not. Log: $rebuild_log"
    fi
    # As for the desktop app: large, and only needed for this build. dist/ is served over HTTP.
    rm -rf "$release_dir/apps/control-host/.build" "$release_dir/packages/control-kit/.build" "$release_dir/dist/Commando Control Host.app"
}

# The commit a rebuild installs: local main, which agents integrate finished work into.
release_commit() {
    git -C "$root" rev-parse --verify --quiet 'refs/heads/main^{commit}' || fail "$root has no local main branch"
}

# Reuses the running release's node_modules as an APFS clone (instant, and it
# shares disk blocks) when it was installed from the same lockfile, or runs npm ci.
# The stamp, not a matching package-lock.json, says what a node_modules holds: a
# checkout's tree may predate its lockfile or come from another package manager.
install_dependencies() {
    local dir="$1" stamp
    stamp="$(shasum -a 256 "$dir/package-lock.json" | cut -d' ' -f1)"
    if [[ "$(cat "$current_link/node_modules/.commando-lock" 2>/dev/null)" == "$stamp" ]]; then
        log "Copying dependencies from the running release"
        cp -c -R "$(cd -P "$current_link/node_modules" && pwd)" "$dir/node_modules"
        return 0
    fi
    log "Installing dependencies"
    # A daemon-started rebuild inherits NODE_ENV=production, which makes npm skip
    # devDependencies, and tsc, vite and tsx are all devDependencies.
    (cd "$dir" && npm ci --include=dev --no-audit --no-fund --loglevel=error)
    printf '%s\n' "$stamp" >"$dir/node_modules/.commando-lock"
}

# Builds <commit> into releases/<commit>, unless an earlier rebuild already did.
# Sets release_dir and app_commit.
prepare_release() {
    local commit="$1" partial
    release_dir="$releases_dir/$commit"
    app_commit="$(git -C "$root" log -1 --format=%H "$commit" -- apps/desktop)"
    if [[ -f "$release_dir/dist/build.json" ]]; then
        log "Reusing $release_dir"
        return 0
    fi
    partial="$release_dir.partial"
    rm -rf "$partial"
    mkdir -p "$partial"
    git -C "$root" archive "$commit" | tar -x -C "$partial"
    install_dependencies "$partial"
    log "Building the web UI"
    (cd "$partial" && node_modules/.bin/tsc -b &&
        COMMANDO_BUILD_COMMIT="$commit" COMMANDO_BUILD_APP_COMMIT="$app_commit" node_modules/.bin/vite build --logLevel warn)
    rm -rf "$release_dir"
    mv "$partial" "$release_dir"
}

# Repoints a link inside releases/ in one step: the daemon never sees it missing.
point_link() {
    local link="$1" target="$2"
    ln -sfn "$target" "$link.new"
    mv -fh "$link.new" "$link"
}

current_release() { readlink "$current_link" 2>/dev/null || true; }
previous_release() { readlink "$previous_link" 2>/dev/null || true; }

# Deletes releases other than current and previous, except one a running process
# still uses: a chat host keeps the release it started from until it restarts.
collect_releases() {
    local keep_current keep_previous dir name physical pattern
    keep_current="$(current_release)"
    keep_previous="$(previous_release)"
    for dir in "$releases_dir"/*; do
        [[ -d "$dir" && ! -L "$dir" ]] || continue
        name="${dir##*/}"
        [[ "$name" == "$keep_current" || "$name" == "$keep_previous" ]] && continue
        # Chat hosts name their release by its physical path, which differs when
        # ~/.commando sits behind a symlink, so look for both spellings.
        physical="$(cd -P "$dir" && pwd)" || continue
        pattern="$(printf '%s/\n%s/\n' "$dir" "$physical" | sed 's/[][\\.^$*+?(){}|]/\\&/g' | paste -sd'|' -)"
        if pgrep -f -- "$pattern" >/dev/null 2>&1; then
            log "Keeping ${name:0:8}: a running process still uses it"
            continue
        fi
        rm -rf "$dir"
        log "Removed release ${name:0:8}"
    done
}

xml_escape() {
    printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'
}

# Shared by desktop installation and hub setup's read-only preview. Defaults
# render the same desktop plist; the hub can also point it at its power watcher.
render_agent() {
    local label_xml script_xml env_file_xml state_dir_xml launchd_log_xml
    local agent_script="$script" daemon_command='exec "$0" daemon' log_argument=""
    if (( hub_command )); then
        agent_script="${COMMANDO_HUB_AGENT_SCRIPT:-$script}"
        if [[ -n "${COMMANDO_HUB_LOG_DIR:-}" && -z "${COMMANDO_HUB_AGENT_SCRIPT:-}" ]]; then
            # Carry the hub log path as an explicit daemon argument, so daemon
            # mode need not honour hub environment overrides itself.
            daemon_command='exec "$0" daemon --log-dir "$1"'
            log_argument="
        <string>$(xml_escape "$log_dir")</string>"
        fi
    fi
    label_xml="$(xml_escape "$label")"
    script_xml="$(xml_escape "$agent_script")"
    env_file_xml="$(xml_escape "$env_file")"
    state_dir_xml="$(xml_escape "$state_dir")"
    launchd_log_xml="$(xml_escape "$log_dir/daemon-launchd.log")"
    # The daemon runs rebuild when the user clicks Update, so it needs the same
    # install settings as the Rebuild icon (make_rebuild_icon). Optional ones go
    # in only when set, so values from the login shell still apply.
    local install_env="" name
    if (( ! hub_command )); then
        # Marks the desktop agent, which offers updates (run_daemon). The app may
        # not exist yet when it first starts: install starts the daemon first.
        install_env="
        <key>COMMANDO_RELEASE_DESKTOP</key>
        <string>1</string>"
        for name in COMMANDO_RELEASE_LABEL COMMANDO_DESKTOP_INSTALL_DIR COMMANDO_RELEASE_ICON_DIR COMMANDO_CODESIGN_IDENTITY COMMANDO_RELEASE_ALLOW_WORKTREE; do
            [[ -z "${!name:-}" ]] || install_env+="
        <key>$name</key>
        <string>$(xml_escape "${!name}")</string>"
        done
    fi
    # A login, interactive zsh gives the daemon (and the agents it launches) the
    # same PATH and environment as a terminal. Without ProcessType launchd
    # applies background CPU and I/O limits.
    cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>$label_xml</string>
    <key>ProgramArguments</key>
    <array>
        <string>/bin/zsh</string>
        <string>-lic</string>
        <string>$daemon_command</string>
        <string>$script_xml</string>$log_argument
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>COMMANDO_RELEASE_ENV_FILE</key>
        <string>$env_file_xml</string>
        <key>COMMANDO_RELEASE_STATE_DIR</key>
        <string>$state_dir_xml</string>$install_env
    </dict>
    <key>ProcessType</key>
    <string>Interactive</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
        <key>SuccessfulExit</key>
        <false/>
    </dict>
    <key>ThrottleInterval</key>
    <integer>10</integer>
    <key>StandardOutPath</key>
    <string>$launchd_log_xml</string>
    <key>StandardErrorPath</key>
    <string>$launchd_log_xml</string>
</dict>
</plist>
PLIST
}

# Render and lint before the running agent is unloaded.
write_agent() {
    mkdir -p "$log_dir" "$(dirname "$agent_plist")"
    render_agent >"$agent_plist.new"
    plutil -lint "$agent_plist.new" >/dev/null || { rm -f "$agent_plist.new"; fail "Generated an invalid $agent_plist"; }
}

# Wait for a process other than the one that was running before: the old
# daemon keeps answering while it shuts down.
# With a commit, also wait until the daemon serves that build: launchd keeps
# restarting a daemon that crashes, so "answers" alone can mean the old one.
wait_for_daemon() {
    local previous_pid="${1:-}" commit="${2:-}" pid
    for _ in {1..120}; do
        pid="$(agent_pid)"
        if [[ -n "$pid" && "$pid" != "$previous_pid" ]] &&
            [[ "$(curl -s --max-time 2 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/" || true)" == 200 ]] &&
            { [[ -z "$commit" ]] || curl -s --max-time 2 "http://127.0.0.1:$port/build.json" | grep -q "\"commit\": \"$commit\""; }; then
            return 0
        fi
        sleep 0.5
    done
    log "The daemon did not come up on port $port${commit:+ with ${commit:0:8}}; see $log_dir/daemon.log"
    return 1
}

restart_daemon() {
    [[ -f "$agent_plist" ]] || fail "Missing $agent_plist; run: $script install"
    launchctl enable "$service"
    if agent_loaded; then
        local previous_pid
        previous_pid="$(agent_pid)"
        log "Restarting the daemon"
        launchctl kickstart -k "$service"
        wait_for_daemon "$previous_pid" "${1:-}"
    else
        ensure_port_free
        log "Starting the daemon agent"
        launchctl bootstrap "gui/$(id -u)" "$agent_plist"
        wait_for_daemon "" "${1:-}"
    fi
}

make_rebuild_icon() {
    mkdir -p "$icon_dir"
    rm -rf "$rebuild_icon"
    # %q quotes the path for zsh; the AppleScript string literal then needs \ and " escaped.
    local command applescript
    # Finder launches the icon without install's environment, so carry the effective settings in the command.
    # Optional settings are carried only when set, so values from the login shell still apply.
    local optional="" name
    for name in COMMANDO_CODESIGN_IDENTITY COMMANDO_RELEASE_ALLOW_WORKTREE; do
        [[ -z "${!name:-}" ]] || printf -v optional '%s %s=%q' "$optional" "$name" "${!name}"
    done
    printf -v command 'nohup env COMMANDO_RELEASE_LABEL=%q COMMANDO_RELEASE_STATE_DIR=%q COMMANDO_RELEASE_ENV_FILE=%q COMMANDO_DESKTOP_INSTALL_DIR=%q COMMANDO_RELEASE_ICON_DIR=%q%s %q rebuild >/dev/null 2>&1 &' \
        "$label" "$state_dir" "$env_file" "$install_dir" "$icon_dir" "$optional" "$script"
    applescript="${command//\\/\\\\}"
    applescript="${applescript//\"/\\\"}"
    osacompile -o "$rebuild_icon" -e "do shell script \"/bin/zsh -lic \" & quoted form of \"$applescript\""
    log "Created $rebuild_icon"
}

# A kernel flock on fd 9: it is atomic, and it is released when this shell exits
# or dies, so a crashed rebuild never leaves a stale lock behind. stop takes it
# too, so it can't run while a rebuild is about to restart the daemon.
take_release_lock() {
    mkdir -p "$log_dir" "$(dirname "$rebuild_lock")"
    exec 9>>"$rebuild_lock"
    local held=0
    /usr/bin/perl -MFcntl=:flock -e 'open(my $fh, ">&=", 9) or exit 2; flock($fh, LOCK_EX | LOCK_NB) or exit 1' || held=$?
    if (( held == 1 )); then
        notify "A rebuild is already running"
        fail "A rebuild is already running (pid $(cat "$rebuild_lock" 2>/dev/null)); try again when it finishes"
    fi
    (( held == 0 )) || fail "Could not lock $rebuild_lock (perl exited $held)"
    printf '%s\n' $$ >"$rebuild_lock"
}

finish_rebuild() {
    local status=$?
    (( status == 0 )) || notify "Commando update failed. Log: $rebuild_log"
}

# install also (re)writes the agent once the builds succeed, so a failed first
# install leaves no agent behind to restart at every login.
rebuild() {
    local installing="${1:-}"
    take_release_lock
    trap finish_rebuild EXIT
    exec > >(tee "$rebuild_log") 2>&1

    local commit revision
    commit="$(release_commit)"
    revision="$(git -C "$root" log -1 --format='%h %s' "$commit")"
    log "Rebuilding main at $revision"
    notify "Rebuilding ${revision%% *}…"
    load_env
    agent_loaded || ensure_port_free
    mkdir -p "$releases_dir"
    prepare_release "$commit"
    # The app only changes with apps/desktop; otherwise it stays open and its page reloads.
    local new_app=""
    if [[ ! -d "$app" || "$(cat "$app_commit_file" 2>/dev/null)" != "$app_commit" ]]; then
        build_app "$release_dir"
        new_app=1
    fi
    if [[ -n "$installing" ]]; then
        # Build the plist and icon first, so a failure there leaves the running agent up.
        write_agent
        make_rebuild_icon
    fi

    local old
    old="$(current_release)"
    point_link "$current_link" "$commit"
    if [[ -n "$installing" ]]; then
        unload_agent
        mv -f "$agent_plist.new" "$agent_plist"
    fi
    if ! restart_daemon "$commit"; then
        [[ -z "$new_app" ]] || rm -rf "$(dirname "$app_staging")"
        if [[ -n "$old" && "$old" != "$commit" ]]; then
            point_link "$current_link" "$old"
            restart_daemon "$old" || true
            fail "${commit:0:8} did not start, so Commando is back on ${old:0:8}"
        fi
        # Before the first release the daemon ran from this checkout; go back to that.
        [[ -n "$old" ]] || { rm -f "$current_link"; restart_daemon || true; }
        fail "${commit:0:8} did not start"
    fi
    [[ -z "$old" || "$old" == "$commit" ]] || point_link "$previous_link" "$old"
    [[ -z "$new_app" ]] || install_app "$app_commit"
    [[ -n "$(app_pid)" ]] || open "$app"
    notify "Running ${revision%% *}"
    # `||` also keeps set -e from ending a release that is already up.
    update_control_host "$commit" || log "The remote control app was not updated"
    collect_releases
    log "Done"
}

rollback() {
    take_release_lock
    trap finish_rebuild EXIT
    exec > >(tee "$rebuild_log") 2>&1
    load_env
    local old previous
    old="$(current_release)"
    previous="$(previous_release)"
    [[ -n "$previous" && -d "$releases_dir/$previous" ]] || fail "There is no previous release to go back to"
    log "Rolling back from ${old:0:8} to ${previous:0:8}"
    point_link "$current_link" "$previous"
    if ! restart_daemon "$previous"; then
        point_link "$current_link" "$old"
        restart_daemon "$old" || true
        fail "${previous:0:8} did not start, so Commando stays on ${old:0:8}"
    fi
    point_link "$previous_link" "$old"
    notify "Rolled back to ${previous:0:8}"
    log "Done"
}

run_daemon() {
    load_env
    local log_dir="${1:-$log_dir}"
    mkdir -p "$log_dir"
    local log_file="$log_dir/daemon.log"
    if [[ -f "$log_file" ]] && (( $(stat -f %z "$log_file") > 20 * 1024 * 1024 )); then
        mv "$log_file" "$log_file.1"
    fi
    exec >>"$log_file" 2>&1
    printf '\n[desktop-release] %s starting daemon on port %s\n' "$(date '+%F %T')" "$port"
    # Without a release yet (a headless hub, or before the first rebuild), serve this checkout.
    local release="$root"
    if [[ -e "$current_link" ]]; then
        release="$current_link"
        # Launcher paths and prompts the daemon hands out use this link, not the
        # folder it resolves to, so they outlive the release (server/commando-root.ts).
        export COMMANDO_RELEASE_ROOT="$current_link"
    fi
    cd "$release"
    [[ -f dist/index.html ]] || fail "No built web UI in $release/dist; run: $script rebuild"
    export NODE_ENV=production
    # Lets the UI offer updates when main moves on (server/release-updates.ts).
    # A headless hub has no desktop app for rebuild to install, so it gets no offer.
    # Agents written before the marker existed are recognised by their installed app.
    if [[ -n "${COMMANDO_RELEASE_DESKTOP:-}" || -d "$app" ]]; then
        export COMMANDO_RELEASE_SCRIPT="$script" COMMANDO_RELEASE_REPO="$root" COMMANDO_RELEASE_LOG_DIR="$log_dir"
    fi
    unset COMMANDO_RELEASE_DESKTOP
    exec node_modules/.bin/tsx server/index.ts
}

case "${1:-}" in
    agent-plist) render_agent ;;
    daemon-install)
        # Headless release: reuse the web build, plist and restart machinery,
        # without building, quitting, installing or opening a desktop app.
        require_main_checkout
        take_release_lock
        load_env
        agent_loaded || ensure_port_free
        build_web
        rm -rf "$root/dist"
        mv "$web_staging" "$root/dist"
        write_agent
        unload_agent
        mv -f "$agent_plist.new" "$agent_plist"
        restart_daemon || fail "The daemon did not start"
        ;;
    daemon-uninstall)
        take_release_lock
        launchctl disable "$service"
        unload_agent
        rm -f "$agent_plist" "$agent_plist.new"
        ;;
    install)
        require_main_checkout
        ensure_env_file
        rebuild installing
        ;;
    rebuild)
        # The agent and the Rebuild icon run this checkout's script.
        require_main_checkout
        rebuild
        ;;
    rollback)
        require_main_checkout
        rollback
        ;;
    start)
        load_env
        if agent_loaded; then wait_for_daemon; else restart_daemon; fi || fail "The daemon did not start"
        open "$app"
        ;;
    stop)
        take_release_lock
        quit_app
        # Disabling persists across logins, so the agent stays off until start.
        launchctl disable "$service"
        unload_agent
        log "Stopped the release daemon and app"
        ;;
    daemon)
        if (( $# > 1 )); then
            [[ $# == 3 && "$2" == --log-dir ]] || fail "Usage: $script daemon [--log-dir <path>]"
            run_daemon "$3"
        else
            run_daemon
        fi
        ;;
    *)
        sed -n '2,/^[^#]/p' "$script" | sed -e '$d' -e 's/^# \{0,1\}//'
        exit 2
        ;;
esac
