param([ValidateSet('Enable', 'Disable', 'Status')][string]$Action = 'Status')
$ErrorActionPreference = 'Stop'
$adb = 'D:\Portable\2-tools\android-toolchain\android-sdk\platform-tools\adb.exe'
$serial = '192.168.2.56:33865'
$stateDir = Join-Path $env:LOCALAPPDATA 'AmooLanGateway'
$stateFile = Join-Path $stateDir 'phone-keepalive.json'
$packages = @('com.stepos.agentbus', 'com.stepos.stepclaw', 'com.stepos.ailauncher')
New-Item -ItemType Directory -Path $stateDir -Force | Out-Null

function Get-DozeSet {
    $lines = & $adb -s $serial shell cmd deviceidle whitelist
    $set = @{}
    foreach ($line in $lines) {
        $pkg = ($line -split '[:,\s]+' | Where-Object { $_ -match '^com\.' } | Select-Object -First 1)
        if ($pkg) { $set[$pkg] = $true }
    }
    return ,$set
}

function Get-FreezeSet {
    $lines = & $adb -s $serial shell dumpsys activity freeze whitelist
    $set = @{}
    foreach ($line in $lines) {
        if ($line -match 'freeze white app:\s*(\S+)') { $set[$matches[1]] = $true }
    }
    return ,$set
}

function Test-InSet($set, $pkg) {
    return $set.ContainsKey($pkg)
}

if ($Action -eq 'Status') {
    $doze = Get-DozeSet
    $freeze = Get-FreezeSet
    foreach ($pkg in $packages) {
        [PSCustomObject]@{
            Package = $pkg
            DozeWhitelisted = Test-InSet $doze $pkg
            FreezeWhitelisted = Test-InSet $freeze $pkg
            Running = [bool](& $adb -s $serial shell pidof $pkg 2>$null)
        }
    }
    return
}

if ($Action -eq 'Enable') {
    $doze = Get-DozeSet
    $freeze = Get-FreezeSet
    $previousDoze = @{}
    $previousFreeze = @{}
    $addedDoze = @()
    $addedFreeze = @()
    foreach ($pkg in $packages) {
        $previousDoze[$pkg] = Test-InSet $doze $pkg
        $previousFreeze[$pkg] = Test-InSet $freeze $pkg
        if (-not $previousDoze[$pkg]) {
            & $adb -s $serial shell cmd deviceidle whitelist "+$pkg" | Out-Null
            $addedDoze += $pkg
        }
        if (-not $previousFreeze[$pkg]) {
            & $adb -s $serial shell dumpsys activity freeze whiteAdd $pkg | Out-Null
            $addedFreeze += $pkg
        }
    }
    $state = @{
        serial = $serial
        enabledAt = (Get-Date).ToString('o')
        previousDoze = $previousDoze
        previousFreeze = $previousFreeze
        addedDoze = $addedDoze
        addedFreeze = $addedFreeze
    }
    $state | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $stateFile -Encoding UTF8
    Write-Output "Phone keepalive enabled; doze added=$($addedDoze.Count), freeze added=$($addedFreeze.Count)"
    return
}

if (-not (Test-Path $stateFile)) { throw 'phone-keepalive state not found; nothing to roll back' }
$state = Get-Content -Raw $stateFile | ConvertFrom-Json
foreach ($pkg in $packages) {
    $hadDoze = [bool]$state.previousDoze.$pkg
    $hadFreeze = [bool]$state.previousFreeze.$pkg
    if (-not $hadDoze) { & $adb -s $serial shell cmd deviceidle whitelist "-$pkg" | Out-Null }
    if (-not $hadFreeze) { & $adb -s $serial shell dumpsys activity freeze whiteRemove $pkg | Out-Null }
}
Write-Output 'Phone keepalive rolled back to previous whitelist state'
