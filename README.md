# CloudPilot

**Continuous observability consistency assurance for cloud-native applications.**

CloudPilot discovers service architecture and runtime telemetry endpoints, evaluates expected observability requirements against live Prometheus, Loki, Jaeger, alert-rule, and HTTP health evidence, detects deterministic gaps, prepares auditable GitHub pull requests for remediation, and verifies post-deployment closure.

> [!NOTE]
> CloudPilot is an active local/staging platform implementation, not a production-readiness claim. See [Limitations and Future Scope](docs/LIMITATIONS_AND_FUTURE_SCOPE.md) and [Testing and Results](docs/TESTING_AND_RESULTS.md) for current boundaries and verification scope.

---

## Architecture Overview

```text
+--------------------------+        +-----------------------------------+
|  React / Vite Frontend   | <----> |   CloudPilot Control Plane API    |
|  (frontend/, :5173)      |  HTTP  |   (phase-08/, :3000)              |
+--------------------------+        +-----------------+-----------------+
                                                      |
          +-------------------------------------------+-------------------------------------------+
          |                                           |                                           |
          v                                           v                                           v
+--------------------------+        +-----------------------------------+        +-----------------------------------+
|  Core Analysis Engines   |        |   PostgreSQL 16 + Prisma ORM      |        |   Supervised Remediation Worker   |
|  (phase-01/demo-service) |        |   (26 migrations, append-only     |        |   (phase-08/worker-main.ts,       |
|  Discovery, Inspectors,  |        |    journals, scoped purge)        |        |    CloudPilot-Remediation-Worker) |
|  Deterministic Gap Engine|        +-----------------------------------+        +-----------------+-----------------+
+--------------------------+                                                                       |
                                                                                                   v (GitHub App PRs)
+--------------------------+        +-----------------------------------+        +-----------------------------------+
|  Customer App & Stack    | <----- |   External Deployment Agent       | <----- |   GitHub Repository & Actions CI  |
|  (Prometheus, Loki,      | Deploy |   (deployment-agent/, outside     |  CI    |   (Exact-commit workflow checks,  |
|   Jaeger, Health, Demo)  | & Roll |    repo; DPAPI-backed git fetch)  |  Gate  |    human PR review & merge)       |
+--------------------------+  back  +-----------------------------------+        +-----------------------------------+
```

---

## Repository Structure

Executable directories (`phase-01`, `phase-06`, `phase-07`, `phase-08`) preserve their original names because TypeScript project includes, compiled `dist/` paths, local stack scripts, and Windows Scheduled Tasks reference them directly.

| Path | Responsibility |
|---|---|
| [`phase-01/`](phase-01/README.md) | **Core Observability Engine & Local Lab.** Houses `demo-service/src/` containing the shared deterministic engines (`architecture-discovery.ts`, `expected-observability.ts`, `inspectors.ts`, `gap-engine.ts`, `evaluation.ts`, `onboarding-synthesis.ts`, `source-observability-analysis.ts`, `telemetry-network-policy.ts`, `prometheus-evidence.ts`) plus the local Docker Compose observability lab. |
| [`phase-06/`](phase-06/README.md) | **API Foundation & Persistence.** Core `node:http` REST server, OIDC/JWT verification, deny-by-default RBAC, tenant-scoped scan runner, audit logging, and the `cloudpilot-postgres` Compose definition (`phase-06/docker-compose.yml`). |
| [`phase-07/`](phase-07/README.md) | **GitHub Remediation Engine.** Deterministic, allowlisted remediation planner, sandbox branch/PR orchestrator, and remediation persistence helpers. |
| [`phase-08/`](phase-08/README.md) | **Control Plane Host, Worker & Governance.** Main API entrypoint (`src/main.ts`), supervised worker (`src/worker-main.ts`), SaaS identity/organization RBAC, GitHub App onboarding/webhooks, automatic runtime setup, controlled project deletion, runtime connector foundations, and all 26 Prisma PostgreSQL migrations (`prisma/migrations/`). |
| [`frontend/`](frontend/README.md) | **Web UI.** React + TypeScript + Vite console for workspace management, GitHub onboarding, architecture & source discovery, runtime telemetry setup, scans/findings inspection, remediation proposal approval with live PR polling, and controlled project deletion. |
| `scripts/` | **Local Stack Lifecycle.** PowerShell and Node orchestration (`Start-CloudPilot.ps1`, `Get-CloudPilotStatus.ps1`, `Stop-CloudPilot.ps1`, `cloudpilot-local-process.cjs`, `Test-CloudPilotLocalStack.ps1`) managing the local database, API, and frontend processes. |
| `docs/` | **Documentation & Phase Specs.** Foundation architecture/security docs (`PROJECT_BIBLE.md`, `ARCHITECTURE.md`, `THREAT_MODEL.md`, `DECISIONS.md`, `ROADMAP.md`), operational guides (`INSTALLATION_GUIDE.md`, `DEMO_GUIDE.md`), and [`docs/phases/`](docs/phases/02-architecture-discovery.md) specs for Phases 02–05. |

### Phase Documentation (`docs/phases/`)

- [Phase 02 — Architecture Discovery](docs/phases/02-architecture-discovery.md)
- [Phase 03 — Expected Observability Model](docs/phases/03-expected-observability.md)
- [Phase 04 — Read-Only Inspectors](docs/phases/04-inspectors.md)
- [Phase 05 — Deterministic Gap Engine](docs/phases/05-gap-engine.md)

---

## Implemented Features

### 1. Discovery & Automatic Runtime Configuration
- Parses bounded Compose and Kubernetes manifests alongside source observability signals to synthesize expected observability requirements.
- Automatically discovers published host ports and populates `http://127.0.0.1:<port>` targets for Prometheus, Loki, Jaeger, alert rules, and per-service health endpoints (for example `/ready` vs. `/health`) without weakening SSRF or local-allowlist protections.
- Preserves manually saved customer settings and clearly distinguishes `(Saved & validated)`, `(Saved)`, and `(Discovered — unsaved)` targets in the runtime setup wizard.

### 2. Deterministic Observability Scanning
- Evaluates metrics, structured logs, distributed traces, alert rules, and HTTP readiness endpoints using read-only inspectors.
- Produces explainable `PASS`, `GAP`, `UNKNOWN`, and `INCONCLUSIVE` findings; absent or unconfigured backends never produce false-positive gaps.

### 3. Persisted Remediation Proposals & Supervised Worker
- Generates deterministic, allowlisted remediation proposals with immutable execution artifacts and pinned base commits.
- Requires explicit organization-authorized approval (`owner`/`admin`/`operator` per RBAC) before execution.
- After approval, the proposal page polls every 3 seconds (`Creating pull request...`) and updates lifecycle state, PR delivery status, and the GitHub PR link in place without a full page reload.
- The standalone **Remediation Worker** (`phase-08/scripts/supervise-remediation-worker.ps1`, registered as `CloudPilot-Remediation-Worker`) runs separately from the API (`CLOUDPILOT_ENABLE_REMEDIATION_WORKER="false"` on the API host), claims approved leases with durable PostgreSQL locking, records append-only `remediation_execution_events`, and opens reviewable GitHub PRs.

### 4. GitHub Actions Integration & External Deployment Agent
- Customer repositories include GitHub Actions CI checks that validate Compose syntax, observability YAML, and alert rules on PRs and pushes to `main`.
- An external **Deployment Agent** (located outside this repository under `deployment-agent/`) polls `main` for verified merged PRs whose exact commit SHA passed GitHub Actions CI, fetches updates non-interactively via DPAPI-stored credentials, validates configuration before applying, reuses built images (`--no-build`) for config-only changes, verifies readiness, and automatically rolls back if health checks fail.
- For demonstration profiles, the agent also runs bounded, non-overlapping periodic demo traffic (`60s` interval) so Prometheus rate/increase windows remain populated.

### 5. Controlled Permanent Project Deletion
- Authorized organization `owner`/`admin` users can permanently delete inactive, completed projects—including historical scans, findings, remediations, and append-only execution journals—via a confirmation dialog and backend endpoint (`DELETE /api/v1/projects/:projectId`) requiring exact project-name confirmation.
- Blocks deletion whenever scans, approved/executing remediations, or connector jobs are active (`409 Conflict`).
- Executes transactionally through a scoped `SECURITY DEFINER` database purge function (`public.cloudpilot_purge_project`) that preserves append-only trigger protection during all normal operations, deletes dependent records safely, preserves minimal `PROJECT_DELETED` audit metadata (`project_id = NULL`), and leaves shared organizations, GitHub installations, and sibling projects intact.

---

## Technology Stack

- **Backend / Control Plane:** Node.js (≥ 20.6), TypeScript 5.9, `node:http`, Prisma 5.22, PostgreSQL 16
- **Frontend:** React, TypeScript, Vite
- **Observability Stack:** OpenTelemetry Collector, Prometheus, Grafana Loki, Jaeger, Grafana, Blackbox Exporter
- **Automation & Integration:** GitHub Apps, GitHub Actions CI, Docker Compose, PowerShell (Windows Scheduled Tasks & DPAPI credential isolation for the external deployment agent)

---

## Verified Demonstration Results

In the controlled end-to-end customer demonstration workflow (against an isolated five-gap/four-gap demo store environment):

- **Before remediation:** **3 PASS** and **4 GAP** across the 7 configured observability requirements.
- **After remediation:** CloudPilot generated and opened remediation PRs, GitHub Actions CI verified the changes on merge, the external deployment agent rolled out the verified commit and generated bounded traffic, and a subsequent CloudPilot verification scan recorded **7 PASS** and **0 GAP**.
- **Approximate deployment duration:** ~**30–40 seconds** observed for the external deployment agent to detect the CI-verified merge, apply the configuration-only update, and verify service readiness *(reported as an approximate demonstration observation, not a formal performance benchmark)*.

---

## Local Startup Instructions

See [Installation Guide](docs/INSTALLATION_GUIDE.md) and [Demonstration Guide](docs/DEMO_GUIDE.md) for full prerequisites and walkthrough steps.

From `C:\Users\Soham\Downloads\CloudPilot_Phase00`:

```powershell
# Validate local API and frontend configuration without starting services
.\CloudPilot\scripts\Start-CloudPilot.ps1 -CheckOnly

# Start PostgreSQL, demo stack containers, CloudPilot API (:3000), and Frontend (:5173)
.\CloudPilot\scripts\Start-CloudPilot.ps1

# Inspect status of API, frontend, containers, and worker
.\CloudPilot\scripts\Get-CloudPilotStatus.ps1

# Gracefully stop managed processes and containers
.\CloudPilot\scripts\Stop-CloudPilot.ps1
```

**Local endpoints:**
- Frontend UI: `http://localhost:5173/`
- Control Plane API Readiness: `http://127.0.0.1:3000/health/readiness`

To inspect or manage the separate remediation worker (`phase-08/scripts/supervise-remediation-worker.ps1`), confirm the pending queue is clear first and use `-Mode Status`, `-Mode Enable`, or `-Mode Stop` as documented in [Demonstration Guide](docs/DEMO_GUIDE.md) and [`phase-08/README.md`](phase-08/README.md).

---

## Implemented vs. Future Enhancements

| Area | Current Status |
|---|---|
| Local/staging control plane, multi-org RBAC, GitHub App onboarding & PR workflow | **Implemented** |
| Architecture/source discovery & automatic local runtime target population | **Implemented** |
| Deterministic 7-requirement observability scanning & live PR status polling | **Implemented** |
| Supervised remediation worker, GitHub Actions CI gate & external deployment agent | **Implemented** (local/demonstration environment) |
| Controlled permanent project deletion with scoped DB purge | **Implemented & verified** against live PostgreSQL 16 |
| Private network runtime connector execution | **Disabled / Future** (pending credential lifecycle & isolated security acceptance) |
| Automatic application code instrumentation & full monitoring bundle rollout | **Future** (remediation targets configuration/artifacts, not arbitrary app code injection) |
| Azure AKS cloud deployment, external webhook staging acceptance & production security audit | **Future** (see [Limitations and Future Scope](docs/LIMITATIONS_AND_FUTURE_SCOPE.md)) |

---

## Key Documentation

- [Project Overview](docs/PROJECT_OVERVIEW.md) · [System Architecture](docs/SYSTEM_ARCHITECTURE.md) · [Architecture](docs/ARCHITECTURE.md)
- [Installation Guide](docs/INSTALLATION_GUIDE.md) · [Demonstration Guide](docs/DEMO_GUIDE.md)
- [Testing and Results](docs/TESTING_AND_RESULTS.md) · [Limitations and Future Scope](docs/LIMITATIONS_AND_FUTURE_SCOPE.md)
- [Threat Model](docs/THREAT_MODEL.md) · [Decisions](docs/DECISIONS.md) · [Roadmap](docs/ROADMAP.md)
