#!/bin/bash
# Signs, notarizes and packages the "Antseed Colony.app" scripts/build-app.sh built. build-app.sh runs it
# when given SIGN_IDENTITY. Releases (release-colony.yml) build with SIGN_LATER=1 in a job without keys and
# run this script from a sparse checkout on a fresh runner, after checking the unsigned app: it must run only
# system tools, never code from the build or from dependencies.
#
#   SIGN_IDENTITY="Developer ID Application: … (TEAMID)"  sign with the hardened runtime (no debugger, no injection)
#   PROVISIONING_PROFILE=path/to/profile.provisionprofile  embed it and the keychain entitlement that binds the
#                                                         Secure Enclave keys to this app (needed to attest hardened)
#   NOTARY_PROFILE=name                                    notarize (xcrun notarytool keychain profile) and staple
#   NOTARY_KEY=AuthKey.p8 NOTARY_KEY_ID=… NOTARY_ISSUER=…  or notarize with an App Store Connect API key (CI)
#   DMG=1                                                  also package build/Antseed-Colony-<version>.dmg,
#                                                          signed and notarized like the app
set -euo pipefail
cd "$(dirname "$0")/.."

BUNDLE_ID=com.antseed.colony
VERSION=$(tr -d '[:space:]' < VERSION)
APP="${OUT:-build/Antseed Colony.app}"
ENGINE="$APP/Contents/Helpers/tensorfold"
if [ -z "${SIGN_IDENTITY:-}" ]; then echo "error: set SIGN_IDENTITY" >&2; exit 1; fi
if [ ! -d "$APP" ]; then echo "error: no $APP: run scripts/build-app.sh first" >&2; exit 1; fi
# The build number build-app.sh gave the app, whoever runs this script.
BUILD_NUMBER=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$APP/Contents/Info.plist")

TEAM=$(sed -E 's/.*\(([A-Z0-9]{10})\)$/\1/' <<<"$SIGN_IDENTITY")
ENTITLEMENTS=$(mktemp)
if [ -n "${PROVISIONING_PROFILE:-}" ]; then
  rm -f "$APP/Contents/embedded.provisionprofile"
  cp "$PROVISIONING_PROFILE" "$APP/Contents/embedded.provisionprofile"
  cat > "$ENTITLEMENTS" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>com.apple.application-identifier</key><string>$TEAM.$BUNDLE_ID</string>
<key>com.apple.developer.team-identifier</key><string>$TEAM</string>
<key>keychain-access-groups</key><array><string>$TEAM.$BUNDLE_ID</string></array>
</dict></plist>
PLIST
else
  echo "No PROVISIONING_PROFILE: the Secure Enclave keys will not be app-bound, so the app attests not hardened." >&2
  printf '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict/></plist>\n' > "$ENTITLEMENTS"
fi

# Hardened runtime, no get-task-allow: macOS refuses debuggers and code injection while SIP is on.
codesign --force --options runtime --timestamp --sign "$SIGN_IDENTITY" "$ENGINE/lib/libtfgrammar.dylib"
# The app runs only an engine signed by its own team with this identifier (EngineCode.swift).
codesign --force --options runtime --timestamp --identifier com.antseed.colony.tensorfold --sign "$SIGN_IDENTITY" "$ENGINE/bin/tensorfold-native"
# Sparkle's helpers inside out, as Sparkle documents for apps not built with Xcode.
SPARKLE="$APP/Contents/Frameworks/Sparkle.framework"
for helper in "$SPARKLE/Versions/B/XPCServices/Installer.xpc" "$SPARKLE/Versions/B/Autoupdate" "$SPARKLE/Versions/B/Updater.app"; do
  codesign --force --options runtime --timestamp --sign "$SIGN_IDENTITY" "$helper"
done
codesign --force --options runtime --timestamp --preserve-metadata=entitlements --sign "$SIGN_IDENTITY" "$SPARKLE/Versions/B/XPCServices/Downloader.xpc"
codesign --force --options runtime --timestamp --sign "$SIGN_IDENTITY" "$SPARKLE"
codesign --force --options runtime --timestamp --entitlements "$ENTITLEMENTS" --sign "$SIGN_IDENTITY" "$APP"
rm -f "$ENTITLEMENTS"
codesign --verify --strict --verbose=2 "$APP"

NOTARY=()
if [ -n "${NOTARY_PROFILE:-}" ]; then
  NOTARY=(--keychain-profile "$NOTARY_PROFILE")
elif [ -n "${NOTARY_KEY:-}" ]; then
  NOTARY=(--key "$NOTARY_KEY" --key-id "$NOTARY_KEY_ID" --issuer "$NOTARY_ISSUER")
fi
notarize() {
  ((${#NOTARY[@]})) || return 0
  xcrun notarytool submit "$1" "${NOTARY[@]}" --wait --timeout 30m
}

if ((${#NOTARY[@]})); then
  ZIP=$(mktemp -d)/AntseedColony.zip
  ditto -c -k --keepParent "$APP" "$ZIP"
  notarize "$ZIP"
  xcrun stapler staple "$APP"
fi

if [ -n "${DMG:-}" ]; then
  DMG_PATH="build/Antseed-Colony-$VERSION.dmg"
  STAGE=$(mktemp -d)
  cp -R "$APP" "$STAGE/"
  ln -s /Applications "$STAGE/Applications"
  rm -f "$DMG_PATH"
  hdiutil create -volname "Antseed Colony" -srcfolder "$STAGE" -format UDZO -ov "$DMG_PATH"
  rm -rf "$STAGE"
  codesign --force --timestamp --sign "$SIGN_IDENTITY" "$DMG_PATH"
  if ((${#NOTARY[@]})); then
    notarize "$DMG_PATH"
    xcrun stapler staple "$DMG_PATH"
  fi
  echo "Packaged $DMG_PATH"
fi
echo "Built $APP $VERSION ($BUILD_NUMBER, team $TEAM)"
