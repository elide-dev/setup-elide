#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$WORK/$1"
flags=(-O3 -flto=thin -fvisibility=hidden -ffunction-sections -fdata-sections)
ld=()
if [[ $1 == linux-* ]]; then ld+=("-Wl,-s,--thinlto-jobs=4"); fi
./cc "${flags[@]}" -I"$WORK/la/libarchive" -I"$PWD/ng" -I"$WORK/ng" -DLIBARCHIVE_STATIC -c "$root/native/unpack.c" -o unpack.o
./cc "${flags[@]}" -c "$root/native/launch.c" -o launch.o
./cc "${ld[@]}" runtime/program.o launch.o unpack.o runtime/runtime.a archive/libarchive/libarchive.a ng/libz.a -o "$root/dist/native/$1"
