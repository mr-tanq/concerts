#!/usr/bin/env bash
# Private offline dry run + isolated rehearsal only.
set -euo pipefail
set +x
umask 077
[[ -t 0 && -t 1 && -z ${CI:-} ]] || { echo 'Χρειάζεται ιδιωτικό τοπικό τερματικό.' >&2; exit 2; }
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
vault=${1:-"$HOME/lde-private"}
export PG_BIN=${PG_BIN:-$(dirname "$(command -v initdb)")}
"$PG_BIN/postgres" --version
"${LDE_RESTORE_BIN:-$PG_BIN}/pg_restore" --version
node "$here/spotify-import.mjs" "$vault/export"
read -r -p 'Τρέχον μέγεθος βάσης σε MiB (δεκαδική τελεία): ' current
read -r -p 'Περιθώριο μελλοντικής αύξησης σε MiB (>0): ' growth
read -r -s -p 'Owner UUID: ' LDE_OWNER_ID
printf '\n'
read -r -s -p 'Συνθηματικό κρυπτογραφημένου backup: ' LDE_BACKUP_PASSPHRASE
printf '\n'
export LDE_OWNER_ID LDE_BACKUP_PASSPHRASE
exec node "$here/spotify-rehearse.mjs" "$vault/vault.ldebak" "$vault/export" "$current" "$growth" --review
