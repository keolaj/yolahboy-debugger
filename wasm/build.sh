#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
OUT_DIR="$SCRIPT_DIR/web/dist"

mkdir -p "$OUT_DIR"

emcc -O3 -Wall -Wextra -Wno-unused-parameter -Wno-missing-field-initializers \
  -sMODULARIZE=1 \
  -sEXPORT_ES6=1 \
  -sEXPORT_NAME=createYolahBoy \
  -sENVIRONMENT=web,worker,node \
  -sALLOW_MEMORY_GROWTH=1 \
  -sINITIAL_MEMORY=16777216 \
  -sEXPORTED_RUNTIME_METHODS="['HEAPU8','HEAPU32','HEAPF32','UTF8ToString']" \
  -o "$OUT_DIR/yolahboy.js" \
  "$SCRIPT_DIR/yolahboy_wasm.c" \
  "$REPO_ROOT/core/emulator.c" \
  "$REPO_ROOT/core/cpu/cpu.c" \
  "$REPO_ROOT/core/cpu/operations.c" \
  "$REPO_ROOT/core/mmu/mmu.c" \
  "$REPO_ROOT/core/mmu/cartridge.c" \
  "$REPO_ROOT/core/gpu/gpu.c" \
  "$REPO_ROOT/core/timer/timer.c" \
  "$REPO_ROOT/core/controller/controller.c" \
  "$REPO_ROOT/core/apu/apu.c"

echo "Built $OUT_DIR/yolahboy.js and $OUT_DIR/yolahboy.wasm"
