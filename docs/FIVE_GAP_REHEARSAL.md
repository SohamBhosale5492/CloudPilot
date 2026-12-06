# Three independent five-gap customer rehearsals

The three local customer repositories begin with the same committed application source. Their Compose project names give each its own network and PostgreSQL, Prometheus, Loki, Jaeger and Grafana volumes. They bind the same loopback host ports, so run **one customer stack at a time**. Keep the CloudPilot API, frontend and `cloudpilot-postgres` separate. Do not copy local `.env` files or CloudPilot expected-model data to GitHub.

| Local checkout | Compose project | Future private repository |
| --- | --- | --- |
| `cloudpilot-demo-store-practice` | `cloudpilotfivegap` | `Bhosalesoham675/cloudpilot-demo-store-practice` |
| `cloudpilot-demo-store-team` | `cloudpilotteam` | `Bhosalesoham675/cloudpilot-demo-store-team` |
| `cloudpilot-demo-store-final` | `cloudpilotfinal` | `Bhosalesoham675/cloudpilot-demo-store-final` |

Each checkout has a local, ignored `.env` with independent PostgreSQL and Grafana passwords and a credential-free `.env.example`. The practice credentials and volumes are preserved. The original-Demo-Store deployment and volume-migration scripts are excluded because they target different containers and a different remote.

## Start and switch customer stacks

From `C:\Users\Soham\Downloads\CloudPilot_Phase00` in PowerShell, select the checkout and matching project. Start the existing CloudPilot API/frontend separately with `CloudPilot\scripts\Start-CloudPilotPractice.ps1` if needed; do not use the combined original-Demo-Store startup script.

```powershell
$root = 'C:\Users\Soham\Downloads\CloudPilot_Phase00'
$repo = 'cloudpilot-demo-store-practice' # or cloudpilot-demo-store-team / cloudpilot-demo-store-final
$project = 'cloudpilotfivegap'            # matching: cloudpilotteam / cloudpilotfinal
Set-Location (Join-Path $root $repo)
docker compose -p $project up -d --build
docker compose -p $project ps
node scripts/verify.js
node scripts/generate-demo-traffic.js
```

Open the storefront at <http://127.0.0.1:8088> and Grafana at <http://127.0.0.1:3002>. Prometheus is at <http://127.0.0.1:9090>, Jaeger at <http://127.0.0.1:16686>, and Loki at <http://127.0.0.1:3100>. The traffic script sends bounded genuine customer requests; review its options before increasing traffic.

Before switching, stop only the selected customer project and wait for its application and monitoring containers to stop. Then select the next checkout and project and run the startup block above. `stop` preserves named volumes and monitoring history; never use `down -v` for a rehearsal.

```powershell
docker compose -p $project stop
docker compose -p $project ps
```

After human review and merge of a remediation PR, in the **matching** checkout verify the remote and clean branch, stop that project, fast-forward, and restart it. This preserves its volumes and loads updated configuration.

```powershell
git remote -v
git status --short
git branch --show-current
docker compose -p $project stop
git pull --ff-only origin main
docker compose -p $project up -d --build
node scripts/verify.js
node scripts/generate-demo-traffic.js
```

The CloudPilot expected-model requirements and telemetry targets must be configured separately during each authenticated onboarding rehearsal. Do not embed CloudPilot workspace IDs, tokens, or connection strings in the customer repositories.

## Create the three private GitHub repositories later

Sign in to GitHub as `Bhosalesoham675`. Create three **empty, private** repositories with the exact names in the table. Leave README, `.gitignore` and license initialization unchecked; each local `main` already has its root commit. Authenticate interactively using your normal GitHub credential flow. After checking the account and URL, run the matching commands below; no force push is needed.

```powershell
git -C "$root\cloudpilot-demo-store-practice" remote add origin https://github.com/Bhosalesoham675/cloudpilot-demo-store-practice.git
git -C "$root\cloudpilot-demo-store-practice" remote -v
git -C "$root\cloudpilot-demo-store-practice" push -u origin main

git -C "$root\cloudpilot-demo-store-team" remote add origin https://github.com/Bhosalesoham675/cloudpilot-demo-store-team.git
git -C "$root\cloudpilot-demo-store-team" remote -v
git -C "$root\cloudpilot-demo-store-team" push -u origin main

git -C "$root\cloudpilot-demo-store-final" remote add origin https://github.com/Bhosalesoham675/cloudpilot-demo-store-final.git
git -C "$root\cloudpilot-demo-store-final" remote -v
git -C "$root\cloudpilot-demo-store-final" push -u origin main
```

In the existing CloudPilot GitHub App installation settings, select **only these three repositories** for access. Confirm **Contents: read and write** for source snapshots and approved patch commits, and **Pull requests: read and write** for draft PR creation. GitHub's metadata read permission is implicit. Do not grant broader repository or organization permissions. The App must be installed for the owning account before CloudPilot repository binding; do not import or bind these repositories until their respective live rehearsal.

## Worker safety

The remediation worker polls the **global** CloudPilot queue, not a single customer project. No proposal should be created or approved during repository preparation. When preparation is idle, an operator should gracefully stop and disable the worker using `phase-08/scripts/supervise-remediation-worker.ps1 -Mode Stop` and `Disable-ScheduledTask -TaskName CloudPilot-Remediation-Worker`. Before a live rehearsal, repeat the read-only, all-organization queue check in [DEMO_GUIDE.md](DEMO_GUIDE.md), review the exact new proposal and artifact, and only then re-enable the scheduled worker. Preserve historical remediations and approvals.
