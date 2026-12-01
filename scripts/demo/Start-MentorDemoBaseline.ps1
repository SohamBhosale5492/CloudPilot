[CmdletBinding()]
param(
    [ValidateRange(1, 3)]
    [int]$RehearsalNumber,
    [string]$TargetDir,
    [switch]$PullMerged,
    [switch]$GenerateTraffic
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
    throw "Rehearsal repository not found at '$repoDir'. Run New-MentorDemoBaseline.ps1 first."
}

$prevGrafana = $env:GRAFANA_ADMIN_PASSWORD
if (-not $prevGrafana) { $env:GRAFANA_ADMIN_PASSWORD = 'rehearsal-admin-password' }

$changedFiles = @()
Push-Location -LiteralPath $repoDir
try {
    if ($PullMerged) {
        $branch = (& git rev-parse --abbrev-ref HEAD).Trim()
        if ($LASTEXITCODE -ne 0 -or $branch -ne 'main') {
            throw "Expected rehearsal repository on branch 'main', found '$branch'. Aborting without merging."
        }
        $dirty = @(& git status --porcelain | Where-Object { $_ -and ($_ -notmatch 'docker-compose\.rehearsal\.yml$') })
        if ($dirty.Count -gt 0) {
            throw "Rehearsal working tree has uncommitted changes. Commit or clean changes before pulling origin/main."
        }
        $beforeSha = (& git rev-parse HEAD).Trim()
        & git fetch origin main
        if ($LASTEXITCODE -ne 0) { throw "git fetch origin main failed." }
        & git pull --ff-only origin main
        if ($LASTEXITCODE -ne 0) { throw "git pull --ff-only origin main failed (refusing auto-merge)." }
        $afterSha = (& git rev-parse HEAD).Trim()
        if ($beforeSha -ne $afterSha) {
            $changedFiles = @(& git diff --name-only $beforeSha $afterSha)
            Write-Output "Synced rehearsal main: $beforeSha -> $afterSha ($($changedFiles.Count) changed file(s))"
        } else {
            Write-Output "Rehearsal main already up to date at $afterSha"
        }
    }

    & docker compose -p cloudpilot-demo-rehearsal -f docker-compose.yml -f docker-compose.rehearsal.yml up -d --build
    if ($LASTEXITCODE -ne 0) { throw "Failed starting cloudpilot-demo-rehearsal stack." }

    if ($PullMerged -and ($changedFiles -contains 'config/observability/alert-rules.yaml' -or $changedFiles -contains 'prometheus/prometheus.yml')) {
        Write-Output "Reloading rehearsal Prometheus rules..."
        $null = Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:9091/-/reload' -TimeoutSec 5
    }
} finally {
    Pop-Location
    if (-not $prevGrafana) { Remove-Item Env:GRAFANA_ADMIN_PASSWORD -ErrorAction SilentlyContinue }
}

foreach ($check in @(
    'http://127.0.0.1:4101/health',
    'http://127.0.0.1:4102/health',
    'http://127.0.0.1:4100/health',
    'http://127.0.0.1:9091/-/ready',
    'http://127.0.0.1:3101/ready',
    'http://127.0.0.1:16687/api/services',
    'http://127.0.0.1:13134/'
)) {
    $deadline = [DateTime]::UtcNow.AddSeconds(60)
    $ready = $false
    while ([DateTime]::UtcNow -lt $deadline) {
        try {
            $r = Invoke-WebRequest -Uri $check -UseBasicParsing -TimeoutSec 3
            if ($r.StatusCode -ge 200 -and $r.StatusCode -lt 300) { $ready = $true; break }
        } catch { }
        Start-Sleep -Milliseconds 700
    }
    if (-not $ready) { throw "Rehearsal endpoint $check did not become ready." }
}

if ($GenerateTraffic) {
    $trafficScript = Join-Path $repoDir 'scripts\generate-demo-traffic.js'
    if (Test-Path -LiteralPath $trafficScript) {
        & node $trafficScript --base-url http://127.0.0.1:4100 --prometheus-url http://127.0.0.1:9091
        if ($LASTEXITCODE -ne 0) { throw "Rehearsal traffic generation failed." }
    } else {
        $products = @(Invoke-RestMethod -Uri 'http://127.0.0.1:4100/api/products' -TimeoutSec 5)
        $available = @($products | Where-Object { [int]$_.stock -ge 1 } | Sort-Object { [int]$_.stock } -Descending)
        if ($available.Count -eq 0) { throw "No products have available stock in rehearsal catalog." }
        $selectedId = [string]$available[0].id
        $null = Invoke-RestMethod -Uri "http://127.0.0.1:4100/api/products/$selectedId" -TimeoutSec 5
        for ($i = 1; $i -le 2; $i++) {
            $body = @{ customerId = "rehearsal-$i"; items = @(@{ productId = $selectedId; quantity = 1 }); paymentMethod = 'credit_card' } | ConvertTo-Json -Compress
            $null = Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:4100/api/orders' -ContentType 'application/json' -Body $body -TimeoutSec 5
            Start-Sleep -Seconds 6
        }
        Write-Output "Generated bounded rehearsal traffic on http://127.0.0.1:4100 using $selectedId."
    }
}

$readyCode = 0
try { $readyCode = [int](Invoke-WebRequest -Uri 'http://127.0.0.1:4102/ready' -UseBasicParsing -TimeoutSec 3).StatusCode }
catch { if ($_.Exception.Response) { $readyCode = [int]$_.Exception.Response.StatusCode } }

Write-Output "Rehearsal stack running: Gateway=http://127.0.0.1:4100 OrderReady=$readyCode Prometheus=http://127.0.0.1:9091 Loki=http://127.0.0.1:3101 Jaeger=http://127.0.0.1:16687"
