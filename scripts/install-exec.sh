#!/bin/sh
# Installs the agents-io executor on this machine, then (with `join`) joins a host:
#
#   curl -fsSL <release url>/install.sh | sh -s -- join '<invite link>'
#
# Afterwards everything is `aio exec …` (run, status, observe; `aio exec --help`).
#
# What it does (docs/design/executor-packaging §5.1): picks the binary for this OS and CPU, downloads
# it and the release's SHA256SUMS from the release this file came from, checks the sha256, and puts
# `aio-exec` in ~/.local/bin through a temporary file and a rename (no sudo, no Node.js). It makes
# `aio` there, a hard link to the same file, unless another `aio` is already on PATH (then it says
# so and leaves that one alone). Running it again updates the binary and keeps the link. With
# `join '<link>'` it then runs `aio exec join '<link>'`, which waits for the host's owner to approve
# and serves the host.
#
# Environment: AIO_EXEC_BIN_DIR (default ~/.local/bin), AIO_EXEC_BASE_URL (the release's download
# URL, when this file is not the one attached to a release).
#
# scripts/build-exec.mjs writes the release's URL into the copy it attaches to the release.
set -eu

RELEASE_URL='@RELEASE_URL@'

say() { printf 'aio install: %s\n' "$*" >&2; }
die() {
  say "$*"
  exit 1
}

usage() {
  printf '%s\n' "usage: sh install.sh [join '<invite link>']" >&2
  exit 2
}

# This machine's target: darwin-arm64, darwin-x64, linux-x64 or linux-arm64.
detect_target() {
  os=$(uname -s)
  arch=$(uname -m)
  case $os in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
    *) die "no executor build for $os yet (macOS and Linux only)" ;;
  esac
  case $arch in
    x86_64 | amd64) arch=x64 ;;
    arm64 | aarch64) arch=arm64 ;;
    *) die "no executor build for $os on $arch yet" ;;
  esac
  # A shell under Rosetta reports x86_64 on an Apple Silicon Mac: take the native build.
  if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then
    arch=arm64
  fi
  if [ "$os" = linux ]; then
    musl=no
    for f in /lib/ld-musl-*; do
      if [ -e "$f" ]; then musl=yes; fi
    done
    if [ "$musl" = no ] && ldd --version 2>&1 | grep -qi musl; then musl=yes; fi
    [ "$musl" = no ] || die "this Linux uses musl (Alpine?): no executor build for it yet"
    if [ "$arch" = x64 ] && [ -r /proc/cpuinfo ] && ! grep -q avx2 /proc/cpuinfo; then
      say "warning: this CPU has no AVX2; the executor may not start here"
    fi
  fi
  printf '%s-%s\n' "$os" "$arch"
}

fetch() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL -o "$2" "$1" || die "cannot download $1"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$2" "$1" || die "cannot download $1"
  else
    die "needs curl or wget"
  fi
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 -r "$1" | awk '{print $1}'
  else
    die "needs sha256sum, shasum or openssl to check the download"
  fi
}

# Whether $1 is a copy or a link of $2: then it is the aio an earlier run made.
same_file() {
  [ -f "$1" ] && [ -f "$2" ] && cmp -s "$1" "$2"
}

# Whether $1 is an executor answering as `aio` (its help says so): an earlier run's aio that an
# interrupted update left on the old binary.
executor_aio() {
  [ -f "$1" ] && [ -x "$1" ] && "$1" --help 2>&1 </dev/null | grep -q 'this machine has only the executor'
}

# The release's sha256 of file $1 (SHA256SUMS in $tmp), or nothing.
sum_of() {
  awk -v f="$1" '$2 == f || $2 == "*" f { print $1; exit }' "$tmp/SHA256SUMS"
}

main() {
  link=
  case $# in
    0) ;;
    2)
      [ "$1" = join ] || usage
      link=$2
      [ -n "$link" ] || usage
      ;;
    *) usage ;;
  esac

  base=${AIO_EXEC_BASE_URL:-$RELEASE_URL}
  case $base in
    @*@) die "this is the unreleased install.sh: use the one attached to a release, or set AIO_EXEC_BASE_URL" ;;
  esac
  base=${base%/}
  [ -n "${HOME:-}" ] || die "HOME is not set"
  bindir=${AIO_EXEC_BIN_DIR:-$HOME/.local/bin}
  command -v tar >/dev/null 2>&1 || die "needs tar"

  target=$(detect_target)
  os=${target%%-*}
  # xz is smaller; macOS's tar always reads it, Linux needs the xz program.
  if [ "$os" = darwin ] || command -v xz >/dev/null 2>&1; then ext=tar.xz; else ext=tar.gz; fi
  archive=aio-exec-$target.$ext

  tmp=$(mktemp -d 2>/dev/null || mktemp -d -t aio-exec)
  trap 'rm -rf "$tmp"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  fetch "$base/SHA256SUMS" "$tmp/SHA256SUMS"
  want=$(sum_of "$archive")
  if [ -z "$want" ] && [ "$ext" = tar.xz ] && [ -n "$(sum_of "aio-exec-$target.tar.gz")" ]; then
    ext=tar.gz
    archive=aio-exec-$target.$ext
    want=$(sum_of "$archive")
  fi
  [ -n "$want" ] || die "no $archive in this release (SHA256SUMS)"
  say "downloading $archive"
  fetch "$base/$archive" "$tmp/$archive"
  got=$(sha256_of "$tmp/$archive")
  [ "$got" = "$want" ] || die "$archive: sha256 $got, the release says $want; not installed"

  mkdir "$tmp/x"
  case $ext in
    tar.xz) if [ "$os" = darwin ]; then tar -xf "$tmp/$archive" -C "$tmp/x"; else xz -dc "$tmp/$archive" | tar -xf - -C "$tmp/x"; fi ;;
    tar.gz) gzip -dc "$tmp/$archive" | tar -xf - -C "$tmp/x" ;;
  esac
  new=$tmp/x/aio-exec
  [ -f "$new" ] || die "$archive has no aio-exec"
  chmod 755 "$new"
  # A binary built on Linux for macOS carries a broken signature, which macOS refuses: sign it ad hoc.
  if [ "$os" = darwin ] && [ "$(od -An -tx1 -N4 "$new" | tr -d ' \n')" = cffaedfe ] &&
    command -v codesign >/dev/null 2>&1 && ! codesign -v "$new" >/dev/null 2>&1; then
    codesign --remove-signature "$new" 2>/dev/null || true
    codesign -s - "$new" || die "cannot sign $new ad hoc"
  fi

  mkdir -p "$bindir"
  # Our own aio from an earlier run: a hard link to the aio-exec being replaced, or an executor still
  # on an older one (an update stopped between the two renames below).
  ours=no
  if same_file "$bindir/aio" "$bindir/aio-exec" || executor_aio "$bindir/aio"; then ours=yes; fi

  cp "$new" "$bindir/.aio-exec.new.$$"
  mv -f "$bindir/.aio-exec.new.$$" "$bindir/aio-exec"
  say "installed $bindir/aio-exec"

  aio=
  if [ "$ours" = yes ]; then
    aio=$bindir/aio
  elif [ -e "$bindir/aio" ] || [ -L "$bindir/aio" ]; then
    say "$bindir/aio is another program: left as is, so \`aio\` is not set up for the executor here (it is installed as $bindir/aio-exec)"
  elif other=$(command -v aio 2>/dev/null) && [ -n "$other" ]; then
    say "an aio is already on PATH ($other): not making another. If it is the agents-io daemon's, its \`aio exec …\` runs this executor only when the daemon has no executor package of its own and $bindir is on PATH; else \`aio\` is not set up for the executor here (it is installed as $bindir/aio-exec)"
  else
    aio=$bindir/aio
  fi
  if [ -n "$aio" ]; then
    # A hard link, not a symbolic one: a compiled binary may only see its resolved name through the latter.
    ln -f "$bindir/aio-exec" "$bindir/.aio.new.$$"
    mv -f "$bindir/.aio.new.$$" "$aio"
    [ "$ours" = yes ] || say "made $aio: run the executor as \`aio exec …\`"
  fi

  case ":${PATH:-}:" in
    *":$bindir:"*) ;;
    *) say "$bindir is not on PATH; add it, e.g.: export PATH=\"$bindir:\$PATH\"" ;;
  esac

  [ -n "$link" ] || return 0
  rm -rf "$tmp"
  trap - EXIT
  say "joining: the host's owner approves this machine"
  if [ -n "$aio" ]; then
    exec "$aio" exec join "$link"
  fi
  AIO_EXEC_PROG='aio exec'
  export AIO_EXEC_PROG
  exec "$bindir/aio-exec" join "$link"
}

# Everything is in main, so a shell reading this from a pipe has all of it before anything runs.
main "$@"
