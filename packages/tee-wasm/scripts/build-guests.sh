#!/usr/bin/env bash
# Compiles guests/*.zig -> guests/dist/*.wasm with the exact MVP flags of SPEC section 1.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
GUESTS_DIR="$(cd "$SCRIPT_DIR/../guests" && pwd)"
DIST_DIR="$GUESTS_DIR/dist"
ZIG="${ZIG:-zig}"
REQUIRED_ZIG_VERSION="0.17.1"

MODE_A_MAX_MEM_BYTES=67108864 # 1024 pages
MODE_B_MAX_MEM_BYTES=16777216 # 256 pages

ZIG_VERSION="$("$ZIG" version)"
if [[ "$ZIG_VERSION" != "$REQUIRED_ZIG_VERSION" ]]; then
  # A different compiler changes the bytes, and with them every wasmModuleHash.
  echo "error: need zig $REQUIRED_ZIG_VERSION, found $ZIG_VERSION" >&2
  exit 1
fi

mkdir -p "$DIST_DIR"

build_guest() {
  local name="$1" max_mem_bytes="$2"
  local src="$GUESTS_DIR/$name.zig" out="$DIST_DIR/$name.wasm"

  rm -f "$out"
  "$ZIG" build-exe "$src" \
    -target wasm32-freestanding \
    -mcpu=mvp \
    -fno-entry \
    -rdynamic \
    -O ReleaseSmall \
    -fstrip \
    --stack 65536 \
    --initial-memory=131072 \
    --max-memory="$max_mem_bytes" \
    -femit-bin="$out"

  if [[ ! -s "$out" ]]; then
    echo "error: $out is missing or empty" >&2
    exit 1
  fi
  printf '%-28s %6d bytes\n' "$name.wasm" "$(wc -c < "$out")"
}

build_guest mode_a_reseller       "$MODE_A_MAX_MEM_BYTES"
build_guest mode_a_router         "$MODE_A_MAX_MEM_BYTES"
build_guest mode_b_private_agent  "$MODE_B_MAX_MEM_BYTES"
build_guest mode_b_host_transform "$MODE_B_MAX_MEM_BYTES"
build_guest mode_b_private_synth  "$MODE_B_MAX_MEM_BYTES"
