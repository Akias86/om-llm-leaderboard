#!/bin/sh
# Use Emscripten 7.0.5 and the pinned ianh/omsim sources.
set -eu
cd "$(dirname "$0")/.."
rev=7f2f44786915b75381c6ddb5e2b75c8775cb678e
# Read the commit directly so the sibling checkout can stay on any branch.
src=$(mktemp -d)
trap 'rm -rf "$src"' EXIT
git -C "${OMSIM_DIR:-../omsim}" archive "$rev" -- '*.h' main.c verifier.c \
  decode.c parse.c sim.c collision.c steady-state.c | tar -xf - -C "$src"
if [ "${1:-}" = "--native" ]; then
  "${CC:-cc}" -O3 -DNDEBUG -o "$2" "$src"/main.c "$src"/verifier.c \
    "$src"/decode.c "$src"/parse.c "$src"/sim.c "$src"/collision.c "$src"/steady-state.c -lm
  exit 0
fi
"${EMCC:-emcc}" -std=c11 -O3 -flto -DNDEBUG -I"$src" scripts/verify.c \
  "$src"/decode.c "$src"/parse.c "$src"/sim.c "$src"/collision.c \
  --no-entry -sFILESYSTEM=0 -sEXPORTED_FUNCTIONS=___wrap_malloc,_verify \
  -sINITIAL_MEMORY=2MB -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=48MB \
  -Wl,--wrap=malloc,--wrap=calloc,--wrap=realloc -sSTACK_SIZE=512KB -o "$src/omsim.wasm"
install -m 644 "$src/omsim.wasm" src/omsim.wasm
