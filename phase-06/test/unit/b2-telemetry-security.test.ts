import assert from "node:assert/strict";
import test from "node:test";
import type { PrismaClient, Scan } from "@prisma/client";
import { BoundedScanRunner } from "../../src/jobs/scan-runner.js";
import { CloudPilotApiServer } from "../../src/api/server.js";
import { mintTestJwt, TEST_AUDIENCE, TEST_ISSUER, TEST_PUBLIC_KEY } from "../jwt-signer.js";
import {
  HOSTED_SAAS_POLICY,
  type TelemetryDnsResolver
} from "../../../phase-01/demo-service/src/telemetry-network-policy.js";

test("BoundedScanRunner revalidates persisted targetConfig at scan time and marks policy-blocked targets unknown without outbound requests", async () => {
  const completed: unknown[] = [];
  let fetchCalled = 0;
  const runner = new BoundedScanRunner({} as PrismaClient, {
    autoStart: false,
    telemetryNetworkPolicy: HOSTED_SAAS_POLICY
  });
  Object.assign(runner as unknown as Record<string, unknown>, {
    scanRepo: {
      recordRunningAudit: async () => true,
      renewLease: async () => true,
      completeScanWithFindings: async (_lease: unknown, findings: unknown[]) => {
        completed.push(...findings);
      },
      failScanWithLease: async () => true
    },
    projectRepo: {
      findById: async () => ({
        // Simulate stale pre-existing DB targets saved before policy tightened to hosted_saas
        targetConfig: {
          prometheusBaseUrl: "http://127.0.0.1:9090",
          healthBaseUrl: "http://169.254.169.254/latest",
          logBackendUrl: "http://localhost:3100",
          traceBackendUrl: "http://10.0.0.5:16686",
          alertBackendUrl: "http://[fe80::1]:9090",
          metricConfigs: {
            "m-1": { serviceName: "svc", route: "/health", method: "GET", minimumCount: 1, maxEvidenceAgeMs: 60_000 }
          }
        },
        expectedModel: {
          schemaVersion: "cloudpilot.expected-observability.v1",
          serviceId: "svc",
          requirements: [
            { id: "m-1", signal: "metric", metricName: "req_total", dimensions: [] },
            { id: "h-1", signal: "health", kind: "http", endpoint: "/health" },
            { id: "l-1", signal: "log", fields: ["timestamp"], serviceName: "svc" },
            { id: "t-1", signal: "trace", serviceName: "svc" },
            { id: "a-1", signal: "alert", associatedSignal: "health", condition: "up == 0", severity: "warning" }
          ]
        }
      })
    }
  });

  const scan = {
    id: "scan-b2-1",
    tenantId: "t-1",
    projectId: "p-1",
    status: "running",
    triggeredById: "user-1",
    workerId: "worker-1",
    leaseToken: "11111111-1111-4111-8111-111111111111",
    modelOverride: null
  } as unknown as Scan;

  await runner.executeClaimedScan(scan, async () => {
    fetchCalled += 1;
    return new Response("unexpected", { status: 200 });
  });

  assert.equal(fetchCalled, 0, "Policy-blocked persisted targets must never reach outbound fetch");
  assert.equal(completed.length, 5);
  for (const item of completed as Array<{ outcome: string; observed: string; evidenceJson: { evidence?: { diagnostics?: Array<{ code: string }> } } }>) {
    assert.equal(item.outcome, "unknown");
    assert.match(item.observed, /blocked by deployment network security policy/i);
    assert.equal(item.evidenceJson.evidence?.diagnostics?.[0]?.code, "SSRF_BLOCKED");
  }
  await runner.shutdown();
});

test("BoundedScanRunner blocks DNS-rebound persisted public hostname via guarded transport without HTTP calls", async () => {
  const completed: unknown[] = [];
  const reboundDns: TelemetryDnsResolver = async () => [{ address: "169.254.169.254", family: 4 }];
  const runner = new BoundedScanRunner({} as PrismaClient, {
    autoStart: false,
    telemetryNetworkPolicy: HOSTED_SAAS_POLICY,
    dnsResolver: reboundDns
  });
  Object.assign(runner as unknown as Record<string, unknown>, {
    scanRepo: {
      recordRunningAudit: async () => true,
      renewLease: async () => true,
      completeScanWithFindings: async (_lease: unknown, findings: unknown[]) => {
        completed.push(...findings);
      },
      failScanWithLease: async () => true
    },
    projectRepo: {
      findById: async () => ({
        targetConfig: { healthBaseUrl: "https://telemetry.example.com" },
        expectedModel: {
          schemaVersion: "cloudpilot.expected-observability.v1",
          serviceId: "svc",
          requirements: [{ id: "h-rebind", signal: "health", kind: "http", endpoint: "/ready" }]
        }
      })
    }
  });

  await runner.executeClaimedScan({
    id: "scan-b2-2",
    tenantId: "t-1",
    projectId: "p-1",
    status: "running",
    triggeredById: "user-1",
    workerId: "worker-1",
    leaseToken: "22222222-2222-4222-8222-222222222222",
    modelOverride: null
  } as unknown as Scan);

  assert.equal(completed.length, 1);
  const finding = completed[0] as { outcome: string; evidenceJson: { evidence: { diagnostics: Array<{ code: string; message: string }> } } };
  assert.equal(finding.outcome, "unknown");
  assert.equal(finding.evidenceJson.evidence.diagnostics[0]?.code, "SSRF_BLOCKED");
  assert.ok(!finding.evidenceJson.evidence.diagnostics[0]?.message.includes("169.254.169.254"));
  await runner.shutdown();
});

test("API refuses user-supplied network policy overrides and enforces server policy on project creation", async () => {
  const prisma = {
    $queryRaw: async () => [{ ok: 1 }],
    project: {
      findFirst: async () => null,
      create: async ({ data }: { data: Record<string, unknown> }) => ({ id: "p-new", ...data, createdAt: new Date(), updatedAt: new Date() })
    },
    auditEvent: { create: async () => ({ id: "audit-1" }) }
  } as unknown as PrismaClient;

  const server = new CloudPilotApiServer({
    prisma,
    jwtConfig: {
      expectedIssuer: TEST_ISSUER,
      expectedAudience: TEST_AUDIENCE,
      publicKeyOrSecret: TEST_PUBLIC_KEY,
      allowedAlgorithms: ["RS256"]
    },
    telemetryNetworkPolicy: HOSTED_SAAS_POLICY
  });
  const port = await server.start(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;
  const adminToken = mintTestJwt({ sub: "admin-1", tenantId: "tenant-1", roles: ["admin"] });

  try {
    // Hosted SaaS server rejects localhost & allowPrivateIps override fields on POST /projects
    const blockedCreate = await fetch(`${baseUrl}/api/v1/projects`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        name: "saas-local-attempt",
        targetConfig: { healthBaseUrl: "http://127.0.0.1:4002", allowPrivateIps: true }
      })
    });
    assert.equal(blockedCreate.status, 400);

    const blockedLocalCreate = await fetch(`${baseUrl}/api/v1/projects`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        name: "saas-local-attempt-2",
        targetConfig: { healthBaseUrl: "http://127.0.0.1:4002" }
      })
    });
    assert.equal(blockedLocalCreate.status, 400);
  } finally {
    await server.stop();
  }
});
