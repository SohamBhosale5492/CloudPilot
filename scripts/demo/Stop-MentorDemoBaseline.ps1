[CmdletBinding()]
param(
    [ValidateRange(1, 3)]
    [int]$RehearsalNumber,
    [string]$TargetDir,
    [switch]$RemoveVolumes
)

$ErrorActionPreference = 'Stop'
$cloudPilotRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$workspaceRoot = Split-Path -Parent $cloudPilotRoot
if (-not $TargetDir) {
    $TargetDir = if ($PSBoundParameters.ContainsKey('RehearsalNumber')) {
        Join-Path $workspaceRoot ("cloudpilot-demo-rehearsal-$RehearsalNumber")
    } else {
        Join-Path $workspaceRoot 'cloudpilot-demo-rehearsal'
    }
}

$repoDir = Join-Path $TargetDir 'repo'
if (-not (Test-Path -LiteralPath (Join-Path $repoDir 'docker-compose.yml'))) {
    Write-Output "No rehearsal stack found at $repoDir."
    exit 0
}

$prevGrafana = $env:GRAFANA_ADMIN_PASSWORD
if (-not $prevGrafana) { $env:GRAFANA_ADMIN_PASSWORD = 'rehearsal-compose-stop' }
$prevErrPref = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
Push-Location -LiteralPath $repoDir
try {
    $overrideArgs = if (Test-Path -LiteralPath (Join-Path $repoDir 'docker-compose.rehearsal.yml')) {
        @('-f', 'docker-compose.yml', '-f', 'docker-compose.rehearsal.yml')
    } else {
        @()
    }
    if ($RemoveVolumes) {
        & docker compose -p cloudpilot-demo-rehearsal @overrideArgs down -v --remove-orphans *>&1 | Out-Null
    } else {
        & docker compose -p cloudpilot-demo-rehearsal @overrideArgs down --remove-orphans *>&1 | Out-Null
    }
    if ($LASTEXITCODE -ne 0) { throw "Failed stopping cloudpilot-demo-rehearsal stack." }
} finally {
    Pop-Location
    $ErrorActionPreference = $prevErrPref
    if (-not $prevGrafana) { Remove-Item Env:GRAFANA_ADMIN_PASSWORD -ErrorAction SilentlyContinue }
}
Write-Output "Stopped isolated rehearsal stack."
