#!/usr/bin/env bash
# Called only by trusted main builds; never print key bytes or passwords.
set -euo pipefail
umask 077
: "${COMPANION_SIGNING_KEY_B64:?Missing permanent Companion key}"
: "${COMPANION_SIGNING_PASSWORD:?Missing permanent Companion password}"
: "${COMPANION_SIGNING_CERT_SHA256:?Missing pinned Companion certificate fingerprint}"
expected="$(printf '%s' "$COMPANION_SIGNING_CERT_SHA256" | tr -d '[:space:]:' | tr '[:upper:]' '[:lower:]')"
[[ "$expected" =~ ^[0-9a-f]{64}$ ]] || { echo "::error::Invalid certificate fingerprint"; exit 1; }
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
printf '%s' "$COMPANION_SIGNING_KEY_B64" | base64 --decode > "$scratch/companion.p12"
unset COMPANION_SIGNING_KEY_B64
# Pin the verifier version: newer SDK releases change the human-readable
# signer report (including per-signature-scheme headings).
signer="$ANDROID_HOME/build-tools/35.0.0/apksigner"
[[ -x "$signer" ]] || { echo "::error::Android build-tools 35.0.0 required"; exit 1; }
keytool -exportcert -alias companion -keystore "$scratch/companion.p12" \
  -storepass:env COMPANION_SIGNING_PASSWORD -file "$scratch/cert.der"
key_fingerprint="$(sha256sum "$scratch/cert.der" | cut -d' ' -f1)"
[[ "$key_fingerprint" == "$expected" ]] || { echo "::error::Keystore certificate does not match pin"; exit 1; }
verify_cert() {
  local report fingerprint
  report="$("$signer" verify --print-certs "$1")"
  fingerprint="$(printf '%s\n' "$report" | sed -n 's/^Signer #1 certificate SHA-256 digest:[[:space:]]*//p' | tr -d '[:space:]:' | tr '[:upper:]' '[:lower:]')"
  [[ "$fingerprint" == "$expected" ]] || { echo "::error::APK signing certificate mismatch"; printf 'Public certificate pin: %s\nVerifier report:\n%s\n' "$expected" "$report"; return 1; }
  [[ "$(printf '%s\n' "$report" | grep -cE '^Signer #[0-9]+ certificate SHA-256 digest:')" == 1 ]] || { echo "::error::Unexpected APK signer count"; return 1; }
}
apks=(app/build/outputs/apk/debug/app-debug.apk app/build/outputs/apk/historySync/app-historySync.apk)
# Sign and verify both before replacing either distributable file.
for i in "${!apks[@]}"; do
  "$signer" sign --ks "$scratch/companion.p12" --ks-type PKCS12 \
    --ks-key-alias companion --ks-pass env:COMPANION_SIGNING_PASSWORD \
    --key-pass env:COMPANION_SIGNING_PASSWORD --v4-signing-enabled false \
    --out "$scratch/$i.apk" "${apks[$i]}"
  verify_cert "$scratch/$i.apk"
done
for i in "${!apks[@]}"; do
  mv "$scratch/$i.apk" "${apks[$i]}"
done
unset COMPANION_SIGNING_PASSWORD
echo "Both APK signatures verified against the pinned certificate."
