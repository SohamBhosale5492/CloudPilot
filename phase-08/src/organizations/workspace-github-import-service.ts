import { Prisma, type PrismaClient, type Project } from "@prisma/client";
import { createHash, randomUUID } from "node:crypto";
import { normalizeGitBranchName } from "../github/branch-validation.js";
import type { GitHubInstallationLifecycleStore } from "../github/installation-lifecycle.js";
import { GitHubAppInstallationVerifier } from "../github/installation-verifier.js";
import type {
  GitHubBranchSummary,
  GitHubInstallationRepositorySummary
} from "../github/repository-discovery.js";
import { hasOrganizationPermission } from "./permissions.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class WorkspaceGitHubImportError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "WorkspaceGitHubImportError";
  }
}

export interface GitHubImportDiscoveryClient {
  verifyRepository(installationId: string, repositoryId: string): Promise<GitHubInstallationRepositorySummary | null>;
  verifyBranch(
    installationId: string,
    repositoryId: string,
    owner: string,
    repo: string,
    branch: string
  ): Promise<GitHubBranchSummary>;
}

export interface ImportGitHubRepositoryProjectInput {
  readonly identityUserId: string;
  readonly tenantId: string;
  readonly actorSubject: string;
  readonly organizationId: string;
  readonly installationRecordId: string;
  readonly repositoryId: string;
  readonly name: string;
  readonly branch?: string;
}

export interface ImportedProjectResult {
  readonly project: Project;
  readonly binding: {
    readonly id: string;
    readonly installationRecordId: string;
    readonly repositoryId: string;
    readonly owner: string;
    readonly name: string;
    readonly selectedBranch: string;
    readonly defaultBranch: string;
    readonly status: "active";
  };
}

function normalizeProjectName(value: unknown): string {
  if (typeof value !== "string") {
    throw new WorkspaceGitHubImportError(400, "Project name must be a non-empty string.");
  }
  const trimmed = value.normalize("NFC").trim();
  if (!trimmed || [...trimmed].length > 100 || /[\u0000-\u001f\u007f]/u.test(trimmed)) {
    throw new WorkspaceGitHubImportError(400, "Project name must contain 1 to 100 printable characters.");
  }
  return trimmed;
}

function parsePositiveBigInt(value: string): bigint | null {
  if (!/^[1-9]\d{0,18}$/.test(value)) return null;
  try {
    const parsed = BigInt(value);
    return parsed > 0n && parsed <= 9_223_372_036_854_775_807n ? parsed : null;
  } catch {
    return null;
  }
}

function isWriteConflict(error: unknown): { code: string; target?: string } | null {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return null;
  if (error.code === "P2002" || error.code === "P2034") {
    const meta = error.meta as { target?: unknown } | undefined;
    const target = Array.isArray(meta?.target) ? meta.target.join(",") : typeof meta?.target === "string" ? meta.target : undefined;
    return { code: error.code, ...(target ? { target } : {}) };
  }
  return null;
}

export class WorkspaceGitHubImportService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly discovery: GitHubImportDiscoveryClient,
    private readonly verifier?: GitHubAppInstallationVerifier,
    private readonly lifecycle?: GitHubInstallationLifecycleStore
  ) {}

  async importRepositoryProject(input: ImportGitHubRepositoryProjectInput): Promise<ImportedProjectResult> {
    if (!UUID_PATTERN.test(input.organizationId) || !UUID_PATTERN.test(input.installationRecordId)) {
      throw new WorkspaceGitHubImportError(400, "Valid organizationId and installationRecordId are required.");
    }
    const repositoryBigInt = parsePositiveBigInt(input.repositoryId);
    if (!repositoryBigInt) {
      throw new WorkspaceGitHubImportError(400, "A valid numeric GitHub repositoryId is required.");
    }
    const projectName = normalizeProjectName(input.name);
    let requestedBranch: string | undefined;
    if (input.branch !== undefined) {
      const normalizedBranch = normalizeGitBranchName(input.branch);
      if (!normalizedBranch) {
        throw new WorkspaceGitHubImportError(400, "Selected branch name is invalid.");
      }
      requestedBranch = normalizedBranch;
    }

    // 1. Pre-check active membership and permissions before any GitHub API call.
    const membership = await this.prisma.organizationMember.findFirst({
      where: {
        organizationId: input.organizationId,
        userId: input.identityUserId,
        status: "active",
        user: { is: { status: "active" } },
        organization: { is: { status: "active" } }
      },
      select: { role: true }
    });
    if (!membership || !hasOrganizationPermission(membership.role, "project:read")) {
      throw new WorkspaceGitHubImportError(404, "Organization not found.");
    }
    if (
      !hasOrganizationPermission(membership.role, "project:create") ||
      !hasOrganizationPermission(membership.role, "organization:integrations:manage")
    ) {
      throw new WorkspaceGitHubImportError(403, "Your organization role cannot import GitHub repositories.");
    }

    const installation = await this.prisma.organizationGitHubInstallation.findFirst({
      where: { id: input.installationRecordId, organizationId: input.organizationId },
      select: { id: true, githubInstallationId: true, status: true, githubAccountLogin: true }
    });
    if (!installation) {
      throw new WorkspaceGitHubImportError(404, "GitHub App installation was not found for this organization.");
    }
    if (installation.status === "suspended") {
      throw new WorkspaceGitHubImportError(
        409,
        "This GitHub App installation is suspended on GitHub. Unsuspend it in GitHub settings before importing a repository.",
        { code: "installation_suspended" }
      );
    }
    if (installation.status !== "active") {
      throw new WorkspaceGitHubImportError(
        409,
        "This GitHub App installation has been revoked or disconnected. Reconnect GitHub to continue.",
        { code: "installation_revoked" }
      );
    }

    const existingBinding = await this.prisma.projectGitHubRepository.findFirst({
      where: {
        organizationId: input.organizationId,
        githubRepositoryId: repositoryBigInt,
        status: "active"
      },
      select: {
        id: true,
        projectId: true,
        ownerLogin: true,
        repositoryName: true,
        project: { select: { id: true, name: true } }
      }
    });
    if (existingBinding) {
      throw new WorkspaceGitHubImportError(
        409,
        `Repository '${existingBinding.ownerLogin}/${existingBinding.repositoryName}' is already imported into project '${existingBinding.project.name}'.`,
        {
          code: "repository_already_imported",
          existingProjectId: existingBinding.projectId,
          existingProjectName: existingBinding.project.name
        }
      );
    }

    const existingProject = await this.prisma.project.findFirst({
      where: { organizationId: input.organizationId, name: projectName },
      select: { id: true }
    });
    if (existingProject) {
      throw new WorkspaceGitHubImportError(409, `A project named '${projectName}' already exists in this organization.`);
    }

    // 2. Verify repository and selected branch live against GitHub before opening the DB write transaction.
    const githubInstallationId = installation.githubInstallationId.toString(10);
    let verifiedRepo: GitHubInstallationRepositorySummary | null;
    try {
      verifiedRepo = await this.discovery.verifyRepository(githubInstallationId, input.repositoryId);
    } catch (error) {
      await this.syncIfInstallationUnavailable(githubInstallationId, error);
      if (error instanceof WorkspaceGitHubImportError) throw error;
      const code = (error as { code?: string })?.code;
      if (code === "not_found" || code === "forbidden") {
        throw new WorkspaceGitHubImportError(
          409,
          "GitHub no longer grants this installation access to the selected repository.",
          { code: "repository_access_revoked" }
        );
      }
      throw new WorkspaceGitHubImportError(502, "Could not verify repository access with GitHub. Please try again.");
    }
    if (!verifiedRepo) {
      throw new WorkspaceGitHubImportError(
        409,
        "GitHub no longer grants this installation access to the selected repository.",
        { code: "repository_access_revoked" }
      );
    }

    if (verifiedRepo.disabled) {
      throw new WorkspaceGitHubImportError(409, "The selected GitHub repository is disabled.");
    }
    const defaultBranch = normalizeGitBranchName(verifiedRepo.defaultBranch);
    if (!defaultBranch) {
      throw new WorkspaceGitHubImportError(502, "GitHub returned an invalid default branch name for this repository.");
    }
    const selectedBranch = requestedBranch ?? defaultBranch;

    try {
      await this.discovery.verifyBranch(
        githubInstallationId,
        verifiedRepo.id,
        verifiedRepo.owner,
        verifiedRepo.name,
        selectedBranch
      );
    } catch (error) {
      if (error instanceof WorkspaceGitHubImportError) throw error;
      const code = (error as { code?: string })?.code;
      if (code === "branch_not_found") {
        throw new WorkspaceGitHubImportError(
          404,
          `Branch '${selectedBranch}' was not found on '${verifiedRepo.owner}/${verifiedRepo.name}'. Refresh branches and select an existing branch.`,
          { code: "branch_not_found", selectedBranch }
        );
      }
      if (code === "empty_repository") {
        throw new WorkspaceGitHubImportError(
          409,
          `Repository '${verifiedRepo.owner}/${verifiedRepo.name}' has no commits or branches yet. Push an initial commit before importing.`,
          { code: "empty_repository" }
        );
      }
      if (code === "not_found" || code === "forbidden") {
        await this.syncIfInstallationUnavailable(githubInstallationId, error);
        throw new WorkspaceGitHubImportError(
          409,
          "GitHub access to this repository or installation changed. Refresh and verify access.",
          { code: "repository_access_revoked" }
        );
      }
      throw new WorkspaceGitHubImportError(502, "Could not verify the selected branch with GitHub.");
    }

    // 3. Atomically create the unconfigured Project, approved Adoption, active Binding, and audit records.
    const now = new Date();
    const projectId = randomUUID();
    const adoptionId = randomUUID();
    const bindingId = randomUUID();
    const repositoryUrl = `https://github.com/${verifiedRepo.owner}/${verifiedRepo.name}`;
    const idempotencyKey = `github-import:${projectId}`;
    const requestHash = createHash("sha256")
      .update(JSON.stringify({
        organizationId: input.organizationId,
        projectId,
        installationRecordId: installation.id,
        repositoryId: verifiedRepo.id,
        selectedBranch
      }))
      .digest("hex");

    try {
      return await this.prisma.$transaction(async (tx) => {
        const lockedRows = await tx.$queryRaw<Array<{ role: string | null }>>`
          SELECT public.cloudpilot_lock_active_actor_for_update(${input.organizationId}::uuid, ${input.identityUserId}::uuid) AS role
        `;
        const role = lockedRows[0]?.role ?? null;
        if (
          !role ||
          !hasOrganizationPermission(role, "project:create") ||
          !hasOrganizationPermission(role, "organization:integrations:manage")
        ) {
          throw new WorkspaceGitHubImportError(403, "Organization membership or permissions changed before import completed.");
        }

        const currentInstallation = await tx.organizationGitHubInstallation.findFirst({
          where: { id: installation.id, organizationId: input.organizationId },
          select: { id: true, status: true, githubInstallationId: true }
        });
        if (!currentInstallation || currentInstallation.status !== "active") {
          throw new WorkspaceGitHubImportError(409, "The GitHub App installation is no longer active.", {
            code: "installation_inactive"
          });
        }

        const duplicateRepo = await tx.projectGitHubRepository.findFirst({
          where: { organizationId: input.organizationId, githubRepositoryId: repositoryBigInt, status: "active" },
          select: { projectId: true, project: { select: { name: true } } }
        });
        if (duplicateRepo) {
          throw new WorkspaceGitHubImportError(
            409,
            `Repository '${verifiedRepo.owner}/${verifiedRepo.name}' is already imported into project '${duplicateRepo.project.name}'.`,
            {
              code: "repository_already_imported",
              existingProjectId: duplicateRepo.projectId,
              existingProjectName: duplicateRepo.project.name
            }
          );
        }

        const duplicateName = await tx.project.findFirst({
          where: { organizationId: input.organizationId, name: projectName },
          select: { id: true }
        });
        if (duplicateName) {
          throw new WorkspaceGitHubImportError(409, `A project named '${projectName}' already exists in this organization.`);
        }

        const project = await tx.project.create({
          data: {
            id: projectId,
            tenantId: input.tenantId,
            organizationId: input.organizationId,
            name: projectName,
            repositoryUrl,
            expectedModel: Prisma.DbNull,
            targetConfig: Prisma.DbNull
          }
        });

        await tx.projectOrganizationAdoption.create({
          data: {
            id: adoptionId,
            tenantId: input.tenantId,
            projectId: project.id,
            organizationId: input.organizationId,
            requestedByIdentityUserId: input.identityUserId,
            approvedByIdentityUserId: input.identityUserId,
            status: "approved",
            approvedAt: now,
            idempotencyKey,
            requestHash,
            provenance: {
              source: "github_repository_import",
              installationRecordId: installation.id,
              githubRepositoryId: verifiedRepo.id,
              selectedBranch,
              defaultBranch
            }
          },
          select: { id: true }
        });

        const createdBinding = await tx.projectGitHubRepository.create({
          data: {
            id: bindingId,
            tenantId: input.tenantId,
            organizationId: input.organizationId,
            projectId: project.id,
            installationRecordId: installation.id,
            githubRepositoryId: repositoryBigInt,
            ownerLogin: verifiedRepo.owner,
            repositoryName: verifiedRepo.name,
            selectedBranch,
            defaultBranch,
            status: "active",
            connectedByIdentityUserId: input.identityUserId
          },
          select: {
            id: true,
            installationRecordId: true,
            githubRepositoryId: true,
            ownerLogin: true,
            repositoryName: true,
            selectedBranch: true,
            defaultBranch: true,
            status: true
          }
        });

        await tx.auditEvent.create({
          data: {
            tenantId: input.tenantId,
            organizationId: input.organizationId,
            projectId: project.id,
            actorIdentityUserId: input.identityUserId,
            adoptionId,
            actorId: input.actorSubject,
            action: "PROJECT_CREATED",
            resourceType: "project",
            resourceId: project.id,
            metadataJson: {
              name: project.name,
              organizationId: input.organizationId,
              importSource: "github",
              githubRepositoryId: verifiedRepo.id,
              repository: `${verifiedRepo.owner}/${verifiedRepo.name}`,
              selectedBranch,
              defaultBranch
            }
          }
        });

        await tx.organizationAuditEvent.create({
          select: { id: true },
          data: {
            organizationId: input.organizationId,
            tenantId: input.tenantId,
            projectId: project.id,
            adoptionId,
            actorType: "user",
            actorUserId: input.identityUserId,
            action: "GITHUB_REPOSITORY_PROJECT_IMPORTED",
            targetType: "project",
            targetId: project.id,
            metadata: {
              projectName: project.name,
              installationRecordId: installation.id,
              githubRepositoryId: verifiedRepo.id,
              repository: `${verifiedRepo.owner}/${verifiedRepo.name}`,
              selectedBranch,
              defaultBranch
            }
          }
        });

        return {
          project,
          binding: {
            id: createdBinding.id,
            installationRecordId: createdBinding.installationRecordId,
            repositoryId: createdBinding.githubRepositoryId.toString(10),
            owner: createdBinding.ownerLogin,
            name: createdBinding.repositoryName,
            selectedBranch: createdBinding.selectedBranch ?? selectedBranch,
            defaultBranch: createdBinding.defaultBranch ?? defaultBranch,
            status: "active" as const
          }
        };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (error instanceof WorkspaceGitHubImportError) throw error;
      const conflict = isWriteConflict(error);
      if (conflict) {
        if (conflict.target?.includes("github_repository_id")) {
          throw new WorkspaceGitHubImportError(
            409,
            `Repository '${verifiedRepo.owner}/${verifiedRepo.name}' is already imported in this organization.`,
            { code: "repository_already_imported" }
          );
        }
        throw new WorkspaceGitHubImportError(
          409,
          `A project named '${projectName}' already exists or conflicted concurrently.`
        );
      }
      throw error;
    }
  }

  private async syncIfInstallationUnavailable(githubInstallationId: string, originalError: unknown): Promise<void> {
    if (!this.verifier || !this.lifecycle) return;
    const code = (originalError as { code?: string })?.code;
    if (code !== "not_found" && code !== "forbidden") return;
    try {
      await this.verifier.verify(githubInstallationId);
    } catch (verifyErr) {
      const verifyCode = (verifyErr as { code?: string })?.code;
      if (verifyCode === "installation_suspended") {
        await this.lifecycle.syncInstallationStatus({
          githubInstallationId,
          status: "suspended",
          auditAction: "GITHUB_INSTALLATION_SUSPENDED",
          actorSystemId: "github-sync",
          metadata: { source: "project_import_preflight" }
        }).catch(() => undefined);
        throw new WorkspaceGitHubImportError(
          409,
          "This GitHub App installation is suspended on GitHub. Unsuspend it in GitHub settings before importing.",
          { code: "installation_suspended" }
        );
      }
      if (verifyCode === "installation_not_found") {
        await this.lifecycle.syncInstallationStatus({
          githubInstallationId,
          status: "revoked",
          auditAction: "GITHUB_INSTALLATION_REVOKED",
          actorSystemId: "github-sync",
          metadata: { source: "project_import_preflight" }
        }).catch(() => undefined);
        throw new WorkspaceGitHubImportError(
          409,
          "This GitHub App installation was uninstalled or revoked on GitHub. Reconnect GitHub to continue.",
          { code: "installation_revoked" }
        );
      }
    }
  }
}
