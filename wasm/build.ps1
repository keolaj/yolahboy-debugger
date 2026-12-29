param(
    [string]$EmsdkPath = "$env:USERPROFILE\Tools\emsdk"
)

$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Split-Path -Parent $ScriptDir
$OutDir = Join-Path $ScriptDir "web\dist"

if (-not (Get-Command emcc -ErrorAction SilentlyContinue)) {
    $EmsdkEnvPs1 = Join-Path $EmsdkPath "emsdk_env.ps1"
    if (Test-Path $EmsdkEnvPs1) {
        & $EmsdkEnvPs1
    } elseif (Test-Path (Join-Path $EmsdkPath "upstream\emscripten\emcc.exe")) {
        $env:EMSDK = $EmsdkPath
        $env:PATH = "$EmsdkPath;$EmsdkPath\upstream\emscripten;$env:PATH"
    } else {
        throw "emcc not found in PATH or under $EmsdkPath. Install/activate Emscripten SDK first."
    }
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$Sources = @(
    (Join-Path $ScriptDir "yolahboy_wasm.c"),
    (Join-Path $RepoRoot "core\emulator.c"),
    (Join-Path $RepoRoot "core\cpu\cpu.c"),
    (Join-Path $RepoRoot "core\cpu\operations.c"),
    (Join-Path $RepoRoot "core\mmu\mmu.c"),
    (Join-Path $RepoRoot "core\mmu\cartridge.c"),
    (Join-Path $RepoRoot "core\gpu\gpu.c"),
    (Join-Path $RepoRoot "core\timer\timer.c"),
    (Join-Path $RepoRoot "core\controller\controller.c"),
    (Join-Path $RepoRoot "core\apu\apu.c")
)

$OutJs = Join-Path $OutDir "yolahboy.js"

$Args = @(
    "-O3",
    "-Wall",
    "-Wextra",
    "-Wno-unused-parameter",
    "-Wno-missing-field-initializers",
    "-sMODULARIZE=1",
    "-sEXPORT_ES6=1",
    "-sEXPORT_NAME=createYolahBoy",
    "-sENVIRONMENT=web,worker,node",
    "-sALLOW_MEMORY_GROWTH=1",
    "-sINITIAL_MEMORY=16777216",
    "-sEXPORTED_RUNTIME_METHODS=['HEAPU8','HEAPU32','HEAPF32','UTF8ToString']",
    "-o", $OutJs
) + $Sources

Write-Host "Building YolahBoy WebAssembly module..."
& emcc @Args
if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
}

Write-Host "Build succeeded!"
Write-Host "  $OutDir\yolahboy.js"
Write-Host "  $OutDir\yolahboy.wasm"
