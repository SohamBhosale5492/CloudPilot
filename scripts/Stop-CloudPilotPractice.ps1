[CmdletBinding()]
param()

. "$PSScriptRoot\CloudPilot.LocalStack.ps1"

Invoke-WithStackLock {
    foreach ($role in @('frontend', 'api')) {
        Request-ManagedAppStop $role
        Wait-StackCheck "$role shutdown" 35 { -not (Get-ManagedApp $role) }
    }
    'CloudPilot API and frontend stopped. Practice application and databases remain running.'
}
