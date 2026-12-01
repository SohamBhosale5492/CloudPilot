[CmdletBinding()]
param()

. "$PSScriptRoot\CloudPilot.LocalStack.ps1"

Invoke-WithStackLock {
    Assert-AppOwnership
    $task = Get-LocalWorkerTask
    if ((Get-WorkerProcesses) -and -not (Test-WorkerSupervisor)) {
        throw 'A remediation worker is running outside the supervisor. Stop it from its owning terminal before shutting down the stack.'
    }
    $dockerReady = Test-DockerEngine
    $existing = @{}
    if ($dockerReady) {
        foreach ($name in $Containers.Keys) {
            $existing[$name] = Get-StackContainer $name
            if ($existing[$name].Status -eq 'paused') { throw "$name is paused. Unpause it explicitly before stopping the stack." }
        }
    }

    $null = New-Item -ItemType Directory -Path $WorkerState -Force
    $null = New-Item -ItemType File -Path $WorkerPause -Force
    Wait-StackCheck 'Remediation worker drain' 75 {
        $currentTask = if ($task) { Get-LocalWorkerTask }
        -not (Test-WorkerSupervisor) -and -not (Get-WorkerProcesses) -and $currentTask.State -ne 'Running'
    }
    foreach ($role in 'frontend', 'api') {
        Request-ManagedAppStop $role
        Wait-StackCheck "$role graceful shutdown" 40 { -not (Get-ManagedApp $role) }
    }
    if ($dockerReady) {
        $order = @($Containers.Keys)
        [array]::Reverse($order)
        foreach ($name in $order) {
            if ($existing[$name].Status -eq 'running') {
                $null = & docker stop --time 35 $existing[$name].Id
                if ($LASTEXITCODE) { throw "Could not stop $name." }
            }
        }
    } else { 'Docker Engine is unavailable. Container shutdown could not be confirmed.' }
    'CloudPilot application processes stopped. Existing containers and storage have been retained.'
}
