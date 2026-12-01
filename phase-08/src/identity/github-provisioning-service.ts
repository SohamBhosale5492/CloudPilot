import { randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { organizationRequestHash } from "../organizations/organization-service.js";
import { withSerializationRetry } from "../remediation/postgres-lock-helpers.js";
import { GITHUB_OAUTH_ISSUER, type VerifiedGitHubUserProfile } from "../auth/github-oauth-client.js";

const PERSONAL_WORKSPACE_IDEMPOTENCY_KEY = "personal-workspace:v1";

export class AccountProvisioningError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: "registration_disabled" | "account_suspended" | "provisioning_failed",
    message: string
  ) {
    super(message);
    this.name = "AccountProvisioningError";
  }
}

export interface ProvisionedGitHubAccountResult {
  readonly identityUserId: string;
  readonly tenantId: string;
  readonly personalOrganizationId: string;
  readonly displayName: string;
  readonly created: boolean;
}

function buildPersonalWorkspaceName(displayName: string, login: string): string {
  const base = (displayName || login).normalize("NFC").trim().replace(/[\u0000-\u001f\u007f]/g, "") || "Personal";
  const suffix = " Workspace";
  const maxPrefix = 120 - suffix.length;
  return `${Array.from(base).slice(0, maxPrefix).join("")}${suffix}`;
}

function buildPersonalTenantName(login: string): string {
  const clean = login.normalize("NFC").trim().replace(/[\u0000-\u001f\u007f]/g, "") || "user";
  return Array.from(`GitHub workspace (${clean})`).slice(0, 120).join("");
}

function isExternalIdentityUniqueConflict(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") {
    return false;
  }
  const target = error.meta?.target;
  if (Array.isArray(target)) return target.includes("issuer") && target.includes("subject");
  return typeof target === "string" && target.includes("uq_external_identities_issuer_subject");
}

export class GitHubAccountProvisioningService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly now: () => Date = () => new Date()
  ) {}

  async provisionOrResolve(
    profile: VerifiedGitHubUserProfile,
    allowProvisioning: boolean
  ): Promise<ProvisionedGitHubAccountResult> {
    try {
      return await withSerializationRetry(() =>
        this.prisma.$transaction(async (tx) => {
          return this.provisionOrResolveInTx(tx, profile, allowProvisioning);
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })
      );
    } catch (error) {
      if (error instanceof AccountProvisioningError) throw error;
      if (!isExternalIdentityUniqueConflict(error)) throw error;

      // Another concurrent login won the external_identities uniqueness race; resolve cleanly.
      return withSerializationRetry(() =>
        this.prisma.$transaction(async (tx) => {
          return this.provisionOrResolveInTx(tx, profile, false);
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })
      );
    }
  }

  private async provisionOrResolveInTx(
    tx: Prisma.TransactionClient,
    profile: VerifiedGitHubUserProfile,
    allowProvisioning: boolean
  ): Promise<ProvisionedGitHubAccountResult> {
    const currentNow = this.now();
    const existing = await tx.externalIdentity.findUnique({
      where: { issuer_subject: { issuer: GITHUB_OAUTH_ISSUER, subject: profile.subject } },
      include: { user: true }
    });

    if (existing) {
      if (existing.user.status !== "active") {
        throw new AccountProvisioningError(403, "account_suspended", "This CloudPilot account is suspended.");
      }

      const tenantId = existing.user.personalTenantId ?? await this.allocateAndAssignPersonalTenant(
        tx,
        existing.user.id,
        profile
      );

      await tx.identityUser.update({
        where: { id: existing.user.id },
        data: {
          displayName: profile.displayName,
          lastAuthenticatedAt: currentNow
        }
      });
      await tx.externalIdentity.update({
        where: { id: existing.id },
        data: { lastAuthenticatedAt: currentNow }
      });

      const activeOrg = await tx.organizationMember.findFirst({
        where: {
          userId: existing.user.id,
          status: "active",
          organization: { is: { status: "active" } }
        },
        orderBy: { createdAt: "asc" },
        select: { organizationId: true }
      });

      const personalOrganizationId = activeOrg?.organizationId ?? (await this.ensurePersonalOrganization(
        tx,
        existing.user.id,
        tenantId,
        profile,
        currentNow
      ));

      return {
        identityUserId: existing.user.id,
        tenantId,
        personalOrganizationId,
        displayName: profile.displayName,
        created: false
      };
    }

    if (!allowProvisioning) {
      throw new AccountProvisioningError(
        403,
        "registration_disabled",
        "Self-service GitHub registration is currently disabled for this CloudPilot deployment."
      );
    }

    const tenantId = `gh:${randomUUID()}`;
    const tenantName = buildPersonalTenantName(profile.login);
    await tx.$queryRaw`
      SELECT public.cloudpilot_provision_personal_tenant(${tenantId}, ${tenantName})
    `;

    // Deliberately never match or merge by email address across providers.
    const user = await tx.identityUser.create({
      data: {
        status: "active",
        displayName: profile.displayName,
        personalTenantId: tenantId,
        lastAuthenticatedAt: currentNow
      }
    });

    await tx.externalIdentity.create({
      data: {
        issuer: GITHUB_OAUTH_ISSUER,
        subject: profile.subject,
        userId: user.id,
        lastAuthenticatedAt: currentNow
      }
    });

    const orgDisplayName = buildPersonalWorkspaceName(profile.displayName, profile.login);
    const requestHash = organizationRequestHash(orgDisplayName);

    const organization = await tx.organization.create({
      data: {
        displayName: orgDisplayName,
        status: "active",
        createdByUserId: user.id,
        creationIdempotencyKey: PERSONAL_WORKSPACE_IDEMPOTENCY_KEY,
        creationRequestHash: requestHash
      }
    });

    await tx.organizationMember.create({
      data: {
        organizationId: organization.id,
        userId: user.id,
        role: "owner",
        status: "active",
        createdByUserId: user.id
      }
    });

    await tx.organizationAuditEvent.create({
      data: {
        organizationId: organization.id,
        actorType: "user",
        actorUserId: user.id,
        action: "ORGANIZATION_CREATED",
        targetType: "organization",
        targetId: organization.id,
        metadata: {
          displayName: orgDisplayName,
          personalTenantId: tenantId,
          provisioning: "github_first_login"
        } as Prisma.InputJsonValue
      },
      select: { id: true }
    });

    await tx.organizationAuditEvent.create({
      data: {
        organizationId: organization.id,
        actorType: "user",
        actorUserId: user.id,
        action: "OWNER_MEMBERSHIP_CREATED",
        targetType: "organization_member",
        targetId: `${organization.id}:${user.id}`,
        metadata: {
          role: "owner",
          userId: user.id,
          personalTenantId: tenantId,
          issuer: GITHUB_OAUTH_ISSUER
        } as Prisma.InputJsonValue
      },
      select: { id: true }
    });

    return {
      identityUserId: user.id,
      tenantId,
      personalOrganizationId: organization.id,
      displayName: profile.displayName,
      created: true
    };
  }

  private async allocateAndAssignPersonalTenant(
    tx: Prisma.TransactionClient,
    userId: string,
    profile: VerifiedGitHubUserProfile
  ): Promise<string> {
    const tenantId = `gh:${randomUUID()}`;
    const tenantName = buildPersonalTenantName(profile.login);
    await tx.$queryRaw`
      SELECT public.cloudpilot_provision_personal_tenant(${tenantId}, ${tenantName})
    `;
    await tx.identityUser.update({
      where: { id: userId },
      data: { personalTenantId: tenantId }
    });
    return tenantId;
  }

  private async ensurePersonalOrganization(
    tx: Prisma.TransactionClient,
    userId: string,
    tenantId: string,
    profile: VerifiedGitHubUserProfile,
    currentNow: Date
  ): Promise<string> {
    const orgDisplayName = buildPersonalWorkspaceName(profile.displayName, profile.login);
    const requestHash = organizationRequestHash(orgDisplayName);

    const existingPersonal = await tx.organization.findUnique({
      where: {
        createdByUserId_creationIdempotencyKey: {
          createdByUserId: userId,
          creationIdempotencyKey: PERSONAL_WORKSPACE_IDEMPOTENCY_KEY
        }
      },
      select: { id: true, status: true }
    });
    if (existingPersonal) {
      if (existingPersonal.status !== "active") {
        throw new AccountProvisioningError(403, "account_suspended", "Personal workspace is not active.");
      }
      const member = await tx.organizationMember.findUnique({
        where: { organizationId_userId: { organizationId: existingPersonal.id, userId } },
        select: { status: true }
      });
      if (!member) {
        await tx.organizationMember.create({
          data: {
            organizationId: existingPersonal.id,
            userId,
            role: "owner",
            status: "active",
            createdByUserId: userId
          }
        });
      } else if (member.status !== "active") {
        throw new AccountProvisioningError(403, "account_suspended", "Workspace membership is suspended or revoked.");
      }
      return existingPersonal.id;
    }

    const organization = await tx.organization.create({
      data: {
        displayName: orgDisplayName,
        status: "active",
        createdByUserId: userId,
        creationIdempotencyKey: PERSONAL_WORKSPACE_IDEMPOTENCY_KEY,
        creationRequestHash: requestHash
      }
    });
    await tx.organizationMember.create({
      data: {
        organizationId: organization.id,
        userId,
        role: "owner",
        status: "active",
        createdByUserId: userId
      }
    });
    await tx.organizationAuditEvent.create({
      data: {
        organizationId: organization.id,
        actorType: "user",
        actorUserId: userId,
        action: "ORGANIZATION_CREATED",
        targetType: "organization",
        targetId: organization.id,
        metadata: {
          displayName: orgDisplayName,
          personalTenantId: tenantId,
          timestamp: currentNow.toISOString()
        } as Prisma.InputJsonValue
      },
      select: { id: true }
    });
    return organization.id;
  }
}
