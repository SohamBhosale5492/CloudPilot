[CmdletBinding()]
param([switch]$CheckOnly, [switch]$AppOnly)

. "$PSScriptRoot\CloudPilot.LocalStack.ps1"

if ($CheckOnly) {
    foreach ($role in $Apps.Keys) { Invoke-AppPreflight $role }
    'Local API and frontend configuration passed.'
    return
}

if ($AppOnly) {
    Invoke-WithStackLock {
        Assert-AppOwnership
        foreach ($role in @('api', 'frontend')) { Invoke-AppPreflight $role }
        if (-not (Test-StackPostgres 'cloudpilot-postgres' 'cloudpilot_test')) {
            throw 'CloudPilot PostgreSQL is unavailable. Start only the existing cloudpilot-postgres container and retry.'
        }
        foreach ($role in @('api', 'frontend')) {
            Start-ManagedApp $role
            Wait-StackCheck $role 35 {
                (Get-ManagedApp $role) -and (Get-LocalHttpCode $Apps[$role].Url) -eq 200
            }
        }
        'CloudPilot API: http://127.0.0.1:3000/health/readiness'
        'CloudPilot frontend: http://localhost:5173/'
        'Practice application remains independently managed.'
    }
    return
}

Invoke-WithStackLock {
    Assert-AppOwnership
    foreach ($role in $Apps.Keys) { Invoke-AppPreflight $role }
    $task = Get-LocalWorkerTask
    if ((Test-Path -LiteralPath $WorkerEnabled) -and -not (Test-Path -LiteralPath $WorkerStop) -and
        (-not $task -or $task.State -eq 'Disabled')) {
        throw 'Worker execution is enabled but its Scheduled Task is unavailable or disabled. Restore the task or use the emergency stop before starting the stack.'
    }
    if ((Get-WorkerProcesses) -and -not (Test-WorkerSupervisor)) {
        throw 'A remediation worker is running outside the supervisor. Stop it from its owning terminal before starting the stack.'
    }

    Start-LocalDocker
    $existing = @{}
    foreach ($name in $Containers.Keys) { $existing[$name] = Get-StackContainer $name }
    foreach ($name in $Containers.Keys) {
        if ($existing[$name].Status -eq 'paused') { throw "$name is paused. Unpause it explicitly before starting the stack." }
        if ($existing[$name].Status -ne 'running') {
            $null = & docker start $existing[$name].Id
            if ($LASTEXITCODE) { throw "Could not start $name. Check Docker status and port bindings." }
        }
        if ($name -eq 'cloudpilot-postgres') { Wait-StackCheck $name 45 { Test-StackPostgres $name 'cloudpilot_test' } }
        if ($name -eq 'demo-store-postgres') { Wait-StackCheck $name 45 { Test-StackPostgres $name 'demostore' } }
    }

    foreach ($role in $Apps.Keys) {
        Start-ManagedApp $role
        try {
            Wait-StackCheck $role 35 {
                if (-not (Get-ManagedApp $role)) { throw "$role exited during startup." }
                (Get-LocalHttpCode $Apps[$role].Url) -eq 200
            }
        } catch {
            throw "$($_.Exception.Message) Inspect the local $role.error.log under $StackState."
        }
    }
    foreach ($name in $Endpoints.Keys) {
        Wait-StackCheck "$name ($($Endpoints[$name]))" 55 { (Get-LocalHttpCode $Endpoints[$name]) -eq 200 }
    }
    Wait-StackCheck 'Order readiness metrics from Blackbox Exporter' 60 {
        try { $probe = Get-ReadinessProbe; $probe.Success -eq '1' -and $probe.HttpCode -eq '200' -and $probe.Age -lt 30 } catch { $false }
    }

    # This only clears the maintenance pause set by Stop-CloudPilot. Operator
    # disablement and the Scheduled Task enabled setting persist independently.
    if (Test-Path -LiteralPath $WorkerPause) { Remove-Item -LiteralPath $WorkerPause }
    if ($task -and $task.State -eq 'Ready' -and (Test-Path -LiteralPath $WorkerEnabled) -and
        -not (Test-Path -LiteralPath $WorkerStop)) {
        Start-ScheduledTask -TaskName $WorkerTask
        Wait-StackCheck 'Scheduled remediation worker polling' 45 { (Get-WorkerHealth) -in @('idle','polling','executing') }
    }
    'CloudPilot: http://localhost:5173/'
    'CloudPilot API: http://127.0.0.1:3000/health/readiness'
    'Grafana: http://127.0.0.1:3002/d/cloudpilot-demo-store-proof/09e2662'
    'Prometheus: http://127.0.0.1:9090/'
    'Order readiness: http://127.0.0.1:4002/ready (HTTP 200)'
    & "$PSScriptRoot\Get-CloudPilotStatus.ps1"
}
