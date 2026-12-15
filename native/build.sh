#!/usr/bin/env bash
# Linux cross-build. LLVM 23 does all application code generation and linking.
# Zig 0.15.2 supplies portable libc headers, musl startup objects and Darwin stubs.
set -euo pipefail
platform=$1
llvm=${LLVM_ROOT:-/usr/lib/llvm-23}
export PATH="$llvm/bin:/usr/bin:$PATH"
base=${WORK:?Set WORK to the prepared build directory}
dir=$base/$platform
mkdir -p "$dir"
cd "$dir"
ziglib=$(zig env | sed -n 's/.*\.lib_dir = "\(.*\)",/\1/p')
includes=$ziglib/libc/include
case $platform in
  linux-amd64) cpu=x86_64 ;;
  linux-arm64) cpu=aarch64 ;;
  macos-arm64) cpu=aarch64 ;;
  *) exit 1 ;;
esac
inc=(-nostdinc -isystem "$(clang -print-resource-dir)/include")
if [[ $platform == macos-* ]]; then
  os=Darwin
  target=arm64-apple-macos13
  tune=-mcpu=apple-m1
  inc+=(-isystem "$includes/any-macos-any")
  ld=(-nostdlib -L"$ziglib/libc/darwin" -lSystem "-Wl,-dead_strip,-adhoc_codesign")
else
  os=Linux
  target=$cpu-linux-musl
  tune=-mtune=generic
  if [[ $cpu == x86_64 ]]; then tune=-mtune=haswell; fi
  kernel=$cpu
  if [[ $kernel == x86_64 ]]; then kernel=x86; fi
  inc+=(-isystem "$includes/$cpu-linux-musl" -isystem "$includes/generic-musl"
        -isystem "$includes/$kernel-linux-any" -isystem "$includes/any-linux-any")
  echo 'int main(void){return 0;}' > empty.c
  zig cc -target "$target" -static -O2 empty.c -o empty -v 2>zig.log
  # A cold Zig cache also logs a partial link that builds crt1.o.
  mapfile -t libs < <(awk '/^ld[.]lld .* -o empty /{for (i=1;i<=NF;i++) if ($i ~ /\/(crt1.o|libc.a|libzigc.a|libcompiler_rt.a)$/) print $i}' zig.log)
  [[ ${#libs[@]} == 4 ]]
  ld=(-nostdlib -static "-Wl,--gc-sections,-z,noexecstack" "${libs[@]}")
fi
{
  echo '#!/usr/bin/env bash'
  printf 'exec %q --target=%q -fuse-ld=lld -Wno-unused-command-line-argument ' "$llvm/bin/clang" "$target"
  printf '%q ' "$tune" "${inc[@]}"
  printf '"$@" '
  printf '%q ' "${ld[@]}"
  echo
} >cc
chmod +x cc
args=(-G Ninja -DCMAKE_SYSTEM_NAME="$os" -DCMAKE_SYSTEM_PROCESSOR="$cpu"
      -DCMAKE_C_COMPILER="$dir/cc" -DCMAKE_AR="$llvm/bin/llvm-ar"
      -DCMAKE_RANLIB="$llvm/bin/llvm-ranlib" -DCMAKE_BUILD_TYPE=Release
      -DCMAKE_C_FLAGS_RELEASE="-O3 -DNDEBUG -flto=thin -ffunction-sections -fdata-sections"
      -DBUILD_SHARED_LIBS=OFF)
disabled=()
for feature in OPENSSL MD LIBB2 LZ4 LZO LZMA ZSTD ZLIB BZip2 LIBXML2 EXPAT PCREPOSIX PCRE2POSIX LIBGCC TAR CPIO CAT UNZIP XATTR ACL ICONV TEST INSTALL; do
  disabled+=("-DENABLE_$feature=OFF")
done
cmake "${args[@]}" -S "$base/la" -B archive "${disabled[@]}"
cmake --build archive --target archive_static -j 5
cmake "${args[@]}" -S "$base/ng" -B ng -DZLIB_COMPAT=ON -DZLIB_ENABLE_TESTS=OFF -DWITH_GTEST=OFF -DWITH_NATIVE_INSTRUCTIONS=OFF
cmake --build ng -j 5
