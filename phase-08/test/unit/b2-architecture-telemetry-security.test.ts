import assert from "node:assert/strict";
import test from "node:test";
import type { PrismaClient } from "@prisma/client";
import { CloudPilotApiServer } from "../../../phase-06/src/api/server.js";
import { ArchitectureApiRoutes, PrismaArchitectureProjectStore } from "../../src/api/architecture-api.js";
import { mintTestJwt, TEST_AUDIENCE, TEST_ISSUER, TEST_PUBLIC_KEY } from "../../../phase-06/test/jwt-signer.js";
import {
  HOSTED_SAAS_POLICY,
  createTrustedLocalPolicy
} from "../../../phase-01/demo-service/src/telemetry-network-policy.js";

test("ArchitectureApiRoutes enforces deployment telemetry network policy on PUT target-config without user overrides", async () => {
  const savedTargets: unknown[] = [];
  const projects = {
    exists: async () => true,
    isArchived: async () => false,
    saveExpectedModel: async () => true,
    mergeExpectedModel: async () => true,
    saveTargetConfig: async (_t: string, _p: string, _a: string, cfg: unknown) => {
      savedTargets.push(cfg);
      return true;
    },
    saveSourceAnalysis: async () => true
  } as unknown as PrismaArchitectureProjectStore;

  const prisma = {
    $queryRaw: async () => [{ ok: 1 }],
    project: {
      findFirst: async () => null,
      create: async ({ data }: { data: Record<string, unknown> }) => ({ id: "p-new", ...data, createdAt: new Date(), updatedAt: new Date() })
    },
    auditEvent: { create: async () => ({ id: "audit-1" }) }
  } as unknown as PrismaClient;

  const localPolicy = createTrustedLocalPolicy(["http://127.0.0.1:4002"]);
  const server = new CloudPilotApiServer({
    prisma,
    jwtConfig: {
      expectedIssuer: TEST_ISSUER,
      expectedAudience: TEST_AUDIENCE,
      publicKeyOrSecret: TEST_PUBLIC_KEY,
      allowedAlgorithms: ["RS256"]
    },
    telemetryNetworkPolicy: HOSTED_SAAS_POLICY,
    routeExtensions: [new ArchitectureApiRoutes(projects, undefined, undefined, undefined, undefined, localPolicy)]
  });
  const port = await server.start(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;
  const adminToken = mintTestJwt({ sub: "admin-1", tenantId: "tenant-1", roles: ["admin"] });

  try {
    // Rejects user-supplied allowPrivateIps / policy bypass even when URL is allowlisted locally
    const overridePut = await fetch(`${baseUrl}/api/v1/projects/p-1/target-config`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ targetConfig: { healthBaseUrl: "http://127.0.0.1:4002", allowPrivateIps: true } })
    });
    assert.equal(overridePut.status, 400);

    // Local-policy route permits explicitly allowlisted 4002
    const okPut = await fetch(`${baseUrl}/api/v1/projects/p-1/target-config`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ targetConfig: { healthBaseUrl: "http://127.0.0.1:4002" } })
    });
    assert.equal(okPut.status, 200);
    assert.equal(savedTargets.length, 1);

    // Rejects unapproved local port 8888 and metadata IP
    const unapprovedPut = await fetch(`${baseUrl}/api/v1/projects/p-1/target-config`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ targetConfig: { healthBaseUrl: "http://127.0.0.1:8888" } })
    });
    assert.equal(unapprovedPut.status, 400);

    const imdsPut = await fetch(`${baseUrl}/api/v1/projects/p-1/target-config`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ targetConfig: { healthBaseUrl: "http://169.254.169.254/latest/meta-data" } })
    });
    assert.equal(imdsPut.status, 400);
  } finally {
    await server.stop();
  }
});
