param(
  [ValidateSet('Run','Stop','Status','Enable')][string]$Mode = 'Status',
  [switch]$EnableExecution
)
$ErrorActionPreference = 'Stop'
$phaseRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$stateRoot = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'CloudPilot\remediation-worker'
$stopFile = Join-Path $stateRoot 'stop.requested'
$enabledFile = Join-Path $stateRoot 'execution.enabled'
$pauseFile = Join-Path $stateRoot 'stack.paused'
$lockFile = Join-Path $stateRoot 'supervisor.lock'
$logFile = Join-Path $stateRoot 'worker.log'
function Test-WorkerStopRequested { (Test-Path -LiteralPath $stopFile) -or (Test-Path -LiteralPath $pauseFile) }
if ($Mode -eq 'Status') {
  $running = $false
  if (Test-Path -LiteralPath $lockFile) {
    try {
      $probe = [System.IO.File]::Open($lockFile, 'Open', 'Read', 'None')
      $probe.Dispose()
    } catch { $running = $true }
  }
  Write-Output ('supervisor_running=' + $running)
  Write-Output ('execution_disabled=' + (Test-Path -LiteralPath $stopFile))
  Write-Output ('deployment_enabled=' + (Test-Path -LiteralPath $enabledFile))
  Write-Output ('stack_paused=' + (Test-Path -LiteralPath $pauseFile))
  Write-Output ('state_directory=' + $stateRoot)
  if (Test-Path -LiteralPath $logFile) { Get-Content -LiteralPath $logFile -Tail 20 }
  return
}
if ($Mode -eq 'Run' -and -not $EnableExecution) { throw 'Run requires the explicit -EnableExecution deployment switch.' }
New-Item -ItemType Directory -Path $stateRoot -Force | Out-Null
if ($Mode -eq 'Stop') {
  New-Item -ItemType File -Path $stopFile -Force | Out-Null
  Remove-Item -LiteralPath $enabledFile -ErrorAction SilentlyContinue
  Write-Output 'Stop requested. The worker will drain its active execution.'
  return
}
if ($Mode -eq 'Enable') {
  New-Item -ItemType File -Path $enabledFile -Force | Out-Null
  Remove-Item -LiteralPath $stopFile -ErrorAction SilentlyContinue
  Write-Output 'Persistent worker enablement set. Enable the scheduled task once for automatic operation.'
  return
}
if (-not (Test-Path -LiteralPath $enabledFile) -or (Test-WorkerStopRequested)) { Write-Output 'Worker is disabled by deployment or stopped by the local stack.'; return }
$lock = $null
try {
  $lock = [System.IO.File]::Open($lockFile, 'OpenOrCreate', 'ReadWrite', 'None')
} catch { throw 'Another CloudPilot remediation supervisor already holds the local instance lock.' }
try {
  $node = (Get-Command node -ErrorAction Stop).Source
  $entry = Join-Path $phaseRoot 'dist\phase-08\src\worker-main.js'
  if (-not (Test-Path -LiteralPath $entry)) { throw 'Build Phase 08 before enabling the worker.' }
  $env:CLOUDPILOT_ENABLE_REMEDIATION_WORKER = 'true'
  $env:CLOUDPILOT_WORKER_STOP_FILE = $stopFile
  $env:CLOUDPILOT_WORKER_PAUSE_FILE = $pauseFile
  Set-Location -LiteralPath $phaseRoot
  $recentFailures = [System.Collections.Generic.List[datetime]]::new()
  while (-not (Test-WorkerStopRequested)) {
    Add-Content -LiteralPath $logFile -Value ("{0:o} worker starting" -f (Get-Date))
    & $node '--env-file=.env' $entry *>> $logFile
    $exitCode = $LASTEXITCODE
    if (Test-WorkerStopRequested) { break }
    Add-Content -LiteralPath $logFile -Value ("{0:o} worker exited code={1}" -f (Get-Date), $exitCode)
    $now = Get-Date
    for ($i = $recentFailures.Count - 1; $i -ge 0; $i--) {
      if (($now - $recentFailures[$i]).TotalMinutes -gt 10) { $recentFailures.RemoveAt($i) }
    }
    $recentFailures.Add($now)
    if ($recentFailures.Count -ge 5) { throw 'Worker exceeded five exits in ten minutes; supervisor stopped.' }
    Start-Sleep -Seconds ([Math]::Min(30, 2 * [Math]::Pow(2, $recentFailures.Count - 1)))
  }
  Add-Content -LiteralPath $logFile -Value ("{0:o} supervisor stopped" -f (Get-Date))
} finally {
  $lock.Dispose()
  Remove-Item -LiteralPath $lockFile -ErrorAction SilentlyContinue
}
