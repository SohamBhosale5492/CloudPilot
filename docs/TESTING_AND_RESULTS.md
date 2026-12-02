# Testing and results

The latest unit/frontend regression reported Phase 01: 181/181, Phase 06: 90/90, Phase 07: 96/96, Phase 08: 472/472 and frontend: 121/121, totaling 960/960. Prisma lineage verification passed. These are unit/frontend results, not PostgreSQL integration acceptance.

The authenticated direct onboarding scan `0a2fb1c5-1e9f-415a-85da-f0782fea8753` completed with both saved health requirements passing: /health and /ready returned HTTP 200.

Demo Store PRs #1 and #2 were confirmed merged through read-only GitHub requests. Persisted proposals have approved matching artifact hashes and completed execution records.

On disposable PostgreSQL 16 databases with all 25 migrations, Phase D, Phase E, the Phase F direct/disabled-connector fixture and the orchestrator authorization/lease fixture passed (4/4). The separate runtime-role permission test passed (1/1). An earlier remediation API host fixture failed against a differently provisioned disposable role because its lock helpers were not owned by the required migrator; that fixture has not yet been rerun with corrected role provisioning. The temporary databases were removed. These results do not establish a complete isolated proposal-to-resolution lifecycle.
