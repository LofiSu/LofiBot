#!/bin/sh
set -eu

if [ "$(uname -s)" != "Darwin" ]; then
    echo "The macOS bundle must be built on macOS." >&2
    exit 1
fi

desktop_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
node_bin=$(node -p "process.execPath")
node_dir=$(dirname "$node_bin")
cd "$desktop_dir/.."
pnpm build
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$desktop_dir/target}"
cargo build --locked --manifest-path "$desktop_dir/Cargo.toml"
if [ ! -x "$CARGO_TARGET_DIR/debug/lofibot-desktop" ]; then
    echo "The native build did not produce a runnable executable." >&2
    exit 1
fi

app="$desktop_dir/target/LofiBot.app"
mkdir -p "$desktop_dir/target"
staging=$(mktemp -d "$desktop_dir/target/.lofibot-bundle.XXXXXX")
publish_lock=
cleanup() {
    if [ -n "$publish_lock" ]; then
        if [ ! -e "$app" ] && [ -e "$staging/previous.app" ]; then
            mv "$staging/previous.app" "$app" || :
        fi
        rmdir "$publish_lock"
    fi
    if [ ! -e "$staging/previous.app" ] || [ -e "$app" ]; then
        rm -rf "$staging"
    fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
built_app="$staging/LofiBot.app"
bundle="$built_app/Contents"
mkdir -p "$bundle/MacOS" "$bundle/Resources"
backend="$bundle/Resources/backend"
mkdir -p "$backend/bin"
cp -c "$node_bin" "$backend/bin/node"
cp "$node_dir/../LICENSE" "$backend/NODE-LICENSE"
cp "$desktop_dir/../LICENSE" "$backend/LOFIBOT-LICENSE"
cp "$desktop_dir/THIRD_PARTY_NOTICES.md" "$bundle/Resources/THIRD_PARTY_NOTICES.md"
cp "$desktop_dir/../package.json" "$desktop_dir/../pnpm-lock.yaml" "$backend/"
cp -R "$desktop_dir/../dist" "$backend/"
pnpm --dir "$backend" install --prod --frozen-lockfile --ignore-scripts \
    --config.node-linker=isolated --config.virtual-store-dir=node_modules/.pnpm \
    --config.package-import-method=copy
iconset="$staging/LofiBot.iconset"
mkdir "$iconset"
for size in 16 32 128 256 512; do
    sips -z "$size" "$size" "$desktop_dir/assets/app-icon.png" --out "$iconset/icon_${size}x${size}.png" >/dev/null
    double=$((size * 2))
    sips -z "$double" "$double" "$desktop_dir/assets/app-icon.png" --out "$iconset/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$iconset" -o "$bundle/Resources/LofiBot.icns"
cp -c "$CARGO_TARGET_DIR/debug/lofibot-desktop" "$bundle/MacOS/lofibot-desktop"
cat > "$backend/launch-cli" <<'CLI'
#!/bin/sh
set -eu
backend=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
: "${LOFIBOT_HOME:=$HOME/Library/Application Support/LofiBot/Agent}"
case "$LOFIBOT_HOME" in
    /*) ;;
    *) LOFIBOT_HOME="$(pwd)/$LOFIBOT_HOME" ;;
esac
export LOFIBOT_HOME
# The bundled backend can sit inside a source checkout during local development.
cd /
exec "$backend/bin/node" "$backend/dist/cli/main.js" "$@"
CLI
chmod +x "$backend/launch-cli"
cat > "$bundle/MacOS/launch" <<'LAUNCH'
#!/bin/sh
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
: "${LOFIBOT_DESKTOP_CLI:=$here/../Resources/backend/launch-cli}"
# Rust resolves the project catalog before starting the backend.
: "${LOFIBOT_HOME:=$HOME/Library/Application Support/LofiBot/Agent}"
case "$LOFIBOT_HOME" in
    /*) ;;
    *) LOFIBOT_HOME="$(pwd)/$LOFIBOT_HOME" ;;
esac
export LOFIBOT_DESKTOP_CLI LOFIBOT_HOME
exec "$here/lofibot-desktop" "$@"
LAUNCH
chmod +x "$bundle/MacOS/launch"
cat > "$bundle/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>launch</string>
  <key>CFBundleIdentifier</key><string>com.lofisu.lofibot.desktop</string>
  <key>CFBundleName</key><string>LofiBot</string>
  <key>CFBundleIconFile</key><string>LofiBot.icns</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST
codesign --force --sign - "$bundle/MacOS/lofibot-desktop"
codesign --force --sign - "$built_app"
codesign --verify --deep --strict "$built_app"
"$backend/launch-cli" --version
# Verify the staged executable before replacing a previously usable bundle.
"$bundle/MacOS/launch" --scene example --tree "$staging/window.json"
grep -qF 'Conversations' "$staging/window.json"
lock="$desktop_dir/target/.lofibot-bundle-publish"
if ! mkdir "$lock"; then
    echo "Another build is publishing the macOS bundle." >&2
    exit 1
fi
publish_lock="$lock"
if [ -e "$app" ]; then
    mv "$app" "$staging/previous.app"
fi
mv "$built_app" "$app"
printf '%s\n' "$app"
