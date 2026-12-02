$ErrorActionPreference = 'Stop'
Unregister-ScheduledTask -TaskName 'Portable-AmooWatch' -Confirm:$false -ErrorAction SilentlyContinue
Write-Output 'Portable-AmooWatch unregistered'
