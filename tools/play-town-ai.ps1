# Only ranger reads .env. Never put either credential in process arguments.
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath (Split-Path -Parent $PSScriptRoot)
$server = Join-Path $PWD 'target\release\world-runtime.exe'
$ranger = Join-Path $PWD 'target\release\ranger.exe'
if (Get-Command cargo -ErrorAction SilentlyContinue) {
    cargo build --release --locked --bin world-runtime --bin ranger
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
}
if (!(Test-Path -LiteralPath $server) -or !(Test-Path -LiteralPath $ranger)) {
    throw 'Build the world-runtime and ranger binaries first with Cargo.'
}
if (!$env:OPENCODE_API_KEY -and !(Test-Path -LiteralPath '.env')) {
    throw 'Set OPENCODE_API_KEY in .env before using the AI town.'
}

if (!$env:WORLD_ID) { $env:WORLD_ID = 'town-ai' }
if (!$env:PORT) { $env:PORT = '3000' }
if (!$env:RANGER_ACTORS) { $env:RANGER_ACTORS = 'resident-1' }
$env:RANGER_REQUEST_LIMIT = '1'
if (!$env:RANGER_TIMEOUT_MS) { $env:RANGER_TIMEOUT_MS = '18000' }
if (!$env:RANGER_MODEL) { $env:RANGER_MODEL = 'jev-1.16' }
$env:WORLD_URL = 'ws://127.0.0.1:' + $env:PORT
$env:COLS = '128'
$env:RANGER_MODE = 'goals'
$env:RANGER_PROVIDER = 'opencode-go'
$random = [System.Security.Cryptography.RandomNumberGenerator]::Create()
try {
    $bytes = New-Object byte[] 32
    $random.GetBytes($bytes)
    $env:RANGER_KEY = [System.BitConverter]::ToString($bytes).Replace('-', '')
} finally {
    $random.Dispose()
}
Write-Host "OpenCode Go / $env:RANGER_MODEL / $env:WORLD_ID / $env:RANGER_ACTORS"
Write-Host "Total model request limit: $env:RANGER_REQUEST_LIMIT. The town continues locally after the limit."
$controller = Start-Process -FilePath $ranger -WorkingDirectory $PWD.Path -PassThru -WindowStyle Hidden
try {
    Remove-Item -LiteralPath Env:OPENCODE_API_KEY -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 400
    if ($controller.HasExited) { throw 'Controller stopped. Check .env, model, actors and request limit.' }
    & $server play-town
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
} finally {
    if (!$controller.HasExited) { $controller.Kill() }
    $controller.Dispose()
}
