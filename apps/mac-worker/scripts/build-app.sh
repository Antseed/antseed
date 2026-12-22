#!/bin/bash
# Builds "Antseed Colony.app".
#
#   SIGN_IDENTITY="Developer ID Application: … (TEAMID)"  sign, notarize and package with scripts/sign-app.sh
#                                                          (PROVISIONING_PROFILE, NOTARY_*, DMG: see there)
#   UPDATES=1                                              point Sparkle at the release appcast (release builds only)
#   REQUIRE_PAY_PAGE=1                                     fail without the payments page build (CI, releases)
#   TENSORFOLD_DIR=path/to/tensorfold-tree                 bundle this unpacked engine (bin/, lib/ and the
#                                                          notices, as a release archive holds them) in place
#                                                          of the pinned release: development builds only
#   SIGN_LATER=1                                           stop before signing: scripts/sign-app.sh signs the
#                                                          app later (releases sign on a separate runner)
#
# The version comes from ../VERSION; BUILD_NUMBER (default: the commit count) is CFBundleVersion.
#
# Without SIGN_IDENTITY the app is ad-hoc signed and attests not hardened. A signed build attests hardened
# only while its engine runs confidential (docs/protocol/colony-pool.md, "Hardened Macs").
set -euo pipefail
cd "$(dirname "$0")/.."

BUNDLE_ID=com.antseed.colony
VERSION=$(tr -d '[:space:]' < VERSION)
BUILD_NUMBER=${BUILD_NUMBER:-$(git rev-list --count HEAD 2>/dev/null || echo 1)}
# Automatic updates (Sparkle): the feed every release refreshes, and the public half of the key
# its updates are signed with (the private half is the SPARKLE_ED_PRIVATE_KEY release secret).
SPARKLE_FEED=https://github.com/Antseed/antseed/releases/download/colony-latest/appcast.xml
SPARKLE_PUBLIC_KEY=TKOtrTgOdmDTXXUn4sRqsdAdfg6kIbNCql7NJ8xahzo=
APP="${OUT:-build/Antseed Colony.app}"
# The inference engine (https://github.com/ashhart/TensorFold), pinned by hash.
TENSORFOLD_VERSION=1.4.2
TENSORFOLD_SHA256=07cb4a58f1de143aa5a8e353298a2c1648630d819ab54e8f1daacf593fbed9be

swift build -c release --arch arm64 --product AntseedMacWorker
PRODUCTS=$(swift build -c release --arch arm64 --show-bin-path)

TENSORFOLD=tensorfold-$TENSORFOLD_VERSION-macos-arm64
mkdir -p build
if [ -n "${TENSORFOLD_DIR:-}" ]; then
  if [ -n "${SIGN_IDENTITY:-}${SIGN_LATER:-}" ]; then
    echo "error: TENSORFOLD_DIR is for development builds; a signed build bundles the pinned release" >&2
    exit 1
  fi
  echo "warning: bundling the engine in $TENSORFOLD_DIR, not TensorFold $TENSORFOLD_VERSION" >&2
  TENSORFOLD=tensorfold-local
  rm -rf "build/$TENSORFOLD"
  cp -R "$TENSORFOLD_DIR" "build/$TENSORFOLD"
else
  if [ ! -f "build/$TENSORFOLD.tar.gz" ]; then
    curl -fL --retry 3 -o "build/$TENSORFOLD.tar.gz.part" "https://github.com/ashhart/TensorFold/releases/download/v$TENSORFOLD_VERSION/$TENSORFOLD.tar.gz"
    mv "build/$TENSORFOLD.tar.gz.part" "build/$TENSORFOLD.tar.gz"
  fi
  shasum -a 256 -c <<<"$TENSORFOLD_SHA256  build/$TENSORFOLD.tar.gz"
  rm -rf "build/$TENSORFOLD"
  tar -xzf "build/$TENSORFOLD.tar.gz" -C build
fi

rm -rf "$APP"
ENGINE="$APP/Contents/Helpers/tensorfold"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/tensorfold-licenses" "$APP/Contents/Frameworks" "$ENGINE"
cp "$PRODUCTS/AntseedMacWorker" "$APP/Contents/MacOS/"
# Sparkle, linked dynamically: embedded in Contents/Frameworks, found through the executable's rpath.
cp -R "$PRODUCTS/Sparkle.framework" "$APP/Contents/Frameworks/"
install_name_tool -add_rpath @executable_path/../Frameworks "$APP/Contents/MacOS/AntseedMacWorker"
# Dependencies' resource bundles (CryptoSwift's privacy manifest), when the build made any.
shopt -s nullglob
BUNDLES=("$PRODUCTS"/*.bundle)
shopt -u nullglob
if ((${#BUNDLES[@]})); then cp -R "${BUNDLES[@]}" "$APP/Contents/Resources/"; fi
cp -R "build/$TENSORFOLD/bin" "build/$TENSORFOLD/lib" "$ENGINE/"
# From the desktop app: the panel's ant (one per status), the menu bar mark and the app icon.
cp -R Resources/mascot Resources/menubar.png Resources/AppIcon.icns "$APP/Contents/Resources/"
# The Antseed payments page (apps/payments web build): the app serves it on 127.0.0.1 so the owner's
# wallet can link to this Mac and claim, in the browser. build:web:standalone builds the workspace
# packages it imports first, so it works from a fresh checkout.
PAY_WEB=../payments/dist/web
PAY_BUILD="pnpm --filter @antseed/payments run build:web:standalone"
if [ -f "$PAY_WEB/index.html" ]; then
  cp -R "$PAY_WEB" "$APP/Contents/Resources/pay"
elif [ -n "${REQUIRE_PAY_PAGE:-}" ]; then
  echo "error: build the payments page first, from the repository root: $PAY_BUILD" >&2
  exit 1
else
  echo "warning: no payments page ($PAY_BUILD, from the repository root): Link wallet and Claim won't open" >&2
fi
cp -R "build/$TENSORFOLD/LICENSE" "build/$TENSORFOLD/NOTICE" "build/$TENSORFOLD/THIRD_PARTY_NOTICES.md" "build/$TENSORFOLD/LICENSES" "$APP/Contents/Resources/tensorfold-licenses/"
SPARKLE_PLIST=""
if [ -n "${UPDATES:-}" ]; then
  SPARKLE_PLIST="<key>SUFeedURL</key><string>$SPARKLE_FEED</string>
<key>SUPublicEDKey</key><string>$SPARKLE_PUBLIC_KEY</string>
<key>SUEnableAutomaticChecks</key><true/>
<key>SUScheduledCheckInterval</key><integer>86400</integer>"
fi
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleName</key><string>Antseed Colony</string>
<key>CFBundleIconFile</key><string>AppIcon</string>
<key>CFBundleIdentifier</key><string>$BUNDLE_ID</string>
<key>CFBundleExecutable</key><string>AntseedMacWorker</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>$VERSION</string>
<key>CFBundleVersion</key><string>$BUILD_NUMBER</string>
<key>LSMinimumSystemVersion</key><string>14.0</string>
<key>LSUIElement</key><true/>
$SPARKLE_PLIST
<key>NSLocalNetworkUsageDescription</key><string>Connects to your Antseed pool to serve encrypted requests.</string>
</dict></plist>
PLIST

if [ -n "${SIGN_LATER:-}" ]; then
  echo "Built $APP (not signed yet: scripts/sign-app.sh signs it)"
  exit 0
fi
if [ -z "${SIGN_IDENTITY:-}" ]; then
  codesign --force --sign - "$ENGINE/lib/libtfgrammar.dylib"
  codesign --force --sign - "$ENGINE/bin/tensorfold-native"
  codesign --force --deep --sign - "$APP/Contents/Frameworks/Sparkle.framework"
  codesign --force --sign - "$APP"
  echo "Built $APP (ad-hoc: not hardened)"
  exit 0
fi

OUT="$APP" exec scripts/sign-app.sh
