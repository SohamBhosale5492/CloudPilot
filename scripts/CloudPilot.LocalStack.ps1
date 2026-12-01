$ErrorActionPreference = 'Stop'
$script:CloudPilotRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$script:DemoRoot = Join-Path (Split-Path -Parent $CloudPilotRoot) 'cloudpilot-demo-store'
$script:WorkerTask = 'CloudPilot-Remediation-Worker'
$script:WorkerState = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'CloudPilot\remediation-worker'
$script:WorkerPause = Join-Path $WorkerState 'stack.paused'
$script:WorkerStop = Join-Path $WorkerState 'stop.requested'
$script:WorkerEnabled = Join-Path $WorkerState 'execution.enabled'
$script:WorkerStatus = Join-Path $WorkerState 'worker-status.json'
$script:WorkerLock = Join-Path $WorkerState 'supervisor.lock'
$script:WorkerScript = Join-Path $CloudPilotRoot 'phase-08\scripts\supervise-remediation-worker.ps1'
$hash = [Security.Cryptography.SHA256]::Create()
try { $workspaceKey = [BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($CloudPilotRoot.ToLowerInvariant()))).Replace('-', '').Substring(0, 16) }
finally { $hash.Dispose() }
$script:StackState = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) ("CloudPilot\local-stack-" + $workspaceKey)
$script:Apps = [ordered]@{
    api = @{ Directory = (Join-Path $CloudPilotRoot 'phase-08'); Port = 3000; Url = 'http://127.0.0.1:3000/health/readiness' }
    frontend = @{ Directory = (Join-Path $CloudPilotRoot 'frontend'); Port = 5173; Url = 'http://127.0.0.1:5173/' }
}
# These are the existing local Compose containers, including their persistent storage.
# Start and stop the existing containers by ID to avoid Compose interpolation and recreation.
$script:Containers = [ordered]@{
    'cloudpilot-postgres' = @('phase-06', 'postgres')
    'demo-store-postgres' = @('cloudpilot-demo-store', 'postgres')
    'demo-store-loki' = @('cloudpilot-demo-store', 'loki')
    'demo-store-jaeger' = @('cloudpilot-demo-store', 'jaeger')
    'demo-store-otel-collector' = @('cloudpilot-demo-store', 'otel-collector')
    'demo-store-blackbox-exporter' = @('cloudpilot-demo-store', 'blackbox-exporter')
    'demo-store-prometheus' = @('cloudpilot-demo-store', 'prometheus')
    'demo-store-grafana' = @('cloudpilot-demo-store', 'grafana')
    'demo-store-product-service' = @('cloudpilot-demo-store', 'product-service')
    'demo-store-order-service' = @('cloudpilot-demo-store', 'order-service')
    'demo-store-api-gateway' = @('cloudpilot-demo-store', 'api-gateway')
}
$script:Endpoints = [ordered]@{
    'Backend' = $Apps.api.Url
    'Frontend' = $Apps.frontend.Url
    'API Gateway' = 'http://127.0.0.1:4000/health'
    'Product Service' = 'http://127.0.0.1:4001/health'
    'Order Service' = 'http://127.0.0.1:4002/health'
    'Order readiness' = 'http://127.0.0.1:4002/ready'
    'Prometheus' = 'http://127.0.0.1:9090/-/ready'
    'Grafana' = 'http://127.0.0.1:3002/api/health'
    'Loki' = 'http://127.0.0.1:3100/ready'
    'Jaeger' = 'http://127.0.0.1:16686/api/services'
    'Collector' = 'http://127.0.0.1:13133/'
}

function Wait-StackCheck([string]$Description, [int]$Seconds, [scriptblock]$Check) {
    $deadline = [DateTime]::UtcNow.AddSeconds($Seconds)
    do {
        if (& $Check) { return }
        Start-Sleep -Milliseconds 700
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "$Description did not become ready within $Seconds seconds."
}

function Get-LocalHttpCode([string]$Url) {
    try { [int](Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 3).StatusCode }
    catch {
        if ($_.Exception.Response) { [int]$_.Exception.Response.StatusCode } else { 0 }
    }
}

function Test-DockerEngine {
    if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { return $false }
    $endpoint = if ($env:DOCKER_HOST -and -not $env:DOCKER_CONTEXT) { $env:DOCKER_HOST }
        else { & docker context inspect --format '{{.Endpoints.docker.Host}}' 2>$null }
    if ($endpoint -notmatch '^npipe:////\./pipe/(dockerDesktopLinuxEngine|docker_engine)$') {
        throw 'Select the local Docker Desktop Linux context before managing this stack.'
    }
    try {
        $os = & docker info --format '{{.OSType}}' 2>$null
        return ($LASTEXITCODE -eq 0 -and $os -eq 'linux')
    } catch { return $false }
}

function Start-LocalDocker {
    if (Test-DockerEngine) { return }
    $desktop = Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'
    if (-not (Test-Path -LiteralPath $desktop -PathType Leaf)) { throw 'Docker Desktop is unavailable. Install or start Docker Desktop and retry.' }
    if (-not (Get-Process -Name 'Docker Desktop' -ErrorAction SilentlyContinue)) {
        Start-Process -FilePath $desktop -WindowStyle Hidden
    }
    Wait-StackCheck 'Docker Engine' 150 { Test-DockerEngine }
}

function Get-StackContainer([string]$Name) {
    $type = $Containers[$Name]
    if (-not $type) { throw 'Container is not in the local stack allowlist.' }
    # Windows PowerShell 5.1 strips embedded quotes in native Go-template arguments.
    # Capture JSON in memory; never emit inspection output (Config.Env contains secrets).
    try {
        $json = & docker inspect --type container $Name 2>$null
        if ($LASTEXITCODE -ne 0) { throw 'Inspection failed.' }
        $items = @((($json -join "`n") | ConvertFrom-Json -ErrorAction Stop))
    } catch { throw "Could not inspect existing container $Name. Check Docker availability and the original Compose containers." }
    if ($items.Count -ne 1) { throw "Unexpected inspection result for $Name." }
    $container = $items[0]
    $labels = $container.Config.Labels
    $expectedDir = if ($type[0] -eq 'phase-06') { Join-Path $CloudPilotRoot 'phase-06' } else { $DemoRoot }
    $workingDir = [string]$labels.'com.docker.compose.project.working_dir'
    if ($container.Id -notmatch '^[0-9a-f]{64}$' -or $container.Name -ne "/$Name" -or
        $labels.'com.docker.compose.project' -ne $type[0] -or
        $labels.'com.docker.compose.service' -ne $type[1] -or
        $workingDir.Replace('/', '\').TrimEnd('\') -ne $expectedDir.TrimEnd('\')) {
        throw "Container $Name does not belong to the expected local Compose project."
    }
    @{ Id = $container.Id; Status = $container.State.Status }
}

function Test-StackPostgres([string]$Name, [string]$Database) {
    $role = if ($Name -eq 'cloudpilot-postgres') { 'cloudpilot_runtime' } else { 'postgres' }
    $null = & docker exec $Name pg_isready -q -U $role -d $Database 2>$null
    $LASTEXITCODE -eq 0
}

function Get-ManagedApp([string]$Role) {
    $file = Join-Path $StackState "$Role.json"
    if (-not (Test-Path -LiteralPath $file)) { return }
    $record = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
    if ($record.pid -le 0 -or $record.token -notmatch '^[0-9a-f]{32}$') { throw "Invalid $Role process record at $file." }
    $process = Get-Process -Id $record.pid -ErrorAction SilentlyContinue
    if ($process -and $process.StartTime.ToUniversalTime().Ticks.ToString() -eq $record.started) { return $record }
}

function Test-AppPort([int]$Port) {
    $listeners = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
    return [bool]($listeners | Where-Object Port -eq $Port)
}

function Assert-AppOwnership {
    foreach ($role in $Apps.Keys) {
        if (-not (Get-ManagedApp $role) -and (Test-AppPort $Apps[$role].Port)) {
            throw "$role port $($Apps[$role].Port) belongs to an unmanaged process. Stop it from its owning terminal and retry."
        }
    }
}

function Invoke-AppPreflight([string]$Role) {
    $app = $Apps[$Role]
    $node = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $entry = Join-Path $PSScriptRoot 'cloudpilot-local-process.cjs'
    Push-Location -LiteralPath $app.Directory
    try {
        if ($Role -eq 'api') {
            if (-not (Test-Path -LiteralPath '.env' -PathType Leaf)) { throw 'Missing phase-08/.env. Configure the existing local API runtime environment first.' }
            & $node '--env-file=.env' $entry $Role '-' 'check'
        } else { & $node $entry $Role '-' 'check' }
        if ($LASTEXITCODE -ne 0) { throw "$Role configuration validation failed." }
    } finally { Pop-Location }
}

function Request-ManagedAppStop([string]$Role) {
    $record = Get-ManagedApp $Role
    if ($record) {
        $marker = Join-Path $StackState ($record.token + '.stop')
        $null = New-Item -ItemType File -Path $marker -Force
    }
}

function Start-ManagedApp([string]$Role) {
    if (Get-ManagedApp $Role) { return }
    if (Test-AppPort $Apps[$Role].Port) { throw "$Role port was occupied during startup." }
    $node = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $entry = Join-Path $PSScriptRoot 'cloudpilot-local-process.cjs'
    $token = [guid]::NewGuid().ToString('N')
    $marker = Join-Path $StackState ($token + '.stop')
    $pidFile = Join-Path $StackState ($token + '.pid')
    $outLog = Join-Path $StackState "$Role.out.log"
    $errLog = Join-Path $StackState "$Role.error.log"
    if (Test-Path -LiteralPath $pidFile) { Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue }
    $launchedViaWmi = $false
    $childPid = 0
    try {
        $startup = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly -ErrorAction Stop
        $cmdLine = ('"{0}" "{1}" --spawn-detached {2} "{3}" "{4}" "{5}" "{6}"' -f $node, $entry, $Role, $marker, $outLog, $errLog, $pidFile)
        $res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
            CommandLine = $cmdLine
            CurrentDirectory = $Apps[$Role].Directory
            ProcessStartupInformation = $startup
        } -ErrorAction Stop
        if ($res.ReturnValue -eq 0 -and $res.ProcessId) {
            Wait-StackCheck "$Role detached spawner" 15 {
                (Test-Path -LiteralPath $pidFile) -or (-not (Get-Process -Id $res.ProcessId -ErrorAction SilentlyContinue))
            }
            if (Test-Path -LiteralPath $pidFile) {
                $childPid = [int](Get-Content -LiteralPath $pidFile -Raw).Trim()
                $launchedViaWmi = ($childPid -gt 0)
            }
        }
    } catch {
        $launchedViaWmi = $false
    } finally {
        Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
    }
    if (-not $launchedViaWmi) {
        Push-Location -LiteralPath $Apps[$Role].Directory
        try {
            $pidText = & $node $entry '--spawn-detached' $Role $marker $outLog $errLog
            if ($LASTEXITCODE -or [string]::IsNullOrWhiteSpace(($pidText -join ''))) {
                throw "Failed to spawn detached $Role process."
            }
        } finally {
            Pop-Location
        }
        $childPid = [int](($pidText | Select-Object -First 1).Trim())
    }
    $process = Get-Process -Id $childPid -ErrorAction Stop
    try {
        @{ pid = $process.Id; started = $process.StartTime.ToUniversalTime().Ticks.ToString(); token = $token } |
            ConvertTo-Json -Compress | Set-Content -LiteralPath (Join-Path $StackState "$Role.json") -Encoding UTF8
    } catch {
        $null = New-Item -ItemType File -Path $marker -Force
        throw
    }
}

function Invoke-WithStackLock([scriptblock]$Action) {
    $null = New-Item -ItemType Directory -Path $StackState -Force
    try { $lock = [IO.File]::Open((Join-Path $StackState 'operation.lock'), 'OpenOrCreate', 'ReadWrite', 'None') }
    catch { throw 'A CloudPilot startup or shutdown is already in progress.' }
    try { & $Action } finally { $lock.Dispose() }
}

function Get-LocalWorkerTask {
    $task = Get-ScheduledTask -TaskName $WorkerTask -ErrorAction SilentlyContinue
    if ($task -and ($task.Actions.Count -ne 1 -or $task.Actions[0].Arguments -notlike ('*' + $WorkerScript + '*'))) {
        throw "Scheduled Task $WorkerTask does not point to this CloudPilot workspace."
    }
    $task
}

function Test-WorkerSupervisor {
    if (-not (Test-Path -LiteralPath $WorkerLock)) { return $false }
    try { $lock = [IO.File]::Open($WorkerLock, 'Open', 'Read', 'None'); $lock.Dispose(); return $false }
    catch { return $true }
}

function Get-WorkerProcesses {
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
        Where-Object CommandLine -Match '(?i)(?:^|[/\\\s])worker-main\.js(?:"|\s|$)'
}

function Get-WorkerHealth {
    if (-not (Test-Path -LiteralPath $WorkerEnabled) -or (Test-Path -LiteralPath $WorkerStop)) { return 'disabled' }
    if (Test-Path -LiteralPath $WorkerPause) { return 'paused' }
    if (-not (Test-WorkerSupervisor) -or -not (Get-WorkerProcesses)) { return 'unavailable' }
    try {
        $value = Get-Content -LiteralPath $WorkerStatus -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
        # PowerShell 7 converts ISO JSON dates to DateTime; Windows PowerShell 5.1 keeps strings.
        $observedAt = if ($value.at -is [DateTime]) {
            [DateTimeOffset]::new($value.at)
        } else {
            [DateTimeOffset]::Parse([string]$value.at, [Globalization.CultureInfo]::InvariantCulture)
        }
        $age = ([DateTimeOffset]::UtcNow - $observedAt).TotalSeconds
        if ($age -lt 0 -or $age -gt 10 -or $value.state -notin @('idle','polling','executing','error','draining')) { return 'unavailable' }
        if ($value.state -eq 'idle' -and -not $value.lastPollAt) { return 'starting' }
        return [string]$value.state
    } catch { return 'unavailable' }
}

function Get-ReadinessProbe {
    $query = [uri]::EscapeDataString('probe_success{job="order-service-readiness"}')
    $status = [uri]::EscapeDataString('probe_http_status_code{job="order-service-readiness"}')
    $base = 'http://127.0.0.1:9090/api/v1/query?query='
    $a = Invoke-RestMethod ($base + $query) -TimeoutSec 3
    $b = Invoke-RestMethod ($base + $status) -TimeoutSec 3
    $success = @($a.data.result)
    $code = @($b.data.result)
    if ($success.Count -ne 1 -or $code.Count -ne 1) { return }
    $sampleQuery = [uri]::EscapeDataString('timestamp(probe_success{job="order-service-readiness"})')
    $sample = @((Invoke-RestMethod ($base + $sampleQuery) -TimeoutSec 3).data.result)
    if ($sample.Count -ne 1) { return }
    $sampleTime = [double]::Parse($sample[0].value[1], [Globalization.CultureInfo]::InvariantCulture)
    @{ Success = $success[0].value[1]; HttpCode = $code[0].value[1]; Age = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() - $sampleTime }
}
