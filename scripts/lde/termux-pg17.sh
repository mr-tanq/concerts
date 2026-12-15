#!/usr/bin/env bash
# Build the isolated rehearsal server. No database or owner inputs.
set -euo pipefail
umask 077
[[ ${PREFIX:-} == /data/data/com.termux/files/usr && $(uname -m) == aarch64 ]] ||
  { echo 'Requires native arm64 Termux' >&2; exit 1; }
target="$HOME/.local/lde-pg17"
[[ ! -e $target && ! -L $target ]] || { echo 'PG17 target already exists' >&2; exit 1; }
for tool in clang make curl sha256sum tar bzip2 patch perl flex bison pkg-config; do
  command -v "$tool" >/dev/null || { echo "Missing $tool" >&2; exit 1; }
done
unset PGDATA PGHOST PGPORT PGSERVICE PGPASSWORD LDE_DATABASE_URL LDE_BACKUP_PASSPHRASE LDE_ACCESS_TOKEN
work=$(mktemp -d "$PREFIX/tmp/lde-source.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
cd "$work"
version=17.12
ref=c0abd03a6490dd77163430d07d20dfe205251808
fetch(){
  curl -fsSL --proto '=https' --proto-redir '=https' --retry 2 --max-time 300 "$1" -o "$2"
  printf '%s  %s\n' "$3" "$2" | sha256sum -c -
}
fetch "https://ftp.postgresql.org/pub/source/v$version/postgresql-$version.tar.bz2" postgres.tar.bz2 \
  9cf136a703d8ee2f83465c43be4e9e8e7930c82b0bfba13be7e2537be769ac55
tar -xjf postgres.tar.bz2
while read -r hash file; do
  fetch "https://raw.githubusercontent.com/termux/termux-packages/$ref/packages/postgresql/$file" "$file" "$hash"
  sed "s|@TERMUX_PREFIX@|$PREFIX|g" "$file" | patch -d "postgresql-$version" -p1 --batch
done <<'PATCHES'
e655c63dd1fd7cef7663a36eae861b90e77adf8328f3ee275cb13e83fdf00ed3  0000-fix-hardcoded-paths.patch
537ae69e2d9707eb3a681c144d7aa2dd702845fd5bfc1be240d0cc92c6937b3d  src-backend-Makefile.patch
b0e3071602ecc5526d7bc99253f1e141501fcd2c52266e6866c7b5972a5661aa  src-backend-commands-collationcmds.c.patch
d6d2b66c6d857f24c93a351bd6e5c798750339244f4535b11ddf57364e35ff9e  src-backend-storage-ipc-dsm_impl.c.patch
47453d7a1f083cc8ebe3719094a4d660333e80de89086a734a931ac5b6406a3e  src-bin-initdb-initdb.c.patch
a5dd0cadf7de8397d44d517da6a22da554a62b2ba64e09c6d268ee4d14294d3c  src-timezone-zic.c.patch.beforehostbuild
PATCHES
cd "postgresql-$version"
# The package builder modifies PREFIX. Only install upstream targets into
# a disposable staging directory, then move the isolated tree into HOME.
CC=clang CPPFLAGS="-I$PREFIX/include" LDFLAGS="-L$PREFIX/lib" \
  ./configure --prefix="$target" --without-readline --without-icu --with-openssl --with-uuid=e2fs \
  USE_UNNAMED_POSIX_SEMAPHORES=1 pgac_cv_prog_cc_LDFLAGS_EX_BE__Wl___export_dynamic=yes \
  pgac_cv_prog_cc_LDFLAGS__Wl___as_needed=yes
make -j2
make DESTDIR="$work/root" install
for module in pgcrypto uuid-ossp; do
  make -C "contrib/$module" -j2
  make -C "contrib/$module" DESTDIR="$work/root" install
done
mkdir -p "$HOME/.local"
mv -T "$work/root$target" "$target"
"$target/bin/postgres" --version
