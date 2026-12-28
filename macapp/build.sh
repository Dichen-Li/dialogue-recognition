#!/bin/zsh
# Build Dialogue Recognition.app: build.sh <project_root> <output_dir>
set -eu
here=${0:A:h}; root=${1:A}; out=${2:A}
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
app="$work/Dialogue Recognition.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources" "$work/i.iconset"
swiftc -target arm64-apple-macosx14.0 -O -module-cache-path "$work/cache" -o "$app/Contents/MacOS/transcriber" "$here/main.swift"
swiftc -target arm64-apple-macosx14.0 -module-cache-path "$work/cache" -o "$work/icon" "$here/icon.swift"
"$work/icon" "$work/i.iconset"
iconutil -c icns -o "$app/Contents/Resources/AppIcon.icns" "$work/i.iconset"
cat > "$app/Contents/Info.plist" <<'P'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleName</key><string>Dialogue Recognition</string>
<key>CFBundleDisplayName</key><string>Dialogue Recognition</string>
<key>CFBundleIdentifier</key><string>local.transcriber.app</string>
<key>CFBundleExecutable</key><string>transcriber</string>
<key>CFBundleIconFile</key><string>AppIcon</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>2.0</string>
<key>CFBundleVersion</key><string>2</string>
<key>CFBundleDevelopmentRegion</key><string>en</string>
<key>LSMinimumSystemVersion</key><string>14.0</string>
<key>LSApplicationCategoryType</key><string>public.app-category.productivity</string>
<key>NSHighResolutionCapable</key><true/>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
<key>NSDocumentsFolderUsageDescription</key><string>Recordings, transcripts and the app’s models are kept in your Documents folder.</string>
<key>NSDownloadsFolderUsageDescription</key><string>Used to import recordings and save exported files.</string>
<key>NSDesktopFolderUsageDescription</key><string>Used to import recordings and save exported files.</string>
<key>CFBundleDocumentTypes</key><array><dict>
<key>CFBundleTypeName</key><string>Recording</string>
<key>CFBundleTypeRole</key><string>Viewer</string>
<key>LSHandlerRank</key><string>Alternate</string>
<key>LSItemContentTypes</key><array><string>public.audio</string><string>public.movie</string></array>
</dict></array>
</dict></plist>
P
plutil -insert ProjectRoot -string "$root" "$app/Contents/Info.plist"
plutil -lint -s "$app/Contents/Info.plist"
codesign --force --sign - "$app"
codesign --verify --strict "$app"
mkdir -p "$out"
rm -rf "$out/Dialogue Recognition.app"
ditto "$app" "$out/Dialogue Recognition.app"
echo "$out/Dialogue Recognition.app"
