# Permanent Companion APK signing

The previous GitHub Actions runner generated a different debug signing key on
each run. Android cannot install such an APK as an update to an APK signed by
another key. There is no supported way to recover the private key from an APK.
If the old private key cannot be recovered, the first permanent-key install
requires a deliberate, one-time migration. Do not uninstall automatically.

## One-time owner setup (locally; never in a chat or commit)

Use a trusted computer or Termux with Java keytool, GitHub CLI (`gh`), base64,
and sha256sum. Authenticate gh as the repository owner, with repository
administration permission for Actions secrets and variables. Keep the key
and password private and backed up independently. Do not put them in the
public repository, Actions artifacts, screenshots or shell history.

In a Bash shell, create a private directory and generate the key only if
it does not already exist. Keep the same password and alias forever.

```bash
umask 077
mkdir -p "$HOME/.lm-signing"
key="$HOME/.lm-signing/companion.p12"
if [ ! -e "$key" ]; then
  keytool -genkeypair -storetype PKCS12 -keystore "$key" \
    -alias companion -keyalg RSA -keysize 3072 -validity 36500 \
    -dname "CN=Listening Mirror Companion"
fi
```

The password is entered at the hidden keytool prompt. If the file exists,
do not regenerate it. Save an encrypted backup of the keystore and retain
the password in a password manager before proceeding.

Use the following in a subshell so the password is cleared even on failure.
This uploads only to GitHub Actions encrypted secrets, not repository files.
The certificate fingerprint is public and deliberately pinned separately.

```bash
(
  set -euo pipefail
  key="$HOME/.lm-signing/companion.p12"
  read -rsp "Keystore password: " COMPANION_SIGNING_PASSWORD
  printf '\n'
  export COMPANION_SIGNING_PASSWORD
  fingerprint="$(keytool -exportcert -alias companion -keystore "$key" \
    -storepass:env COMPANION_SIGNING_PASSWORD | sha256sum | cut -d' ' -f1)"
  base64 < "$key" | tr -d '\n' | gh secret set COMPANION_SIGNING_KEY_B64 -R mr-tanq/concerts
  printf '%s' "$COMPANION_SIGNING_PASSWORD" | gh secret set COMPANION_SIGNING_PASSWORD -R mr-tanq/concerts
  gh variable set COMPANION_SIGNING_CERT_SHA256 -R mr-tanq/concerts --body "$fingerprint"
  unset COMPANION_SIGNING_PASSWORD
)
```

Only after all three values are configured, merge the stable-signing change
or dispatch the main "Build Android companion APK" workflow. Missing credentials,
wrong passwords or a mismatched fingerprint fail the build before publication.
PR artifacts are test-only and never use the permanent key. Both main APK
variants are signed with the same pinned certificate. The public APK still
has History Sync disabled. The historySync candidate remains an Actions
artifact; use it for the owner's phone.

## First install / migration

1. Keep the old app installed. Export the recorder data locally and check
   the outbox is drained (Upload now, then waiting=0; verify accepted uploads
   in Vault). An export is not yet a supported restore into the recorder.
   If anything remains unsent, stop and resolve it before uninstalling.
2. Keep the relay setup securely available and be ready to pair History
   Sync again if needed. Do not revoke a working device prematurely.
3. Download the stable historySync candidate from the successful main run.
   Try installing as an update. If Android refuses because of the old key,
   the first permanent-key install will require uninstall/reinstall with
   explicit owner approval, after the above checks. Local-only recorder
   data and pairing credentials do not survive uninstall; the exported
   data and already uploaded Vault history remain separate.
4. Open the installed candidate, restore required permissions, pair the
   relay and History Sync if needed, verify uploads and Concert Day. Revoke
   the old pairing only when the replacement is verified.
5. Future main candidates signed with the same pinned key are normal APK
   updates. Keep the app ID, signing certificate and History Sync variant
   unchanged, and do not decrease versionCode. Verify one actual update
   on the phone before declaring migration complete.

Never rotate or replace the pinned key merely to fix a CI error. No Android
permission, provider, or Supabase schema change is part of stable signing.
