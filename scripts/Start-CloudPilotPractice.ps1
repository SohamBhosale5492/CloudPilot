[CmdletBinding()]
param()

. "$PSScriptRoot\CloudPilot.LocalStack.ps1"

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
