#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
app=build/EchoLine.app
bash models.sh
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp -R en.lproj ja.lproj build/models/*.mlmodelc "$app/Contents/Resources/"
cp ModelCredits.txt "$app/Contents/Resources/"
cp EchoLine.icns "$app/Contents/Resources/"
cp Info.plist "$app/Contents/"
xcrun swiftc -O -swift-version 5 -target arm64-apple-macosx26.0 Sources/*.swift -o "$app/Contents/MacOS/EchoLine"
codesign --force --sign - "$app"
codesign --verify --strict "$app"
