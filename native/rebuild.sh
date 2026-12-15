#!/usr/bin/env bash
# Run from a Linux x86-64 host with LLVM 23, Zig 0.15.2, Ninja, CMake and jq.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
export LLVM_ROOT=${LLVM_ROOT:-/usr/lib/llvm-23}
export PATH="$LLVM_ROOT/bin:/usr/bin:$PATH"
[[ $(zig version) == 0.15.2 ]]
[[ $(clang -dumpversion) == 23.* ]]
WORK=$(mktemp -d)
export WORK ZIG_LOCAL_CACHE_DIR="$WORK/cache"
trap 'rm -r -- "$WORK"' EXIT
cd "$WORK"
mkdir la ng tool "$root/dist/native" -p
fetch() {
 curl --retry 3 -fsSL "$1" -o "$2"
 echo "$3  $2"|sha256sum -c -
}
fetch https://github.com/libarchive/libarchive/releases/download/v3.8.11/libarchive-3.8.11.tar.gz la.tgz 900fe9fc7237c2b04f090f3c3648de8fe597525771f5035016537ce2d667d12b
tar xf la.tgz -C la --strip-components=1
fetch https://codeload.github.com/zlib-ng/zlib-ng/tar.gz/refs/tags/2.3.3 ng.tgz f9c65aa9c852eb8255b636fd9f07ce1c406f061ec19a2e7d508b318ca0c907d1
tar xf ng.tgz -C ng --strip-components=1
fetch https://github.com/vercel-labs/scriptc/releases/download/v0.5.2/scriptc-0.5.2-linux-x64-gnu.tar.gz tool.tgz 649b35f3f9213b9249847832678d87b2e61ad9925668b9a7fe73c84fb3cda637
tar xf tool.tgz -C tool

# Omit optional encrypted ZIP support which requires Apple's CommonCrypto SDK.
sed -i '/define .*Apple_CommonCrypto/d' la/libarchive/archive_{cryptor,hmac}_private.h
# Zig 0.15.2 supplies strong string symbols. Keep libc’s versions.
sed -i '/^SCR_MUSL_STR int str/d; /^SCR_MUSL_LIBC size_t strlen/d' tool/lib/runtime-sources/src/scr_musl.c

platforms=(linux-amd64 linux-arm64 macos-arm64)
for platform in "${platforms[@]}"; do
  "$root/native/build.sh" "$platform"
  "$root/native/runtime.sh" "$platform"
  "$root/native/link.sh" "$platform"
done

ziglib=$(zig env | sed -n 's/.*\.lib_dir = "\(.*\)",/\1/p')
{
  for notice in la/COPYING ng/LICENSE.md tool/LICENSE tool/lib/runtime-sources/{LICENSE,vendor/*/LICENSE*}; do
    printf '\n--- %s ---\n' "$notice"
    cat "$notice"
  done
  sed -n '5,17p' tool/lib/runtime-sources/src/scr_musl.c
  printf '\n--- Zig and musl ---\n'
  # Official Zig archives and distribution packages use different layouts.
  license="$ziglib/../LICENSE"
  if [[ ! -f $license ]]; then license="$ziglib/../../LICENSE"; fi
  cat "$license" "$ziglib/libc/musl/COPYRIGHT"
} > "$root/dist/native/NOTICES.txt"
cd "$root/dist/native"
sha256sum "${platforms[@]}" | jq -Rn '[inputs | split("  ") | {(.[1]): .[0]}] | add' > "$root/src/native-hashes.json"
