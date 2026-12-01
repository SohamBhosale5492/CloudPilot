import { Prisma, PrismaClient } from "@prisma/client";
import { validateAndSanitizeUrl } from "../../../phase-01/demo-service/src/inspectors.js";
import type { AuthenticatedRouteContext, AuthenticatedRouteExtension } from "../../../phase-06/src/api/server.js";
import { hasRoutePermission, type Permission } from "../../../phase-06/src/rbac/guard.js";
import { resolveAuthenticatedExternalIdentity } from "../identity/external-identity.js";
import { IdentityResolutionError, type IdentityResolver } from "../identity/identity-resolver.js";
import { hasOrganizationPermission, type OrganizationPermission } from "../organizations/permissions.js";
import { lockActiveMember, withSerializationRetry } from "../remediation/postgres-lock-helpers.js";
import { parseGitHubRepositoryReference } from "./github-repository-api.js";

export class ResourceLifecycleError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "ResourceLifecycleError";
  }
}

export interface ResourceLifecycleApiOptions {
  expectedIssuer: string;
}

interface LockedProjectRow {
  id: string;
  tenant_id: string;
  organization_id: string | null;
  name: string;
  repository_url: string | null;
  expected_model: Prisma.JsonValue | null;
  target_config: Prisma.JsonValue | null;
  archived_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface LockedScanRow {
  id: string;
  status: string;
  lease_token: string | null;
  record_origin: string | null;
  source_scan_id: string | null;
}

function decodeSegment(value: string): string | null {
  try {
    const decoded = decodeURIComponent(value);
    return decoded.length > 0 && decoded.length <= 128 && !decoded.includes("/") ? decoded : null;
  } catch {
    return null;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function serializeProject(row: LockedProjectRow): Record<string, unknown> {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    organizationId: row.organization_id,
    name: row.name,
    repositoryUrl: row.repository_url,
    expectedModel: row.expected_model,
    targetConfig: row.target_config,
    archivedAt: row.archived_at ? row.archived_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString()
  };
}

function validateOptionalRepositoryUrl(raw: unknown): { valid: boolean; value?: string | null; error?: string } {
  if (raw === null || raw === "") {
    return { valid: true, value: null };
  }
  if (typeof raw !== "string") {
    return { valid: false, error: "Field 'repositoryUrl' must be a string or null." };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: true, value: null };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: "Invalid 'repositoryUrl': enter a valid HTTP or HTTPS repository URL." };
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { valid: false, error: "Invalid 'repositoryUrl': credentials, query parameters, and fragments are not allowed." };
  }
  if (parsed.hostname === "github.com") {
    const githubRef = parseGitHubRepositoryReference(trimmed);
    if (!githubRef) {
      return { valid: false, error: "Enter a valid HTTPS GitHub repository URL (https://github.com/owner/repo)." };
    }
    return { valid: true, value: githubRef.url };
  }
  const sanitized = validateAndSanitizeUrl(trimmed);
  if (!sanitized.valid || !sanitized.sanitizedUrl) {
    return { valid: false, error: `Invalid 'repositoryUrl': ${sanitized.reason ?? "malformed URL"}.` };
  }
  return { valid: true, value: sanitized.sanitizedUrl };
}

export class PrismaResourceLifecycleService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly identities: IdentityResolver,
    private readonly expectedIssuer: string,
    private readonly acceptedIssuers?: ReadonlySet<string>
  ) {}

  private async resolveOptionalIdentityUserId(actorSubject: string, actorIssuer?: string): Promise<string | null> {
    try {
      const external = resolveAuthenticatedExternalIdentity(
        { userId: actorSubject, issuer: actorIssuer },
        this.expectedIssuer,
        this.acceptedIssuers
      );
      const user = await this.identities.resolve(external, false);
      return user.id;
    } catch {
      return null;
    }
  }

  private async requireIdentityUserId(actorSubject: string, actorIssuer?: string): Promise<string> {
    try {
      const external = resolveAuthenticatedExternalIdentity(
        { userId: actorSubject, issuer: actorIssuer },
        this.expectedIssuer,
        this.acceptedIssuers
      );
      const user = await this.identities.resolve(external, false);
      return user.id;
    } catch (error) {
      if (error instanceof IdentityResolutionError) {
        throw new ResourceLifecycleError(error.statusCode, error.message);
      }
      throw new ResourceLifecycleError(403, "Verified organization identity is required.");
    }
  }

  private async resolveCallerIdentity(
    actorSubject: string,
    projectId: string,
    tenantId: string,
    actorIssuer?: string
  ): Promise<string> {
    const projectMeta = await this.prisma.project.findFirst({
      where: { id: projectId, tenantId },
      select: { organizationId: true }
    });
    if (!projectMeta || projectMeta.organizationId === null) {
      throw new ResourceLifecycleError(404, "Project not found.");
    }
    return this.requireIdentityUserId(actorSubject, actorIssuer);
  }

  private async lockAndAuthorizeProject(
    tx: Prisma.TransactionClient,
    tenantId: string,
    projectId: string,
    preResolvedIdentityUserId: string,
    _actorSubject: string,
    orgPermission: OrganizationPermission
  ): Promise<{ project: LockedProjectRow; identityUserId: string }> {
    const rows = await tx.$queryRaw<LockedProjectRow[]>`
      SELECT id, tenant_id, organization_id, name, repository_url, expected_model, target_config, archived_at, created_at, updated_at
      FROM projects
      WHERE id = ${projectId} AND tenant_id = ${tenantId}
      FOR UPDATE
    `;
    const project = rows[0];
    if (!project || project.organization_id === null) {
      throw new ResourceLifecycleError(404, "Project not found.");
    }
    const role = await lockActiveMember(tx, project.organization_id, preResolvedIdentityUserId);
    if (!role) {
      throw new ResourceLifecycleError(404, "Project not found.");
    }
    if (!hasOrganizationPermission(role, orgPermission)) {
      throw new ResourceLifecycleError(403, "Forbidden: insufficient organization permissions.");
    }
    return { project, identityUserId: preResolvedIdentityUserId };
  }

  private async hasActiveScan(tx: Prisma.TransactionClient, tenantId: string, projectId: string): Promise<boolean> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM scans
      WHERE tenant_id = ${tenantId}
        AND project_id = ${projectId}
        AND (status IN ('pending', 'running') OR lease_token IS NOT NULL)
      LIMIT 1
    `;
    return rows.length > 0;
  }

  private async hasActiveRemediationExecution(tx: Prisma.TransactionClient, tenantId: string, projectId: string): Promise<boolean> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT r.id
      FROM remediations r
      LEFT JOIN remediation_executions e
        ON e.remediation_id = r.id
       AND e.tenant_id = r.tenant_id
      WHERE r.tenant_id = ${tenantId}
        AND r.project_id = ${projectId}
        AND (
          r.status = 'running'
          OR r.lease_token IS NOT NULL
          OR (r.approval_state = 'approved' AND r.status = 'pending')
          OR e.status IN ('queued', 'execution_started', 'commit_verified', 'branch_verified', 'draft_pr_verified', 'manual_review_required', 'reconciliation_in_progress')
          OR e.lease_token_hash IS NOT NULL
          OR e.recovery_lease_hash IS NOT NULL
          OR e.reconciliation_lease_hash IS NOT NULL
          OR e.retry_eligible_at IS NOT NULL
        )
      LIMIT 1
    `;
    return rows.length > 0;
  }

  async updateProject(input: {
    tenantId: string;
    projectId: string;
    actorSubject: string;
    actorIssuer?: string;
    name?: string;
    repositoryUrl?: string | null;
  }): Promise<Record<string, unknown>> {
    const preResolvedIdentityUserId = await this.resolveCallerIdentity(input.actorSubject, input.projectId, input.tenantId, input.actorIssuer);
    return withSerializationRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const { project, identityUserId } = await this.lockAndAuthorizeProject(
          tx, input.tenantId, input.projectId, preResolvedIdentityUserId, input.actorSubject, "project:update"
        );
        if (project.archived_at !== null) {
          throw new ResourceLifecycleError(409, "Project is archived. Restore it before editing project details.");
        }

        const nextName = input.name !== undefined ? input.name : project.name;
        const nextRepoUrl = input.repositoryUrl !== undefined ? input.repositoryUrl : project.repository_url;

        if (nextName !== project.name && project.organization_id !== null) {
          const duplicate = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM projects
            WHERE organization_id = ${project.organization_id}::uuid
              AND name = ${nextName}
              AND id <> ${input.projectId}
            LIMIT 1
          `;
          if (duplicate.length > 0) {
            throw new ResourceLifecycleError(409, `Project named '${nextName}' already exists in organization.`);
          }
        }

        if (nextRepoUrl !== project.repository_url) {
          if (await this.hasActiveRemediationExecution(tx, input.tenantId, input.projectId)) {
            throw new ResourceLifecycleError(409, "Cannot change or clear repository URL while a remediation is queued, executing, or awaiting reconciliation.");
          }
        }

        const updatedRows = await tx.$queryRaw<LockedProjectRow[]>`
          UPDATE projects
          SET name = ${nextName},
              repository_url = ${nextRepoUrl},
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ${input.projectId} AND tenant_id = ${input.tenantId}
          RETURNING id, tenant_id, organization_id, name, repository_url, expected_model, target_config, archived_at, created_at, updated_at
        `;
        const updated = updatedRows[0];
        if (!updated) throw new ResourceLifecycleError(404, "Project not found.");

        await tx.auditEvent.create({
          data: {
            tenantId: input.tenantId,
            organizationId: project.organization_id,
            projectId: project.id,
            actorId: input.actorSubject,
            actorIdentityUserId: identityUserId,
            action: "PROJECT_UPDATED",
            resourceType: "project",
            resourceId: project.id,
            metadataJson: {
              previousName: project.name,
              name: updated.name,
              repositoryUrlChanged: nextRepoUrl !== project.repository_url
            }
          }
        });
        if (project.organization_id && identityUserId) {
          await tx.organizationAuditEvent.create({
            select: { id: true },
            data: {
              organizationId: project.organization_id,
              tenantId: input.tenantId,
              projectId: project.id,
              actorType: "user",
              actorUserId: identityUserId,
              action: "PROJECT_UPDATED",
              targetType: "project",
              targetId: project.id,
              metadata: {
                previousName: project.name,
                name: updated.name,
                repositoryUrlChanged: nextRepoUrl !== project.repository_url
              } as Prisma.InputJsonValue
            }
          });
        }
        return serializeProject(updated);
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })
    );
  }

  async archiveProject(input: {
    tenantId: string;
    projectId: string;
    actorSubject: string;
    actorIssuer?: string;
  }): Promise<{ project: Record<string, unknown>; replayed: boolean }> {
    const preResolvedIdentityUserId = await this.resolveCallerIdentity(input.actorSubject, input.projectId, input.tenantId, input.actorIssuer);
    return withSerializationRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const { project, identityUserId } = await this.lockAndAuthorizeProject(
          tx, input.tenantId, input.projectId, preResolvedIdentityUserId, input.actorSubject, "project:update"
        );
        if (project.archived_at !== null) {
          return { project: serializeProject(project), replayed: true };
        }
        if (await this.hasActiveScan(tx, input.tenantId, input.projectId)) {
          throw new ResourceLifecycleError(409, "Cannot archive project while a scan is pending or running.");
        }
        if (await this.hasActiveRemediationExecution(tx, input.tenantId, input.projectId)) {
          throw new ResourceLifecycleError(409, "Cannot archive project while a remediation is queued, executing, or awaiting reconciliation.");
        }

        if (project.organization_id && identityUserId) {
          const cancelledProposals = await tx.$queryRaw<Array<{ id: string; plan_hash: string | null }>>`
            UPDATE remediations
            SET approval_state = 'invalidated',
                status = 'cancelled',
                invalidated_by_identity_user_id = ${identityUserId}::uuid,
                invalidated_at = CURRENT_TIMESTAMP,
                updated_at = CURRENT_TIMESTAMP
            WHERE tenant_id = ${input.tenantId}
              AND project_id = ${input.projectId}
              AND organization_id = ${project.organization_id}::uuid
              AND approval_state = 'pending'
              AND status = 'pending_approval'
              AND lease_token IS NULL
            RETURNING id, plan_hash
          `;
          for (const item of cancelledProposals) {
            await tx.organizationAuditEvent.create({
              select: { id: true },
              data: {
                organizationId: project.organization_id,
                tenantId: input.tenantId,
                projectId: project.id,
                actorType: "user",
                actorUserId: identityUserId,
                action: "REMEDIATION_PROPOSAL_CANCELLED",
                targetType: "remediation",
                targetId: item.id,
                metadata: { reason: "project_archived", planHash: item.plan_hash } as Prisma.InputJsonValue
              }
            });
          }
        }

        const updatedRows = await tx.$queryRaw<LockedProjectRow[]>`
          UPDATE projects
          SET archived_at = CURRENT_TIMESTAMP,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ${input.projectId}
            AND tenant_id = ${input.tenantId}
            AND archived_at IS NULL
          RETURNING id, tenant_id, organization_id, name, repository_url, expected_model, target_config, archived_at, created_at, updated_at
        `;
        const updated = updatedRows[0];
        if (!updated) throw new ResourceLifecycleError(409, "Project state changed concurrently.");

        await tx.auditEvent.create({
          data: {
            tenantId: input.tenantId,
            organizationId: project.organization_id,
            projectId: project.id,
            actorId: input.actorSubject,
            actorIdentityUserId: identityUserId,
            action: "PROJECT_ARCHIVED",
            resourceType: "project",
            resourceId: project.id,
            metadataJson: { name: project.name }
          }
        });
        if (project.organization_id && identityUserId) {
          await tx.organizationAuditEvent.create({
            select: { id: true },
            data: {
              organizationId: project.organization_id,
              tenantId: input.tenantId,
              projectId: project.id,
              actorType: "user",
              actorUserId: identityUserId,
              action: "PROJECT_ARCHIVED",
              targetType: "project",
              targetId: project.id,
              metadata: { name: project.name } as Prisma.InputJsonValue
            }
          });
        }
        return { project: serializeProject(updated), replayed: false };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })
    );
  }

  async restoreProject(input: {
    tenantId: string;
    projectId: string;
    actorSubject: string;
    actorIssuer?: string;
  }): Promise<{ project: Record<string, unknown>; replayed: boolean }> {
    const preResolvedIdentityUserId = await this.resolveCallerIdentity(input.actorSubject, input.projectId, input.tenantId, input.actorIssuer);
    return withSerializationRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const { project, identityUserId } = await this.lockAndAuthorizeProject(
          tx, input.tenantId, input.projectId, preResolvedIdentityUserId, input.actorSubject, "project:update"
        );
        if (project.archived_at === null) {
          return { project: serializeProject(project), replayed: true };
        }
        const updatedRows = await tx.$queryRaw<LockedProjectRow[]>`
          UPDATE projects
          SET archived_at = NULL,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ${input.projectId}
            AND tenant_id = ${input.tenantId}
            AND archived_at IS NOT NULL
          RETURNING id, tenant_id, organization_id, name, repository_url, expected_model, target_config, archived_at, created_at, updated_at
        `;
        const updated = updatedRows[0];
        if (!updated) throw new ResourceLifecycleError(409, "Project state changed concurrently.");

        await tx.auditEvent.create({
          data: {
            tenantId: input.tenantId,
            organizationId: project.organization_id,
            projectId: project.id,
            actorId: input.actorSubject,
            actorIdentityUserId: identityUserId,
            action: "PROJECT_RESTORED",
            resourceType: "project",
            resourceId: project.id,
            metadataJson: { name: project.name }
          }
        });
        if (project.organization_id && identityUserId) {
          await tx.organizationAuditEvent.create({
            select: { id: true },
            data: {
              organizationId: project.organization_id,
              tenantId: input.tenantId,
              projectId: project.id,
              actorType: "user",
              actorUserId: identityUserId,
              action: "PROJECT_RESTORED",
              targetType: "project",
              targetId: project.id,
              metadata: { name: project.name } as Prisma.InputJsonValue
            }
          });
        }
        return { project: serializeProject(updated), replayed: false };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })
    );
  }

  async deleteProject(input: {
    tenantId: string;
    projectId: string;
    actorSubject: string;
    actorIssuer?: string;
  }): Promise<{ deletedProjectId: string }> {
    const preResolvedIdentityUserId = await this.resolveCallerIdentity(input.actorSubject, input.projectId, input.tenantId, input.actorIssuer);
    return withSerializationRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const { project, identityUserId } = await this.lockAndAuthorizeProject(
          tx, input.tenantId, input.projectId, preResolvedIdentityUserId, input.actorSubject, "project:delete"
        );
        if (await this.hasActiveScan(tx, input.tenantId, input.projectId)) {
          throw new ResourceLifecycleError(409, "Cannot delete project while a scan is pending or running.");
        }
        if (await this.hasActiveRemediationExecution(tx, input.tenantId, input.projectId)) {
          throw new ResourceLifecycleError(409, "Cannot delete project while a remediation is queued, executing, or awaiting reconciliation.");
        }

        const protectedEvidence = await tx.$queryRaw<Array<{ protected_evidence: boolean }>>`
          SELECT (
            ${project.organization_id !== null}
            OR EXISTS (SELECT 1 FROM project_organization_adoptions WHERE tenant_id = ${input.tenantId} AND project_id = ${input.projectId})
            OR EXISTS (SELECT 1 FROM project_github_repositories WHERE tenant_id = ${input.tenantId} AND project_id = ${input.projectId})
            OR EXISTS (SELECT 1 FROM remediation_executions WHERE tenant_id = ${input.tenantId} AND project_id = ${input.projectId})
            OR EXISTS (SELECT 1 FROM remediations WHERE tenant_id = ${input.tenantId} AND project_id = ${input.projectId})
            OR EXISTS (SELECT 1 FROM audit_events WHERE tenant_id = ${input.tenantId} AND project_id = ${input.projectId} AND organization_id IS NOT NULL)
          ) AS protected_evidence
        `;
        if (protectedEvidence[0]?.protected_evidence) {
          throw new ResourceLifecycleError(
            409,
            "This project cannot be permanently deleted because it has organization governance, repository binding, or remediation audit evidence that must be preserved. Archive the project instead.",
            { code: "archive_required" }
          );
        }

        const deleted = await tx.$executeRaw`
          DELETE FROM projects
          WHERE id = ${input.projectId} AND tenant_id = ${input.tenantId}
        `;
        if (deleted !== 1) {
          throw new ResourceLifecycleError(404, "Project not found.");
        }

        await tx.auditEvent.create({
          data: {
            tenantId: input.tenantId,
            organizationId: null,
            projectId: null,
            actorId: input.actorSubject,
            actorIdentityUserId: identityUserId,
            action: "PROJECT_DELETED",
            resourceType: "project",
            resourceId: project.id,
            metadataJson: { deletedProjectId: project.id, name: project.name }
          }
        });
        return { deletedProjectId: project.id };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })
    );
  }

  async deleteScan(input: {
    tenantId: string;
    projectId: string;
    scanId: string;
    actorSubject: string;
    actorIssuer?: string;
  }): Promise<{ deletedScanId: string }> {
    const preResolvedIdentityUserId = await this.resolveCallerIdentity(input.actorSubject, input.projectId, input.tenantId, input.actorIssuer);
    return withSerializationRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const { project, identityUserId } = await this.lockAndAuthorizeProject(
          tx, input.tenantId, input.projectId, preResolvedIdentityUserId, input.actorSubject, "project:delete"
        );
        if (project.archived_at !== null) {
          throw new ResourceLifecycleError(409, "Project is archived. Restore it before deleting historical scans.");
        }

        const scanRows = await tx.$queryRaw<LockedScanRow[]>`
          SELECT id, status, lease_token, record_origin, source_scan_id::text AS source_scan_id
          FROM scans
          WHERE id = ${input.scanId}
            AND tenant_id = ${input.tenantId}
            AND project_id = ${input.projectId}
          FOR UPDATE
        `;
        const scan = scanRows[0];
        if (!scan) {
          throw new ResourceLifecycleError(404, "Scan not found.");
        }
        if (scan.status === "pending" || scan.status === "running" || scan.lease_token !== null) {
          throw new ResourceLifecycleError(409, "Cannot delete an active scan while it is pending or running.");
        }
        if (scan.record_origin === "organization_adoption") {
          throw new ResourceLifecycleError(409, "Cannot delete an organization-adopted provenance scan record.");
        }

        const referencedByRemediation = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM remediations
          WHERE tenant_id = ${input.tenantId}
            AND project_id = ${input.projectId}
            AND (
              scan_id = ${input.scanId}
              OR finding_id IN (
                SELECT id FROM findings
                WHERE tenant_id = ${input.tenantId}
                  AND project_id = ${input.projectId}
                  AND scan_id = ${input.scanId}
              )
            )
          LIMIT 1
        `;
        if (referencedByRemediation.length > 0) {
          throw new ResourceLifecycleError(
            409,
            "Cannot delete this scan because one or more remediation records reference it or its findings."
          );
        }

        const referencedAsSourceScan = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM scans
          WHERE tenant_id = ${input.tenantId}
            AND project_id = ${input.projectId}
            AND source_scan_id::text = ${input.scanId}
          LIMIT 1
        `;
        if (referencedAsSourceScan.length > 0) {
          throw new ResourceLifecycleError(
            409,
            "Cannot delete this scan because organization-adopted remediation evidence references it as provenance."
          );
        }

        const deleted = await tx.$executeRaw`
          DELETE FROM scans
          WHERE id = ${input.scanId}
            AND tenant_id = ${input.tenantId}
            AND project_id = ${input.projectId}
        `;
        if (deleted !== 1) {
          throw new ResourceLifecycleError(404, "Scan not found.");
        }

        await tx.auditEvent.create({
          data: {
            tenantId: input.tenantId,
            organizationId: project.organization_id,
            projectId: project.id,
            actorId: input.actorSubject,
            actorIdentityUserId: identityUserId,
            action: "SCAN_DELETED",
            resourceType: "scan",
            resourceId: scan.id,
            metadataJson: { deletedScanId: scan.id, status: scan.status }
          }
        });
        if (project.organization_id && identityUserId) {
          await tx.organizationAuditEvent.create({
            select: { id: true },
            data: {
              organizationId: project.organization_id,
              tenantId: input.tenantId,
              projectId: project.id,
              actorType: "user",
              actorUserId: identityUserId,
              action: "SCAN_DELETED",
              targetType: "scan",
              targetId: scan.id,
              metadata: { status: scan.status } as Prisma.InputJsonValue
            }
          });
        }
        return { deletedScanId: scan.id };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })
    );
  }
}

export class ResourceLifecycleApiRoutes implements AuthenticatedRouteExtension {
  constructor(private readonly service: PrismaResourceLifecycleService) {}

  private requireJwtPermission(context: AuthenticatedRouteContext, permission: Permission): boolean {
    if (!hasRoutePermission(context.identity, permission, true)) {
      context.sendJson(403, { error: "Forbidden: insufficient permissions." });
      return false;
    }
    return true;
  }

  private async parseEmptyOrObjectBody(context: AuthenticatedRouteContext): Promise<Record<string, unknown> | null> {
    try {
      const body = await context.parseJsonBody();
      if (!isPlainObject(body)) {
        context.sendJson(400, { error: "Request body must be a JSON object." });
        return null;
      }
      return body;
    } catch {
      context.sendJson(400, { error: "Invalid JSON request body." });
      return null;
    }
  }

  async handle(context: AuthenticatedRouteContext): Promise<boolean> {
    const deleteScanMatch = context.pathname.match(/^\/api\/v1\/projects\/([^/]+)\/scans\/([^/]+)$/);
    if (deleteScanMatch && context.method === "DELETE") {
      const projectId = decodeSegment(deleteScanMatch[1]);
      const scanId = decodeSegment(deleteScanMatch[2]);
      if (!projectId || !scanId) {
        context.sendJson(400, { error: "Invalid project or scan ID." });
        return true;
      }
      if (!this.requireJwtPermission(context, "project:delete")) return true;
      try {
        const result = await this.service.deleteScan({
          tenantId: context.identity.tenantId,
          projectId,
          scanId,
          actorSubject: context.identity.userId,
          ...(context.identity.issuer ? { actorIssuer: context.identity.issuer } : {})
        });
        context.sendJson(200, { success: true, ...result });
      } catch (error) {
        if (error instanceof ResourceLifecycleError) {
          context.sendJson(error.statusCode, { error: error.message, ...(error.details ?? {}) });
          return true;
        }
        throw error;
      }
      return true;
    }

    const projectActionMatch = context.pathname.match(/^\/api\/v1\/projects\/([^/]+)(?:\/(archive|restore))?$/);
    if (!projectActionMatch) return false;

    const projectId = decodeSegment(projectActionMatch[1]);
    const action = projectActionMatch[2];
    if (!projectId) return false;

    if (!action && context.method === "PATCH") {
      if (!this.requireJwtPermission(context, "project:update")) return true;
      const body = await this.parseEmptyOrObjectBody(context);
      if (!body) return true;
      const keys = Object.keys(body);
      if (keys.length === 0 || keys.some((key) => key !== "name" && key !== "repositoryUrl")) {
        context.sendJson(400, { error: "Request body must contain 'name' and/or 'repositoryUrl' only." });
        return true;
      }

      let validatedName: string | undefined;
      if (Object.hasOwn(body, "name")) {
        if (typeof body.name !== "string" || body.name.trim().length === 0) {
          context.sendJson(400, { error: "Field 'name' must be a non-empty string." });
          return true;
        }
        if (body.name.trim().length > 100) {
          context.sendJson(400, { error: "Field 'name' cannot exceed 100 characters." });
          return true;
        }
        validatedName = body.name.trim();
      }

      let validatedRepoUrl: string | null | undefined;
      if (Object.hasOwn(body, "repositoryUrl")) {
        const repoCheck = validateOptionalRepositoryUrl(body.repositoryUrl);
        if (!repoCheck.valid) {
          context.sendJson(400, { error: repoCheck.error ?? "Invalid repositoryUrl." });
          return true;
        }
        validatedRepoUrl = repoCheck.value ?? null;
      }

      try {
        const project = await this.service.updateProject({
          tenantId: context.identity.tenantId,
          projectId,
          actorSubject: context.identity.userId,
          ...(context.identity.issuer ? { actorIssuer: context.identity.issuer } : {}),
          ...(validatedName !== undefined ? { name: validatedName } : {}),
          ...(validatedRepoUrl !== undefined ? { repositoryUrl: validatedRepoUrl } : {})
        });
        context.sendJson(200, { project });
      } catch (error) {
        if (error instanceof ResourceLifecycleError) {
          context.sendJson(error.statusCode, { error: error.message, ...(error.details ?? {}) });
          return true;
        }
        throw error;
      }
      return true;
    }

    if (!action && context.method === "DELETE") {
      if (!this.requireJwtPermission(context, "project:delete")) return true;
      try {
        const result = await this.service.deleteProject({
          tenantId: context.identity.tenantId,
          projectId,
          actorSubject: context.identity.userId,
          ...(context.identity.issuer ? { actorIssuer: context.identity.issuer } : {})
        });
        context.sendJson(200, { success: true, ...result });
      } catch (error) {
        if (error instanceof ResourceLifecycleError) {
          context.sendJson(error.statusCode, { error: error.message, ...(error.details ?? {}) });
          return true;
        }
        throw error;
      }
      return true;
    }

    if ((action === "archive" || action === "restore") && context.method === "POST") {
      if (!this.requireJwtPermission(context, "project:update")) return true;
      const body = await this.parseEmptyOrObjectBody(context);
      if (!body) return true;
      if (Object.keys(body).length > 0) {
        context.sendJson(400, { error: "This endpoint does not accept request body fields." });
        return true;
      }
      try {
        const result = action === "archive"
          ? await this.service.archiveProject({
              tenantId: context.identity.tenantId,
              projectId,
              actorSubject: context.identity.userId,
              ...(context.identity.issuer ? { actorIssuer: context.identity.issuer } : {})
            })
          : await this.service.restoreProject({
              tenantId: context.identity.tenantId,
              projectId,
              actorSubject: context.identity.userId,
              ...(context.identity.issuer ? { actorIssuer: context.identity.issuer } : {})
            });
        context.sendJson(200, result);
      } catch (error) {
        if (error instanceof ResourceLifecycleError) {
          context.sendJson(error.statusCode, { error: error.message, ...(error.details ?? {}) });
          return true;
        }
        throw error;
      }
      return true;
    }

    return false;
  }
}
