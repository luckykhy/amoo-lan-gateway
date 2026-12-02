$ErrorActionPreference = 'Stop'
$keyFile = Join-Path $env:LOCALAPPDATA 'AmooLanGateway\lan-key.dpapi'
if (-not (Test-Path $keyFile)) { throw 'LAN key has not been generated. Run scripts\start.ps1 first.' }
$secure = Get-Content -Raw $keyFile | ConvertTo-SecureString
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
    [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
} finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
}
