import assert from "node:assert/strict";
import test from "node:test";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { AuthenticatedRouteContext } from "../../../phase-06/src/api/server.js";
import type { AuthenticatedIdentity } from "../../../phase-06/src/auth/jwt-verifier.js";
import { PrismaResourceLifecycleService, ResourceLifecycleApiRoutes } from "../../src/api/resource-lifecycle-api.js";
import { PrismaRemediationProposalRepository } from "../../src/api/remediation-proposal-repo.js";
import { RemediationProposalApiRoutes } from "../../src/api/remediation-proposal-api.js";
import { ProjectGitHubBindingService } from "../../src/organizations/project-github-binding-service.js";
import { ProjectGitHubBindingApi } from "../../src/api/project-github-binding-api.js";
import { renderExecutionArtifact } from "../../src/remediation/execution-artifact.js";

const TENANT = "tenant-lifecycle";
const ORG_ID = "33333333-3333-4333-8333-333333333333";
const ADMIN_USER_ID = "44444444-4444-4444-8444-444444444444";
const REQUESTER_USER_ID = "77777777-7777-4777-8777-777777777777";
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const BINDING_ID = "55555555-5555-4555-8555-555555555555";
const INSTALLATION_ID = "66666666-6666-4666-8666-666666666666";
const FINDING_ID = "22222222-2222-4222-8222-222222222222";
const REPO_ID = 987654321012345n;
const ISSUER = "https://issuer.cloudpilot.test";

function makeRouteContext(input: {
  method: string;
  path: string;
  body?: unknown;
  roles?: Array<"admin" | "operator" | "viewer">;
  tenantId?: string;
  userId?: string;
}): { context: AuthenticatedRouteContext; response: () => { statusCode: number; payload: any } } {
  let statusCode = 0;
  let payload: any = null;
  const identity: AuthenticatedIdentity = {
    userId: input.userId ?? "entra-admin",
    tenantId: input.tenantId ?? TENANT,
    roles: input.roles ?? ["admin"]
  };
  const url = new URL(`http://127.0.0.1:3000${input.path}`);
  const context: AuthenticatedRouteContext = {
    req: {} as never,
    res: {} as never,
    method: input.method,
    pathname: url.pathname,
    url,
    identity,
    parseJsonBody: async () => (input.body === undefined ? {} : input.body),
    sendJson: (code, data) => {
      statusCode = code;
      payload = data;
    }
  };
  return { context, response: () => ({ statusCode, payload }) };
}

interface MockLifecycleState {
  projects: Array<{
    id: string;
    tenant_id: string;
    organization_id: string | null;
    name: string;
    repository_url: string | null;
    expected_model: any;
    target_config: any;
    archived_at: Date | null;
    created_at: Date;
    updated_at: Date;
  }>;
  memberRolesByUser: Record<string, string | null>;
  scans: Array<{
    id: string;
    tenant_id: string;
    project_id: string;
    status: string;
    lease_token: string | null;
    record_origin: string | null;
    source_scan_id: string | null;
  }>;
  findings: Array<{ id: string; tenant_id: string; project_id: string; scan_id: string }>;
  remediations: Array<{
    id: string;
    tenant_id: string;
    organization_id: string | null;
    project_id: string;
    scan_id: string;
    finding_id: string;
    status: string;
    approval_state: string | null;
    lease_token: string | null;
    plan_hash: string | null;
    invalidated_by_identity_user_id?: string | null;
    invalidated_at?: Date | null;
  }>;
  executions: Array<{
    id: string;
    remediation_id: string;
    tenant_id: string;
    project_id: string;
    status: string;
    lease_token_hash: string | null;
    recovery_lease_hash: string | null;
    reconciliation_lease_hash: string | null;
    retry_eligible_at: Date | null;
  }>;
  hasAdoption: boolean;
  hasBinding: boolean;
  auditEvents: any[];
  orgAuditEvents: any[];
}

function createLifecyclePrisma(initial?: Partial<MockLifecycleState>) {
  const now = new Date("2026-11-28T12:00:00Z");
  const state: MockLifecycleState = {
    projects: [{
      id: PROJECT_ID,
      tenant_id: TENANT,
      organization_id: ORG_ID,
      name: "Disposable Project",
      repository_url: "https://github.com/octo/disposable",
      expected_model: null,
      target_config: null,
      archived_at: null,
      created_at: now,
      updated_at: now
    }],
    memberRolesByUser: { [ADMIN_USER_ID]: "owner" },
    scans: [],
    findings: [],
    remediations: [],
    executions: [],
    hasAdoption: false,
    hasBinding: false,
    auditEvents: [],
    orgAuditEvents: [],
    ...initial
  };

  const client: any = {
    project: {
      async findFirst(args: any) {
        const p = state.projects.find((item) => item.id === args.where.id && item.tenant_id === args.where.tenantId);
        return p ? { id: p.id, organizationId: p.organization_id } : null;
      }
    },
    auditEvent: {
      async create(args: any) {
        state.auditEvents.push(args.data);
        return args.data;
      }
    },
    organizationAuditEvent: {
      async create(args: any) {
        state.orgAuditEvents.push(args.data);
        return { id: `org-audit-${state.orgAuditEvents.length}` };
      }
    },
    $executeRaw: async (strings: TemplateStringsArray, ...interpolations: unknown[]) => {
      const q = Prisma.sql(strings, ...(interpolations as Prisma.Sql[]));
      const sql = q.sql.replace(/\s+/g, " ").trim();
      if (sql.startsWith("DELETE FROM projects")) {
        const [id, tenantId] = q.values as [string, string];
        const before = state.projects.length;
        state.projects = state.projects.filter((p) => !(p.id === id && p.tenant_id === tenantId));
        return before - state.projects.length;
      }
      if (sql.startsWith("DELETE FROM scans")) {
        const [scanId, tenantId, projectId] = q.values as [string, string, string];
        const before = state.scans.length;
        state.scans = state.scans.filter((s) => !(s.id === scanId && s.tenant_id === tenantId && s.project_id === projectId));
        state.findings = state.findings.filter((f) => !(f.scan_id === scanId && f.tenant_id === tenantId && f.project_id === projectId));
        return before - state.scans.length;
      }
      throw new Error(`Unhandled $executeRaw: ${sql}`);
    },
    $queryRaw: async (strings: TemplateStringsArray, ...interpolations: unknown[]) => {
      const q = Prisma.sql(strings, ...(interpolations as Prisma.Sql[]));
      const sql = q.sql.replace(/\s+/g, " ").trim();
      const vals = q.values;

      if (sql.includes("cloudpilot_lock_active_member")) {
        const [, userId] = vals as [string, string];
        return [{ role: state.memberRolesByUser[userId] ?? null }];
      }
      if (sql.startsWith("SELECT id, tenant_id, organization_id, name, repository_url")) {
        const [id, tenantId] = vals as [string, string];
        return state.projects.filter((p) => p.id === id && p.tenant_id === tenantId);
      }
      if (sql.startsWith("SELECT id FROM projects WHERE organization_id =")) {
        const [orgId, name, excludeId] = vals as [string, string, string];
        return state.projects.filter((p) => p.organization_id === orgId && p.name === name && p.id !== excludeId).map((p) => ({ id: p.id }));
      }
      if (sql.startsWith("SELECT id FROM projects WHERE tenant_id =")) {
        const [tenantId, name, excludeId] = vals as [string, string, string];
        return state.projects.filter((p) => p.tenant_id === tenantId && p.name === name && p.id !== excludeId).map((p) => ({ id: p.id }));
      }
      if (sql.startsWith("SELECT id FROM scans WHERE tenant_id =") && sql.includes("pending")) {
        const [tenantId, projectId] = vals as [string, string];
        return state.scans.filter((s) => s.tenant_id === tenantId && s.project_id === projectId && (s.status === "pending" || s.status === "running" || s.lease_token !== null));
      }
      if (sql.startsWith("SELECT r.id FROM remediations r LEFT JOIN remediation_executions e")) {
        const [tenantId, projectId] = vals as [string, string];
        return state.remediations.filter((r) => {
          if (r.tenant_id !== tenantId || r.project_id !== projectId) return false;
          const e = state.executions.find((ex) => ex.remediation_id === r.id && ex.tenant_id === r.tenant_id);
          return (
            r.status === "running" ||
            r.lease_token !== null ||
            (r.approval_state === "approved" && r.status === "pending") ||
            Boolean(e && (["queued", "execution_started", "commit_verified", "branch_verified", "draft_pr_verified", "manual_review_required", "reconciliation_in_progress"].includes(e.status) || e.lease_token_hash || e.recovery_lease_hash || e.reconciliation_lease_hash || e.retry_eligible_at))
          );
        });
      }
      if (sql.startsWith("UPDATE projects SET name =")) {
        const [name, repoUrl, id, tenantId] = vals as [string, string | null, string, string];
        const target = state.projects.find((p) => p.id === id && p.tenant_id === tenantId);
        if (!target) return [];
        target.name = name;
        target.repository_url = repoUrl;
        target.updated_at = new Date();
        return [target];
      }
      if (sql.startsWith("UPDATE remediations SET approval_state = 'invalidated', status = 'cancelled'")) {
        const [actorId, tenantId, projectId, orgId] = vals as [string, string, string, string];
        const matched = state.remediations.filter(
          (r) => r.tenant_id === tenantId && r.project_id === projectId && r.organization_id === orgId && r.approval_state === "pending" && r.status === "pending_approval" && r.lease_token === null
        );
        for (const r of matched) {
          r.approval_state = "invalidated";
          r.status = "cancelled";
          r.invalidated_by_identity_user_id = actorId;
          r.invalidated_at = new Date();
        }
        return matched.map((r) => ({ id: r.id, plan_hash: r.plan_hash }));
      }
      if (sql.startsWith("UPDATE projects SET archived_at = CURRENT_TIMESTAMP")) {
        const [id, tenantId] = vals as [string, string];
        const target = state.projects.find((p) => p.id === id && p.tenant_id === tenantId && p.archived_at === null);
        if (!target) return [];
        target.archived_at = new Date();
        target.updated_at = new Date();
        return [target];
      }
      if (sql.startsWith("UPDATE projects SET archived_at = NULL")) {
        const [id, tenantId] = vals as [string, string];
        const target = state.projects.find((p) => p.id === id && p.tenant_id === tenantId && p.archived_at !== null);
        if (!target) return [];
        target.archived_at = null;
        target.updated_at = new Date();
        return [target];
      }
      if (sql.includes("AS protected_evidence")) {
        const [orgNotNull, tenantId, projectId] = vals as [boolean, string, string];
        const protectedEvidence = Boolean(
          orgNotNull ||
          state.hasAdoption ||
          state.hasBinding ||
          state.executions.some((e) => e.tenant_id === tenantId && e.project_id === projectId) ||
          state.remediations.some((r) => r.tenant_id === tenantId && r.project_id === projectId)
        );
        return [{ protected_evidence: protectedEvidence }];
      }
      if (sql.startsWith("SELECT id, status, lease_token, record_origin")) {
        const [scanId, tenantId, projectId] = vals as [string, string, string];
        return state.scans.filter((s) => s.id === scanId && s.tenant_id === tenantId && s.project_id === projectId);
      }
      if (sql.startsWith("SELECT id FROM remediations WHERE tenant_id =")) {
        const [tenantId, projectId, scanId] = vals as [string, string, string];
        const findingIds = new Set(state.findings.filter((f) => f.tenant_id === tenantId && f.project_id === projectId && f.scan_id === scanId).map((f) => f.id));
        return state.remediations.filter((r) => r.tenant_id === tenantId && r.project_id === projectId && (r.scan_id === scanId || findingIds.has(r.finding_id)));
      }
      if (sql.startsWith("SELECT id FROM scans WHERE tenant_id =") && sql.includes("source_scan_id")) {
        const [tenantId, projectId, scanId] = vals as [string, string, string];
        return state.scans.filter((s) => s.tenant_id === tenantId && s.project_id === projectId && s.source_scan_id === scanId);
      }
      throw new Error(`Unhandled $queryRaw: ${sql}`);
    },
    $transaction: async (cb: (tx: any) => Promise<unknown>) => cb(client)
  };

  const identities = {
    async resolve(identity: { issuer: string; subject: string }) {
      assert.equal(identity.issuer, ISSUER);
      return { id: identity.subject === "entra-requester" ? REQUESTER_USER_ID : ADMIN_USER_ID };
    }
  };
  const routes = new ResourceLifecycleApiRoutes(new PrismaResourceLifecycleService(client as PrismaClient, identities as never, ISSUER));
  return { state, routes };
}

test("project edit updates name and repositoryUrl, audits changes, and blocks archived or active-execution conflicts", async () => {
  const { state, routes } = createLifecyclePrisma();

  const ok = makeRouteContext({
    method: "PATCH",
    path: `/api/v1/projects/${PROJECT_ID}`,
    body: { name: "  Updated Demo Project  ", repositoryUrl: "" }
  });
  assert.equal(await routes.handle(ok.context), true);
  assert.equal(ok.response().statusCode, 200);
  assert.equal(ok.response().payload.project.name, "Updated Demo Project");
  assert.equal(ok.response().payload.project.repositoryUrl, null);
  assert.equal(state.auditEvents.at(-1)?.action, "PROJECT_UPDATED");

  // Viewer cannot edit
  const forbidden = makeRouteContext({
    method: "PATCH",
    path: `/api/v1/projects/${PROJECT_ID}`,
    roles: ["viewer"],
    body: { name: "Blocked" }
  });
  await routes.handle(forbidden.context);
  assert.equal(forbidden.response().statusCode, 403);

  // Active execution blocks repositoryUrl change
  state.remediations.push({
    id: "rem-1", tenant_id: TENANT, organization_id: ORG_ID, project_id: PROJECT_ID,
    scan_id: "scan-1", finding_id: FINDING_ID, status: "running", approval_state: "approved",
    lease_token: "11111111-1111-4111-8111-111111111111", plan_hash: "a".repeat(64)
  });
  const activeBlock = makeRouteContext({
    method: "PATCH",
    path: `/api/v1/projects/${PROJECT_ID}`,
    body: { repositoryUrl: "https://github.com/octo/other" }
  });
  await routes.handle(activeBlock.context);
  assert.equal(activeBlock.response().statusCode, 409);
  assert.match(activeBlock.response().payload.error, /remediation is queued, executing/);
});

test("project archive blocks active scans/remediations, cancels pending proposals on archive, and restores cleanly", async () => {
  const { state, routes } = createLifecyclePrisma({
    projects: [{
      id: PROJECT_ID, tenant_id: TENANT, organization_id: ORG_ID, name: "Adopted Project",
      repository_url: "https://github.com/octo/adopted", expected_model: null, target_config: null,
      archived_at: null, created_at: new Date(), updated_at: new Date()
    }],
    scans: [{ id: "scan-running", tenant_id: TENANT, project_id: PROJECT_ID, status: "running", lease_token: null, record_origin: "execution", source_scan_id: null }],
    remediations: [{
      id: "prop-pending", tenant_id: TENANT, organization_id: ORG_ID, project_id: PROJECT_ID,
      scan_id: "scan-done", finding_id: FINDING_ID, status: "pending_approval", approval_state: "pending",
      lease_token: null, plan_hash: "b".repeat(64)
    }]
  });

  const blockedByScan = makeRouteContext({ method: "POST", path: `/api/v1/projects/${PROJECT_ID}/archive`, body: {} });
  await routes.handle(blockedByScan.context);
  assert.equal(blockedByScan.response().statusCode, 409);
  assert.match(blockedByScan.response().payload.error, /scan is pending or running/);

  state.scans[0]!.status = "completed";
  const archived = makeRouteContext({ method: "POST", path: `/api/v1/projects/${PROJECT_ID}/archive`, body: {} });
  await routes.handle(archived.context);
  assert.equal(archived.response().statusCode, 200);
  assert.ok(archived.response().payload.project.archivedAt);
  assert.equal(state.remediations[0]!.approval_state, "invalidated");
  assert.equal(state.remediations[0]!.status, "cancelled");
  assert.ok(state.orgAuditEvents.some((e) => e.action === "PROJECT_ARCHIVED"));

  // Editing while archived is rejected
  const editArchived = makeRouteContext({ method: "PATCH", path: `/api/v1/projects/${PROJECT_ID}`, body: { name: "Nope" } });
  await routes.handle(editArchived.context);
  assert.equal(editArchived.response().statusCode, 409);

  // Restore succeeds
  const restored = makeRouteContext({ method: "POST", path: `/api/v1/projects/${PROJECT_ID}/restore`, body: {} });
  await routes.handle(restored.context);
  assert.equal(restored.response().statusCode, 200);
  assert.equal(restored.response().payload.project.archivedAt, null);
});

test("workspace isolation blocks unadopted projects, scopes project name uniqueness per org, and blocks governed delete with archive_required", async () => {
  const OTHER_ORG_ID = "88888888-8888-4888-8888-888888888888";
  const OTHER_ORG_PROJECT_ID = "99999999-9999-4999-8999-999999999999";
  const OTHER_SAME_ORG_PROJECT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

  const governed = createLifecyclePrisma({ hasBinding: true });
  const blocked = makeRouteContext({ method: "DELETE", path: `/api/v1/projects/${PROJECT_ID}` });
  await governed.routes.handle(blocked.context);
  assert.equal(blocked.response().statusCode, 409);
  assert.equal(blocked.response().payload.code, "archive_required");
  assert.equal(governed.state.projects.length, 1);

  // Organization-owned projects without explicit bindings still enforce archive_required (org governance evidence).
  const orgGoverned = createLifecyclePrisma();
  const orgBlocked = makeRouteContext({ method: "DELETE", path: `/api/v1/projects/${PROJECT_ID}` });
  await orgGoverned.routes.handle(orgBlocked.context);
  assert.equal(orgBlocked.response().statusCode, 409);
  assert.equal(orgBlocked.response().payload.code, "archive_required");

  // Unadopted projects (organization_id = null) cannot bypass workspace authorization on any lifecycle route.
  const unadopted = createLifecyclePrisma({
    projects: [{
      id: PROJECT_ID, tenant_id: TENANT, organization_id: null, name: "Legacy Unadopted",
      repository_url: null, expected_model: null, target_config: null, archived_at: null,
      created_at: new Date(), updated_at: new Date()
    }]
  });
  for (const req of [
    makeRouteContext({ method: "PATCH", path: `/api/v1/projects/${PROJECT_ID}`, body: { name: "Hijack" } }),
    makeRouteContext({ method: "POST", path: `/api/v1/projects/${PROJECT_ID}/archive`, body: {} }),
    makeRouteContext({ method: "DELETE", path: `/api/v1/projects/${PROJECT_ID}` })
  ]) {
    await unadopted.routes.handle(req.context);
    assert.equal(req.response().statusCode, 404);
  }

  // Same-tenant project rename allows matching names in another org but rejects duplicates inside the same org.
  const scopedRename = createLifecyclePrisma({
    projects: [
      {
        id: PROJECT_ID, tenant_id: TENANT, organization_id: ORG_ID, name: "Service Alpha",
        repository_url: null, expected_model: null, target_config: null, archived_at: null,
        created_at: new Date(), updated_at: new Date()
      },
      {
        id: OTHER_SAME_ORG_PROJECT_ID, tenant_id: TENANT, organization_id: ORG_ID, name: "Shared Name",
        repository_url: null, expected_model: null, target_config: null, archived_at: null,
        created_at: new Date(), updated_at: new Date()
      },
      {
        id: OTHER_ORG_PROJECT_ID, tenant_id: TENANT, organization_id: OTHER_ORG_ID, name: "Cross Org Name",
        repository_url: null, expected_model: null, target_config: null, archived_at: null,
        created_at: new Date(), updated_at: new Date()
      }
    ]
  });
  const sameOrgDup = makeRouteContext({ method: "PATCH", path: `/api/v1/projects/${PROJECT_ID}`, body: { name: "Shared Name" } });
  await scopedRename.routes.handle(sameOrgDup.context);
  assert.equal(sameOrgDup.response().statusCode, 409);

  const crossOrgAllowed = makeRouteContext({ method: "PATCH", path: `/api/v1/projects/${PROJECT_ID}`, body: { name: "Cross Org Name" } });
  await scopedRename.routes.handle(crossOrgAllowed.context);
  assert.equal(crossOrgAllowed.response().statusCode, 200);
  assert.equal(crossOrgAllowed.response().payload.project.name, "Cross Org Name");
});

test("scan delete protects active, remediation-referenced, and adopted-provenance scans while deleting eligible historical scans", async () => {
  const { state, routes } = createLifecyclePrisma({
    scans: [
      { id: "scan-active", tenant_id: TENANT, project_id: PROJECT_ID, status: "running", lease_token: null, record_origin: "execution", source_scan_id: null },
      { id: "scan-referenced", tenant_id: TENANT, project_id: PROJECT_ID, status: "completed", lease_token: null, record_origin: "execution", source_scan_id: null },
      { id: "scan-source", tenant_id: TENANT, project_id: PROJECT_ID, status: "completed", lease_token: null, record_origin: "execution", source_scan_id: null },
      { id: "scan-adopted", tenant_id: TENANT, project_id: PROJECT_ID, status: "completed", lease_token: null, record_origin: "organization_adoption", source_scan_id: "scan-source" },
      { id: "scan-eligible", tenant_id: TENANT, project_id: PROJECT_ID, status: "completed", lease_token: null, record_origin: "execution", source_scan_id: null }
    ],
    findings: [{ id: FINDING_ID, tenant_id: TENANT, project_id: PROJECT_ID, scan_id: "scan-referenced" }],
    remediations: [{
      id: "rem-ref", tenant_id: TENANT, organization_id: ORG_ID, project_id: PROJECT_ID,
      scan_id: "other-scan", finding_id: FINDING_ID, status: "merged", approval_state: "approved",
      lease_token: null, plan_hash: "c".repeat(64)
    }]
  });

  for (const blockedScanId of ["scan-active", "scan-referenced", "scan-source", "scan-adopted"]) {
    const attempt = makeRouteContext({ method: "DELETE", path: `/api/v1/projects/${PROJECT_ID}/scans/${blockedScanId}` });
    await routes.handle(attempt.context);
    assert.equal(attempt.response().statusCode, 409, `expected ${blockedScanId} to be protected`);
  }

  const eligible = makeRouteContext({ method: "DELETE", path: `/api/v1/projects/${PROJECT_ID}/scans/scan-eligible` });
  await routes.handle(eligible.context);
  assert.equal(eligible.response().statusCode, 200);
  assert.equal(state.scans.some((s) => s.id === "scan-eligible"), false);
  assert.equal(state.auditEvents.at(-1)?.action, "SCAN_DELETED");
});

test("proposal cancel, archive/restore, and GitHub binding disconnect safeguard preserve artifact integrity and block active executions", async () => {
  const remediations: any[] = [];
  const orgAudit: any[] = [];
  let activeExecution: any = null;
  let bindingStatus = "active";
  let memberRole = "admin";

  const mockPrisma: any = {
    project: { async findFirst(args: any) { return args.where.id === PROJECT_ID && args.where.tenantId === TENANT ? { id: PROJECT_ID, organizationId: ORG_ID, archivedAt: null } : null; } },
    organizationMember: { async findFirst() { return { role: memberRole }; } },
    projectOrganizationAdoption: { async findFirst() { return { id: "adopt-1" }; } },
    projectGitHubRepository: {
      async findFirst() {
        return bindingStatus === "active"
          ? { id: BINDING_ID, tenantId: TENANT, organizationId: ORG_ID, projectId: PROJECT_ID, installationRecordId: INSTALLATION_ID, githubRepositoryId: REPO_ID, ownerLogin: "octo", repositoryName: "demo", status: "active", installation: { status: "active" } }
          : null;
      },
      async updateMany() { bindingStatus = "disconnected"; return { count: 1 }; }
    },
    finding: {
      async findFirst() {
        return {
          id: FINDING_ID, organizationId: ORG_ID, scanId: "scan-1", requirementId: "http-requests",
          ruleId: "request-rate", ruleVersion: "1", signal: "metric", outcome: "gap",
          expected: "minimumCount >= 1", observed: "0", reason: "Missing metric series."
        };
      }
    },
    remediationExecution: { async findFirst() { return activeExecution; } },
    auditEvent: { async create(args: any) { return args.data; } },
    organizationAuditEvent: { async create(args: any) { orgAudit.push(args.data); return { id: `oa-${orgAudit.length}` }; } },
    $queryRaw: async (strings: TemplateStringsArray, ...interpolations: unknown[]) => {
      const q = Prisma.sql(strings, ...(interpolations as Prisma.Sql[]));
      const sql = q.sql.replace(/\s+/g, " ").trim();
      const vals = q.values;
      if (sql.includes("pg_advisory_xact_lock")) return [{ "?column?": 1 }];
      if (sql.includes("WHERE idempotency_key =")) return remediations.filter((r) => r.idempotency_key === vals[0]);
      if (sql.startsWith("SELECT peer.id, peer.status")) return [];
      if (sql.includes("INSERT INTO remediations")) {
        const row = {
          id: vals[0], tenant_id: vals[1], organization_id: vals[2], project_id: vals[3], scan_id: vals[4], finding_id: vals[5],
          idempotency_key: vals[6], requested_by_identity_user_id: vals[7], repository_binding_id: vals[8], github_repository_id: vals[9],
          plan_hash: vals[10], plan_snapshot: JSON.parse(String(vals[11])),
          approval_state: "pending", status: "pending_approval",
          execution_artifact: null, execution_artifact_hash: null, approved_artifact_hash: null,
          approved_by_identity_user_id: null, approved_at: null, rejected_by_identity_user_id: null, rejected_at: null,
          invalidated_by_identity_user_id: null, invalidated_at: null, lease_token: null, archived_at: null, created_at: new Date()
        };
        remediations.push(row);
        return [row];
      }
      if (sql.startsWith("SELECT s.id AS scan_id")) return [];
      if (sql.includes("AS active_id FROM remediations r")) {
        return activeExecution ? [{ active_id: remediations[0]?.id ?? "rem-1" }] : [];
      }
      if (sql.startsWith("SELECT id, plan_hash FROM remediations WHERE repository_binding_id")) {
        return remediations.filter((r) => !r.lease_token && ((r.approval_state === "pending" && r.status === "pending_approval") || (r.approval_state === "approved" && r.status === "pending")) && !activeExecution);
      }
      if (sql.startsWith("UPDATE remediations SET approval_state = 'approved'")) {
        const target = remediations.find((r) => r.id === vals[2]);
        target.approval_state = "approved";
        target.status = "pending";
        target.approved_by_identity_user_id = vals[0];
        target.approved_at = new Date();
        target.approved_artifact_hash = vals[1];
        return [{ id: target.id }];
      }
      if (sql.startsWith("UPDATE remediations SET approval_state = 'invalidated', status = 'cancelled'")) {
        const target = remediations.find((r) => r.id === vals[1] && !r.lease_token);
        if (!target) return [];
        target.approval_state = "invalidated";
        target.status = "cancelled";
        target.invalidated_by_identity_user_id = vals[0];
        target.invalidated_at = new Date();
        return [{ id: target.id }];
      }
      if (sql.startsWith("UPDATE remediations SET archived_at = CURRENT_TIMESTAMP")) {
        const target = remediations.find((r) => r.id === vals[0] && !r.archived_at);
        if (!target) return [];
        target.archived_at = new Date();
        return [{ id: target.id, archived_at: target.archived_at }];
      }
      if (sql.startsWith("UPDATE remediations SET archived_at = NULL")) {
        const target = remediations.find((r) => r.id === vals[0] && Boolean(r.archived_at));
        if (!target) return [];
        target.archived_at = null;
        return [{ id: target.id }];
      }
      if (sql.includes("FROM remediations WHERE tenant_id = ? AND project_id = ? AND organization_id = ?::uuid AND approval_state IS NOT NULL")) {
        let rows = [...remediations];
        if (sql.includes("AND archived_at IS NULL")) rows = rows.filter((r) => !r.archived_at);
        return rows;
      }
      return remediations.filter((r) => r.id === vals[0] && r.tenant_id === vals[1]);
    },
    $transaction: async (cb: (tx: any) => Promise<unknown>) => cb(mockPrisma)
  };

  const repo = new PrismaRemediationProposalRepository(mockPrisma as PrismaClient);
  const { proposal } = await repo.create({
    tenantId: TENANT, projectId: PROJECT_ID, findingId: FINDING_ID,
    requesterIdentityUserId: REQUESTER_USER_ID, actorSubject: "entra-requester"
  });
  const proposalId = String(proposal.id);

  // Attach verified immutable artifact and approve
  const sealed = renderExecutionArtifact({
    scope: {
      proposalId, tenantId: TENANT, organizationId: ORG_ID, projectId: PROJECT_ID,
      repositoryBindingId: BINDING_ID, githubRepositoryId: REPO_ID.toString(),
      installationRecordId: INSTALLATION_ID, planHash: String(proposal.planHash)
    },
    finding: {
      requirementId: "http-requests",
      ruleId: "request-rate",
      ruleVersion: "1",
      signal: "metric",
      outcome: "gap",
      expected: "minimumCount >= 1",
      observed: "0",
      reason: "Missing metric series."
    },
    snapshot: {
      immutableRepositoryId: REPO_ID.toString(),
      baseRef: "main",
      baseCommitSha: "a".repeat(40),
      filePath: "config/observability/metrics.yaml",
      file: { content: null, contentBase64: null, blobSha: null, mode: null, fileType: null, isRegularFile: true }
    }
  });
  remediations[0].execution_artifact = sealed.artifact;
  remediations[0].execution_artifact_hash = sealed.artifactHash;

  const decided = await repo.decide({ tenantId: TENANT, remediationId: proposalId, identityUserId: ADMIN_USER_ID, decision: "approve" });
  assert.equal(decided.kind, "decided");

  // Active execution blocks both proposal cancellation and GitHub repository disconnect
  activeExecution = { id: "exec-1", status: "execution_started", stage: "commit", attemptNumber: 1, updatedAt: new Date(), leaseTokenHash: "f".repeat(64), recoveryLeaseHash: null, reconciliationLeaseHash: null, retryEligibleAt: null };
  const proposalApi = new RemediationProposalApiRoutes(
    { async resolve() { return { id: ADMIN_USER_ID }; } } as never,
    repo,
    { expectedIssuer: ISSUER }
  );
  const blockedCancel = makeRouteContext({ method: "POST", path: `/api/v1/remediation-proposals/${proposalId}/cancel` });
  await proposalApi.handle(blockedCancel.context);
  assert.equal(blockedCancel.response().statusCode, 409);

  const bindingApi = new ProjectGitHubBindingApi(
    { async resolve() { return { id: ADMIN_USER_ID }; } } as never,
    new ProjectGitHubBindingService(mockPrisma as PrismaClient, {} as never),
    { expectedIssuer: ISSUER, allowFirstUseProvisioning: false }
  );
  const blockedDisconnect = makeRouteContext({ method: "DELETE", path: `/api/v1/organizations/${ORG_ID}/projects/${PROJECT_ID}/github-repository` });
  await bindingApi.handle(blockedDisconnect.context);
  assert.equal(blockedDisconnect.response().statusCode, 409);
  assert.match(blockedDisconnect.response().payload.error, /remediation execution is active/);

  // Once unclaimed (no execution), approved proposal can be safely cancelled by admin while preserving immutable artifact + approvedArtifactHash!
  activeExecution = null;
  memberRole = "operator";
  const nonAdminCancel = makeRouteContext({ method: "POST", path: `/api/v1/remediation-proposals/${proposalId}/cancel` });
  await proposalApi.handle(nonAdminCancel.context);
  assert.equal(nonAdminCancel.response().statusCode, 403);

  memberRole = "admin";
  const cancelled = makeRouteContext({ method: "POST", path: `/api/v1/remediation-proposals/${proposalId}/cancel` });
  await proposalApi.handle(cancelled.context);
  assert.equal(cancelled.response().statusCode, 200);
  assert.equal(cancelled.response().payload.status, "cancelled");
  assert.equal(cancelled.response().payload.approvalState, "invalidated");

  // Reading the cancelled approved proposal passes assertArtifactIntegrity and reports exact cancellation reason + archive permission
  const readAfterCancel = await repo.read({ tenantId: TENANT, remediationId: proposalId, identityUserId: ADMIN_USER_ID });
  assert.equal(readAfterCancel.invalidationReason, "This proposal was cancelled before execution.");
  assert.equal((readAfterCancel.permissions as any).archive, true);
  assert.equal((readAfterCancel.permissions as any).cancel, false);

  // Archive hides proposal from default list and exposes it with includeArchived=true; restore brings it back
  const archRes = makeRouteContext({ method: "POST", path: `/api/v1/remediation-proposals/${proposalId}/archive` });
  await proposalApi.handle(archRes.context);
  assert.equal(archRes.response().statusCode, 200);

  const defaultList = makeRouteContext({ method: "GET", path: `/api/v1/projects/${PROJECT_ID}/remediation-proposals` });
  await proposalApi.handle(defaultList.context);
  assert.equal(defaultList.response().payload.items.length, 0);

  const archivedList = makeRouteContext({ method: "GET", path: `/api/v1/projects/${PROJECT_ID}/remediation-proposals?includeArchived=true` });
  await proposalApi.handle(archivedList.context);
  assert.equal(archivedList.response().payload.items.length, 1);

  const restoreRes = makeRouteContext({ method: "POST", path: `/api/v1/remediation-proposals/${proposalId}/restore` });
  await proposalApi.handle(restoreRes.context);
  assert.equal(restoreRes.response().statusCode, 200);
  assert.equal(restoreRes.response().payload.archivedAt, null);
});
