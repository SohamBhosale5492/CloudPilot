import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";

export interface PullRequestResumeTarget {
  branchName: string;
  commitSha: string;
}

export interface ReplacementReview {
  proposalId: string;
  artifactHash: string;
  baseRef: string;
  baseCommitSha: string;
  resumePullRequest?: PullRequestResumeTarget;
}

export function remediationBranchName(proposalId: string, artifactHash: string): string {
  const digest = createHash("sha256").update(`${proposalId}\0${artifactHash}`, "utf8").digest("hex");
  return `cloudpilot/remediation/${digest.slice(0, 40)}`;
}

export function replacementReview(plan: unknown): ReplacementReview | undefined {
  return (plan as { replacement?: ReplacementReview } | null)?.replacement;
}

export async function lockRemediationIdentity(tx: Prisma.TransactionClient, organizationId: string,
  repositoryId: bigint, filePath: string, requirementId: string): Promise<void> {
  const key = JSON.stringify(["cloudpilot-remediation-v1", organizationId, repositoryId.toString(), filePath, requirementId]);
  // The outer SELECT avoids decoding the PostgreSQL void return type.
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

function blockingPeerCondition(input: {
  organizationId: Prisma.Sql; repositoryId: Prisma.Sql; requirementId: Prisma.Sql; filePath: Prisma.Sql;
  attemptId: Prisma.Sql; reviewedPredecessorId: Prisma.Sql;
  resumeBranchName?: Prisma.Sql; resumeCommitSha?: Prisma.Sql;
}): Prisma.Sql {
  const resumeBranch = input.resumeBranchName ?? Prisma.sql`NULL::text`;
  const resumeCommit = input.resumeCommitSha ?? Prisma.sql`NULL::text`;
  return Prisma.sql`
    peer.organization_id = ${input.organizationId} AND peer.github_repository_id = ${input.repositoryId}
      AND peer.id IS DISTINCT FROM ${input.attemptId}
      AND NOT (
        (peer.id IS NOT DISTINCT FROM ${input.reviewedPredecessorId}
          AND peer.status = 'failed' AND prior.status IS NOT DISTINCT FROM 'reconciliation_resolved'
          AND prior.reconciliation_outcome IS NOT DISTINCT FROM 'failed')
        OR (${resumeBranch} IS NOT NULL AND ${resumeCommit} IS NOT NULL
          AND ${input.reviewedPredecessorId} IS NOT NULL
          AND peer.status = 'failed' AND peer.pr_number IS NULL AND peer.lease_token IS NULL
          AND prior.status IS NOT DISTINCT FROM 'reconciliation_resolved'
          AND prior.reconciliation_outcome IS NOT DISTINCT FROM 'failed'
          AND prior.pull_request_number IS NULL
          AND prior.lease_token_hash IS NULL AND prior.reconciliation_lease_hash IS NULL AND prior.recovery_lease_hash IS NULL
          AND prior.branch_name = ${resumeBranch} AND prior.commit_sha = ${resumeCommit}
          AND NOT EXISTS (SELECT 1 FROM remediation_execution_events pr_ev WHERE pr_ev.execution_id = prior.id
            AND ((pr_ev.event_type = 'remote_result_verified' AND pr_ev.stage = 'pull_request') OR pr_ev.stage = 'pull_request_close')))
      )
      AND peer.plan_snapshot #>> '{finding,requirementId}' = ${input.requirementId}
      AND peer.plan_snapshot #>> '{patch,filePath}' = ${input.filePath}
      AND (peer.approval_state = 'pending' OR peer.status IN ('running', 'open', 'merged')
        OR (peer.status = 'pending' AND peer.approval_state = 'approved')
        OR prior.status IN ('manual_review_required', 'reconciliation_in_progress')
        OR peer.lease_token IS NOT NULL OR prior.lease_token_hash IS NOT NULL
        OR EXISTS (SELECT 1 FROM remediation_execution_events event WHERE event.execution_id = prior.id
          AND event.event_type IN ('request_intent', 'remote_result_verified')))
  `;
}

/** A scan-independent identity. Binding changes cannot bypass exclusion for the same repository. */
export function blockingRemediationAttempt(input: {
  organizationId: Prisma.Sql; repositoryId: Prisma.Sql; requirementId: Prisma.Sql; filePath: Prisma.Sql;
  attemptId: Prisma.Sql; reviewedPredecessorId: Prisma.Sql;
  resumeBranchName?: Prisma.Sql; resumeCommitSha?: Prisma.Sql;
}): Prisma.Sql {
  return Prisma.sql`(${input.requirementId} IS NOT NULL AND ${input.filePath} IS NOT NULL AND EXISTS (
    SELECT 1 FROM remediations peer
    LEFT JOIN remediation_executions prior ON prior.remediation_id = peer.id AND prior.tenant_id = peer.tenant_id
      AND prior.organization_id = peer.organization_id AND prior.project_id = peer.project_id
    WHERE ${blockingPeerCondition(input)}
  ))`;
}

export function findBlockingRemediationAttempt(input: {
  organizationId: Prisma.Sql; repositoryId: Prisma.Sql; requirementId: Prisma.Sql; filePath: Prisma.Sql;
  attemptId: Prisma.Sql; reviewedPredecessorId: Prisma.Sql;
  resumeBranchName?: Prisma.Sql; resumeCommitSha?: Prisma.Sql;
}): Prisma.Sql {
  return Prisma.sql`
    SELECT peer.id, peer.status, peer.approval_state,
      COALESCE(peer.pr_url, prior.pull_request_url) AS pull_request_url,
      COALESCE(peer.pr_number, prior.pull_request_number) AS pull_request_number
    FROM remediations peer
    LEFT JOIN remediation_executions prior ON prior.remediation_id = peer.id AND prior.tenant_id = peer.tenant_id
      AND prior.organization_id = peer.organization_id AND prior.project_id = peer.project_id
    WHERE ${blockingPeerCondition(input)}
    ORDER BY peer.created_at DESC, peer.id DESC
    LIMIT 1
  `;
}
