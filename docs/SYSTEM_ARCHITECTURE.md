# System architecture

The React/Vite frontend calls the Node.js/TypeScript API. PostgreSQL stores identities, organizations, projects, models, scans, findings, proposals, execution journals and audits. Prisma manages the schema; the restricted runtime role is separate from the migration role.

```mermaid
flowchart LR
 User --> UI[React frontend]
 UI --> API[CloudPilot API]
 API --> DB[(PostgreSQL)]
 API --> GH[GitHub OAuth and App]
 API --> Scan[Scan runner]
 Scan --> Telemetry[Health, Prometheus, Loki, Jaeger]
 DB --> Worker[Remediation worker]
 Worker --> GH
```

Workspace authorization and telemetry network policy limit access. Direct inspectors collect bounded evidence; unavailable or incomplete evidence must not be presented as a confirmed gap. Private connector endpoints are disabled pending credential-lifecycle and security acceptance.

```mermaid
flowchart LR
 Repository --> Discovery --> Model[Reviewed expected model]
 Model --> Scan --> Findings
 Findings --> Proposal --> Artifact[Immutable patch preview]
 Artifact --> Approval[Explicit approval]
 Approval --> Worker --> PR[Draft pull request]
 PR --> Human[Human review, merge and deployment]
 Human --> Rescan[Verification scan]
```

GitHub App access is scoped to authorized repositories. The worker uses an approved artifact, pinned revision, leases, fencing and a durable event journal. It creates a draft PR; it does not automatically merge or deploy.
