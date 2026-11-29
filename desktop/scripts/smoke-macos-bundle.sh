#!/bin/sh
set -eu

if [ "$(uname -s)" != "Darwin" ]; then
    echo "The macOS bundle smoke test must run on macOS." >&2
    exit 1
fi

desktop_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
source_app=${1:-"$desktop_dir/target/LofiBot.app"}
test -d "$source_app/Contents" || {
    echo "Build the LofiBot bundle before running its smoke test." >&2
    exit 1
}

app_minimum=$(plutil -extract LSMinimumSystemVersion raw "$source_app/Contents/Info.plist")
native_minimum=$(xcrun vtool -show-build "$source_app/Contents/MacOS/lofibot-desktop" | awk '$1 == "minos" { print $2 }')
if [ "$app_minimum" != "13.0" ] || [ "$native_minimum" != "$app_minimum" ]; then
    echo "Expected macOS 13.0 deployment metadata in both Info.plist and the native executable." >&2
    exit 1
fi

previous_app=
if [ "$#" -ge 2 ]; then
    previous_app=$(CDPATH= cd -- "$2" && pwd)
    if [ ! -x "$previous_app/Contents/Resources/backend/launch-cli" ] ||
        [ ! -x "$previous_app/Contents/MacOS/launch" ]; then
        echo "The previous app must be a portable LofiBot bundle with the bundled Node launcher." >&2
        exit 1
    fi
fi

scratch=$(mktemp -d "${TMPDIR:-/tmp}/lofibot-bundle-smoke.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
app="$scratch/Relocated LofiBot.app"
test_home="$scratch/home"
mkdir "$test_home"
# APFS clone copies keep the relocation test inexpensive and preserve symlinks.
cp -cR "$source_app" "$app"

launcher="${previous_app:-$app}/Contents/Resources/backend/launch-cli"
printf '%s\n' '{"text":"Please investigate and write a note"}' |
    env -i PATH=/usr/bin:/bin HOME="$test_home" LOFIBOT_ALLOW_MOCK_FIXTURE=1 \
        LOFIBOT_DESKTOP_PROTOCOL=1 LOFIBOT_DESKTOP_CONVERSATION=smoke-restore "$launcher" desktop-bridge > "$scratch/bridge.jsonl"
grep -qF '"type":"hello"' "$scratch/bridge.jsonl"
grep -qF '"type":"model","text":"Offline fixture"' "$scratch/bridge.jsonl"
grep -qF '"type":"reply","text":"ready: investigation recorded"' "$scratch/bridge.jsonl"
test -s "$test_home/Library/Application Support/LofiBot/Agent/lofibot.db"
test ! -e "$app/Contents/Resources/backend/.lofibot"

if [ -n "$previous_app" ]; then
    cp -cR "$test_home" "$scratch/before-upgrade"
fi

mkdir "$scratch/unrelated"
(
    cd "$scratch/unrelated"
    env -i PATH=/usr/bin:/bin HOME="$test_home" LOFIBOT_ALLOW_MOCK_FIXTURE=1 \
        LOFIBOT_DESKTOP_CONVERSATION=smoke-restore "$app/Contents/MacOS/launch" \
        --settle --tree "$scratch/window.json"
)
grep -qF 'Conversations' "$scratch/window.json"
grep -qF 'Please investigate and write a note' "$scratch/window.json"
grep -qF 'ready: investigation recorded' "$scratch/window.json"
test ! -e "$scratch/unrelated/.lofibot"
if [ -n "$previous_app" ]; then
    printf '%s\n' '{"text":"Please investigate and write a post-upgrade note"}' |
        env -i PATH=/usr/bin:/bin HOME="$test_home" LOFIBOT_ALLOW_MOCK_FIXTURE=1 \
            LOFIBOT_DESKTOP_PROTOCOL=1 LOFIBOT_DESKTOP_CONVERSATION=smoke-restore \
            "$app/Contents/Resources/backend/launch-cli" desktop-bridge > "$scratch/upgraded-bridge.jsonl"
    grep -qF '"type":"reply","text":"ready: investigation recorded"' "$scratch/upgraded-bridge.jsonl"
    env -i PATH=/usr/bin:/bin HOME="$test_home" LOFIBOT_ALLOW_MOCK_FIXTURE=1 \
        LOFIBOT_DESKTOP_CONVERSATION=smoke-restore "$previous_app/Contents/MacOS/launch" \
        --settle --tree "$scratch/rollback-window.json"
    grep -qF 'Please investigate and write a note' "$scratch/rollback-window.json"
    grep -qF 'Please investigate and write a post-upgrade note' "$scratch/rollback-window.json"
    echo 'Upgrade and rollback preserved conversation history.'
fi

empty_home="$scratch/empty-home"
mkdir "$empty_home"
env -i PATH=/usr/bin:/bin HOME="$empty_home" "$app/Contents/MacOS/launch" \
    --settle --tree "$scratch/missing-model-window.json"
grep -qF "No usable desktop model configuration." "$scratch/missing-model-window.json"
grep -qF "No active model" "$scratch/missing-model-window.json"
if grep -qF "Offline fixture" "$scratch/missing-model-window.json"; then
    echo "The application enabled the offline fixture without an explicit request." >&2
    exit 1
fi

echo 'Relocated native window, bundled Node bridge, and restored user state verified.'
