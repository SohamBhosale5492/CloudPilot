import { createHash } from "node:crypto";
import { Prisma, PrismaClient, type Project } from "@prisma/client";
import type { AuthenticatedIdentity } from "../../../phase-06/src/auth/jwt-verifier.js";
import type {
  WorkspaceAuthorizer,
  WorkspacePermission,
  WorkspaceProjectAccess
} from "../../../phase-06/src/api/server.js";
import type { CreateProjectInput } from "../../../phase-06/src/db/project-repo.js";
import { resolveAuthenticatedExternalIdentity } from "../identity/external-identity.js";
import { IdentityResolutionError, type IdentityResolver } from "../identity/identity-resolver.js";
import { hasOrganizationPermission, type OrganizationRole } from "./permissions.js";
import { withSerializationRetry } from "../remediation/postgres-lock-helpers.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class WorkspaceAuthorizationError extends Error {
  constructor(
    readonly statusCode: number,
    message: string
  ) {
    super(message);
    this.name = "WorkspaceAuthorizationError";
  }
}

export interface WorkspaceOrganizationAccess {
  readonly identityUserId: string;
  readonly organizationId: string;
  readonly role: OrganizationRole;
}

export interface WorkspaceAuthorizationOptions {
  readonly expectedIssuer: string;
  readonly acceptedIssuers?: ReadonlySet<string>;
  readonly allowFirstUseProvisioning: boolean;
}

function isUniqueConflict(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && (error.code === "P2002" || error.code === "P2034");
}

/**
 * Centralized DB-backed workspace authorization and organization-scoped project lifecycle boundary.
 *
 * Security invariants:
 * - Resolves the caller to an active local IdentityUser by verified issuer + subject.
 * - Requires active membership in an active organization with the target permission.
 * - Never grants access solely from external JWT tenantId or to unadopted (organizationId = null) projects.
 */
export class PrismaWorkspaceAuthorizationService implements WorkspaceAuthorizer {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly identities: IdentityResolver,
    private readonly options: WorkspaceAuthorizationOptions
  ) {}

  async resolveIdentityUserId(identity: AuthenticatedIdentity): Promise<string> {
    try {
      const external = resolveAuthenticatedExternalIdentity(
        identity,
        this.options.expectedIssuer,
        this.options.acceptedIssuers
      );
      const user = await this.identities.resolve(
        external,
        this.options.allowFirstUseProvisioning
      );
      return user.id;
    } catch (error) {
      if (error instanceof IdentityResolutionError) {
        throw new WorkspaceAuthorizationError(error.statusCode, error.message);
      }
      throw new WorkspaceAuthorizationError(403, "Verified workspace identity is required.");
    }
  }

  async listAuthorizedOrganizationIds(
    identity: AuthenticatedIdentity,
    permission: WorkspacePermission,
    requestedOrganizationId?: string
  ): Promise<{ readonly identityUserId: string; readonly organizationIds: readonly string[] }> {
    const identityUserId = await this.resolveIdentityUserId(identity);

    if (requestedOrganizationId !== undefined) {
      const orgAccess = await this.authorizeOrganizationForUser(identityUserId, requestedOrganizationId, permission);
      return { identityUserId, organizationIds: [orgAccess.organizationId] };
    }

    const memberships = await this.prisma.organizationMember.findMany({
      where: {
        userId: identityUserId,
        status: "active",
        user: { is: { status: "active" } },
        organization: { is: { status: "active" } }
      },
      select: { organizationId: true, role: true }
    });

    const organizationIds = memberships
      .filter((member) => hasOrganizationPermission(member.role, permission))
      .map((member) => member.organizationId);

    return { identityUserId, organizationIds };
  }

  async authorizeOrganization(
    identity: AuthenticatedIdentity,
    organizationId: string,
    permission: WorkspacePermission
  ): Promise<WorkspaceOrganizationAccess> {
    const identityUserId = await this.resolveIdentityUserId(identity);
    return this.authorizeOrganizationForUser(identityUserId, organizationId, permission);
  }

  async authorizeProject(
    identity: AuthenticatedIdentity,
    projectId: string,
    permission: WorkspacePermission
  ): Promise<WorkspaceProjectAccess & { readonly role: OrganizationRole }> {
    if (!projectId || projectId.length > 128) {
      throw new WorkspaceAuthorizationError(400, "Invalid project ID.");
    }
    const identityUserId = await this.resolveIdentityUserId(identity);
    const project = await this.prisma.project.findFirst({
      where: { id: projectId, tenantId: identity.tenantId }
    });
    if (!project || !project.organizationId) {
      // Unadopted legacy projects (organizationId = null) must not bypass workspace membership checks.
      throw new WorkspaceAuthorizationError(404, "Project not found.");
    }

    const membership = await this.prisma.organizationMember.findFirst({
      where: {
        organizationId: project.organizationId,
        userId: identityUserId,
        status: "active",
        user: { is: { status: "active" } },
        organization: { is: { status: "active" } }
      },
      select: { role: true }
    });

    if (!membership) {
      throw new WorkspaceAuthorizationError(404, "Project not found.");
    }
    if (!hasOrganizationPermission(membership.role, permission)) {
      throw new WorkspaceAuthorizationError(403, "Forbidden: insufficient organization permissions.");
    }

    return {
      identityUserId,
      organizationId: project.organizationId,
      role: membership.role as OrganizationRole,
      project
    };
  }

  async authorizeRemediation(
    identity: AuthenticatedIdentity,
    remediationId: string,
    permission: WorkspacePermission
  ): Promise<WorkspaceProjectAccess & { readonly role: OrganizationRole }> {
    if (!remediationId || remediationId.length > 128) {
      throw new WorkspaceAuthorizationError(404, "Remediation not found.");
    }
    const identityUserId = await this.resolveIdentityUserId(identity);
    const remediation = await this.prisma.remediation.findFirst({
      where: { id: remediationId, tenantId: identity.tenantId },
      select: { projectId: true }
    });
    if (!remediation) {
      throw new WorkspaceAuthorizationError(404, "Remediation not found.");
    }
    try {
      return await this.authorizeProjectForUser(identityUserId, identity.tenantId, remediation.projectId, permission);
    } catch (error) {
      if (error instanceof WorkspaceAuthorizationError && error.statusCode === 404) {
        throw new WorkspaceAuthorizationError(404, "Remediation not found.");
      }
      throw error;
    }
  }

  async createProjectInOrganization(
    identity: AuthenticatedIdentity,
    organizationId: string,
    input: CreateProjectInput
  ): Promise<Project> {
    if (!UUID_RE.test(organizationId)) {
      throw new WorkspaceAuthorizationError(400, "Invalid organization ID.");
    }
    const identityUserId = await this.resolveIdentityUserId(identity);

    try {
      return await withSerializationRetry(() =>
        this.prisma.$transaction(async (tx) => {
          const role = await this.lockOrLoadOrganizationRole(tx, organizationId, identityUserId);
          if (!role) {
            throw new WorkspaceAuthorizationError(404, "Organization not found.");
          }
          if (!hasOrganizationPermission(role, "project:create")) {
            throw new WorkspaceAuthorizationError(403, "Forbidden: insufficient organization permissions.");
          }

          const duplicate = await tx.project.findFirst({
            where: { organizationId, name: input.name },
            select: { id: true }
          });
          if (duplicate) {
            throw new WorkspaceAuthorizationError(409, `Project named '${input.name}' already exists in organization.`);
          }

          const project = await tx.project.create({
            data: {
              tenantId: identity.tenantId,
              organizationId,
              name: input.name,
              repositoryUrl: input.repositoryUrl ?? null,
              expectedModel: (input.expectedModel as Prisma.InputJsonValue) ?? Prisma.JsonNull,
              targetConfig: (input.targetConfig as Prisma.InputJsonValue) ?? Prisma.JsonNull
            }
          });

          const now = new Date();
          const requestHash = createHash("sha256")
            .update(JSON.stringify({
              tenantId: identity.tenantId,
              organizationId,
              projectId: project.id,
              directOrganizationCreation: true
            }))
            .digest("hex");
          const adoption = await tx.projectOrganizationAdoption.create({
            data: {
              tenantId: identity.tenantId,
              projectId: project.id,
              organizationId,
              requestedByIdentityUserId: identityUserId,
              approvedByIdentityUserId: identityUserId,
              status: "approved",
              approvedAt: now,
              idempotencyKey: `direct-org-project:${project.id}`,
              requestHash,
              provenance: {
                source: "direct-organization-project-creation",
                tenantVerifiedByApi: true
              } as Prisma.InputJsonValue
            },
            select: { id: true }
          });

          await tx.auditEvent.create({
            data: {
              tenantId: identity.tenantId,
              organizationId,
              projectId: project.id,
              adoptionId: adoption.id,
              actorId: identity.userId,
              actorIdentityUserId: identityUserId,
              action: "PROJECT_CREATED",
              resourceType: "project",
              resourceId: project.id,
              metadataJson: {
                name: project.name,
                organizationId,
                directOrganizationCreation: true
              } as Prisma.InputJsonValue
            }
          });
          await tx.organizationAuditEvent.create({
            select: { id: true },
            data: {
              organizationId,
              tenantId: identity.tenantId,
              projectId: project.id,
              adoptionId: adoption.id,
              actorType: "user",
              actorUserId: identityUserId,
              action: "PROJECT_CREATED",
              targetType: "project",
              targetId: project.id,
              metadata: {
                name: project.name,
                directOrganizationCreation: true
              } as Prisma.InputJsonValue
            }
          });

          return project;
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })
      );
    } catch (error) {
      if (error instanceof WorkspaceAuthorizationError) throw error;
      if (isUniqueConflict(error)) {
        throw new WorkspaceAuthorizationError(409, `Project named '${input.name}' already exists in organization.`);
      }
      throw error;
    }
  }

  private async authorizeOrganizationForUser(
    identityUserId: string,
    organizationId: string,
    permission: WorkspacePermission
  ): Promise<WorkspaceOrganizationAccess> {
    if (!UUID_RE.test(organizationId)) {
      throw new WorkspaceAuthorizationError(400, "Invalid organization ID.");
    }
    const membership = await this.prisma.organizationMember.findFirst({
      where: {
        organizationId,
        userId: identityUserId,
        status: "active",
        user: { is: { status: "active" } },
        organization: { is: { status: "active" } }
      },
      select: { role: true }
    });
    if (!membership) {
      throw new WorkspaceAuthorizationError(404, "Organization not found.");
    }
    if (!hasOrganizationPermission(membership.role, permission)) {
      throw new WorkspaceAuthorizationError(403, "Forbidden: insufficient organization permissions.");
    }
    return {
      identityUserId,
      organizationId,
      role: membership.role as OrganizationRole
    };
  }

  private async authorizeProjectForUser(
    identityUserId: string,
    tenantId: string,
    projectId: string,
    permission: WorkspacePermission
  ): Promise<WorkspaceProjectAccess & { readonly role: OrganizationRole }> {
    const project = await this.prisma.project.findFirst({
      where: { id: projectId, tenantId }
    });
    if (!project || !project.organizationId) {
      throw new WorkspaceAuthorizationError(404, "Project not found.");
    }
    const membership = await this.prisma.organizationMember.findFirst({
      where: {
        organizationId: project.organizationId,
        userId: identityUserId,
        status: "active",
        user: { is: { status: "active" } },
        organization: { is: { status: "active" } }
      },
      select: { role: true }
    });
    if (!membership) {
      throw new WorkspaceAuthorizationError(404, "Project not found.");
    }
    if (!hasOrganizationPermission(membership.role, permission)) {
      throw new WorkspaceAuthorizationError(403, "Forbidden: insufficient organization permissions.");
    }
    return {
      identityUserId,
      organizationId: project.organizationId,
      role: membership.role as OrganizationRole,
      project
    };
  }

  private async lockOrLoadOrganizationRole(
    tx: Prisma.TransactionClient,
    organizationId: string,
    identityUserId: string
  ): Promise<string | null> {
    const member = await tx.organizationMember.findFirst({
      where: {
        organizationId,
        userId: identityUserId,
        status: "active",
        user: { is: { status: "active" } },
        organization: { is: { status: "active" } }
      },
      select: { role: true }
    });
    return member?.role ?? null;
  }
}
