import { Prisma, PrismaClient } from "@prisma/client";
import { hasOrganizationPermission } from "./permissions.js";
import { normalizeGitBranchName } from "../github/branch-validation.js";
import { GitHubInstallationRepositoryClient, RepositoryDiscoveryError } from "../github/repository-discovery.js";

export class ProjectGitHubBindingError extends Error {
  constructor(readonly code: "not_found" | "forbidden" | "conflict" | "invalid" | "unavailable" | "archived" | "active_execution" | "branch_not_found" | "empty_repository") {
    super(code);
  }
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ID = /^[1-9]\d{0,18}$/;
function isConflict(e: unknown): boolean { return e instanceof Prisma.PrismaClientKnownRequestError && (e.code === "P2002" || e.code === "P2034"); }

export class ProjectGitHubBindingService {
  constructor(private prisma: PrismaClient, private github: GitHubInstallationRepositoryClient) {}
  async bind(input: {
    identityUserId: string;
    tenantId: string;
    organizationId: string;
    projectId: string;
    installationRecordId: string;
    repositoryId: string;
    branch?: string;
  }) {
    if (!UUID.test(input.organizationId) || !UUID.test(input.installationRecordId) || !ID.test(input.repositoryId)) {
      throw new ProjectGitHubBindingError("invalid");
    }
    let requestedBranch: string | undefined;
    if (input.branch !== undefined) {
      const normalized = normalizeGitBranchName(input.branch);
      if (!normalized) throw new ProjectGitHubBindingError("invalid");
      requestedBranch = normalized;
    }
    const context = await this.authorize(input, "organization:integrations:manage");
    if (context.archived) throw new ProjectGitHubBindingError("archived");
    let repo;
    try {
      repo = await this.github.verifyRepository(String(context.installation.githubInstallationId), input.repositoryId);
    } catch (e) {
      if (e instanceof RepositoryDiscoveryError) throw new ProjectGitHubBindingError("unavailable");
      throw e;
    }
    if (!repo) throw new ProjectGitHubBindingError("not_found");
    if (repo.disabled) throw new ProjectGitHubBindingError("conflict");

    const defaultBranch = normalizeGitBranchName(repo.defaultBranch);
    const selectedBranch = requestedBranch ?? defaultBranch;
    if (selectedBranch && typeof (this.github as { verifyBranch?: unknown }).verifyBranch === "function") {
      try {
        await this.github.verifyBranch(
          String(context.installation.githubInstallationId),
          repo.id,
          repo.owner,
          repo.name,
          selectedBranch
        );
      } catch (e) {
        if (e instanceof RepositoryDiscoveryError) {
          if (e.code === "branch_not_found") throw new ProjectGitHubBindingError("branch_not_found");
          if (e.code === "empty_repository") throw new ProjectGitHubBindingError("empty_repository");
          throw new ProjectGitHubBindingError("unavailable");
        }
        throw e;
      }
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        const fresh = await this.authorize(input, "organization:integrations:manage", tx);
        if (fresh.archived) throw new ProjectGitHubBindingError("archived");
        if (fresh.installation.githubInstallationId !== context.installation.githubInstallationId) {
          throw new ProjectGitHubBindingError("conflict");
        }
        const binding = await tx.projectGitHubRepository.create({
          data: {
            tenantId: input.tenantId,
            organizationId: input.organizationId,
            projectId: input.projectId,
            installationRecordId: input.installationRecordId,
            githubRepositoryId: BigInt(repo.id),
            ownerLogin: repo.owner,
            repositoryName: repo.name,
            selectedBranch,
            defaultBranch,
            connectedByIdentityUserId: input.identityUserId,
            status: "active"
          },
          select: {
            id: true,
            tenantId: true,
            organizationId: true,
            projectId: true,
            installationRecordId: true,
            githubRepositoryId: true,
            ownerLogin: true,
            repositoryName: true,
            selectedBranch: true,
            defaultBranch: true,
            status: true,
            createdAt: true
          }
        });
        await tx.organizationAuditEvent.create({
          data: {
            organizationId: input.organizationId,
            tenantId: input.tenantId,
            projectId: input.projectId,
            actorType: "user",
            actorUserId: input.identityUserId,
            action: "GITHUB_REPOSITORY_BOUND",
            targetType: "project_github_repository",
            targetId: binding.id,
            metadata: {
              projectId: input.projectId,
              installationRecordId: input.installationRecordId,
              repositoryId: repo.id,
              owner: repo.owner,
              name: repo.name,
              ...(selectedBranch ? { selectedBranch } : {}),
              ...(defaultBranch ? { defaultBranch } : {})
            } as Prisma.InputJsonValue
          },
          select: { id: true }
        });
        return binding;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (e) {
      if (e instanceof ProjectGitHubBindingError) throw e;
      if (isConflict(e)) throw new ProjectGitHubBindingError("conflict");
      throw e;
    }
  }
  async current(input: { identityUserId: string; tenantId: string; organizationId: string; projectId: string }) {
    if (!UUID.test(input.organizationId)) throw new ProjectGitHubBindingError("not_found");
    await this.authorize(input, "organization:integrations");
    const row = await this.prisma.projectGitHubRepository.findFirst({
      where: { tenantId: input.tenantId, organizationId: input.organizationId, projectId: input.projectId, status: "active" },
      select: {
        id: true,
        installationRecordId: true,
        githubRepositoryId: true,
        ownerLogin: true,
        repositoryName: true,
        selectedBranch: true,
        defaultBranch: true,
        status: true,
        createdAt: true,
        updatedAt: true
      }
    });
    return row;
  }
  async disconnect(input:{identityUserId:string;tenantId:string;organizationId:string;projectId:string}){
    if(!UUID.test(input.organizationId))throw new ProjectGitHubBindingError("not_found");
    const initialAuth=await this.authorize(input,"organization:integrations:manage");
    if(initialAuth.archived)throw new ProjectGitHubBindingError("archived");
    try{return await this.prisma.$transaction(async tx=>{
      const freshAuth=await this.authorize(input,"organization:integrations:manage",tx);
      if(freshAuth.archived)throw new ProjectGitHubBindingError("archived");
      const row=await tx.projectGitHubRepository.findFirst({where:{tenantId:input.tenantId,organizationId:input.organizationId,projectId:input.projectId,status:"active"},select:{id:true,githubRepositoryId:true,ownerLogin:true,repositoryName:true}});
      if(!row)throw new ProjectGitHubBindingError("not_found");
      const activeExecutions=await tx.$queryRaw<Array<{active_id:string}>>`
        SELECT r.id AS active_id
        FROM remediations r
        LEFT JOIN remediation_executions e
          ON e.remediation_id = r.id
         AND e.tenant_id = r.tenant_id
        WHERE r.repository_binding_id = ${row.id}::uuid
          AND (
            r.status = 'running'
            OR r.lease_token IS NOT NULL
            OR e.status IN ('queued', 'execution_started', 'commit_verified', 'branch_verified', 'draft_pr_verified', 'manual_review_required', 'reconciliation_in_progress')
            OR e.lease_token_hash IS NOT NULL
            OR e.recovery_lease_hash IS NOT NULL
            OR e.reconciliation_lease_hash IS NOT NULL
            OR e.retry_eligible_at IS NOT NULL
          )
        LIMIT 1
      `;
      if(activeExecutions.length>0)throw new ProjectGitHubBindingError("active_execution");
      const now=new Date();
      const updated=await tx.projectGitHubRepository.updateMany({where:{id:row.id,tenantId:input.tenantId,organizationId:input.organizationId,projectId:input.projectId,status:"active"},data:{status:"disconnected",disconnectedAt:now}});
      if(updated.count!==1)throw new ProjectGitHubBindingError("conflict");

      // Approval is tied to this immutable binding. Preserve the decision fields
      // as history, and invalidate only unclaimed pending/approved proposals in the same transaction.
      await this.invalidateUnclaimedProposals(tx, row.id, input, now, "repository_binding_disconnected");
      await tx.organizationAuditEvent.create({data:{organizationId:input.organizationId,tenantId:input.tenantId,projectId:input.projectId,actorType:"user",actorUserId:input.identityUserId,action:"GITHUB_REPOSITORY_DISCONNECTED",targetType:"project_github_repository",targetId:row.id,metadata:{repositoryId:String(row.githubRepositoryId),owner:row.ownerLogin,name:row.repositoryName} as Prisma.InputJsonValue},select:{id:true}});
      return{id:row.id,status:"disconnected" as const};
    },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});}catch(e){if(e instanceof ProjectGitHubBindingError)throw e;if(isConflict(e))throw new ProjectGitHubBindingError("conflict");throw e;}
  }

  /**
   * Atomically updates the selected branch of an active repository binding without disconnecting
   * the repository or losing scan/finding history, while invalidating stale unclaimed proposals.
   */
  async updateBranch(input: {
    identityUserId: string;
    tenantId: string;
    organizationId: string;
    projectId: string;
    branch: string;
  }) {
    if (!UUID.test(input.organizationId)) throw new ProjectGitHubBindingError("not_found");
    const requestedBranch = normalizeGitBranchName(input.branch);
    if (!requestedBranch) throw new ProjectGitHubBindingError("invalid");

    const context = await this.authorize(input, "organization:integrations:manage");
    if (context.archived) throw new ProjectGitHubBindingError("archived");

    const existing = await this.prisma.projectGitHubRepository.findFirst({
      where: { tenantId: input.tenantId, organizationId: input.organizationId, projectId: input.projectId, status: "active" },
      select: {
        id: true,
        installationRecordId: true,
        githubRepositoryId: true,
        ownerLogin: true,
        repositoryName: true,
        selectedBranch: true,
        defaultBranch: true,
        status: true,
        createdAt: true,
        updatedAt: true,
        installation: { select: { githubInstallationId: true, status: true } }
      }
    });
    if (!existing) throw new ProjectGitHubBindingError("not_found");
    if (existing.installation.status !== "active") throw new ProjectGitHubBindingError("conflict");

    let repo;
    try {
      repo = await this.github.verifyRepository(String(existing.installation.githubInstallationId), String(existing.githubRepositoryId));
    } catch (e) {
      if (e instanceof RepositoryDiscoveryError) throw new ProjectGitHubBindingError("unavailable");
      throw e;
    }
    if (!repo) throw new ProjectGitHubBindingError("not_found");
    if (repo.disabled) throw new ProjectGitHubBindingError("conflict");

    if (typeof (this.github as { verifyBranch?: unknown }).verifyBranch === "function") {
      try {
        await this.github.verifyBranch(
          String(existing.installation.githubInstallationId),
          repo.id,
          repo.owner,
          repo.name,
          requestedBranch
        );
      } catch (e) {
        if (e instanceof RepositoryDiscoveryError) {
          if (e.code === "branch_not_found") throw new ProjectGitHubBindingError("branch_not_found");
          if (e.code === "empty_repository") throw new ProjectGitHubBindingError("empty_repository");
          throw new ProjectGitHubBindingError("unavailable");
        }
        throw e;
      }
    }

    const freshDefaultBranch = normalizeGitBranchName(repo.defaultBranch) ?? existing.defaultBranch ?? null;
    if (existing.selectedBranch === requestedBranch && existing.defaultBranch === freshDefaultBranch) {
      const { installation: _inst, ...cleanExisting } = existing;
      return { binding: cleanExisting, changed: false as const };
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        const freshAuth = await this.authorize(
          { ...input, installationRecordId: existing.installationRecordId },
          "organization:integrations:manage",
          tx
        );
        if (freshAuth.archived) throw new ProjectGitHubBindingError("archived");

        const row = await tx.projectGitHubRepository.findFirst({
          where: { tenantId: input.tenantId, organizationId: input.organizationId, projectId: input.projectId, status: "active" },
          select: {
            id: true,
            installationRecordId: true,
            githubRepositoryId: true,
            ownerLogin: true,
            repositoryName: true,
            selectedBranch: true,
            defaultBranch: true,
            status: true,
            createdAt: true,
            updatedAt: true
          }
        });
        if (!row) throw new ProjectGitHubBindingError("not_found");
        if (row.id !== existing.id || row.installationRecordId !== existing.installationRecordId || row.githubRepositoryId !== existing.githubRepositoryId) {
          throw new ProjectGitHubBindingError("conflict");
        }

        await this.assertNoActiveExecutions(tx, row.id);

        if (row.selectedBranch === requestedBranch && row.defaultBranch === freshDefaultBranch) {
          return { binding: row, changed: false as const };
        }

        const now = new Date();
        const updated = await tx.projectGitHubRepository.updateMany({
          where: {
            id: row.id,
            tenantId: input.tenantId,
            organizationId: input.organizationId,
            projectId: input.projectId,
            status: "active",
            selectedBranch: row.selectedBranch
          },
          data: { selectedBranch: requestedBranch, defaultBranch: freshDefaultBranch, updatedAt: now }
        });
        if (updated.count !== 1) throw new ProjectGitHubBindingError("conflict");

        if (row.selectedBranch !== requestedBranch) {
          await this.invalidateUnclaimedProposals(tx, row.id, input, now, "repository_branch_changed");
        }

        await tx.organizationAuditEvent.create({
          data: {
            organizationId: input.organizationId,
            tenantId: input.tenantId,
            projectId: input.projectId,
            actorType: "user",
            actorUserId: input.identityUserId,
            action: "GITHUB_REPOSITORY_BRANCH_UPDATED",
            targetType: "project_github_repository",
            targetId: row.id,
            metadata: {
              projectId: input.projectId,
              installationRecordId: row.installationRecordId,
              repositoryId: String(row.githubRepositoryId),
              owner: row.ownerLogin,
              name: row.repositoryName,
              previousBranch: row.selectedBranch,
              selectedBranch: requestedBranch,
              ...(freshDefaultBranch ? { defaultBranch: freshDefaultBranch } : {})
            } as Prisma.InputJsonValue
          },
          select: { id: true }
        });

        const refreshed = await tx.projectGitHubRepository.findFirst({
          where: { id: row.id, status: "active" },
          select: {
            id: true,
            installationRecordId: true,
            githubRepositoryId: true,
            ownerLogin: true,
            repositoryName: true,
            selectedBranch: true,
            defaultBranch: true,
            status: true,
            createdAt: true,
            updatedAt: true
          }
        });
        if (!refreshed) throw new ProjectGitHubBindingError("conflict");
        return { binding: refreshed, changed: true as const };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (e) {
      if (e instanceof ProjectGitHubBindingError) throw e;
      if (isConflict(e)) throw new ProjectGitHubBindingError("conflict");
      throw e;
    }
  }

  private async assertNoActiveExecutions(tx: Prisma.TransactionClient, bindingId: string): Promise<void> {
    const activeExecutions = await tx.$queryRaw<Array<{ active_id: string }>>`
      SELECT r.id AS active_id
      FROM remediations r
      LEFT JOIN remediation_executions e
        ON e.remediation_id = r.id
       AND e.tenant_id = r.tenant_id
      WHERE r.repository_binding_id = ${bindingId}::uuid
        AND (
          r.status = 'running'
          OR r.lease_token IS NOT NULL
          OR e.status IN ('queued', 'execution_started', 'commit_verified', 'branch_verified', 'draft_pr_verified', 'manual_review_required', 'reconciliation_in_progress')
          OR e.lease_token_hash IS NOT NULL
          OR e.recovery_lease_hash IS NOT NULL
          OR e.reconciliation_lease_hash IS NOT NULL
          OR e.retry_eligible_at IS NOT NULL
        )
      LIMIT 1
    `;
    if (activeExecutions.length > 0) throw new ProjectGitHubBindingError("active_execution");
  }

  private async invalidateUnclaimedProposals(
    tx: Prisma.TransactionClient,
    bindingId: string,
    input: { identityUserId: string; tenantId: string; organizationId: string; projectId: string },
    now: Date,
    reason: string
  ): Promise<void> {
    const proposals = await tx.$queryRaw<Array<{ id: string; plan_hash: string | null }>>`
      SELECT id, plan_hash FROM remediations
      WHERE repository_binding_id=${bindingId}::uuid
        AND lease_token IS NULL
        AND ((approval_state='pending' AND status='pending_approval') OR (approval_state='approved' AND status='pending'))
        AND NOT EXISTS (
          SELECT 1 FROM remediation_executions e
          WHERE e.remediation_id = remediations.id AND e.tenant_id = remediations.tenant_id
        )
      FOR UPDATE
    `;
    if (proposals.length === 0) return;
    const invalidated = await tx.$queryRaw<Array<{ id: string }>>`
      UPDATE remediations SET approval_state='invalidated', invalidated_by_identity_user_id=${input.identityUserId}::uuid,
        invalidated_at=${now}, updated_at=${now}
      WHERE id IN (${Prisma.join(proposals.map((p) => Prisma.sql`${p.id}`))})
        AND repository_binding_id=${bindingId}::uuid
        AND lease_token IS NULL
        AND ((approval_state='pending' AND status='pending_approval') OR (approval_state='approved' AND status='pending'))
      RETURNING id
    `;
    if (invalidated.length !== proposals.length) throw new ProjectGitHubBindingError("conflict");
    for (const proposal of proposals) {
      await tx.organizationAuditEvent.create({
        data: {
          organizationId: input.organizationId,
          tenantId: input.tenantId,
          projectId: input.projectId,
          actorType: "user",
          actorUserId: input.identityUserId,
          action: "REMEDIATION_PROPOSAL_INVALIDATED",
          targetType: "remediation",
          targetId: proposal.id,
          metadata: { reason, repositoryBindingId: bindingId, planHash: proposal.plan_hash } as Prisma.InputJsonValue
        },
        select: { id: true }
      });
    }
  }
  private async authorize(input:{identityUserId:string;tenantId:string;organizationId:string;projectId:string;installationRecordId?:string},permission:"organization:integrations"|"organization:integrations:manage",tx:Prisma.TransactionClient|PrismaClient=this.prisma){
    const membership=await tx.organizationMember.findFirst({where:{organizationId:input.organizationId,userId:input.identityUserId,status:"active",user:{is:{status:"active"}},organization:{is:{status:"active"}}},select:{role:true}});if(!membership||!hasOrganizationPermission(membership.role,permission))throw new ProjectGitHubBindingError("not_found");
    const project=await tx.project.findFirst({where:{id:input.projectId,tenantId:input.tenantId,organizationId:input.organizationId},select:{id:true,archivedAt:true}});if(!project)throw new ProjectGitHubBindingError("not_found");
    const adoption=await tx.projectOrganizationAdoption.findFirst({where:{tenantId:input.tenantId,organizationId:input.organizationId,projectId:input.projectId,status:"approved"},select:{id:true}});if(!adoption)throw new ProjectGitHubBindingError("not_found");
    let installation:{githubInstallationId:bigint;status:string}|null=null;if(input.installationRecordId){installation=await tx.organizationGitHubInstallation.findFirst({where:{id:input.installationRecordId,organizationId:input.organizationId},select:{githubInstallationId:true,status:true}});if(!installation||installation.status!=="active")throw new ProjectGitHubBindingError("not_found");}
    return {installation:installation!, archived:Boolean((project as {archivedAt?:Date|null}).archivedAt)};
  }
}
