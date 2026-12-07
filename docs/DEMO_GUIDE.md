# Demonstration guide

1. Start CloudPilot using the commands in INSTALLATION_GUIDE.md. Confirm backend and frontend readiness in the status output.
2. Sign in and select an authorized workspace and repository. Show architecture discovery and source evidence; explain that source detection does not prove runtime telemetry.
3. Open the onboarding project and its two saved health requirements. Show completed scan `0a2fb1c5-1e9f-415a-85da-f0782fea8753`, where /health and /ready passed with HTTP 200.
4. Show the Demo Store project, its configured telemetry targets, findings and Grafana. Explain PASS, GAP and UNKNOWN.
5. Show the proposal preview, explicit approval, execution journal and existing merged Demo Store PRs #1 and #2. Distinguish previously executed live PRs from mocked tests.
6. Explain that the customer reviews, merges and deploys changes; a later scan provides verification. Do not create or approve another proposal merely for the demonstration.

If external GitHub access is unavailable, use persisted scan and proposal history. The private connector is unavailable and monitoring bundle deployment remains unverified.

## Independent five-gap practice stack

Use these commands from `C:\Users\Soham\Downloads\CloudPilot_Phase00\CloudPilot` in a Windows PowerShell session. The practice Compose project `cloudpilotfivegap` is managed separately. Do not use `Start-CloudPilot.ps1` for this rehearsal: it also starts the original Demo Store.

```powershell
# Start only the CloudPilot API and frontend; PostgreSQL and cloudpilotfivegap must already be running.
.\scripts\Start-CloudPilotPractice.ps1

# Before enabling the global remediation queue, inspect all organizations and projects.
docker exec cloudpilot-postgres psql -U cloudpilot -d cloudpilot_test -X -A -t -c "BEGIN READ ONLY; SELECT COUNT(*) FROM remediations WHERE status='pending' AND approval_state='approved'; SELECT COUNT(*) FROM remediations WHERE status='running'; SELECT COUNT(*) FROM remediations WHERE status='running' AND lease_token IS NOT NULL AND lease_expires_at<=NOW(); ROLLBACK;"
```

The three counts must all be `0`. Stop before activation if any count is nonzero or the query fails. Historical `open` proposals with completed executions are not claimable; keep their records intact. The worker polls the entire database, so a different workspace or project does not isolate its queue.

The one-time worker Scheduled Task registration is documented in `phase-08/README.md`. Confirm its action points to this checkout's `phase-08/scripts/supervise-remediation-worker.ps1`, with `phase-08` as its working directory and the current authorized Windows account as principal. After the queue check and explicit authorization to execute newly approved work:

```powershell
$phaseRoot = 'C:\Users\Soham\Downloads\CloudPilot_Phase00\CloudPilot\phase-08'
& "$phaseRoot\scripts\supervise-remediation-worker.ps1" -Mode Enable
Enable-ScheduledTask -TaskName 'CloudPilot-Remediation-Worker'
Start-ScheduledTask -TaskName 'CloudPilot-Remediation-Worker'
Get-ScheduledTask -TaskName 'CloudPilot-Remediation-Worker' | Select-Object TaskName,State
& "$phaseRoot\scripts\supervise-remediation-worker.ps1" -Mode Status
```

The task should be `Running` and the worker heartbeat should show `idle` or `polling`. The authenticated frontend worker banner provides the same availability signal. Approval can make a job eligible immediately (regular PR by default, or optional draft PR when prepared in draft mode; manual review and merge are always required); do not leave the worker enabled for a proposal you do not intend to execute.

For graceful worker shutdown and persistent execution disablement, run the following before stopping the API and frontend:

```powershell
Disable-ScheduledTask -TaskName 'CloudPilot-Remediation-Worker'
& "$phaseRoot\scripts\supervise-remediation-worker.ps1" -Mode Stop
& "$phaseRoot\scripts\supervise-remediation-worker.ps1" -Mode Status
.\scripts\Stop-CloudPilotPractice.ps1
```

Wait until `supervisor_running=False` before considering the worker stopped. `Stop-CloudPilotPractice.ps1` stops only the managed API and frontend; it does **not** stop or disable the separate worker. Neither practice script stops the `cloudpilotfivegap` containers or deletes their volumes.

## End-to-End Automation Features

### Automatic Runtime Target Population
- Repository discovery extracts published host ports from Compose/Kubernetes manifests and synthesizes `http://127.0.0.1:<port>` targets (compatible with `CLOUDPILOT_TELEMETRY_ALLOWED_LOCAL_TARGETS`) for Prometheus, Alert rules, Loki, Jaeger, and per-service health endpoints.
- When a health requirement (such as `order-service` `/ready`) is selected, CloudPilot selects that service's discovered port for `Health base URL` while preserving any manually saved customer values.
- The runtime setup wizard distinguishes `(Saved & validated)`, `(Saved)`, and `(Discovered — unsaved)` endpoints before testing connections.

### Automatic Proposal PR Status Polling
- After approving a remediation proposal, the proposal detail page automatically polls proposal status every 3 seconds while the approved job is `pending` or processing, displaying a `Creating pull request...` status banner.
- Lifecycle status, PR delivery status, execution stage, and the GitHub PR link update in place without a full page reload, and polling stops automatically on PR creation, terminal failure, or navigation away.

### Experimental Automatic Deployment & Periodic Demo Traffic
- For the isolated `deployment` profile (`deployment-agent/`), the customer deployment agent polls `main` for verified merged PRs that passed GitHub Actions CI, authenticates `git fetch` non-interactively using its DPAPI-stored credential (`credential.helper=` + Basic auth), validates `alert-rules.yaml` and Compose config, reuses existing Docker images (`--no-build`) for configuration-only PRs, and rolls back automatically if readiness verification fails.
- When `demoTrafficEnabled` is enabled for the demonstration profile (`demoTrafficIntervalMs: 60000`, `demoTrafficOrdersPerCycle: 2`), the agent runs bounded, non-overlapping demo traffic at startup, after each deployment, and every 60 seconds while idle so Prometheus `[300s]` windows remain populated.
