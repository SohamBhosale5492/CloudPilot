[CmdletBinding()]
param()

. "$PSScriptRoot\CloudPilot.LocalStack.ps1"

function Get-CloudPilotWorkerEnablementStatus {
    if (Test-Path -LiteralPath $WorkerStop) { return 'stop_requested' }
    if (Test-Path -LiteralPath $WorkerEnabled) { return 'enabled' }
    return 'disabled'
}

function Get-CloudPilotStatusLines {
    $lines = New-Object System.Collections.Generic.List[string]

    foreach ($entry in @(
        @{ Label = 'Backend'; Role = 'api'; Url = $Apps.api.Url },
        @{ Label = 'Frontend'; Role = 'frontend'; Url = 'http://localhost:5173/' }
    )) {
        $code = Get-LocalHttpCode $entry.Url
        $managed = Get-ManagedApp $entry.Role
        $pidNote = if ($managed) { "managed pid=$($managed.pid)" } else { 'not managed' }
        $lines.Add(("{0}: HTTP {1} ({2}, {3})" -f $entry.Label, $code, $entry.Url, $pidNote))
    }

    foreach ($name in $Endpoints.Keys) {
        if ($name -in @('Backend', 'Frontend')) { continue }
        $url = $Endpoints[$name]
        $code = Get-LocalHttpCode $url
        $lines.Add(("{0}: HTTP {1} ({2})" -f $name, $code, $url))
    }

    try {
        if (Test-DockerEngine) {
            foreach ($name in $Containers.Keys) {
                try {
                    $container = Get-StackContainer $name
                    $lines.Add(("Container {0}: {1}" -f $name, $container.Status))
                } catch {
                    $lines.Add(("Container {0}: unavailable" -f $name))
                }
            }
        } else {
            $lines.Add('Docker Engine: unavailable')
        }
    } catch {
        $lines.Add('Docker Engine: unavailable')
    }

    try {
        $probe = Get-ReadinessProbe
        if ($probe) {
            $ageRounded = [math]::Round([double]$probe.Age, 1)
            $lines.Add(("Order readiness probe: success={0}, httpCode={1}, age={2}s" -f $probe.Success, $probe.HttpCode, $ageRounded))
        } else {
            $lines.Add('Order readiness probe: unavailable')
        }
    } catch {
        $lines.Add('Order readiness probe: unavailable')
    }

    try {
        $task = Get-LocalWorkerTask
        $taskState = if ($task) { [string]$task.State } else { 'not_configured' }
    } catch {
        $taskState = 'mismatch'
    }
    $lines.Add(("Worker Scheduled Task: {0}" -f $taskState))
    $lines.Add(("Worker deployment enablement: {0}" -f (Get-CloudPilotWorkerEnablementStatus)))
    $lines.Add(("Worker health/polling: {0}" -f (Get-WorkerHealth)))

    return $lines.ToArray()
}

if ($MyInvocation.InvocationName -ne '.') {
    Get-CloudPilotStatusLines
}
