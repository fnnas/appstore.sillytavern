#!/bin/bash
set -euo pipefail

repo_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
source "$repo_dir/versions.env"
[[ "$target_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
[[ "$this_pack_manifest_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+-[0-9]+$ ]]

for tool in curl node npm patch python3 tar md5sum sha256sum; do
    command -v "$tool" >/dev/null || { printf 'Missing command: %s\n' "$tool" >&2; exit 1; }
done
node -e 'if (!process.version.startsWith("v22.")) throw new Error("Use Node.js 22 to match the fnOS runtime.")'

cache_dir="${CACHE_DIR:-$repo_dir/tmp/downloads}"
dist_dir="${DIST_DIR:-$repo_dir/dist}"
mkdir -p -- "$cache_dir" "$dist_dir"
cache_dir=$(cd -- "$cache_dir" && pwd)
dist_dir=$(cd -- "$dist_dir" && pwd)
build_dir=$(mktemp -d "${TMPDIR:-/tmp}/sillytavern-fpk.XXXXXXXX")
trap 'rm -rf -- "$build_dir"' EXIT

archive="$cache_dir/SillyTavern-$target_version.tar.gz"
verify_source() {
    printf '%s  %s\n' "$source_sha256" "$1" | sha256sum --check --status
}
if [[ ! -f "$archive" ]] || ! verify_source "$archive"; then
    curl --fail --silent --show-error --location --retry 3 --connect-timeout 30 \
        --output "$build_dir/source.tar.gz" \
        "https://codeload.github.com/SillyTavern/SillyTavern/tar.gz/refs/tags/$target_version"
    verify_source "$build_dir/source.tar.gz" || { echo "Source archive SHA-256 mismatch." >&2; exit 1; }
    mv -f -- "$build_dir/source.tar.gz" "$archive"
fi

upstream="$build_dir/upstream"
stage="$build_dir/package"
runtime="$build_dir/target"
app_dir="$runtime/sillytavern"
mkdir -p -- "$upstream" "$stage/wizard" "$app_dir" "$runtime/ui/images"
tar -xzf "$archive" --strip-components=1 --no-same-owner -C "$upstream"
[[ $(node -p 'require(process.argv[1]).version' "$upstream/package.json") == "$target_version" ]]
for name in persistent-state gateway gateway-media gateway-accounts gateway-import browser-cache frontend-build; do
    patch --batch --forward --fuzz=0 --no-backup-if-mismatch -d "$upstream" -p1 -i "$repo_dir/patches/$name.patch"
done
node "$repo_dir/scripts/check-login-locales.mjs" "$upstream/src/endpoints/users-public.js"

cp -a -- "$repo_dir/package/." "$stage/"
cp -a -- "$upstream"/{default,public,src,LICENSE,package.json,package-lock.json,.npmrc,server.js,webpack.config.js} "$app_dir/"
cp -- "$repo_dir/app/"*.mjs "$app_dir/"
cp -a -- "$repo_dir/app/tools" "$app_dir/"
cp -- "$repo_dir/app/public/"*.js "$app_dir/public/scripts/"

# Pin the official SDK package. The browser loads it from the application, not a CDN.
curl --fail --silent --show-error --location --retry 3 --connect-timeout 30 \
    --output "$build_dir/trim-web-app.tgz" \
    'https://registry.npmjs.org/@trimjs/web-app/-/web-app-0.7.0.tgz'
printf '%s  %s\n' 'fbb0704664e9a5d23887183fb2132606e4fcd445b55d689840f2bb015fedb86a' \
    "$build_dir/trim-web-app.tgz" | sha256sum --check --status
tar -xOzf "$build_dir/trim-web-app.tgz" package/dist/index.js > "$app_dir/public/lib/trim-web-app.js"
cp -- "$repo_dir/app/ui/config" "$runtime/ui/"
cp -- "$stage/ICON.PNG" "$runtime/ui/images/icon_64.png"
cp -- "$stage/ICON_256.PNG" "$runtime/ui/images/icon_256.png"

find "$stage" "$runtime" -type d -exec chmod 755 {} +
find "$stage" "$runtime" -type f -exec chmod 644 {} +
chmod 755 "$stage"/cmd/*
chmod 755 "$app_dir/tools/migrate-data.sh"

(
    cd "$app_dir"
    npm ci --omit=dev --ignore-scripts --no-audit --no-fund
    cp -- "$repo_dir/scripts/"{gateway-assets.mjs,build-runtime.mjs} .
    node gateway-assets.mjs
    node build-runtime.mjs "$build_dir/sourcemaps"
    rm -- gateway-assets.mjs build-runtime.mjs
)
# platform=all requires an architecture-independent payload. Reject native binaries
# and platform-specific installed npm dependencies if a later update adds them.
python3 - "$app_dir" <<'PY'
import json
from pathlib import Path
import sys

root = Path(sys.argv[1])
lock = json.loads((root / "package-lock.json").read_text(encoding="utf-8"))
for name, metadata in lock["packages"].items():
    if name and (root / name).exists() and any(key in metadata for key in ("os", "cpu", "libc")):
        raise SystemExit(f"Platform-specific npm dependency installed: {name}")
for file in root.rglob("*"):
    if file.is_file():
        with file.open("rb") as stream:
            magic = stream.read(4)
        if magic == b"\x7fELF" or file.suffix == ".node":
            raise SystemExit(f"Native binary found in universal payload: {file}")
PY

sed -i "s/@PACKAGE_VERSION@/$this_pack_manifest_version/g" "$stage/manifest"
sed -i "s/@UPSTREAM_VERSION@/$target_version/g" "$stage"/i18n/*

tar --sort=name --owner=0 --group=0 --numeric-owner -czf "$stage/app.tgz" -C "$runtime" .
app_checksum=$(md5sum "$stage/app.tgz")
printf 'checksum=%s\n' "${app_checksum%% *}" >> "$stage/manifest"

output_name="appstore.sillytavern.$this_pack_manifest_version.all.fpk"
maps_name="appstore.sillytavern.$this_pack_manifest_version.sourcemaps.tar.gz"
# The outer tar contains the metadata and app.tgz at its root, matching fnpack.
tar --sort=name --owner=0 --group=0 --numeric-owner -czf "$build_dir/$output_name" -C "$stage" \
    app.tgz cmd config ICON.PNG ICON_256.PNG manifest wizard i18n
mv -- "$build_dir/$output_name" "$dist_dir/$output_name"
cd "$dist_dir"
sha256sum "$output_name" > "$output_name.sha256"
cp -- "$output_name.sha256" "$build_dir/sourcemaps/"
tar --sort=name --owner=0 --group=0 --numeric-owner -czf "$build_dir/$maps_name" -C "$build_dir/sourcemaps" .
mv -- "$build_dir/$maps_name" "$dist_dir/$maps_name"
sha256sum "$maps_name" > "$maps_name.sha256"
printf 'Built %s/%s\n' "$dist_dir" "$output_name" "$dist_dir" "$maps_name"
