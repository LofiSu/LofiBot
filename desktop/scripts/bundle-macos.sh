#!/bin/sh
set -eu

if [ "$(uname -s)" != "Darwin" ]; then
    echo "The macOS bundle must be built on macOS." >&2
    exit 1
fi

desktop_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
node_dir=$(dirname "$(command -v node)")
cd "$desktop_dir/.."
repo_dir=$(pwd)
pnpm build
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$desktop_dir/target}"
cargo build --locked --manifest-path "$desktop_dir/Cargo.toml"

app="$desktop_dir/target/LofiBot.app"
bundle="$app/Contents"
mkdir -p "$bundle/MacOS" "$bundle/Resources"
icon_dir=$(mktemp -d)
trap 'rm -rf "$icon_dir"' EXIT
iconset="$icon_dir/LofiBot.iconset"
mkdir "$iconset"
for size in 16 32 128 256 512; do
    sips -z "$size" "$size" "$desktop_dir/assets/app-icon.png" --out "$iconset/icon_${size}x${size}.png" >/dev/null
    double=$((size * 2))
    sips -z "$double" "$double" "$desktop_dir/assets/app-icon.png" --out "$iconset/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$iconset" -o "$bundle/Resources/LofiBot.icns"
cp "$CARGO_TARGET_DIR/debug/lofibot-desktop" "$bundle/MacOS/lofibot-desktop"
printf '%s\n' "$node_dir" > "$bundle/Resources/node-dir"
printf '%s\n' "$repo_dir" > "$bundle/Resources/repo-dir"
cat > "$bundle/MacOS/launch" <<'LAUNCH'
#!/bin/sh
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PATH="$(cat "$here/../Resources/node-dir"):$PATH"
export PATH
cd "$(cat "$here/../Resources/repo-dir")"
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
printf '%s\n' "$app"
