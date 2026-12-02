# Demonstration guide

1. Start CloudPilot using the commands in INSTALLATION_GUIDE.md. Confirm backend and frontend readiness in the status output.
2. Sign in and select an authorized workspace and repository. Show architecture discovery and source evidence; explain that source detection does not prove runtime telemetry.
3. Open the onboarding project and its two saved health requirements. Show completed scan `0a2fb1c5-1e9f-415a-85da-f0782fea8753`, where /health and /ready passed with HTTP 200.
4. Show the Demo Store project, its configured telemetry targets, findings and Grafana. Explain PASS, GAP and UNKNOWN.
5. Show the proposal preview, explicit approval, execution journal and existing merged Demo Store PRs #1 and #2. Distinguish previously executed live PRs from mocked tests.
6. Explain that the customer reviews, merges and deploys changes; a later scan provides verification. Do not create or approve another proposal merely for the demonstration.

If external GitHub access is unavailable, use persisted scan and proposal history. The private connector is unavailable and monitoring bundle deployment remains unverified.
