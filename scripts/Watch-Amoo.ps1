$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$stateDir = Join-Path $env:LOCALAPPDATA 'AmooLanGateway'
$logDir = Join-Path $root 'logs'
$log = Join-Path $logDir 'watchdog.log'
$adb = 'D:\Portable\2-tools\android-toolchain\android-sdk\platform-tools\adb.exe'
$serial = '192.168.2.56:33865'
New-Item -ItemType Directory -Path $logDir -Force | Out-Null

function Write-Log([string]$message) {
    $line = '[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message
    Add-Content -LiteralPath $log -Value $line -Encoding UTF8
}

function Test-Gateway {
    param([string]$Key)
    try {
        $headers = @{ Authorization = "Bearer $Key" }
        $null = Invoke-RestMethod -Uri 'http://127.0.0.1:8787/v1/models' -Headers $headers -TimeoutSec 5
        return $true
    } catch {
        return $false
    }
}

function Get-LanKey {
    $keyFile = Join-Path $stateDir 'lan-key.dpapi'
    if (-not (Test-Path $keyFile)) { return '' }
    $secure = Get-Content -Raw $keyFile | ConvertTo-SecureString
    $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
}

$mutex = New-Object System.Threading.Mutex($false, 'Local\AmooLanGatewayWatchdog')
$locked = $false
try {
    try { $locked = $mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) { exit 0 }

    $key = Get-LanKey
    $listening = [bool](Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue)
    $healthy = $false
    if ($listening -and $key) { $healthy = Test-Gateway -Key $key }
    elseif ($listening -and -not $key) { $healthy = $true }

    if ($healthy) { exit 0 }

    Write-Log "Gateway unhealthy (listening=$listening, keyPresent=$([bool]$key)); restarting once."
    & (Join-Path $root 'scripts\stop.ps1') | Out-Null
    $previousErrorAction = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        & $adb connect $serial 2>$null | Out-Null
    } finally {
        $ErrorActionPreference = $previousErrorAction
    }
    $start = Join-Path $root 'scripts\start.ps1'
    $startArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', ('"{0}"' -f $start))
    Start-Process -FilePath 'powershell.exe' -ArgumentList $startArgs -WindowStyle Hidden | Out-Null
    $after = $false
    for ($attempt = 0; $attempt -lt 10; $attempt++) {
        Start-Sleep -Seconds 2
        if (Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue) { $after = $true; break }
    }
    Write-Log "Gateway restart verification: listening=$after"
    if (-not $after) { exit 1 }

    foreach ($pkg in 'com.stepos.agentbus', 'com.stepos.stepclaw', 'com.stepos.ailauncher') {
        $previousErrorAction = $ErrorActionPreference
        try {
            $ErrorActionPreference = 'Continue'
            $pidText = & $adb -s $serial shell pidof $pkg 2>$null | Select-Object -First 1
        } finally {
            $ErrorActionPreference = $previousErrorAction
        }
        if ([string]::IsNullOrWhiteSpace($pidText)) {
            Write-Log "ALARM phone process absent: $pkg; manual reopen required."
        }
    }
}
finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
