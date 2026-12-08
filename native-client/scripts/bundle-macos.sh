#!/bin/sh
set -eu
client_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
repo_dir=$(dirname "$client_dir")
node_bin=$(node -p 'process.execPath')
cd "$repo_dir"
node scripts/clean-build.mjs
./node_modules/.bin/tsc -p tsconfig.build.json
node --import tsx scripts/copy-assets.ts
node scripts/build-client.mjs
cd "$client_dir"
cargo build --locked --bins
for binary in target/debug/nsh-app-lofibot target/debug/lofibot-native-worker; do
    if ! file -b "$binary" | grep -q 'Mach-O.*executable'; then
        printf 'Invalid macOS executable: %s\n' "$binary" >&2
        exit 1
    fi
done
app="$client_dir/target/macos/LofiBot.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
install -m 755 target/debug/nsh-app-lofibot "$app/Contents/MacOS/lofibot.new"
mv -f "$app/Contents/MacOS/lofibot.new" "$app/Contents/MacOS/lofibot"
cp target/debug/lofibot-native-worker "$app/Contents/MacOS/lofibot-native-worker"
cp assets/lofibot.png "$app/Contents/Resources/lofibot.png"
sips -s format icns -z 512 512 assets/app-icon.png --out "$app/Contents/Resources/LofiBot.icns" >/dev/null
# A development bundle uses this checkout's backend and installed Node.
# It resolves exactly the same profile as the CLI and dsh plugin.
cat > "$app/Contents/Resources/launch-cli" <<CLI
#!/bin/sh
exec "$node_bin" "$repo_dir/dist/cli/main.js" "\$@"
CLI
cat > "$app/Contents/MacOS/launch" <<'LAUNCH'
#!/bin/sh
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
export LOFIBOT_DESKTOP_CLI="$here/../Resources/launch-cli"
export LOFIBOT_NATIVE_WORKER_BIN="$here/lofibot-native-worker"
exec "$here/lofibot"
LAUNCH
chmod +x "$app/Contents/Resources/launch-cli" "$app/Contents/MacOS/launch"
cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>launch</string>
<key>CFBundleIdentifier</key><string>com.lofisu.lofibot.desktop</string>
<key>CFBundleName</key><string>LofiBot</string>
<key>CFBundleIconFile</key><string>LofiBot.icns</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSMinimumSystemVersion</key><string>14.0</string>
</dict></plist>
PLIST
printf '%s\n' "$app"
