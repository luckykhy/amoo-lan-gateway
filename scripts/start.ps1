$ErrorActionPreference = 'Stop'
$existing = Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue
if ($existing) {
    Write-Output 'Amoo LAN gateway is already listening on 8787'
    exit 0
}
$root = Split-Path -Parent $PSScriptRoot
$stateDir = Join-Path $env:LOCALAPPDATA 'AmooLanGateway'
New-Item -ItemType Directory -Path $stateDir -Force | Out-Null
$lockFile = Join-Path $stateDir 'start.lock'
try { $lock = [IO.File]::Open($lockFile, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None) }
catch { Write-Output 'Amoo LAN gateway start already in progress'; exit 0 }
$keyFile = Join-Path $stateDir 'lan-key.dpapi'
$logDir = Join-Path $root 'logs'
New-Item -ItemType Directory -Path $stateDir, $logDir -Force | Out-Null

if (-not (Test-Path $keyFile)) {
    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RNGCryptoServiceProvider]::new()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    $plain = [Convert]::ToBase64String($bytes)
    $secure = ConvertTo-SecureString $plain -AsPlainText -Force
    [IO.File]::WriteAllText($keyFile, (ConvertFrom-SecureString $secure), [Text.Encoding]::ASCII)
}

$secure = Get-Content -Raw $keyFile | ConvertTo-SecureString
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
    $env:AMOO_LAN_KEY = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
} finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
}
$env:AMOO_GATEWAY_STATE_DIR = $stateDir
$env:AMOO_LAN_HOST = '0.0.0.0'
$env:AMOO_LAN_PORT = '8787'

$node = 'D:\Portable\2-tools\agent\nodejs-runtime\node.exe'
$entry = Join-Path $root 'src\index.cjs'
$stdout = Join-Path $logDir 'gateway.out.log'
$stderr = Join-Path $logDir 'gateway.err.log'
$process = Start-Process -FilePath $node -ArgumentList @("`"$entry`"") -WorkingDirectory $root -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru
Set-Content -Path (Join-Path $stateDir 'gateway.pid') -Value $process.Id -Encoding ascii
Start-Sleep -Seconds 2
if ($process.HasExited) {
    throw "Gateway exited during startup. See $stderr"
}
Write-Output "Amoo LAN gateway started (PID $($process.Id))"
Write-Output 'Base URL: http://<PC-LAN-IP>:8787/v1'
Write-Output 'Models: openclaw/default, openclaw/main, openclaw/proactive, openclaw/task-bot'
Write-Output "API key: run scripts\show-key.ps1"
