#!/bin/sh
set -eu
[ "$(uname -s)" = Darwin ] || { echo 'Requires macOS' >&2; exit 1; }
desktop_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
source_app=${1:-"$desktop_dir/target/LofiBot.app"}
scratch=$(mktemp -d "/private/tmp/lofibot-bundle-smoke.XXXXXX")
scratch=$(CDPATH= cd -- "$scratch" && pwd -P)
cleanup() {
    if [ -x "$scratch/Relocated LofiBot.app/Contents/Resources/backend/launch-cli" ]; then
        env -i PATH=/usr/bin:/bin HOME="$scratch/home" LOFIBOT_HOME="$scratch/profile" "$scratch/Relocated LofiBot.app/Contents/Resources/backend/launch-cli" client --stop >/dev/null 2>&1 || :
    fi
    rm -rf "$scratch"
}
trap cleanup EXIT
app="$scratch/Relocated LofiBot.app"
cp -cR "$source_app" "$app"
codesign --verify --deep --strict "$app"
[ "$(plutil -extract LSMinimumSystemVersion raw "$app/Contents/Info.plist")" = 13.0 ]
native_minimum=$(xcrun vtool -show-build "$app/Contents/MacOS/lofibot-desktop" | awk '$1 == "minos" { print $2 }')
[ "$native_minimum" = 13.0 ]
mkdir "$scratch/home" "$scratch/project"
printf '%s\n' '{"op":"files","path":""}' | env -i PATH=/usr/bin:/bin HOME="$scratch/home" LOFIBOT_HOME="$scratch/profile" "$app/Contents/MacOS/launch" --native-worker "$scratch/project" > "$scratch/native.json"
grep -qF '"ok":true' "$scratch/native.json"
# Discovery must start/attach the same profile backend from outside the checkout.
cd /
env -i PATH=/usr/bin:/bin HOME="$scratch/home" LOFIBOT_HOME="$scratch/profile" LOFIBOT_ALLOW_MOCK_FIXTURE=1 "$app/Contents/Resources/backend/launch-cli" client --connect > "$scratch/connection.json"
"$app/Contents/Resources/backend/bin/node" --input-type=module - "$scratch/connection.json" <<'JS'
import fs from 'node:fs';
const connection = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
if (connection.version !== 1 || !connection.token) throw Error('Invalid discovery');
const url = new URL(connection.address);
if (url.hostname !== '127.0.0.1' || url.protocol !== 'http:') throw Error('Invalid origin');
const response = await fetch(new URL('/api/bots', url), {headers: {authorization: 'Bearer ' + connection.token}});
if (!response.ok || !Array.isArray((await response.json()).bots)) throw Error('Shared Bot API unavailable');
JS
printf '%s\n' 'Relocated worker, bundled CLI discovery and authenticated shared backend verified.'
