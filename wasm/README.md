# YolahBoy WebAssembly Debugger

Compiles `yolahboy-core` to WebAssembly (`.wasm` + ES module `.js`) with a browser-based debugger modeled after the desktop C++/ImGui debugger: live CPU registers, VRAM tile viewer, SM83 disassembler with breakpoints, 64 KB hex memory editor, GPU LCDC/STAT tables, AudioWorklet stereo audio, and keyboard/gamepad/on-screen controls.

## Build

Requires the [Emscripten SDK](https://emscripten.org/docs/getting_started/downloads.html) (`emcc`).

**Windows (PowerShell):**
```powershell
.\wasm\build.ps1
```

**macOS / Linux:**
```bash
./wasm/build.sh
```

**Or via CMake + Emscripten:**
```bash
emcmake cmake -S . -B build-wasm
cmake --build build-wasm
```

Outputs are written to `wasm/web/dist/yolahboy.js` and `wasm/web/dist/yolahboy.wasm`.

## Preview Locally

```bash
node wasm/serve.mjs
```

Then open `http://127.0.0.1:8080` and drop any `.gb` ROM onto the screen.

## Deploying on a Portfolio Site

Copy the entire `wasm/web/` directory to any static host (GitHub Pages, Vercel, Netlify, etc.) — everything is self-contained with zero runtime dependencies.
