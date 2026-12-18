#!/usr/bin/env bash
# Publish only the generated setlist snapshot. Retry normal races with other
# workflows, but never overwrite a snapshot another writer has changed.
set -euo pipefail

snapshot="${1:?snapshot path required}"
message="${2:?commit message required}"
case "$snapshot" in
  data/setlists.json|data/warmup-setlists.json) ;;
  *) echo "Refusing to publish an unexpected path." >&2; exit 1 ;;
esac
base=$(git rev-parse HEAD)
git add -- "$snapshot"
if git diff --cached --quiet -- "$snapshot"; then
  echo "No setlist changes."
  exit 0
fi
git commit -m "$message" -- "$snapshot"

for attempt in 1 2 3; do
  git fetch --no-tags origin main
  # The job checked out main before collecting. If the same snapshot
  # changed afterwards, reconciling its JSON is not a safe blind rebase.
  if ! git merge-base --is-ancestor "$base" FETCH_HEAD ||
     ! git diff --quiet "$base" FETCH_HEAD -- "$snapshot"; then
    echo "Setlist snapshot or base changed remotely; refusing to overwrite. Run again from current main." >&2
    exit 1
  fi
  if ! git rebase FETCH_HEAD; then
    git rebase --abort
    echo "Setlist rebase conflicted; remote data preserved." >&2
    exit 1
  fi
  base=$(git rev-parse FETCH_HEAD)
  if git push origin HEAD:main; then
    exit 0
  fi
  if [[ "$attempt" != 3 ]]; then
    echo "Setlist push failed; fetching latest main before bounded retry ($attempt/3)." >&2
    sleep "$attempt"
  fi
done
echo "Setlist publication failed after three push attempts." >&2
exit 1
