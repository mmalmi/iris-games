#!/bin/bash
# Run only on a trusted release host, after the isolated build.
set -euo pipefail
cd "$(dirname "$0")/.."
arch=${1:-$(uname -m)}
case "$arch" in
  arm64) target=aarch64-apple-darwin ;;
  x86_64) target=x86_64-apple-darwin ;;
  *) echo "Unsupported Mac architecture" >&2; exit 1 ;;
esac
: "${MACOS_SIGNING_IDENTITY:?Set the verified Developer ID Application certificate SHA-1}"
[[ $MACOS_SIGNING_IDENTITY =~ ^[[:xdigit:]]{40}$ ]] ||
  { echo "Expected a certificate SHA-1 fingerprint" >&2; exit 1; }
security find-identity -v -p codesigning |
  grep -Ei " $MACOS_SIGNING_IDENTITY \"Developer ID Application:" >/dev/null ||
  { echo "Missing Developer ID Application identity" >&2; exit 1; }
if [[ -n ${MACOS_NOTARY_PROFILE:-} ]]; then
  auth=(--keychain-profile "$MACOS_NOTARY_PROFILE")
else
  auth=(--key "${ASC_AUTH_KEY_PATH:?Missing notarization key}"
        --key-id "${ASC_AUTH_KEY_ID:?Missing key ID}"
        --issuer "${ASC_AUTH_KEY_ISSUER_ID:?Missing issuer}")
fi

out="$PWD/target/$target"
source_app="$out/Iris Games.app"
bash macos/smoke.sh --check-bundle "$source_app"
xcrun lipo -verify_arch "$arch" "$source_app/Contents/MacOS/IrisGames"
stage=$(mktemp -d "$out/sign.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
app="$stage/Iris Games.app"
ditto "$source_app" "$app"
codesign --force --sign "$MACOS_SIGNING_IDENTITY" --timestamp --options runtime \
  --entitlements macos/Release.entitlements "$app"
bash macos/smoke.sh "$app"
ditto -c -k --keepParent "$app" "$stage/submission.zip"
xcrun notarytool submit "$stage/submission.zip" "${auth[@]}" --wait
xcrun stapler staple "$app"
xcrun stapler validate "$app"
codesign --verify --strict "$app"
spctl --assess --type execute --verbose "$app"

# A fresh payload directory keeps prior releases out of the package.
payload=$(mktemp -d "$out/distribution.XXXXXXXX")
mv "$app" "$payload/"
echo "$payload"
