# CloudPilot Mentor Demonstration Runbook

This runbook supports running **three complete, independent end-to-end demonstrations against real GitHub repositories** without modifying the original `SohamBhosale5492/cloudpilot-demo-store` repository, touching project `a62f6a92-bbec-4146-b9ec-79ccfb170765`, deleting existing PostgreSQL/Prometheus/Loki/Jaeger/Grafana history, or manually editing application code.

---

## 1. Daily CloudPilot Startup, Status & Shutdown

Start CloudPilot (PostgreSQL, Demo Store telemetry stack, API, frontend, and permanent remediation worker) from an ordinary Windows PowerShell terminal:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/Start-CloudPilot.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/Get-CloudPilotStatus.ps1
```

Confirm:
- `Backend`: `HTTP 200` (`http://127.0.0.1:3000/health/readiness`)
- `Frontend`: `HTTP 200` (`http://localhost:5173/`)
- `Worker Scheduled Task`: `Running`
- `Worker deployment enablement`: `enabled`
- `Worker health/polling`: `idle` (or `polling`)

Because `Start-CloudPilot.ps1` launches `api` and `frontend` detached from the caller console/session and the permanent worker runs under the Windows Scheduled Task `CloudPilot-Remediation-Worker`, all services remain running even after you close the PowerShell window.

Stop CloudPilot cleanly (drains the worker, stops Node processes, and gracefully stops Docker containers including Jaeger Badger without deleting storage volumes):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/Stop-CloudPilot.ps1
```

> **Antivirus Note (`360 Total Security`):** If `360 Total Security` quarantines PowerShell scripts under `scripts\` or `scripts\demo\` after execution, add `C:\Users\Soham\Downloads\CloudPilot_Phase00\CloudPilot\scripts` to the 360 Total Security Trust List and restore any quarantined `.ps1` files before launching.

---

## 2. One-Time GitHub Setup for 3 Real-GitHub Rehearsals

Because CloudPilot's identity checks (`remediation-attempt-identity` and `project_github_repositories`) prevent re-creating duplicate remediations against the same `(organization_id, github_repository_id)` once PRs are merged, each rehearsal uses its own dedicated GitHub repository (reusing your existing CloudPilot GitHub App installation):

1. On GitHub, create **three empty repositories** (do **not** modify `SohamBhosale5492/cloudpilot-demo-store`):
   - `cloudpilot-demo-rehearsal-1`
   - `cloudpilot-demo-rehearsal-2`
   - `cloudpilot-demo-rehearsal-3`
2. Open your **CloudPilot GitHub App installation settings** on GitHub and grant access to those three rehearsal repositories (alongside `cloudpilot-demo-store`).

---

## 3. Exact Commands for Rehearsals 1, 2, and 3

Run one rehearsal at a time sequentially on the isolated rehearsal stack (`Gateway=4100`, `Product=4101`, `Order=4102`, `Prometheus=9091`, `Loki=3101`, `Jaeger=16687`, `Grafana=3003`, `Postgres=5440`). The live `cloudpilot-demo-store` stack (`4000/4001/4002/9090/3100/16686/3002/5439`) remains untouched.

> Replace `<GITHUB_OWNER>` with your GitHub handle (e.g. `SohamBhosale5492`).

### Rehearsal 1

```powershell
# Prepare & push clean 5-signal baseline (blocks SohamBhosale5492/cloudpilot-demo-store automatically)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/demo/New-MentorDemoBaseline.ps1 -RehearsalNumber 1 -GitHubRemoteUrl https://github.com/<GITHUB_OWNER>/cloudpilot-demo-rehearsal-1.git -PushToGitHub -ForceReset

# Start isolated rehearsal stack & seed initial bounded traffic
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/demo/Start-MentorDemoBaseline.ps1 -RehearsalNumber 1 -GenerateTraffic

# After merging each CloudPilot PR on GitHub, pull merged main, rebuild/reload, and send fresh traffic
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/demo/Start-MentorDemoBaseline.ps1 -RehearsalNumber 1 -PullMerged -GenerateTraffic

# Cleanup after completing Rehearsal 1
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/demo/Stop-MentorDemoBaseline.ps1 -RehearsalNumber 1 -RemoveVolumes
```

### Rehearsal 2

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/demo/New-MentorDemoBaseline.ps1 -RehearsalNumber 2 -GitHubRemoteUrl https://github.com/<GITHUB_OWNER>/cloudpilot-demo-rehearsal-2.git -PushToGitHub -ForceReset
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/demo/Start-MentorDemoBaseline.ps1 -RehearsalNumber 2 -GenerateTraffic
# After PR merge on GitHub:
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/demo/Start-MentorDemoBaseline.ps1 -RehearsalNumber 2 -PullMerged -GenerateTraffic
# Cleanup after completing Rehearsal 2:
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/demo/Stop-MentorDemoBaseline.ps1 -RehearsalNumber 2 -RemoveVolumes
```

### Rehearsal 3

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/demo/New-MentorDemoBaseline.ps1 -RehearsalNumber 3 -GitHubRemoteUrl https://github.com/<GITHUB_OWNER>/cloudpilot-demo-rehearsal-3.git -PushToGitHub -ForceReset
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/demo/Start-MentorDemoBaseline.ps1 -RehearsalNumber 3 -GenerateTraffic
# After PR merge on GitHub:
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/demo/Start-MentorDemoBaseline.ps1 -RehearsalNumber 3 -PullMerged -GenerateTraffic
# Cleanup after completing Rehearsal 3:
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/demo/Stop-MentorDemoBaseline.ps1 -RehearsalNumber 3 -RemoveVolumes
```

*(Note: `docker-compose.rehearsal.yml` is listed in `.git/info/exclude`, so rehearsal port overrides are never pushed to GitHub and never conflict with generated CloudPilot PRs or GitHub Actions CI.)*

Baseline intentional gaps included in `config/observability/` before CloudPilot acts:
1. **Metric gap:** `store_orders_placed_total` omitted from `metrics.yaml` (`order-service`).
2. **Health gap:** `order-service` `/ready` probe omitted from `health-checks.yaml`.
3. **Alert gap:** `store_order_service_heartbeat_alert` omitted from `alert-rules.yaml`.
4. **Log gap:** `correlation_id` omitted from `services.order-service.required_fields` in `logging.yaml`.
5. **Trace gap:** `services.order-service.enabled: false` in `tracing.yaml`.

---

## 4. End-to-End Live Walkthrough in CloudPilot (Per Rehearsal)

1. **Create Rehearsal Project & Bind GitHub Repository:**
   - Open CloudPilot (`http://localhost:5173/`) and create a new Project (e.g. `Demo Rehearsal 1`) — never reuse live project `a62f6a92-bbec-4146-b9ec-79ccfb170765`.
   - Under **Organization & GitHub Repository**, adopt the project into your organization and bind `cloudpilot-demo-rehearsal-<N>`.
2. **Configure Isolated Telemetry Endpoints:**
   - Under **Telemetry Configuration**, set:
     - Prometheus URL: `http://127.0.0.1:9091`
     - Loki URL: `http://127.0.0.1:3101`
     - Loki Service Label: `service`
     - Jaeger URL: `http://127.0.0.1:16687`
   - Click **Save configuration**.
3. **Automatic Architecture Discovery & Requirement Confirmation:**
   - Click **Discover from connected GitHub repository**.
   - Review **Discovered facts**, confirm **Recommended observability requirements** and human inputs, and click **Confirm selected requirements**.
4. **Initial Scan & Gap Inspection:**
   - Click **Start scan** and inspect **Findings**: all 5 target requirements appear as **`gap`** (missing metrics with 0 recent instrumentation vs existing idle metrics which report **`inconclusive`**).
5. **Proposal, Artifact Diff Preview & Approval:**
   - On a **`gap`** finding, click **Create proposal**.
   - Open the Proposal page, click **Prepare verified artifact**, inspect the **Verified change diff**, and click **Approve proposal**.
6. **Automatic Worker Draft PR & CI Validation:**
   - The permanently running worker claims the approved artifact, pushes branch `cloudpilot/remediation/...`, and creates a GitHub draft PR in `cloudpilot-demo-rehearsal-<N>`.
   - Verify GitHub Actions CI (`npm ci`, `npm run build`, `npm test`, `promtool check rules`) passes green with zero manual edits.
7. **Human Merge, Controlled Deploy & Rescan Verification:**
   - Mark the PR Ready for Review and **Merge** on GitHub.
   - Run `Start-MentorDemoBaseline.ps1 -RehearsalNumber <N> -PullMerged -GenerateTraffic` (for live `cloudpilot-demo-store` deployments after dev changes, use `../cloudpilot-demo-store/scripts/Deploy-DemoStore.ps1 -GenerateTraffic`).
   - Click **Start scan** in CloudPilot and confirm the remediated finding transitions to **`pass`** with `Finding resolution: resolved`.

---

## 5. Manual Laptop Reboot Verification Checklist

Do not trigger an automatic reboot during automated runs. To verify full reboot recovery manually:

1. Run clean shutdown:
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/Stop-CloudPilot.ps1
   ```
   Confirm `CloudPilot application processes stopped` and `demo-store-jaeger` stopped cleanly to flush Badger storage.
2. Reboot Windows, sign in, and wait until Docker Desktop Linux Engine reports running.
3. Open a regular PowerShell window and run:
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/Start-CloudPilot.ps1
   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/Get-CloudPilotStatus.ps1
   ```
4. Verify in `Get-CloudPilotStatus.ps1` and the UI (`http://localhost:5173/`):
   - `Backend` and `Frontend` report `HTTP 200` and stay reachable after closing that PowerShell window.
   - `cloudpilot-postgres` preserves all existing projects, scans, and remediations (`a62f6a92-bbec-4146-b9ec-79ccfb170765`).
   - `demo-store-prometheus`, `demo-store-loki`, `demo-store-grafana`, `demo-store-jaeger` (Badger), and `demo-store-postgres` retain prior telemetry history.
   - `Worker Scheduled Task` reports `Running` and `Worker health/polling` reports `idle`.
