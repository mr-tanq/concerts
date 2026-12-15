#!/usr/bin/env bash
# Private offline dry run + isolated rehearsal only.
set -euo pipefail
set +x
umask 077
[[ -t 0 && -t 1 && -z ${CI:-} ]] || { echo 'Χρειάζεται ιδιωτικό τοπικό τερματικό.' >&2; exit 2; }
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
vault=${1:-"$HOME/lde-private"}
[[ -d "$vault/export" && -r "$vault/vault.ldebak" && -r "$vault/vault.ldebak.manifest.json" ]] ||
  { echo 'inputs: χρειάζονται export/, vault.ldebak και vault.ldebak.manifest.json' >&2; exit 1; }
command -v node >/dev/null || { echo 'dependencies: node missing' >&2; exit 1; }
if [[ -z ${PG_BIN:-} && -x "$HOME/.local/lde-pg17/bin/postgres" ]]; then
  export PG_BIN="$HOME/.local/lde-pg17/bin"
  export LDE_RESTORE_BIN=${LDE_RESTORE_BIN:-$(dirname "$(command -v pg_restore)")}
fi
export PG_BIN=${PG_BIN:-$(dirname "$(command -v initdb)")}
for tool in initdb postgres pg_ctl psql; do
  [[ -x "$PG_BIN/$tool" ]] || { echo "dependencies: $tool missing" >&2; exit 1; }
done
for tool in pg_restore psql; do
  [[ -x "${LDE_RESTORE_BIN:-$PG_BIN}/$tool" ]] || { echo "client: $tool missing" >&2; exit 1; }
done
"$PG_BIN/postgres" --version
"${LDE_RESTORE_BIN:-$PG_BIN}/pg_restore" --version
node "$here/spotify-import.mjs" "$vault/export"
read -r -p 'Τρέχον μέγεθος βάσης σε MiB (δεκαδική τελεία): ' current
read -r -p 'Περιθώριο μελλοντικής αύξησης σε MiB (τουλάχιστον 30): ' growth
read -r -s -p 'Owner UUID: ' LDE_OWNER_ID
printf '\n'
read -r -s -p 'Συνθηματικό κρυπτογραφημένου backup: ' LDE_BACKUP_PASSPHRASE
printf '\n'
export LDE_OWNER_ID LDE_BACKUP_PASSPHRASE
exec node "$here/spotify-rehearse.mjs" "$vault/vault.ldebak" "$vault/export" "$current" "$growth" --review
