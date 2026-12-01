import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { CloudPilotApiServer } from "../../../phase-06/src/api/server.js";
import type { BoundedScanRunner } from "../../../phase-06/src/jobs/scan-runner.js";
import { mintTestJwt, TEST_AUDIENCE, TEST_ISSUER, TEST_PUBLIC_KEY } from "../../../phase-06/test/jwt-signer.js";
import { ArchitectureApiRoutes, PrismaArchitectureProjectStore } from "../../src/api/architecture-api.js";
import { GitHubRepositoryApiRoutes, PrismaGitHubRepositoryStore } from "../../src/api/github-repository-api.js";
import { RemediationApiRoutes } from "../../src/api/remediation-api.js";
import { RemediationApiRepository } from "../../src/api/remediation-api-repo.js";
import { RemediationProposalApiRoutes } from "../../src/api/remediation-proposal-api.js";
import { PrismaRemediationProposalRepository } from "../../src/api/remediation-proposal-repo.js";
import { PrismaResourceLifecycleService, ResourceLifecycleApiRoutes } from "../../src/api/resource-lifecycle-api.js";
import { PrismaWorkspaceAuthorizationService } from "../../src/organizations/workspace-authorization.js";

const SHARED_TENANT = "shared-entra-tenant";
const ORG_A = "11111111-1111-4111-8111-111111111111";
const ORG_B = "22222222-2222-4222-8222-222222222222";
const USER_A1_ID = "aaaaaaaa-1111-4111-8111-111111111111";
const USER_A2_ID = "aaaaaaaa-2222-4222-8222-222222222222";
const USER_A3_ID = "aaaaaaaa-3333-4333-8333-333333333333";
const USER_B1_ID = "bbbbbbbb-1111-4111-8111-111111111111";

const SUBJECT_TO_USER: Record<string, string> = {
  "sub-a1": USER_A1_ID,
  "sub-a2": USER_A2_ID,
  "sub-a3": USER_A3_ID,
  "sub-b1": USER_B1_ID
};

interface ProjectRecord {
  id: string;
  tenantId: string;
  organizationId: string | null;
  name: string;
  repositoryUrl: string | null;
  expectedModel: any;
  targetConfig: any;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

interface ScanRecord {
  id: string;
  tenantId: string;
  organizationId: string | null;
  projectId: string;
  recordOrigin: string | null;
  sourceScanId: string | null;
  status: string;
  triggeredById: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  error: string | null;
  leaseToken: string | null;
  modelOverride: any;
  attemptCount: number;
  maxAttempts: number;
  createdAt: Date;
}

interface FindingRecord {
  id: string;
  tenantId: string;
  organizationId: string | null;
  projectId: string;
  scanId: string;
  attemptNumber: number;
  requirementId: string;
  ruleId: string;
  ruleVersion: string;
  signal: string;
  outcome: string;
  expected: string;
  observed: string;
  reason: string;
  evidenceJson: any;
  createdAt: Date;
}

function createWorkspaceHarness() {
  const now = new Date("2026-11-29T10:00:00Z");
  const PROJECT_B_ID = "cccccccc-1111-4111-8111-111111111111";
  const PROJECT_LEGACY_ID = "cccccccc-2222-4222-8222-222222222222";
  const SCAN_B_ID = "dddddddd-1111-4111-8111-111111111111";
  const FINDING_B_ID = "eeeeeeee-1111-4111-8111-111111111111";
  const REM_B_ID = "ffffffff-1111-4111-8111-111111111111";

  const state = {
    organizations: [
      { id: ORG_A, displayName: "Org Alpha", status: "active" },
      { id: ORG_B, displayName: "Org Beta", status: "active" }
    ],
    members: [
      { organizationId: ORG_A, userId: USER_A1_ID, role: "owner", status: "active" },
      { organizationId: ORG_A, userId: USER_A2_ID, role: "operator", status: "active" },
      { organizationId: ORG_A, userId: USER_A3_ID, role: "viewer", status: "active" },
      { organizationId: ORG_B, userId: USER_B1_ID, role: "owner", status: "active" }
    ],
    projects: [
      {
        id: PROJECT_B_ID,
        tenantId: SHARED_TENANT,
        organizationId: ORG_B,
        name: "Beta Secret Service",
        repositoryUrl: "https://github.com/beta/secret-service",
        expectedModel: {
          schemaVersion: "cloudpilot.expected-observability.v1",
          serviceId: "beta-api",
          requirements: [{ id: "req-b", signal: "metric", metricName: "beta_requests_total", dimensions: [] }]
        },
        targetConfig: { prometheusBaseUrl: "http://127.0.0.1:9090", metricConfigs: {} },
        archivedAt: null,
        createdAt: new Date("2026-11-29T09:00:00Z"),
        updatedAt: new Date("2026-11-29T09:00:00Z")
      },
      {
        id: PROJECT_LEGACY_ID,
        tenantId: SHARED_TENANT,
        organizationId: null,
        name: "Legacy Unadopted Service",
        repositoryUrl: "https://github.com/legacy/unadopted",
        expectedModel: {
          schemaVersion: "cloudpilot.expected-observability.v1",
          serviceId: "legacy-api",
          requirements: [{ id: "req-l", signal: "metric", metricName: "legacy_requests_total", dimensions: [] }]
        },
        targetConfig: null,
        archivedAt: null,
        createdAt: new Date("2026-11-29T08:00:00Z"),
        updatedAt: new Date("2026-11-29T08:00:00Z")
      }
    ] as ProjectRecord[],
    adoptions: [
      {
        id: randomUUID(),
        tenantId: SHARED_TENANT,
        projectId: PROJECT_B_ID,
        organizationId: ORG_B,
        requestedByIdentityUserId: USER_B1_ID,
        approvedByIdentityUserId: USER_B1_ID,
        status: "approved",
        provenance: { source: "direct-organization-project-creation" }
      }
    ] as Array<Record<string, any>>,
    scans: [
      {
        id: SCAN_B_ID,
        tenantId: SHARED_TENANT,
        organizationId: ORG_B,
        projectId: PROJECT_B_ID,
        recordOrigin: "execution",
        sourceScanId: null,
        status: "completed",
        triggeredById: "sub-b1",
        startedAt: now,
        completedAt: now,
        error: null,
        leaseToken: null,
        modelOverride: null,
        attemptCount: 1,
        maxAttempts: 3,
        createdAt: now
      }
    ] as ScanRecord[],
    findings: [
      {
        id: FINDING_B_ID,
        tenantId: SHARED_TENANT,
        organizationId: ORG_B,
        projectId: PROJECT_B_ID,
        scanId: SCAN_B_ID,
        attemptNumber: 1,
        requirementId: "req-b",
        ruleId: "metric-presence",
        ruleVersion: "1",
        signal: "metric",
        outcome: "gap",
        expected: "beta_requests_total",
        observed: "0",
        reason: "Missing beta metric",
        evidenceJson: {},
        createdAt: now
      }
    ] as FindingRecord[],
    remediations: [
      {
        id: REM_B_ID,
        tenantId: SHARED_TENANT,
        organizationId: ORG_B,
        projectId: PROJECT_B_ID,
        scanId: SCAN_B_ID,
        findingId: FINDING_B_ID,
        status: "pending_approval",
        approvalState: "pending",
        branchName: null,
        prNumber: null,
        prUrl: null,
        patchSummary: "Beta patch",
        errorMessage: null,
        retriesLeft: 3,
        nextAttemptAt: null,
        leaseToken: null,
        planHash: "b".repeat(64),
        planSnapshot: { version: 1, target: { filePath: "config/metrics.yaml" } },
        executionArtifact: null,
        executionArtifactHash: null,
        approvedArtifactHash: null,
        requestedByIdentityUserId: USER_B1_ID,
        repositoryBindingId: "bind-b",
        githubRepositoryId: BigInt(123456),
        archivedAt: null,
        createdAt: now,
        updatedAt: now
      }
    ] as Array<Record<string, any>>,
    auditEvents: [
      {
        id: "ae-b-1",
        tenantId: SHARED_TENANT,
        organizationId: ORG_B,
        projectId: PROJECT_B_ID,
        actorId: "sub-b1",
        actorIdentityUserId: USER_B1_ID,
        action: "PROJECT_CREATED",
        resourceType: "project",
        resourceId: PROJECT_B_ID,
        metadataJson: { secretMarker: "org-b-only" },
        createdAt: new Date("2026-11-29T09:05:00Z")
      },
      {
        id: "ae-legacy-1",
        tenantId: SHARED_TENANT,
        organizationId: null,
        projectId: PROJECT_LEGACY_ID,
        actorId: "legacy-user",
        actorIdentityUserId: null,
        action: "LEGACY_EVENT",
        resourceType: "project",
        resourceId: PROJECT_LEGACY_ID,
        metadataJson: { secretMarker: "legacy-unadopted" },
        createdAt: new Date("2026-11-29T08:05:00Z")
      }
    ] as Array<Record<string, any>>,
    orgAuditEvents: [] as Array<Record<string, any>>,
    enqueuedScans: [] as Array<Record<string, any>>
  };

  function matchProjectWhere(p: ProjectRecord, where: any): boolean {
    if (!where) return true;
    if (where.id !== undefined && p.id !== where.id) return false;
    if (where.tenantId !== undefined && p.tenantId !== where.tenantId) return false;
    if (where.organizationId !== undefined) {
      if (where.organizationId === null && p.organizationId !== null) return false;
      if (typeof where.organizationId === "string" && p.organizationId !== where.organizationId) return false;
      if (where.organizationId?.in && !where.organizationId.in.includes(p.organizationId)) return false;
    }
    if (where.archivedAt === null && p.archivedAt !== null) return false;
    if (where.name !== undefined && p.name !== where.name) return false;
    return true;
  }

  const prisma: any = {
    organizationMember: {
      async findFirst(args: any) {
        const w = args.where ?? {};
        const match = state.members.find(
          (m) =>
            m.organizationId === w.organizationId &&
            m.userId === w.userId &&
            m.status === (w.status ?? "active")
        );
        return match ? { role: match.role } : null;
      },
      async findMany(args: any) {
        const w = args.where ?? {};
        return state.members
          .filter((m) => m.userId === w.userId && m.status === (w.status ?? "active"))
          .map((m) => ({ organizationId: m.organizationId, role: m.role }));
      }
    },
    project: {
      async findFirst(args: any) {
        return state.projects.find((p) => matchProjectWhere(p, args.where)) ?? null;
      },
      async findMany(args: any) {
        let rows = state.projects.filter((p) => matchProjectWhere(p, args.where));
        rows = [...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id));
        if (args.cursor?.id) {
          const idx = rows.findIndex((r) => r.id === args.cursor.id);
          if (idx >= 0) rows = rows.slice(idx + 1);
        }
        if (typeof args.take === "number") rows = rows.slice(0, args.take);
        return rows;
      },
      async create(args: any) {
        const d = args.data;
        const orgId = d.organizationId ?? null;
        if (orgId && state.projects.some((p) => p.organizationId === orgId && p.name === d.name)) {
          throw new Prisma.PrismaClientKnownRequestError("Unique violation", { code: "P2002", clientVersion: "test" });
        }
        const created: ProjectRecord = {
          id: randomUUID(),
          tenantId: d.tenantId,
          organizationId: orgId,
          name: d.name,
          repositoryUrl: d.repositoryUrl ?? null,
          expectedModel: d.expectedModel === Prisma.JsonNull ? null : (d.expectedModel ?? null),
          targetConfig: d.targetConfig === Prisma.JsonNull ? null : (d.targetConfig ?? null),
          archivedAt: null,
          createdAt: new Date(),
          updatedAt: new Date()
        };
        state.projects.push(created);
        return created;
      },
      async updateMany(args: any) {
        const matches = state.projects.filter((p) => matchProjectWhere(p, args.where));
        for (const m of matches) {
          Object.assign(m, args.data, { updatedAt: new Date() });
        }
        return { count: matches.length };
      }
    },
    projectOrganizationAdoption: {
      async create(args: any) {
        const row = { id: randomUUID(), ...args.data };
        state.adoptions.push(row);
        return row;
      },
      async findFirst(args: any) {
        return state.adoptions.find(
          (a) =>
            a.tenantId === args.where.tenantId &&
            a.projectId === args.where.projectId &&
            a.organizationId === args.where.organizationId &&
            a.status === args.where.status
        ) ?? null;
      }
    },
    scan: {
      async findFirst(args: any) {
        const w = args.where ?? {};
        return state.scans.find((s) => {
          if (w.id !== undefined && s.id !== w.id) return false;
          if (w.tenantId !== undefined && s.tenantId !== w.tenantId) return false;
          if (w.projectId !== undefined && s.projectId !== w.projectId) return false;
          if (w.status?.in && !w.status.in.includes(s.status)) return false;
          return true;
        }) ?? null;
      },
      async findMany(args: any) {
        const w = args.where ?? {};
        let rows = state.scans.filter((s) => s.tenantId === w.tenantId && s.projectId === w.projectId);
        if (typeof args.take === "number") rows = rows.slice(0, args.take);
        return rows;
      },
      async create(args: any) {
        const d = args.data;
        const created: ScanRecord = {
          id: randomUUID(),
          tenantId: d.tenantId,
          organizationId: d.organizationId ?? null,
          projectId: d.projectId,
          recordOrigin: "execution",
          sourceScanId: null,
          status: "pending",
          triggeredById: d.triggeredById ?? null,
          startedAt: null,
          completedAt: null,
          error: null,
          leaseToken: null,
          modelOverride: d.modelOverride ?? null,
          attemptCount: 0,
          maxAttempts: 3,
          createdAt: new Date()
        };
        state.scans.push(created);
        return created;
      }
    },
    finding: {
      async findMany(args: any) {
        const w = args.where ?? {};
        return state.findings.filter((f) => f.tenantId === w.tenantId && f.scanId === w.scanId);
      }
    },
    remediation: {
      async findFirst(args: any) {
        const w = args.where ?? {};
        return state.remediations.find((r) => r.id === w.id && r.tenantId === w.tenantId) ?? null;
      },
      async findMany(args: any) {
        const w = args.where ?? {};
        return state.remediations.filter((r) => r.tenantId === w.tenantId && r.projectId === w.projectId);
      }
    },
    auditEvent: {
      async create(args: any) {
        const row = { id: randomUUID(), createdAt: new Date(), ...args.data };
        state.auditEvents.push(row);
        return row;
      },
      async findFirst(args: any) {
        return state.auditEvents.find((a) => a.id === args.where.id && a.tenantId === args.where.tenantId) ?? null;
      },
      async findMany(args: any) {
        const w = args.where ?? {};
        const orgFilter: string[] | undefined = w.organizationId?.in;
        return state.auditEvents
          .filter((a) => {
            if (w.tenantId !== undefined && a.tenantId !== w.tenantId) return false;
            if (orgFilter && (!a.organizationId || !orgFilter.includes(a.organizationId))) return false;
            return true;
          })
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      }
    },
    organizationAuditEvent: {
      async create(args: any) {
        const row = { id: randomUUID(), createdAt: new Date(), ...args.data };
        state.orgAuditEvents.push(row);
        return { id: row.id };
      }
    },
    $executeRaw: async (strings: TemplateStringsArray, ...interpolations: unknown[]) => {
      const q = Prisma.sql(strings, ...(interpolations as Prisma.Sql[]));
      const sql = q.sql.replace(/\s+/g, " ").trim();
      if (sql.startsWith("DELETE FROM scans")) {
        const [scanId, tenantId, projectId] = q.values as [string, string, string];
        const before = state.scans.length;
        state.scans = state.scans.filter((s) => !(s.id === scanId && s.tenantId === tenantId && s.projectId === projectId));
        return before - state.scans.length;
      }
      if (sql.startsWith("UPDATE projects SET expected_model =")) {
        const [expectedJson, id, tenantId] = q.values as [string, string, string];
        const row = state.projects.find((p) => p.id === id && p.tenantId === tenantId);
        if (!row) return 0;
        row.expectedModel = JSON.parse(expectedJson);
        row.updatedAt = new Date();
        return 1;
      }
      if (sql.startsWith("UPDATE projects SET target_config =")) {
        const [targetJson, id, tenantId] = q.values as [string, string, string];
        const row = state.projects.find((p) => p.id === id && p.tenantId === tenantId);
        if (!row) return 0;
        row.targetConfig = JSON.parse(targetJson);
        row.updatedAt = new Date();
        return 1;
      }
      return 0;
    },
    $queryRaw: async (strings: TemplateStringsArray, ...interpolations: unknown[]) => {
      const q = Prisma.sql(strings, ...(interpolations as Prisma.Sql[]));
      const sql = q.sql.replace(/\s+/g, " ").trim();
      const vals = q.values;
      if (sql.includes("cloudpilot_lock_active_member")) {
        const [orgId, userId] = vals as [string, string];
        const m = state.members.find((item) => item.organizationId === orgId && item.userId === userId && item.status === "active");
        return [{ role: m?.role ?? null }];
      }
      if (sql.startsWith("SELECT id, tenant_id, organization_id, name, repository_url")) {
        const [id, tenantId] = vals as [string, string];
        return state.projects
          .filter((p) => p.id === id && p.tenantId === tenantId)
          .map((p) => ({
            id: p.id,
            tenant_id: p.tenantId,
            organization_id: p.organizationId,
            name: p.name,
            repository_url: p.repositoryUrl,
            expected_model: p.expectedModel,
            target_config: p.targetConfig,
            archived_at: p.archivedAt,
            created_at: p.createdAt,
            updated_at: p.updatedAt
          }));
      }
      if (sql.startsWith("SELECT id FROM projects WHERE organization_id =")) {
        const [orgId, name, excludeId] = vals as [string, string, string];
        return state.projects.filter((p) => p.organizationId === orgId && p.name === name && p.id !== excludeId).map((p) => ({ id: p.id }));
      }
      if (sql.startsWith("SELECT id FROM scans") && sql.includes("pending")) {
        return [];
      }
      if (sql.startsWith("SELECT r.id FROM remediations r LEFT JOIN remediation_executions e")) {
        return [];
      }
      if (sql.startsWith("UPDATE projects SET name =")) {
        const [name, repoUrl, id, tenantId] = vals as [string, string | null, string, string];
        const row = state.projects.find((p) => p.id === id && p.tenantId === tenantId);
        if (!row) return [];
        row.name = name;
        row.repositoryUrl = repoUrl;
        row.updatedAt = new Date();
        return [{
          id: row.id, tenant_id: row.tenantId, organization_id: row.organizationId, name: row.name,
          repository_url: row.repositoryUrl, expected_model: row.expectedModel, target_config: row.targetConfig,
          archived_at: row.archivedAt, created_at: row.createdAt, updated_at: row.updatedAt
        }];
      }
      if (sql.startsWith("UPDATE projects SET archived_at = CURRENT_TIMESTAMP")) {
        const [id, tenantId] = vals as [string, string];
        const row = state.projects.find((p) => p.id === id && p.tenantId === tenantId && p.archivedAt === null);
        if (!row) return [];
        row.archivedAt = new Date();
        return [{
          id: row.id, tenant_id: row.tenantId, organization_id: row.organizationId, name: row.name,
          repository_url: row.repositoryUrl, expected_model: row.expectedModel, target_config: row.targetConfig,
          archived_at: row.archivedAt, created_at: row.createdAt, updated_at: row.updatedAt
        }];
      }
      if (sql.startsWith("UPDATE projects SET archived_at = NULL")) {
        const [id, tenantId] = vals as [string, string];
        const row = state.projects.find((p) => p.id === id && p.tenantId === tenantId && p.archivedAt !== null);
        if (!row) return [];
        row.archivedAt = null;
        return [{
          id: row.id, tenant_id: row.tenantId, organization_id: row.organizationId, name: row.name,
          repository_url: row.repositoryUrl, expected_model: row.expectedModel, target_config: row.targetConfig,
          archived_at: row.archivedAt, created_at: row.createdAt, updated_at: row.updatedAt
        }];
      }
      if (sql.includes("AS active_id") || sql.startsWith("UPDATE remediations SET approval_state = 'invalidated'")) {
        return [];
      }
      if (sql.includes("FROM remediations WHERE tenant_id = ? AND project_id = ? AND organization_id = ?::uuid")) {
        const [tenantId, projectId, orgId] = vals as [string, string, string];
        return state.remediations.filter((r) => r.tenantId === tenantId && r.projectId === projectId && r.organizationId === orgId);
      }
      if (sql.includes("FROM remediations WHERE id =")) {
        const [remId, tenantId, orgId] = vals as [string, string, string];
        return state.remediations.filter((r) => r.id === remId && r.tenantId === tenantId && r.organizationId === orgId);
      }
      if (sql.includes("AS protected_evidence")) {
        return [{ protected_evidence: true }];
      }
      return [];
    },
    $transaction: async (cb: (tx: any) => Promise<unknown>) => cb(prisma)
  };

  const identities = {
    async resolve(ext: { issuer: string; subject: string }) {
      assert.equal(ext.issuer, TEST_ISSUER);
      const userId = SUBJECT_TO_USER[ext.subject];
      if (!userId) throw new Error(`Unknown subject ${ext.subject}`);
      return { id: userId };
    }
  };

  const workspaceAuth = new PrismaWorkspaceAuthorizationService(prisma as PrismaClient, identities as never, {
    expectedIssuer: TEST_ISSUER,
    allowFirstUseProvisioning: false
  });
  const proposalRepo = new PrismaRemediationProposalRepository(prisma as PrismaClient);
  const scanRunner = {
    async initialize() {},
    async shutdown() {},
    async enqueue(input: Record<string, unknown>) { state.enqueuedScans.push(input); }
  } as unknown as BoundedScanRunner;

  const server = new CloudPilotApiServer({
    prisma: prisma as PrismaClient,
    jwtConfig: {
      expectedIssuer: TEST_ISSUER,
      expectedAudience: TEST_AUDIENCE,
      publicKeyOrSecret: TEST_PUBLIC_KEY,
      allowedAlgorithms: ["RS256"]
    },
    scanRunner,
    workspaceAuthorizer: workspaceAuth,
    routeExtensions: [
      new ResourceLifecycleApiRoutes(new PrismaResourceLifecycleService(prisma as PrismaClient, identities as never, TEST_ISSUER)),
      new ArchitectureApiRoutes(new PrismaArchitectureProjectStore(prisma as PrismaClient), undefined, undefined, undefined, workspaceAuth),
      new GitHubRepositoryApiRoutes(new PrismaGitHubRepositoryStore(prisma as PrismaClient), workspaceAuth),
      new RemediationApiRoutes(new RemediationApiRepository(prisma as PrismaClient), { triggerPoll() {} }, workspaceAuth),
      new RemediationProposalApiRoutes(identities as never, proposalRepo, { expectedIssuer: TEST_ISSUER })
    ]
  });

  return { state, server, ids: { PROJECT_B_ID, PROJECT_LEGACY_ID, SCAN_B_ID, FINDING_B_ID, REM_B_ID } };
}

test("Workspace isolation enforces strict cross-user/cross-org boundaries despite shared external tenantId", async () => {
  const { state, server, ids } = createWorkspaceHarness();
  const port = await server.start(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;

  const tokenA1 = mintTestJwt({ sub: "sub-a1", tenantId: SHARED_TENANT, roles: ["admin"] });
  const tokenA2 = mintTestJwt({ sub: "sub-a2", tenantId: SHARED_TENANT, roles: ["operator"] });
  const tokenA3 = mintTestJwt({ sub: "sub-a3", tenantId: SHARED_TENANT, roles: ["viewer"] });
  const tokenB1 = mintTestJwt({ sub: "sub-b1", tenantId: SHARED_TENANT, roles: ["admin"] });

  const req = (token: string, method: string, path: string, body?: unknown) =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        connection: "close",
        ...(body !== undefined ? { "content-type": "application/json" } : {})
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });

  try {
    // 1. Project creation requires organizationId and never creates silent demo defaults.
    const missingOrg = await req(tokenA1, "POST", "/api/v1/projects", { name: "No Org" });
    assert.equal(missingOrg.status, 400);

    // Viewer inside Org A cannot create projects even if token carries role.
    const viewerCreate = await req(tokenA3, "POST", `/api/v1/organizations/${ORG_A}/projects`, { name: "Viewer Denied" });
    assert.equal(viewerCreate.status, 403);

    // User A1 cannot create project inside Org B even in the same external tenantId.
    const forgedOrgCreate = await req(tokenA1, "POST", "/api/v1/projects", { organizationId: ORG_B, name: "Cross Org Forged" });
    assert.equal(forgedOrgCreate.status, 404);

    // Direct organization-scoped project creation (unconfigured) succeeds and persists approved provenance.
    const createdARes = await req(tokenA1, "POST", "/api/v1/projects", {
      organizationId: ORG_A,
      name: "Shared Service Name",
      repositoryUrl: "https://github.com/alpha/shared-service"
    });
    assert.equal(createdARes.status, 201);
    const projectA = (await createdARes.json() as { project: ProjectRecord }).project;
    assert.equal(projectA.organizationId, ORG_A);
    assert.equal(projectA.expectedModel, null);
    assert.equal(projectA.targetConfig, null);
    assert.ok(
      state.adoptions.some((a) => a.projectId === projectA.id && a.organizationId === ORG_A && a.status === "approved" && a.provenance?.source === "direct-organization-project-creation"),
      "Expected auto-approved direct creation adoption provenance"
    );

    // Duplicate project name in same org is rejected with 409.
    const dupSameOrg = await req(tokenA1, "POST", `/api/v1/organizations/${ORG_A}/projects`, { name: "Shared Service Name" });
    assert.equal(dupSameOrg.status, 409);

    // Exact same project name in Org B by User B1 (sharing external tenantId!) succeeds with 201!
    const createdBRes = await req(tokenB1, "POST", `/api/v1/organizations/${ORG_B}/projects`, { name: "Shared Service Name" });
    assert.equal(createdBRes.status, 201);
    const projectBSharedName = (await createdBRes.json() as { project: ProjectRecord }).project;
    assert.equal(projectBSharedName.organizationId, ORG_B);

    // 2. Unconfigured project scan is blocked with clear 400 error until observability requirements exist.
    const unconfiguredScan = await req(tokenA1, "POST", `/api/v1/projects/${projectA.id}/scans`, {});
    assert.equal(unconfiguredScan.status, 400);
    assert.match((await unconfiguredScan.json() as { error: string }).error, /no configured expected observability requirements/i);

    // Configuring expectedModel enables scan execution by Org A operator (and records org-scoped audit/scan).
    const saveModel = await req(tokenA1, "PUT", `/api/v1/projects/${projectA.id}/expected-model`, {
      expectedModel: {
        schemaVersion: "cloudpilot.expected-observability.v1",
        serviceId: "alpha-service",
        requirements: [{ id: "req-a", signal: "metric", metricName: "alpha_requests_total", dimensions: [] }]
      }
    });
    assert.equal(saveModel.status, 200);

    const viewerScan = await req(tokenA3, "POST", `/api/v1/projects/${projectA.id}/scans`, {});
    assert.equal(viewerScan.status, 403);

    const opScan = await req(tokenA2, "POST", `/api/v1/projects/${projectA.id}/scans`, {});
    assert.equal(opScan.status, 202);
    assert.equal(state.scans.at(-1)?.organizationId, ORG_A);

    // 3. Cross-user isolation: User A1 (same tenantId!) cannot list, read, mutate, or query Org B or Legacy resources.
    const listA = await req(tokenA1, "GET", "/api/v1/projects");
    assert.equal(listA.status, 200);
    const listABody = await listA.json() as { items: ProjectRecord[] };
    assert.deepEqual(listABody.items.map((p) => p.id), [projectA.id]);

    const forgedList = await req(tokenA1, "GET", `/api/v1/projects?organizationId=${ORG_B}`);
    assert.equal(forgedList.status, 404);

    for (const [method, path, body] of [
      ["GET", `/api/v1/projects/${ids.PROJECT_B_ID}`],
      ["PATCH", `/api/v1/projects/${ids.PROJECT_B_ID}`, { name: "Hijacked" }],
      ["POST", `/api/v1/projects/${ids.PROJECT_B_ID}/archive`, {}],
      ["DELETE", `/api/v1/projects/${ids.PROJECT_B_ID}`],
      ["POST", `/api/v1/projects/${ids.PROJECT_B_ID}/scans`, {}],
      ["GET", `/api/v1/projects/${ids.PROJECT_B_ID}/scans`],
      ["GET", `/api/v1/projects/${ids.PROJECT_B_ID}/scans/${ids.SCAN_B_ID}`],
      ["GET", `/api/v1/projects/${ids.PROJECT_B_ID}/scans/${ids.SCAN_B_ID}/findings`],
      ["PUT", `/api/v1/projects/${ids.PROJECT_B_ID}/expected-model`, { expectedModel: { schemaVersion: "cloudpilot.expected-observability.v1", serviceId: "x", requirements: [{ id: "r", signal: "trace", serviceName: "x" }] } }],
      ["PUT", `/api/v1/projects/${ids.PROJECT_B_ID}/target-config`, { targetConfig: { prometheusBaseUrl: "http://127.0.0.1:9090" } }],
      ["PUT", `/api/v1/projects/${ids.PROJECT_B_ID}/github-repository`, { repositoryUrl: "https://github.com/evil/repo" }],
      ["GET", `/api/v1/projects/${ids.PROJECT_B_ID}/remediations`],
      ["GET", `/api/v1/remediations/${ids.REM_B_ID}`],
      ["GET", `/api/v1/projects/${ids.PROJECT_B_ID}/remediation-proposals`],
      ["GET", `/api/v1/remediation-proposals/${ids.REM_B_ID}`],
      // Unadopted legacy project (organizationId = null) must also return 404 to everyone.
      ["GET", `/api/v1/projects/${ids.PROJECT_LEGACY_ID}`],
      ["PATCH", `/api/v1/projects/${ids.PROJECT_LEGACY_ID}`, { name: "Takeover" }],
      ["POST", `/api/v1/projects/${ids.PROJECT_LEGACY_ID}/scans`, {}]
    ] as Array<[string, string, unknown?]>) {
      const res = await req(tokenA1, method, path, body);
      assert.equal(res.status, 404, `Expected 404 for ${method} ${path}, got ${res.status}`);
    }

    // Cross-project nested scanId mismatch is rejected even when User A1 owns Project A.
    const nestedMismatch = await req(tokenA1, "GET", `/api/v1/projects/${projectA.id}/scans/${ids.SCAN_B_ID}/findings`);
    assert.equal(nestedMismatch.status, 404);

    // 4. Audit feed is strictly scoped to User A1's organizations (never Org B or legacy unadopted events).
    const auditsA = await req(tokenA1, "GET", "/api/v1/audit-events");
    assert.equal(auditsA.status, 200);
    const auditsABody = await auditsA.json() as { items: Array<{ id: string; organizationId: string | null }> };
    assert.ok(auditsABody.items.length >= 2);
    assert.ok(auditsABody.items.every((item) => item.organizationId === ORG_A));

    // User B1 still retains full access to Org B's resources.
    const projectBRead = await req(tokenB1, "GET", `/api/v1/projects/${ids.PROJECT_B_ID}`);
    assert.equal(projectBRead.status, 200);
  } finally {
    await server.stop();
  }
});
