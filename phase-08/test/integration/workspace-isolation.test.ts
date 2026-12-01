import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { PrismaClient } from "@prisma/client";
import { CloudPilotApiServer } from "../../../phase-06/src/api/server.js";
import { BoundedScanRunner } from "../../../phase-06/src/jobs/scan-runner.js";
import { mintTestJwt, TEST_AUDIENCE, TEST_ISSUER, TEST_PUBLIC_KEY } from "../../../phase-06/test/jwt-signer.js";
import { ArchitectureApiRoutes, PrismaArchitectureProjectStore } from "../../src/api/architecture-api.js";
import { GitHubRepositoryApiRoutes, PrismaGitHubRepositoryStore } from "../../src/api/github-repository-api.js";
import { OrganizationAuthorizationApiRoutes } from "../../src/api/organization-authorization-api.js";
import { ProjectGitHubBindingApi } from "../../src/api/project-github-binding-api.js";
import { RemediationApiRoutes } from "../../src/api/remediation-api.js";
import { RemediationApiRepository } from "../../src/api/remediation-api-repo.js";
import { RemediationProposalApiRoutes } from "../../src/api/remediation-proposal-api.js";
import { PrismaRemediationProposalRepository } from "../../src/api/remediation-proposal-repo.js";
import { PrismaResourceLifecycleService, ResourceLifecycleApiRoutes } from "../../src/api/resource-lifecycle-api.js";
import { PrismaIdentityResolver } from "../../src/identity/identity-resolver.js";
import { PrismaOrganizationAuthorizationService } from "../../src/organizations/authorization-service.js";
import { PrismaProjectAdoptionService } from "../../src/organizations/project-adoption-service.js";
import { ProjectGitHubBindingService } from "../../src/organizations/project-github-binding-service.js";
import { PrismaWorkspaceAuthorizationService } from "../../src/organizations/workspace-authorization.js";
import { parsePhase08AcceptanceDatabase } from "./acceptance-database.js";

const acceptanceDatabase = parsePhase08AcceptanceDatabase(process.env.CLOUDPILOT_PHASE08_ACCEPTANCE_TEST_DATABASE_URL);
const skip: string | false = acceptanceDatabase
  ? false
  : "BLOCKED: CLOUDPILOT_PHASE08_ACCEPTANCE_TEST_DATABASE_URL (strict 127.0.0.1:56441/cloudpilot_acceptance_56441) is not configured";

test("Phase B1 PostgreSQL integration: workspace isolation, org-scoped creation, RBAC, scans, proposals, legacy adoption, and audit isolation", { skip }, async () => {
  const dbConfig = acceptanceDatabase!;
  const prisma = new PrismaClient({ datasources: { db: { url: dbConfig.url } } });

  const runId = randomUUID();
  const tenantId = `b1-it-tenant-${runId}`;
  const orgAId = randomUUID();
  const orgBId = randomUUID();
  const userA1Id = randomUUID();
  const userA2Id = randomUUID();
  const userA3Id = randomUUID();
  const userB1Id = randomUUID();
  const userIds = [userA1Id, userA2Id, userA3Id, userB1Id];
  const subA1 = `b1-a1-${runId}`;
  const subA2 = `b1-a2-${runId}`;
  const subA3 = `b1-a3-${runId}`;
  const subB1 = `b1-b1-${runId}`;
  const legacyProjectId = randomUUID();
  const legacyScanId = randomUUID();
  const orgBProjectId = randomUUID();
  const orgBScanId = randomUUID();
  const orgBFindingId = randomUUID();
  const installationRecordId = randomUUID();
  const orgBProposalId = randomUUID();

  let server: CloudPilotApiServer | undefined;

  try {
    // 1. Verify exact database & schema state before seeding
    const dbCheck = await prisma.$queryRaw<Array<{ db: string; usr: string }>>`
      SELECT current_database() AS db, current_user AS usr
    `;
    assert.deepEqual(dbCheck[0], { db: dbConfig.database, usr: dbConfig.username });

    const indexes = await prisma.$queryRaw<Array<{ indexname: string }>>`
      SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'projects'
    `;
    const indexNames = new Set(indexes.map((row) => row.indexname));
    assert.equal(indexNames.has("projects_tenant_id_name_key"), false);
    assert.equal(indexNames.has("uq_projects_org_name"), true);
    assert.equal(indexNames.has("uq_projects_legacy_tenant_name"), true);
    assert.equal(indexNames.has("idx_projects_org_archived_created"), true);

    // 2. Seed shared Entra tenant, two separate organizations, roles, Org B project + proposal, and one unadopted legacy project
    await prisma.tenant.create({ data: { id: tenantId, name: "Shared Entra Tenant" } });
    await prisma.identityUser.createMany({
      data: [
        { id: userA1Id, displayName: "Org A Owner", status: "active" },
        { id: userA2Id, displayName: "Org A Operator", status: "active" },
        { id: userA3Id, displayName: "Org A Viewer", status: "active" },
        { id: userB1Id, displayName: "Org B Owner", status: "active" }
      ]
    });
    await prisma.externalIdentity.createMany({
      data: [
        { userId: userA1Id, issuer: TEST_ISSUER, subject: subA1 },
        { userId: userA2Id, issuer: TEST_ISSUER, subject: subA2 },
        { userId: userA3Id, issuer: TEST_ISSUER, subject: subA3 },
        { userId: userB1Id, issuer: TEST_ISSUER, subject: subB1 }
      ]
    });
    await prisma.organization.createMany({
      data: [
        {
          id: orgAId, displayName: "Org Alpha", createdByUserId: userA1Id,
          creationIdempotencyKey: `org-a-${runId}`, creationRequestHash: createHash("sha256").update(`org-a-${runId}`).digest("hex")
        },
        {
          id: orgBId, displayName: "Org Beta", createdByUserId: userB1Id,
          creationIdempotencyKey: `org-b-${runId}`, creationRequestHash: createHash("sha256").update(`org-b-${runId}`).digest("hex")
        }
      ]
    });
    await prisma.organizationMember.createMany({
      data: [
        { organizationId: orgAId, userId: userA1Id, createdByUserId: userA1Id, role: "owner", status: "active" },
        { organizationId: orgAId, userId: userA2Id, createdByUserId: userA1Id, role: "operator", status: "active" },
        { organizationId: orgAId, userId: userA3Id, createdByUserId: userA1Id, role: "viewer", status: "active" },
        { organizationId: orgBId, userId: userB1Id, createdByUserId: userB1Id, role: "owner", status: "active" }
      ]
    });

    await prisma.project.create({
      data: {
        id: orgBProjectId, tenantId, organizationId: orgBId, name: "Beta Service",
        expectedModel: {
          schemaVersion: "cloudpilot.expected-observability.v1",
          serviceId: "beta-api",
          requirements: [{ id: "req-b", signal: "metric", metricName: "beta_requests_total", dimensions: [] }]
        }
      }
    });
    await prisma.scan.create({
      data: { id: orgBScanId, tenantId, organizationId: orgBId, projectId: orgBProjectId, status: "completed", completedAt: new Date() }
    });
    await prisma.finding.create({
      data: {
        id: orgBFindingId, tenantId, organizationId: orgBId, projectId: orgBProjectId, scanId: orgBScanId,
        requirementId: "req-b", ruleId: "metric-presence", ruleVersion: "1.0.0", signal: "metric", outcome: "gap",
        expected: "beta_requests_total", observed: "0", reason: "Missing beta metric", evidenceJson: {}
      }
    });
    await prisma.organizationGitHubInstallation.create({
      data: {
        id: installationRecordId, organizationId: orgBId, githubInstallationId: BigInt(990001),
        githubAccountId: BigInt(880001), githubAccountLogin: "beta-org", githubAccountType: "Organization",
        status: "active", verifiedPermissions: { contents: "write", pull_requests: "write" }, connectedByIdentityUserId: userB1Id
      }
    });
    const binding = await prisma.projectGitHubRepository.create({
      data: {
        tenantId, organizationId: orgBId, projectId: orgBProjectId, installationRecordId,
        githubRepositoryId: BigInt(770001), ownerLogin: "beta-org", repositoryName: "beta-repo",
        connectedByIdentityUserId: userB1Id, status: "active"
      }
    });
    await prisma.$executeRaw`
      INSERT INTO remediations (
        id, tenant_id, organization_id, project_id, scan_id, finding_id, idempotency_key,
        requested_by_identity_user_id, repository_binding_id, github_repository_id, plan_hash, plan_snapshot,
        approval_state, status, retries_left
      ) VALUES (
        ${orgBProposalId}, ${tenantId}, ${orgBId}::uuid, ${orgBProjectId}, ${orgBScanId}, ${orgBFindingId},
        ${`b1-prop-${runId}`}, ${userB1Id}::uuid, ${binding.id}::uuid, ${BigInt(770001)},
        ${"a".repeat(64)}, '{"version":1,"target":{"filePath":"config/metrics.yaml"}}'::jsonb,
        'pending', 'pending_approval', 3
      )
    `;

    // Legacy unadopted project + completed scan in the same external tenant
    await prisma.project.create({
      data: {
        id: legacyProjectId, tenantId, organizationId: null, name: "Legacy Service",
        expectedModel: {
          schemaVersion: "cloudpilot.expected-observability.v1",
          serviceId: "legacy-api",
          requirements: [{ id: "req-legacy", signal: "health", kind: "http", endpoint: "http://127.0.0.1:49999/health" }]
        }
      }
    });
    await prisma.scan.create({
      data: { id: legacyScanId, tenantId, organizationId: null, projectId: legacyProjectId, status: "completed", completedAt: new Date() }
    });

    // 3. Boot CloudPilotApiServer with production-equivalent fail-closed workspace authorization
    const identityResolver = new PrismaIdentityResolver(prisma);
    const workspaceAuth = new PrismaWorkspaceAuthorizationService(prisma, identityResolver, {
      expectedIssuer: TEST_ISSUER,
      allowFirstUseProvisioning: false
    });
    const scanRunner = new BoundedScanRunner(prisma, {
      pollIntervalMs: 50,
      reaperIntervalMs: 60_000,
      fetchImpl: async () => new Response("prometheus unavailable", { status: 503 })
    });
    const proposalRepo = new PrismaRemediationProposalRepository(prisma);
    server = new CloudPilotApiServer({
      prisma,
      jwtConfig: { expectedIssuer: TEST_ISSUER, expectedAudience: TEST_AUDIENCE, publicKeyOrSecret: TEST_PUBLIC_KEY, allowedAlgorithms: ["RS256"] },
      scanRunner,
      workspaceAuthorizer: workspaceAuth,
      requireWorkspaceAuthorizer: true,
      routeExtensions: [
        new OrganizationAuthorizationApiRoutes(identityResolver, new PrismaOrganizationAuthorizationService(prisma), new PrismaProjectAdoptionService(prisma), {
          expectedIssuer: TEST_ISSUER, allowFirstUseProvisioning: false
        }),
        new ProjectGitHubBindingApi(identityResolver, new ProjectGitHubBindingService(prisma, {} as never), {
          expectedIssuer: TEST_ISSUER, allowFirstUseProvisioning: false
        }),
        new ResourceLifecycleApiRoutes(new PrismaResourceLifecycleService(prisma, identityResolver, TEST_ISSUER)),
        new ArchitectureApiRoutes(new PrismaArchitectureProjectStore(prisma), undefined, undefined, undefined, workspaceAuth),
        new GitHubRepositoryApiRoutes(new PrismaGitHubRepositoryStore(prisma), workspaceAuth),
        new RemediationApiRoutes(new RemediationApiRepository(prisma), { triggerPoll() {} }, workspaceAuth),
        new RemediationProposalApiRoutes(identityResolver, proposalRepo, { expectedIssuer: TEST_ISSUER })
      ]
    });

    const port = await server.start(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;
    const tokA1 = mintTestJwt({ sub: subA1, tenantId, roles: ["admin"] });
    const tokA2 = mintTestJwt({ sub: subA2, tenantId, roles: ["operator"] });
    const tokA3 = mintTestJwt({ sub: subA3, tenantId, roles: ["viewer"] });
    const tokB1 = mintTestJwt({ sub: subB1, tenantId, roles: ["admin"] });

    const call = (token: string, method: string, urlPath: string, body?: unknown, headersExtra?: Record<string, string>) =>
      fetch(`${baseUrl}${urlPath}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          connection: "close",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...(headersExtra ?? {})
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      });

    // 4. Direct organization-scoped project creation & same-name isolation
    assert.equal((await call(tokA1, "POST", "/api/v1/projects", { name: "No Org" })).status, 400);
    assert.equal((await call(tokA3, "POST", `/api/v1/organizations/${orgAId}/projects`, { name: "Viewer Denied" })).status, 403);
    assert.equal((await call(tokA1, "POST", "/api/v1/projects", { organizationId: orgBId, name: "Cross Org" })).status, 404);

    const createARes = await call(tokA1, "POST", `/api/v1/organizations/${orgAId}/projects`, {
      name: "Shared App Name",
      repositoryUrl: "https://github.com/alpha-org/shared-app"
    });
    assert.equal(createARes.status, 201);
    const projA = ((await createARes.json()) as { project: { id: string; organizationId: string; expectedModel: unknown; targetConfig: unknown } }).project;
    assert.equal(projA.organizationId, orgAId);
    assert.equal(projA.expectedModel, null);
    assert.equal(projA.targetConfig, null);

    // Same name blocked inside Org A (409) but allowed inside Org B (201) sharing tenantId!
    assert.equal((await call(tokA1, "POST", "/api/v1/projects", { organizationId: orgAId, name: "Shared App Name" })).status, 409);
    const createBRes = await call(tokB1, "POST", "/api/v1/projects", { organizationId: orgBId, name: "Shared App Name" });
    assert.equal(createBRes.status, 201);

    // Unconfigured project cannot start scan
    assert.equal((await call(tokA1, "POST", `/api/v1/projects/${projA.id}/scans`, {})).status, 400);

    // 5. Architecture config, discovery & scan execution under Org A
    assert.equal((await call(tokA3, "POST", `/api/v1/projects/${projA.id}/architecture-discovery`, { files: [] })).status, 403);
    assert.equal((await call(tokA1, "PUT", `/api/v1/projects/${projA.id}/expected-model`, {
      expectedModel: {
        schemaVersion: "cloudpilot.expected-observability.v1",
        serviceId: "alpha-api",
        requirements: [{ id: "req-a", signal: "metric", metricName: "alpha_requests_total", dimensions: ["route"] }]
      }
    })).status, 200);
    assert.equal((await call(tokA1, "PUT", `/api/v1/projects/${projA.id}/target-config`, {
      targetConfig: { prometheusBaseUrl: "http://127.0.0.1:49998", metricConfigs: {} }
    })).status, 400);
    assert.equal((await call(tokA1, "PUT", `/api/v1/projects/${projA.id}/target-config`, {
      targetConfig: { prometheusBaseUrl: "https://metrics.example.com", metricConfigs: {} }
    })).status, 200);
    assert.equal((await call(tokA1, "PUT", `/api/v1/projects/${projA.id}/github-repository`, {
      repositoryUrl: "https://github.com/alpha-org/shared-app"
    })).status, 200);

    // Operator can trigger scan & worker completes finding persistence with organizationId
    assert.equal((await call(tokA3, "POST", `/api/v1/projects/${projA.id}/scans`, {})).status, 403);
    const triggerScan = await call(tokA2, "POST", `/api/v1/projects/${projA.id}/scans`, {});
    assert.equal(triggerScan.status, 202);
    const startedScan = (await triggerScan.json()) as { scanId: string };

    let completedScan: { status: string; organizationId: string | null } | null = null;
    for (let i = 0; i < 40; i += 1) {
      const row = await prisma.scan.findFirst({ where: { id: startedScan.scanId }, select: { status: true, organizationId: true } });
      if (row && (row.status === "completed" || row.status === "failed")) {
        completedScan = row;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(completedScan?.status, "completed");
    assert.equal(completedScan?.organizationId, orgAId);
    const persistedFindings = await prisma.finding.findMany({ where: { scanId: startedScan.scanId }, select: { organizationId: true } });
    assert.equal(persistedFindings.length, 1);
    assert.equal(persistedFindings[0]?.organizationId, orgAId);

    // 6. Cross-user/cross-org/legacy isolation despite identical tenantId
    const listA = (await (await call(tokA1, "GET", "/api/v1/projects")).json()) as { items: Array<{ id: string }> };
    assert.deepEqual(listA.items.map((p) => p.id), [projA.id]);

    for (const [m, p, b] of [
      ["GET", `/api/v1/projects?organizationId=${orgBId}`],
      ["GET", `/api/v1/projects/${orgBProjectId}`],
      ["PATCH", `/api/v1/projects/${orgBProjectId}`, { name: "Hijack" }],
      ["POST", `/api/v1/projects/${orgBProjectId}/archive`, {}],
      ["GET", `/api/v1/projects/${orgBProjectId}/scans`],
      ["GET", `/api/v1/projects/${orgBProjectId}/scans/${orgBScanId}/findings`],
      ["GET", `/api/v1/projects/${projA.id}/scans/${orgBScanId}/findings`],
      ["PUT", `/api/v1/projects/${orgBProjectId}/expected-model`, { expectedModel: { schemaVersion: "cloudpilot.expected-observability.v1", serviceId: "x", requirements: [{ id: "r", signal: "trace", serviceName: "x" }] } }],
      ["PUT", `/api/v1/projects/${orgBProjectId}/github-repository`, { repositoryUrl: "https://github.com/evil/repo" }],
      ["GET", `/api/v1/organizations/${orgBId}/projects/${orgBProjectId}/github-repository`],
      ["GET", `/api/v1/projects/${orgBProjectId}/remediations`],
      ["GET", `/api/v1/projects/${orgBProjectId}/remediation-proposals`],
      ["GET", `/api/v1/remediation-proposals/${orgBProposalId}`],
      ["GET", `/api/v1/projects/${legacyProjectId}`],
      ["PATCH", `/api/v1/projects/${legacyProjectId}`, { name: "Takeover" }],
      ["POST", `/api/v1/projects/${legacyProjectId}/scans`, {}]
    ] as Array<[string, string, unknown?]>) {
      const res = await call(tokA1, m, p, b);
      assert.equal(res.status, 404, `Expected 404 for ${m} ${p}, got ${res.status}`);
    }

    // 7. Controlled legacy project adoption by Org B preserves provenance and keeps Org A isolated
    const adoptReq = await call(tokB1, "POST", `/api/v1/organizations/${orgBId}/project-adoptions`, { projectId: legacyProjectId }, { "Idempotency-Key": `adopt-${runId}` });
    assert.equal(adoptReq.status, 202);
    const adoptionId = ((await adoptReq.json()) as { adoption: { id: string } }).adoption.id;
    const adoptApprove = await call(tokB1, "POST", `/api/v1/organizations/${orgBId}/project-adoptions/${adoptionId}/approve`, { projectId: legacyProjectId });
    assert.equal(adoptApprove.status, 200);

    assert.equal((await call(tokB1, "GET", `/api/v1/projects/${legacyProjectId}`)).status, 200);
    assert.equal((await call(tokA1, "GET", `/api/v1/projects/${legacyProjectId}`)).status, 404);

    // 8. Revoking operator membership immediately blocks Org A access
    await prisma.organizationMember.update({
      where: { organizationId_userId: { organizationId: orgAId, userId: userA2Id } },
      data: { status: "revoked", revokedAt: new Date() }
    });
    assert.equal((await call(tokA2, "GET", `/api/v1/projects/${projA.id}`)).status, 404);

    // 9. Audit events are strictly organization-scoped
    const auditsA = (await (await call(tokA1, "GET", "/api/v1/audit-events")).json()) as { items: Array<{ organizationId: string | null }> };
    assert.ok(auditsA.items.length >= 2);
    assert.ok(auditsA.items.every((a) => a.organizationId === orgAId));
  } finally {
    await server?.stop().catch(() => undefined);
    await prisma.auditEvent.deleteMany({ where: { tenantId } });
    await prisma.organizationAuditEvent.deleteMany({ where: { organizationId: { in: [orgAId, orgBId] } } });
    await prisma.finding.deleteMany({ where: { tenantId } });
    await prisma.remediation.deleteMany({ where: { tenantId } });
    await prisma.scan.deleteMany({ where: { tenantId } });
    await prisma.projectGitHubRepository.deleteMany({ where: { tenantId } });
    await prisma.projectOrganizationAdoption.deleteMany({ where: { tenantId } });
    await prisma.project.deleteMany({ where: { tenantId } });
    await prisma.organizationMember.deleteMany({ where: { organizationId: { in: [orgAId, orgBId] } } });
    await prisma.organizationGitHubInstallation.deleteMany({ where: { organizationId: { in: [orgAId, orgBId] } } });
    await prisma.organization.deleteMany({ where: { id: { in: [orgAId, orgBId] } } });
    await prisma.externalIdentity.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.identityUser.deleteMany({ where: { id: { in: userIds } } });
    await prisma.tenant.deleteMany({ where: { id: tenantId } });
    await prisma.$disconnect();
  }
});
