[CmdletBinding()]
param()

. "$PSScriptRoot\CloudPilot.LocalStack.ps1"

function Assert-ThrowsMatching([scriptblock]$Action, [string]$Pattern) {
    try { & $Action }
    catch {
        if ($_.Exception.Message -match $Pattern) { return }
        throw
    }
    throw "Expected failure matching $Pattern."
}

$fixture = Join-Path ([IO.Path]::GetTempPath()) ('cloudpilot-stack-test-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $fixture
try {
    & {
        $data = @{
            Id = ('a' * 64); Name = '/demo-store-grafana'; State = @{ Status = 'running' }
            Config = @{ Env = @('SYNTHETIC_SECRET=never-emit'); Labels = @{
                'com.docker.compose.project' = 'cloudpilot-demo-store'
                'com.docker.compose.service' = 'grafana'
                'com.docker.compose.project.working_dir' = $DemoRoot
            } }
        }
        function docker {
            # Reproduce the legacy native-command quoting failure if a template returns.
            if ($args -contains '--format') { throw 'template parsing error: function "com" not defined' }
            if (($args -join ' ') -ne 'inspect --type container demo-store-grafana') { throw 'Unexpected Docker arguments.' }
            $global:LASTEXITCODE = 0
            ConvertTo-Json -InputObject @($data) -Depth 5
        }
        $result = @(Get-StackContainer 'demo-store-grafana')
        if ($result.Count -ne 1 -or $result[0].Id -ne ('a' * 64) -or $result[0].Status -ne 'running' -or
            $result[0].Count -ne 2) { throw 'Inspection must return only validated ID and status.' }
        'PASS JSON inspection avoids quoted Go templates and never emits inspection secrets'
        foreach ($key in @('com.docker.compose.project', 'com.docker.compose.service', 'com.docker.compose.project.working_dir')) {
            $saved = $data.Config.Labels[$key]
            $data.Config.Labels[$key] = 'unexpected'
            Assert-ThrowsMatching { Get-StackContainer 'demo-store-grafana' } 'does not belong'
            $data.Config.Labels[$key] = $saved
        }
        'PASS wrong project, service and ownership path are refused'
        $data.Name = '/other-container'
        Assert-ThrowsMatching { Get-StackContainer 'demo-store-grafana' } 'does not belong'
        $data.Name = '/demo-store-grafana'
        $data.Id = 'invalid'
        Assert-ThrowsMatching { Get-StackContainer 'demo-store-grafana' } 'does not belong'
        'PASS wrong name and malformed container ID are refused'
        function docker { $global:LASTEXITCODE = 0; 'invalid-json-SYNTHETIC_SECRET' }
        Assert-ThrowsMatching { Get-StackContainer 'demo-store-grafana' } '^Could not inspect existing container demo-store-grafana\.'
        'PASS malformed JSON is rejected without disclosing inspection content'
    }
    & {
        $Apps.api.Directory = $fixture
        Assert-ThrowsMatching { Invoke-AppPreflight api } 'Missing phase-08/.env'
    }
    'PASS missing configuration is reported before launch'
    & {
        function Get-ManagedApp { return }
        function Test-AppPort([int]$Port) { $Port -eq 3000 }
        Assert-ThrowsMatching { Assert-AppOwnership } 'port 3000 belongs to an unmanaged process'
    }
    'PASS occupied unmanaged port is refused'
    $name = 'Backend'
    Wait-StackCheck 'descriptive backend probe' 1 { $name -eq 'Backend' }
    'PASS readiness check uses the actual endpoint key'
    & {
        $StackState = $fixture
        $token = [guid]::NewGuid().ToString('N')
        function Get-ManagedApp([string]$Role) { if ($Role -eq 'api') { @{ token = $token } } }
        Request-ManagedAppStop api
        Request-ManagedAppStop frontend
        $files = @(Get-ChildItem -LiteralPath $fixture -File)
        if ($files.Count -ne 1 -or $files[0].Name -ne "$token.stop") { throw 'Stop did not target exactly the managed fixture.' }
        Remove-Item -LiteralPath $files[0].FullName
    }
    'PASS graceful stop targets only the recorded instance'
    & {
        $WorkerEnabled = Join-Path $fixture 'execution.enabled'
        $WorkerStop = Join-Path $fixture 'stop.requested'
        $WorkerPause = Join-Path $fixture 'stack.paused'
        $WorkerStatus = Join-Path $fixture 'worker-status.json'
        $null = New-Item -ItemType File -Path $WorkerEnabled
        function Test-WorkerSupervisor { $true }
        function Get-WorkerProcesses { [pscustomobject]@{ ProcessId = 12345 } }
        @{ at = [DateTime]::UtcNow.ToString('o'); pid = 12345; state = 'idle'; lastPollAt = [DateTime]::UtcNow.ToString('o') } |
            ConvertTo-Json -Compress | Set-Content -LiteralPath $WorkerStatus
        if ((Get-WorkerHealth) -ne 'idle') { throw 'Fresh idle heartbeat was not recognized.' }
    }
    'PASS fresh JSON worker heartbeat is recognized in Windows PowerShell and PowerShell 7'
    & {
        . "$PSScriptRoot\Get-CloudPilotStatus.ps1"
        $WorkerEnabled = Join-Path $fixture 'execution.enabled'
        $WorkerStop = Join-Path $fixture 'stop.requested'
        function Test-DockerEngine { $true }
        function Get-StackContainer([string]$Name) { @{ Id = ('b' * 64); Status = 'running' } }
        function Get-ManagedApp([string]$Role) { @{ pid = 4242 } }
        function Get-LocalHttpCode([string]$Url) { 200 }
        function Get-ReadinessProbe { @{ Success = '1'; HttpCode = '200'; Age = 2.5 } }
        function Get-LocalWorkerTask { [pscustomobject]@{ State = 'Running' } }
        function Get-WorkerHealth { 'idle' }
        $statusLines = @(Get-CloudPilotStatusLines)
        $joined = $statusLines -join "`n"
        foreach ($expected in @(
            'Backend: HTTP 200',
            'Frontend: HTTP 200',
            'Container cloudpilot-postgres: running',
            'Order readiness probe: success=1, httpCode=200',
            'Worker Scheduled Task: Running',
            'Worker deployment enablement: enabled',
            'Worker health/polling: idle'
        )) {
            if ($joined -notmatch [regex]::Escape($expected)) { throw "Status output missing '$expected'." }
        }
        if ($joined -match 'SYNTHETIC_SECRET|PASSWORD|PRIVATE_KEY') { throw 'Status output disclosed unexpected secret marker.' }
    }
    'PASS Get-CloudPilotStatus reports backend, frontend, containers, probe, and worker health without secrets'
} finally {
    Remove-Item -LiteralPath (Join-Path $fixture 'execution.enabled'), (Join-Path $fixture 'worker-status.json') -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $fixture
}
