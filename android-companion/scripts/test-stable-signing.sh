#!/usr/bin/env bash
# Real Android SDK signing regression, using a disposable TEST key only.
set -euo pipefail
umask 077
script="$(pwd)/scripts/sign-stable-apks.sh"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
export COMPANION_SIGNING_PASSWORD="ci-test-only-not-a-real-credential"
keytool -genkeypair -alias companion -keyalg RSA -keysize 2048 -validity 30 \
  -dname "CN=Companion CI Test Only" -storetype PKCS12 \
  -keystore "$scratch/test.p12" -storepass:env COMPANION_SIGNING_PASSWORD
export COMPANION_SIGNING_KEY_B64="$(base64 -w0 "$scratch/test.p12")"
export COMPANION_SIGNING_CERT_SHA256="$(keytool -exportcert -alias companion -keystore "$scratch/test.p12" -storepass:env COMPANION_SIGNING_PASSWORD | sha256sum | cut -d' ' -f1)"
for p in app/build/outputs/apk/debug/app-debug.apk app/build/outputs/apk/historySync/app-historySync.apk; do
  mkdir -p "$scratch/work/$(dirname "$p")"
  cp "$p" "$scratch/work/$p"
done
cd "$scratch/work"
before="$(sha256sum app/build/outputs/apk/*/*.apk)"
if env -u COMPANION_SIGNING_KEY_B64 bash "$script"; then
  echo "Missing key unexpectedly accepted"; exit 1
fi
if COMPANION_SIGNING_CERT_SHA256="$(printf '%064d' 0)" bash "$script"; then
  echo "Wrong certificate unexpectedly accepted"; exit 1
fi
[[ "$before" == "$(sha256sum app/build/outputs/apk/*/*.apk)" ]]
bash "$script"
[[ "$before" != "$(sha256sum app/build/outputs/apk/*/*.apk)" ]]
# Run a second time: the same permanent key works across independent signings.
bash "$script"
echo "Stable-signing regression passed."
