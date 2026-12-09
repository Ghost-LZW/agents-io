#!/bin/sh
# Runs a built executor binary (scripts/build-exec.mjs) or portable bundle (scripts/build-exec-bundle.mjs)
# the way a member's machine would:
#
#   sh scripts/smoke-exec.sh <dist dir> <target>      e.g. sh scripts/smoke-exec.sh dist-exec linux-x64
#   sh scripts/smoke-exec.sh <dist dir> portable      verifies aio-exec-portable-*.tar.gz outside the monorepo
#
# For compiled binaries: checks SHA256SUMS, unpacks the target's archive (the file a member downloads,
# not the build tree), then: --help; status without and with a config, in a temporary state dir; a .env
# in the current directory stays unread; a hard link named aio answers `aio exec …`; install.sh from the
# same directory (file://) installs it with the aio link, twice. Must run on a machine of that target.
# For `portable`: verifies the .sha256 sidecar (when present), resolves every static and dynamic
# `@agents-io/*` import in the extracted bundle outside the monorepo, and runs `aio skill status --json`,
# `aio exec check --json`, and `aio exec version --json` through an `aio` symlink.
set -eu

[ $# -eq 2 ] || {
  echo "usage: sh scripts/smoke-exec.sh <dist dir> <target|portable>" >&2
  exit 2
}
script_dir=$(cd "$(dirname "$0")" && pwd)
dist=$(cd "$1" && pwd)
target=$2

fail() {
  echo "smoke $target: FAIL: $*" >&2
  exit 1
}
ok() { echo "smoke $target: ok: $*"; }

if [ "$target" = portable ]; then
  tarball=
  for f in "$dist"/aio-exec-portable-*.tar.gz "$dist"/aio-exec-portable.tar.gz; do
    if [ -f "$f" ]; then
      tarball=$f
      break
    fi
  done
  [ -n "$tarball" ] || fail "no aio-exec-portable*.tar.gz found in $dist"
  if [ -f "$tarball.sha256" ]; then
    if command -v sha256sum >/dev/null 2>&1; then
      (cd "$dist" && sha256sum -c "$(basename "$tarball").sha256") || fail "sha256"
    else
      (cd "$dist" && shasum -a 256 -c "$(basename "$tarball").sha256") || fail "sha256"
    fi
    ok "sha256"
  fi
  node "$script_dir/build-exec-bundle.mjs" --verify "$tarball" || fail "bundle verification"
  ok "bundle imports & aio link (skill status, exec check, exec version)"
  echo "smoke $target: passed"
  exit 0
fi

# expect <description> <wanted exit code> <text the output contains> <command…>
expect() {
  what=$1 code=$2 text=$3
  shift 3
  set +e
  out=$("$@" 2>&1)
  got=$?
  set -e
  [ "$got" -eq "$code" ] || fail "$what: exit $got, wanted $code; output: $out"
  case $out in
    *"$text"*) ok "$what" ;;
    *) fail "$what: output lacks \"$text\": $out" ;;
  esac
}

if command -v sha256sum >/dev/null 2>&1; then
  (cd "$dist" && sha256sum -c SHA256SUMS) || fail "SHA256SUMS"
else
  (cd "$dist" && shasum -a 256 -c SHA256SUMS) || fail "SHA256SUMS"
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/x" "$tmp/state" "$tmp/work" "$tmp/link" "$tmp/home"
tar -xzf "$dist/aio-exec-$target.tar.gz" -C "$tmp/x"
bin=$tmp/x/aio-exec
[ -x "$bin" ] || fail "aio-exec-$target.tar.gz has no executable aio-exec"
ls -l "$bin"

expect "--help" 0 "usage: aio-exec join <invite link>" "$bin" --help
expect "status, no config" 1 "no executor config at $tmp/none.json" "$bin" status --state "$tmp/state" --config "$tmp/none.json"
printf '{ "hosts": {}, "harnesses": {} }\n' >"$tmp/config.json"
expect "status" 0 "harnesses: none" "$bin" status --state "$tmp/state" --config "$tmp/config.json"

# A compiled binary must not read .env from the current directory (its values would reach harnesses).
printf 'AIO_EXEC_PROG=from-dotenv\n' >"$tmp/work/.env"
# The single quotes are meant: the inner shell gets the paths as $1 and $2, not pasted into the script.
# shellcheck disable=SC2016
expect ".env not loaded" 0 "usage: aio-exec join" sh -c 'cd "$1" && "$2" --help' sh "$tmp/work" "$bin"

ln "$bin" "$tmp/link/aio"
expect "aio exec --help (hard link aio)" 0 "usage: aio exec join <invite link>" "$tmp/link/aio" exec --help
expect "aio --help (hard link aio)" 0 "this machine has only the executor" "$tmp/link/aio" --help
expect "aio exec status (hard link aio)" 0 "harnesses: none" "$tmp/link/aio" exec status --state "$tmp/state" --config "$tmp/config.json"
# A symbolic link: reported, not required (install.sh makes a hard one).
mkdir "$tmp/sym" && ln -s "$bin" "$tmp/sym/aio"
if "$tmp/sym/aio" exec --help 2>&1 | grep -q "usage: aio exec join"; then ok "aio exec --help (symbolic link aio)"; else echo "smoke $target: note: a symbolic link named aio is not seen as aio"; fi

# install.sh from this directory, as `curl … | sh -s --` would run it, into a fresh HOME.
for round in 1 2; do
  env -i HOME="$tmp/home" PATH=/usr/bin:/bin:/usr/sbin:/sbin AIO_EXEC_BASE_URL="file://$dist" sh "$dist/install.sh" </dev/null ||
    fail "install.sh (round $round)"
  expect "installed aio exec --help (round $round)" 0 "usage: aio exec join" "$tmp/home/.local/bin/aio" exec --help
done
cmp -s "$tmp/home/.local/bin/aio" "$tmp/home/.local/bin/aio-exec" || fail "aio is not the installed aio-exec"
ok "install.sh, twice"
echo "smoke $target: passed"
