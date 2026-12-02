$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$keyFile = Join-Path $env:LOCALAPPDATA 'AmooLanGateway\lan-key.dpapi'
if (-not (Test-Path $keyFile)) { throw 'LAN key has not been generated. Run scripts\start.ps1 first.' }
$secure = Get-Content -Raw $keyFile | ConvertTo-SecureString
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
    $env:AMOO_LAN_KEY = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
} finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
}
$node = 'D:\Portable\2-tools\agent\nodejs-runtime\node.exe'
& $node (Join-Path $root 'scripts\configure-zcode.cjs')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
