#!/usr/bin/env bash
set -euo pipefail
base=$WORK
root=$(cd "$(dirname "$0")" && pwd)
rt=$base/tool/lib/runtime-sources/src
export HOME=$base/$1
cd "$HOME"
mkdir -p runtime
cd runtime
scriptc=$base/tool/bin/scriptc
"$scriptc" build "$root/unpack.ts" --ffi "$root/ffi.json" --emit llvm -o program.ll
"$scriptc" build "$root/unpack.ts" --ffi "$root/ffi.json" --print native-link-info -o probe.o > recipe.json
jq -er --slurpfile info recipe.json '
  .flavors.release.runtime_units as $units | $info[0] as $i |
  if .version != $i.compiler_version or .runtime_abi != $i.runtime_abi
  then error("Runtime ABI mismatch") else . end |
  $i.link.input_order[] | select(. != $i.program.object) as $path |
  [$units[] | .source as $src | .variants[] | select(.when.workers != true) | .path as $suffix |
   select($path | endswith("/"+$suffix)) | [$src, (.defines[] | "-D"+.)] | join(" ")] |
  if length != 1 then error($path) else .[0] end
' "$base/tool/lib/runtime-linux-x64-gnu/runtime-pack.json" > units
common=(-O3 -flto=thin -fvisibility=hidden -ffunction-sections -fdata-sections)
if [[ $1 == linux-* ]]; then
  common+=(-DSCR_MUSL)
  echo scr_musl.c >> units
fi
xargs -P5 -L1 ../cc "${common[@]}" -std=gnu11 -D_GNU_SOURCE -DNDEBUG -I"$rt" -c < <(sed "s|^|$rt/|" units)
llvm-ar rcs runtime.a scr_*.o
../cc "${common[@]}" -Wno-override-module -c program.ll -o program.o
