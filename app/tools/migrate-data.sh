#!/bin/bash
set -euo pipefail
umask 077

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)

fail() {
    printf '%s\n' "$1" >&2
    exit 1
}

if [[ "${1:-}" == --help ]]; then
    exec cat -- "$script_dir/MIGRATION.md"
fi
(( $# == 0 )) || fail "Run this script without arguments or use --help."
(( EUID == 0 )) || fail "Run this script with sudo to read the source and set ownership on the copied data."

app_root="${SILLYTAVERN_APP_ROOT:-/var/apps/sillytavern}"
export TRIM_APPDEST="$app_root/target" TRIM_PKGVAR="$app_root/var"
node_bin="${SILLYTAVERN_NODE_BIN:-/var/apps/nodejs_v22/target/bin/node}"
[[ -x "$node_bin" ]] || fail "Install or repair Node.js v22 in App Center."
[[ -f "$app_root/cmd/main" && -d "$TRIM_PKGVAR" ]] ||
    fail "Install SillyTavern in App Center before migrating data."

share_paths="${TRIM_DATA_SHARE_PATHS:-}"
share_dir="${share_paths%%:*}"
if [[ -z "$share_dir" ]]; then
    share_dir="$app_root/shares/sillytavern"
    if [[ ! -d "$share_dir" ]]; then
        share_dir="$app_root/share/sillytavern"
    fi
fi
[[ -d "$share_dir" ]] ||
    fail "The installed app's shared directory is missing. Check the SillyTavern app resources in App Center."
[[ -d "$share_dir/data" && ! -L "$share_dir/data" ]] ||
    fail "Expected a real data directory at $share_dir/data. Initialize the app in App Center, then stop it."
if ! runuser -u sillytavern -- test -r "$share_dir/data" -a -w "$share_dir/data" -a -x "$share_dir/data"; then
    fail "The sillytavern package user needs read and write access to $share_dir/data. Check the directory owner and app share permissions."
fi

exec 9>>"$TRIM_PKGVAR/lifecycle.lock"
flock -n -x 9 || fail "An app operation is in progress. Wait for it to finish in App Center."
if bash "$app_root/cmd/main" status; then
    fail "Stop SillyTavern in App Center before migrating data."
else
    status=$?
    (( status == 3 )) || fail "Could not verify the app status. Check the installation in App Center."
fi

exec "$node_bin" "$script_dir/migrate-data.mjs" "$share_dir/data" "$(id -u sillytavern)" "$(id -g sillytavern)"
