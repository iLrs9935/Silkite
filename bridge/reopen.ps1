$ErrorActionPreference='Stop'
foreach ($name in @('Codex','Antigravity')) {
  if ([Environment]::GetEnvironmentVariable("NS_$($name.ToUpperInvariant())") -ne '1') {continue}
  $apps=@(Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object {$_.MainWindowHandle -ne 0 -and $_.SessionId -eq (Get-Process -Id $PID).SessionId})
  if (!$apps.Count) {Write-Output idle; continue}
  if ($env:NS_MODE -eq 'inspect') {Write-Output running; continue}
  $p=$apps[0]
  $path=$p.Path
  if ($apps.Count -ne 1 -or !$path -or !$p.CloseMainWindow()) {Write-Output denied;continue}
  if (!$p.WaitForExit(15000)) {Write-Output timeout;continue}
  if ($env:NS_MODE -eq 'close') {Write-Output closed; continue}
  try {Start-Process -FilePath $path; Write-Output opened} catch {Write-Output failed}
}
