param([switch]$Force)
$ErrorActionPreference = 'Stop'
$stateDir = Join-Path $env:LOCALAPPDATA 'AmooLanGateway'
$pidFile = Join-Path $stateDir 'gateway.pid'
$runtimeFile = Join-Path $stateDir 'runtime.json'
$adb = 'D:\Portable\2-tools\android-toolchain\android-sdk\platform-tools\adb.exe'

if (Test-Path $runtimeFile) {
    $runtime = Get-Content -Raw $runtimeFile | ConvertFrom-Json
    & $adb -s $runtime.serial forward --remove "tcp:$($runtime.forwardPort)" 2>$null
}
if (Test-Path $pidFile) {
    $gatewayPid = [int](Get-Content -Raw $pidFile)
    $process = Get-Process -Id $gatewayPid -ErrorAction SilentlyContinue
    if ($process) {
        if (-not $Force) { Stop-Process -Id $gatewayPid -Confirm:$false }
        else { Stop-Process -Id $gatewayPid -Force -Confirm:$false }
    }
    Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
}
Remove-Item -LiteralPath $runtimeFile -Force -ErrorAction SilentlyContinue
Write-Output 'Amoo LAN gateway stopped'
