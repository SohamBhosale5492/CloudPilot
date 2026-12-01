import assert from "node:assert/strict";
import test from "node:test";
import type { PrismaClient, Scan } from "@prisma/client";
import { BoundedScanRunner } from "../../../phase-06/src/jobs/scan-runner.js";
import { planRemediation } from "../../../phase-07/src/remediation/planner.js";
import { createTrustedLocalPolicy } from "../../../phase-01/demo-service/src/telemetry-network-policy.js";

test("BoundedScanRunner persisted alert finding produces targeted expression in Phase 07 planRemediation", async () => {
  const state: { completed?: unknown[]; failed?: string } = {};
  const runner = new BoundedScanRunner({} as PrismaClient, {
    autoStart: false,
    telemetryNetworkPolicy: createTrustedLocalPolicy(["http://127.0.0.1:9090"])
  });
  Object.assign(runner as unknown as Record<string, unknown>, {
    scanRepo: {
      recordRunningAudit: async () => true,
      renewLease: async () => true,
      completeScanWithFindings: async (_lease: unknown, findings: unknown[]) => { state.completed = findings; },
      failScanWithLease: async (_lease: unknown, error: string) => { state.failed = error; return true; }
    },
    projectRepo: {
      findById: async () => ({
        targetConfig: { alertBackendUrl: "http://127.0.0.1:9090" },
        expectedModel: {
          schemaVersion: "cloudpilot.expected-observability.v1",
          serviceId: "cloudpilot-demo-store",
          requirements: [{
            id: "store_order_service_heartbeat_alert",
            signal: "alert",
            associatedSignal: "health",
            condition: 'up{job="order-service"} == 0',
            severity: "warning"
          }]
        }
      })
    }
  });

  const scan = {
    id: "scan-1", tenantId: "tenant-1", projectId: "project-1", status: "running", triggeredById: "user-1",
    workerId: "worker-1", leaseToken: "11111111-1111-4111-8111-111111111111", modelOverride: null
  } as unknown as Scan;

  const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({
    status: "success",
    data: { groups: [] }
  }), { status: 200, headers: { "content-type": "application/json" } });

  await runner.executeClaimedScan(scan, fetchImpl);
  assert.equal(state.failed, undefined);
  assert.equal(state.completed?.length, 1);

  const finding = state.completed?.[0] as {
    requirementId: string;
    ruleId: string;
    ruleVersion: string;
    signal: string;
    outcome: string;
    expected: string;
    observed: string;
    reason: string;
    evidenceJson: Record<string, unknown>;
  };

  assert.equal(finding.outcome, "gap");
  assert.equal(finding.evidenceJson.expr, 'up{job="order-service"} == 0');
  assert.equal(finding.evidenceJson.severity, "warning");

  const patch = planRemediation(finding);
  assert.equal(patch.filePath, "config/observability/alert-rules.yaml");
  const patchedYaml = patch.applyPatch("groups: []\n");
  assert.match(patchedYaml, /alert: store_order_service_heartbeat_alert/);
  assert.match(patchedYaml, /expr: up\{job="order-service"\} == 0/);
  assert.match(patchedYaml, /severity: warning/);

  await runner.shutdown();
});
