# Local installation and operation

Prerequisites include Windows PowerShell, Node.js and npm, Docker Desktop, the existing local PostgreSQL configuration, and configured identity and GitHub integrations. Configure credentials locally using the project environment instructions; do not commit credentials. Runtime and migration database roles must remain separate. Apply migrations only to an explicitly authorized database.

From the CloudPilot repository in PowerShell:

```powershell
cd C:\Users\Soham\Downloads\CloudPilot_Phase00\CloudPilot
.\scripts\Start-CloudPilot.ps1
.\scripts\Get-CloudPilotStatus.ps1
.\scripts\Stop-CloudPilot.ps1
```

Open http://localhost:5173 for the frontend and http://127.0.0.1:3000/health/readiness for API readiness. Start the onboarding workload with its existing Compose configuration separately. Direct local telemetry targets require the operator's explicit network-policy allowlist; repository authorization does not grant network access.

The worker's enabled state is persistent. Follow phase-08/README.md for supervisor operation and emergency disablement. Connector startup is not supported while connector APIs are disabled.
