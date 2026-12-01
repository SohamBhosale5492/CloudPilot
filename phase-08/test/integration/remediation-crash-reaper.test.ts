import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { Prisma, PrismaClient } from "@prisma/client";
import { parsePhase08AcceptanceDatabase } from "./acceptance-database.js";
import { RemediationJobRepository } from "../../src/jobs/remediation-repo.js";
import { PrismaRemediationExecutionLifecycle } from "../../src/jobs/remediation-execution-lifecycle.js";
import { GITHUB_ARTIFACT_WRITER_PERMISSIONS, GITHUB_DRAFT_PR_PERMISSIONS,
  type GitHubInstallationToken } from "../../src/github/app-token-service.js";
import { GitHubExecutionCapabilityService } from "../../src/github/github-execution-capability.js";
import { ArtifactOnlyGitHubWriter } from "../../src/remediation/artifact-only-github-writer.js";
import { ArtifactOnlyGitHubDraftPrPublisher } from "../../src/remediation/artifact-only-github-draft-pr-publisher.js";
import { ArtifactOnlyExecutionOrchestrator } from "../../src/remediation/artifact-only-execution-orchestrator.js";
import { renderExecutionArtifact, type ArtifactScope } from "../../src/remediation/execution-artifact.js";
import { TrustedClaimExecutionContextService } from "../../src/remediation/trusted-claim-execution-context.js";
import { RemediationExecutionPersistenceService } from "../../src/remediation/remediation-execution-persistence.js";
import type { RemediationLease } from "../../src/jobs/remediation-repo.js";
import { planRemediation } from "../../../phase-07/src/remediation/planner.js";
import { PrismaRemediationProposalRepository, RemediationProposalError } from "../../src/api/remediation-proposal-repo.js";
import { RemediationReconciliationApiRoutes } from "../../src/api/remediation-reconciliation-api.js";
import { GitHubTrustedRepositorySnapshotReader } from "../../src/github/trusted-repository-snapshot-reader.js";

/*
 * Reliability Phase 1: crash matrix.
 *
 * Real production persistence, orchestrator, writer, publisher and lease reaper run against the isolated
 * Phase 08 acceptance PostgreSQL database. GitHub is a deterministic in-memory fake; no network is used.
 * Every scenario runs inside one Serializable transaction that is always rolled back, so nothing persists.
 *
 * A "crash" is modelled by a kill switch: from the crash point on, the dying process can neither reach
 * PostgreSQL nor GitHub. A "restart" is a fresh set of services over the same transaction. Lease
 * expiration is simulated by moving lease_expires_at before NOW() (which is frozen at transaction start),
 * so no sleeping or wall-clock dependence is involved.
 *
 * What this rollback-contained design CAN prove:
 * - Real PostgreSQL SQL queries, constraints, triggers, UUID/bigint casts, and state-machine transitions
 *   in RemediationJobRepository and RemediationExecutionPersistenceService execute against the real schema.
 * - Exact ordering: request_intent rows are written before GitHub HTTP calls, and remote_result_verified
 *   rows are written after; an interrupted process leaves those prior events visible to the restarted reaper.
 * - Restarted services and claimNextPending/reclaimExpiredLeases enforce lease fencing and idempotency.
 *
 * What this rollback-contained design CANNOT prove:
 * - PostgreSQL rollback of an interrupted multi-statement persistence transaction (killableClient flattens
 *   nested $transaction calls onto the outer tx; HTTP crashes occur outside DB transactions).
 * - Multi-connection / multi-process lock contention, MVCC visibility across separate connections, or
 *   OS-level SIGKILL / WAL crash recovery.
 */

const replacementUrl = process.env.CLOUDPILOT_REPLACEMENT_TEST_DATABASE_URL;
const replacementDatabase = replacementUrl ? new URL(replacementUrl) : null;
if (replacementDatabase && (replacementDatabase.protocol !== "postgresql:" || replacementDatabase.host !== "127.0.0.1:56442" ||
    replacementDatabase.pathname !== "/cloudpilot_replacement_test" || replacementDatabase.username !== "cloudpilot_replacement_test" ||
    !replacementDatabase.password || replacementDatabase.search || replacementDatabase.hash)) {
  throw new Error("Replacement tests require the dedicated loopback database at port 56442.");
}
const acceptanceDatabase = replacementDatabase ? {
  url: replacementDatabase.href, database: "cloudpilot_replacement_test", username: "cloudpilot_replacement_test"
} : parsePhase08AcceptanceDatabase(process.env.CLOUDPILOT_PHASE08_ACCEPTANCE_TEST_DATABASE_URL);
const databaseUrl = acceptanceDatabase?.url;
const skip: string | false = acceptanceDatabase
  ? false
  : "BLOCKED: CLOUDPILOT_PHASE08_ACCEPTANCE_TEST_DATABASE_URL (strict 127.0.0.1:56441/cloudpilot_acceptance_56441) is not configured";

const DIGEST = "a".repeat(64);
const BASE_SHA = "0123456789abcdef0123456789abcdef01234567";
const FILE_PATH = "config/observability/metrics.yaml";
const ROOT_SHA = "1".repeat(40);
const CONFIG_SHA = "2".repeat(40);
const OBS_SHA = "3".repeat(40);
const NEW_ROOT_SHA = "4".repeat(40);
const NEW_CONFIG_SHA = "5".repeat(40);
const NEW_OBS_SHA = "6".repeat(40);
const COMMIT_SHA = "7".repeat(40);
const PRIOR_COMMIT_SHA = "8".repeat(40);
const PR_NUMBER = 41;
const finding = {
  requirementId: "crash-matrix-metric",
  ruleId: "observability.metric.present",
  ruleVersion: "1.0.0",
  signal: "metric",
  outcome: "gap",
  expected: "Request metric exists",
  observed: "Request metric is missing",
  reason: "Isolated crash-matrix fixture"
};

class RollbackFixtures extends Error {}
class ProcessCrash extends Error {}

type Stage = "blob" | "tree" | "commit" | "branch" | "pull_request";

interface Fixture {
  readonly tenantId: string;
  readonly requesterId: string;
  readonly approverId: string;
  readonly organizationId: string;
  readonly projectId: string;
  readonly installationRecordId: string;
  readonly bindingId: string;
  readonly proposalId: string;
  readonly findingId: string;
  readonly repositoryId: string;
  readonly repositoryName: string;
  readonly githubInstallationId: string;
  readonly artifactHash: string;
  readonly renderedContent: string;
  readonly lease: RemediationLease;
}

/** Kill switch for one simulated worker process. */
class ProcessSwitch {
  crashed = false;
  constructor(readonly crashOnSql?: string) {}
  assertAlive(): void { if (this.crashed) throw new ProcessCrash("simulated process death"); }
}

function sqlText(value: unknown): string {
  if (Array.isArray(value)) return value.join("?");
  if (value && typeof value === "object" && "strings" in value) return (value as { strings: readonly string[] }).strings.join("?");
  return typeof value === "string" ? value : "";
}

/** Runs production services inside the test transaction; a crashed process can no longer touch the database. */
function killableClient(tx: Prisma.TransactionClient, sw: ProcessSwitch): PrismaClient {
  const wrap = (target: object): unknown => new Proxy(target, {
    get(t, property) {
      const value = Reflect.get(t, property, t) as unknown;
      if (property === "$transaction") {
        return async (callback: (transaction: unknown) => Promise<unknown>) => { sw.assertAlive(); return callback(wrap(tx)); };
      }
      if (typeof value === "function") {
        return (...args: unknown[]) => {
          sw.assertAlive();
          if ((property === "$queryRaw" || property === "$executeRaw") && sw.crashOnSql && sqlText(args[0]).includes(sw.crashOnSql)) {
            sw.crashed = true;
            throw new ProcessCrash("simulated process death before statement");
          }
          return (value as (...a: unknown[]) => unknown).apply(t, args);
        };
      }
      if (value && typeof value === "object") return wrap(value);
      return value;
    }
  });
  return wrap(tx) as PrismaClient;
}

function json(value: unknown, status = 200, raw?: string): Response {
  return new Response(raw ?? JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

const gitBlobSha = (value: string): string =>
  createHash("sha1").update(`blob ${Buffer.byteLength(value)}\0`).update(value).digest("hex");

interface FakePullRequest { number: number; head: string; headSha: string; baseSha: string }

/** Deterministic in-memory GitHub. It records every request attempt, including those of a dying process. */
class FakeGitHub {
  readonly attempts: string[] = [];
  readonly mutationAttempts: Record<Stage, number> = { blob: 0, tree: 0, commit: 0, branch: 0, pull_request: 0 };
  private branchName = "";
  private branchSha: string | null = null;
  private pullRequest: FakePullRequest | null = null;
  private blobPersisted = false;
  private readonly writtenBlobSha: string;
  private readonly trees = new Map<string, unknown>();

  constructor(private readonly fixture: Fixture) {
    this.writtenBlobSha = gitBlobSha(fixture.renderedContent);
    this.trees.set(ROOT_SHA, { sha: ROOT_SHA, truncated: false, tree: [{ path: "config", mode: "040000", type: "tree", sha: CONFIG_SHA }] });
    this.trees.set(CONFIG_SHA, { sha: CONFIG_SHA, truncated: false, tree: [{ path: "observability", mode: "040000", type: "tree", sha: OBS_SHA }] });
    this.trees.set(OBS_SHA, { sha: OBS_SHA, truncated: false, tree: [] });
    this.trees.set(NEW_ROOT_SHA, { sha: NEW_ROOT_SHA, truncated: false, tree: [{ path: "config", mode: "040000", type: "tree", sha: NEW_CONFIG_SHA }] });
    this.trees.set(NEW_CONFIG_SHA, { sha: NEW_CONFIG_SHA, truncated: false, tree: [{ path: "observability", mode: "040000", type: "tree", sha: NEW_OBS_SHA }] });
    this.trees.set(NEW_OBS_SHA, { sha: NEW_OBS_SHA, truncated: false, tree: [{ path: "metrics.yaml", mode: "100644", type: "blob", sha: this.writtenBlobSha }] });
  }

  hasAcceptedBranch(): boolean { return this.branchSha === COMMIT_SHA && this.branchName.startsWith("cloudpilot/"); }
  exposeExistingBranch(branch: string): void {
    this.branchName = branch;
    this.branchSha = COMMIT_SHA;
  }

  fetchFor(
    sw: ProcessSwitch,
    crashWhen: (method: string, fullUrl: string) => boolean,
    crashAfterWhen: (method: string, fullUrl: string) => boolean = () => false
  ): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const full = String(input);
      const url = new URL(full);
      const method = init?.method ?? "GET";
      this.attempts.push(`${method} ${url.pathname}${url.search}`);
      const stage: Stage | null = method === "POST" && url.pathname.endsWith("/git/blobs") ? "blob" :
        method === "POST" && url.pathname.endsWith("/git/trees") ? "tree" :
        method === "POST" && url.pathname.endsWith("/git/commits") ? "commit" :
        method === "POST" && url.pathname.endsWith("/git/refs") ? "branch" :
        method === "POST" && url.pathname.endsWith("/pulls") ? "pull_request" : null;
      if (stage) this.mutationAttempts[stage]++;
      if (sw.crashed) throw new TypeError("process is dead; connection never established");
      if (crashWhen(method, full)) {
        sw.crashed = true;
        throw new TypeError("process died with the request in flight");
      }
      const response = this.respond(method, full, url, init);
      if (crashAfterWhen(method, full)) {
        sw.crashed = true;
        throw new TypeError("process died after GitHub accepted the mutation, before persistence");
      }
      return response;
    }) as typeof fetch;
  }

  private rawPullRequest(pr: FakePullRequest): string {
    const repo = this.fixture.repositoryId;
    return `{"number":${pr.number},"draft":true,"state":"open","head":{"ref":"${pr.head}","sha":"${pr.headSha}","repo":{"id":${repo}}},` +
      `"base":{"ref":"main","sha":"${pr.baseSha}","repo":{"id":${repo}}},` +
      `"html_url":"https://github.com/orchestrator-fixture/${this.fixture.repositoryName}/pull/${pr.number}"}`;
  }

  private respond(method: string, full: string, url: URL, init?: RequestInit): Response {
    const f = this.fixture;
    const path = url.pathname;
    if (path === `/repositories/${f.repositoryId}`) {
      const raw = `{"id":${f.repositoryId},"name":"${f.repositoryName}","owner":{"login":"orchestrator-fixture"},"default_branch":"main","archived":false,"disabled":false}`;
      return json(JSON.parse(raw), 200, raw);
    }
    if (path.endsWith("/git/ref/heads/main")) return json({ ref: "refs/heads/main", object: { type: "commit", sha: BASE_SHA } });
    if (method === "GET" && path.includes("/git/ref/heads/")) {
      return this.branchSha && path.endsWith(`/git/ref/heads/${this.branchName}`)
        ? json({ ref: `refs/heads/${this.branchName}`, object: { type: "commit", sha: this.branchSha } })
        : json({ message: "not found" }, 404);
    }
    if (method === "POST" && path.endsWith("/git/refs")) {
      const body = JSON.parse(String(init?.body)) as { ref: string; sha: string };
      this.branchName = body.ref.replace(/^refs\/heads\//u, "");
      this.branchSha = body.sha;
      return json({ ref: body.ref, object: { type: "commit", sha: body.sha } }, 201);
    }
    if (method === "GET" && full.includes("/pulls?")) {
      const raw = this.pullRequest ? `[${this.rawPullRequest(this.pullRequest)}]` : "[]";
      return json(JSON.parse(raw), 200, raw);
    }
    if (method === "POST" && path.endsWith("/pulls")) {
      const body = JSON.parse(String(init?.body)) as { head: string };
      this.pullRequest = { number: PR_NUMBER, head: body.head, headSha: COMMIT_SHA, baseSha: BASE_SHA };
      const raw = this.rawPullRequest(this.pullRequest);
      return json(JSON.parse(raw), 201, raw);
    }
    if (method === "GET" && /\/pulls\/\d+$/u.test(path)) {
      if (!this.pullRequest) return json({ message: "not found" }, 404);
      const raw = this.rawPullRequest(this.pullRequest);
      return json(JSON.parse(raw), 200, raw);
    }
    if (path.endsWith(`/git/commits/${BASE_SHA}`)) return json({ sha: BASE_SHA, tree: { sha: ROOT_SHA }, parents: [{ sha: PRIOR_COMMIT_SHA }] });
    if (path.endsWith(`/git/commits/${COMMIT_SHA}`)) return json({ sha: COMMIT_SHA, tree: { sha: NEW_ROOT_SHA }, parents: [{ sha: BASE_SHA }] });
    const treeMatch = path.match(/\/git\/trees\/([0-9a-f]{40})$/u);
    if (method === "GET" && treeMatch) return this.trees.has(treeMatch[1]!) ? json(this.trees.get(treeMatch[1]!)) : json({ message: "not found" }, 404);
    if (method === "GET" && path.endsWith(`/git/blobs/${this.writtenBlobSha}`)) {
      return this.blobPersisted
        ? json({ sha: this.writtenBlobSha, size: Buffer.byteLength(f.renderedContent), encoding: "base64", content: Buffer.from(f.renderedContent).toString("base64") })
        : json({ message: "not found" }, 404);
    }
    if (method === "POST" && path.endsWith("/git/blobs")) { this.blobPersisted = true; return json({ sha: this.writtenBlobSha }); }
    if (method === "POST" && path.endsWith("/git/trees")) return json({ sha: NEW_ROOT_SHA });
    if (method === "POST" && path.endsWith("/git/commits")) return json({ sha: COMMIT_SHA, tree: { sha: NEW_ROOT_SHA }, parents: [{ sha: BASE_SHA }] });
    return json({ message: "unexpected request" }, 404);
  }
}

async function createFixture(tx: Prisma.TransactionClient, label: string): Promise<Fixture> {
  const tenantId = randomUUID();
  const requesterId = randomUUID();
  const approverId = randomUUID();
  const organizationId = randomUUID();
  const projectId = randomUUID();
  const scanId = randomUUID();
  const findingId = randomUUID();
  const installationRecordId = randomUUID();
  const bindingId = randomUUID();
  const adoptionId = randomUUID();
  const proposalId = randomUUID();
  const githubInstallationId = (BigInt(`0x${randomUUID().replaceAll("-", "").slice(0, 12)}`) + 100_000_000_000n).toString();
  const repositoryId = (BigInt(githubInstallationId) + 1n).toString();
  const repositoryName = `repo-${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const leaseToken = randomUUID();
  const patch = planRemediation(finding);
  const snapshot = {
    schemaVersion: 1,
    plannerVersion: "phase07-planner-v1",
    projectId,
    finding: { id: findingId, scanId, ...finding },
    repository: { bindingId, repositoryId, installationRecordId, owner: "orchestrator-fixture", name: repositoryName },
    patch: { filePath: patch.filePath, title: patch.prTitle, body: patch.prBody, commitMessage: patch.commitMessage, summary: patch.summary }
  };
  const planHash = createHash("sha256").update(JSON.stringify(snapshot), "utf8").digest("hex");
  const artifactScope: ArtifactScope = {
    proposalId, tenantId, organizationId, projectId, repositoryBindingId: bindingId,
    githubRepositoryId: repositoryId, installationRecordId, planHash
  };
  const sealed = renderExecutionArtifact({
    scope: artifactScope,
    finding,
    snapshot: {
      immutableRepositoryId: repositoryId, baseRef: "main", baseCommitSha: BASE_SHA, filePath: FILE_PATH,
      file: { content: null, contentBase64: null, blobSha: null, mode: null, fileType: null, isRegularFile: true }
    },
    createdAt: new Date("2026-11-06T00:00:00.000Z")
  });

  await tx.$executeRaw`INSERT INTO tenants (id, name) VALUES (${tenantId}, ${`crash-${label}`})`;
  for (const [id, name] of [[requesterId, "requester"], [approverId, "approver"]] as const) {
    await tx.$executeRaw`INSERT INTO identity_users (id, status, display_name, created_at, updated_at)
      VALUES (${id}::uuid, 'active', ${`crash ${name}`}, NOW(), NOW())`;
  }
  await tx.$executeRaw`INSERT INTO organizations (
    id, display_name, status, created_by_user_id, creation_idempotency_key, creation_request_hash, created_at, updated_at
  ) VALUES (${organizationId}::uuid, ${`Crash ${label}`}, 'active', ${requesterId}::uuid,
    ${`crash-org-${randomUUID()}`}, ${DIGEST}, NOW(), NOW())`;
  await tx.$executeRaw`INSERT INTO organization_members (
    organization_id, user_id, role, status, created_by_user_id, created_at, updated_at
  ) VALUES (${organizationId}::uuid, ${approverId}::uuid, 'admin', 'active', ${requesterId}::uuid, NOW(), NOW())`;
  await tx.$executeRaw`INSERT INTO projects (id, tenant_id, organization_id, name, repository_url, created_at, updated_at)
    VALUES (${projectId}, ${tenantId}, ${organizationId}::uuid, ${`Crash ${label}`},
      'https://mutable.invalid/should-not-be-used', NOW(), NOW())`;
  await tx.$executeRaw`INSERT INTO scans (id, tenant_id, organization_id, project_id, status, created_at)
    VALUES (${scanId}, ${tenantId}, ${organizationId}::uuid, ${projectId}, 'completed', NOW())`;
  await tx.$executeRaw`INSERT INTO findings (
    id, tenant_id, organization_id, project_id, scan_id, requirement_id, rule_id, rule_version,
    signal, outcome, expected, observed, reason, evidence_json, created_at
  ) VALUES (${findingId}, ${tenantId}, ${organizationId}::uuid, ${projectId}, ${scanId}, ${finding.requirementId},
    ${finding.ruleId}, ${finding.ruleVersion}, ${finding.signal}, ${finding.outcome}, ${finding.expected},
    ${finding.observed}, ${finding.reason}, '{}'::jsonb, NOW())`;
  await tx.$executeRaw`INSERT INTO organization_github_installations (
    id, organization_id, github_installation_id, github_account_id, github_account_login, github_account_type,
    status, verified_permissions, connected_by_identity_user_id, created_at, updated_at, verified_at
  ) VALUES (${installationRecordId}::uuid, ${organizationId}::uuid, ${BigInt(githubInstallationId)},
    ${BigInt(githubInstallationId) + 1n}, 'orchestrator-fixture', 'Organization', 'active',
    '{"metadata":"read"}'::jsonb, ${requesterId}::uuid, NOW(), NOW(), NOW())`;
  await tx.$executeRaw`INSERT INTO project_github_repositories (
    id, tenant_id, organization_id, project_id, installation_record_id, github_repository_id,
    owner_login, repository_name, status, connected_by_identity_user_id, created_at, updated_at
  ) VALUES (${bindingId}::uuid, ${tenantId}, ${organizationId}::uuid, ${projectId}, ${installationRecordId}::uuid,
    ${BigInt(repositoryId)}, 'orchestrator-fixture', ${repositoryName}, 'active', ${requesterId}::uuid, NOW(), NOW())`;
  await tx.$executeRaw`INSERT INTO project_organization_adoptions (
    id, tenant_id, project_id, organization_id, requested_by_identity_user_id, approved_by_identity_user_id,
    status, approved_at, idempotency_key, request_hash, provenance, created_at, updated_at
  ) VALUES (${adoptionId}::uuid, ${tenantId}, ${projectId}, ${organizationId}::uuid, ${requesterId}::uuid,
    ${approverId}::uuid, 'approved', NOW(), ${`crash-adoption-${randomUUID()}`}, ${DIGEST}, '{}'::jsonb, NOW(), NOW())`;
  await tx.$executeRaw`INSERT INTO remediations (
    id, tenant_id, organization_id, project_id, scan_id, finding_id, requested_by_identity_user_id,
    repository_binding_id, github_repository_id, plan_hash, plan_snapshot, execution_artifact,
    execution_artifact_hash, approved_artifact_hash, approval_state, approved_by_identity_user_id, approved_at,
    idempotency_key, status, worker_id, lease_token, claimed_at, heartbeat_at, lease_expires_at,
    retries_left, created_at, updated_at
  ) VALUES (${proposalId}, ${tenantId}, ${organizationId}::uuid, ${projectId}, ${scanId}, ${findingId},
    ${requesterId}::uuid, ${bindingId}::uuid, ${BigInt(repositoryId)}, ${planHash}, ${JSON.stringify(snapshot)}::jsonb,
    ${JSON.stringify(sealed.artifact)}::jsonb, ${sealed.artifactHash}, ${sealed.artifactHash}, 'approved',
    ${approverId}::uuid, NOW(), ${`crash-proposal-${proposalId}`}, 'running', 'crash-worker', ${leaseToken}::uuid,
    NOW(), NOW(), NOW() + INTERVAL '5 minutes', 3, NOW(), NOW())`;

  return {
    tenantId, requesterId, approverId, organizationId, projectId, installationRecordId, bindingId, proposalId, findingId,
    repositoryId, repositoryName, githubInstallationId, artifactHash: sealed.artifactHash,
    renderedContent: sealed.artifact.renderedContent,
    lease: { id: proposalId, tenantId, projectId, workerId: "crash-worker", leaseToken, retriesLeft: 3 }
  };
}

/** One simulated worker process: fresh services whose database and GitHub access can be killed. */
function startProcess(tx: Prisma.TransactionClient, fixture: Fixture, github: FakeGitHub, plan: {
  readonly crashOnHttp?: (method: string, fullUrl: string) => boolean;
  readonly crashAfterHttp?: (method: string, fullUrl: string) => boolean;
  readonly crashOnSql?: string;
} = {}) {
  const sw = new ProcessSwitch(plan.crashOnSql);
  const client = killableClient(tx, sw);
  const contexts = new TrustedClaimExecutionContextService(client);
  const persistence = new RemediationExecutionPersistenceService(client);
  const tokenProvider = {
    async getArtifactWriterInstallationToken(): Promise<GitHubInstallationToken> {
      return { token: "test-token-contents", expiresAt: new Date(Date.now() + 4 * 60_000).toISOString(),
        installationId: fixture.githubInstallationId, repositoryId: fixture.repositoryId,
        permissions: GITHUB_ARTIFACT_WRITER_PERMISSIONS };
    },
    async getDraftPullRequestInstallationToken(): Promise<GitHubInstallationToken> {
      return { token: "test-token-pull-request", expiresAt: new Date(Date.now() + 4 * 60_000).toISOString(),
        installationId: fixture.githubInstallationId, repositoryId: fixture.repositoryId,
        permissions: GITHUB_DRAFT_PR_PERMISSIONS };
    },
    invalidate() {}
  };
  const fetchImpl = github.fetchFor(sw, plan.crashOnHttp ?? (() => false), plan.crashAfterHttp ?? (() => false));
  const capabilities = new GitHubExecutionCapabilityService(contexts, tokenProvider, { clientOptions: { fetchImpl } });
  const orchestrator = new ArtifactOnlyExecutionOrchestrator(contexts, capabilities,
    new ArtifactOnlyGitHubWriter(capabilities), new ArtifactOnlyGitHubDraftPrPublisher(capabilities), persistence);
  const reaper = new RemediationJobRepository(client, new PrismaRemediationExecutionLifecycle(contexts, persistence));
  return { sw, orchestrator, reaper, persistence };
}

async function inRolledBackTransaction(prisma: PrismaClient, body: (tx: Prisma.TransactionClient) => Promise<void>): Promise<void> {
  let rolledBack = false;
  try {
    await prisma.$transaction(async (tx) => {
      await body(tx);
      throw new RollbackFixtures("roll back every test-owned row; never delete immutable artifact rows");
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 120_000 });
  } catch (error) {
    if (!(error instanceof RollbackFixtures)) throw error;
    rolledBack = true;
  }
  assert.equal(rolledBack, true, "fixture transaction must roll back");
}

interface ExecutionRow {
  id: string; status: string; reconciliationStatus: string; failureCode: string | null; leaseTokenHash: string | null;
  commitSha: string | null; branchName: string | null; pullRequestNumber: number | null; pullRequestUrl: string | null;
}
interface QueueRow {
  status: string; retriesLeft: number; nextAttemptAt: Date | null; workerId: string | null; leaseToken: string | null;
  errorMessage: string | null; approvalState: string; approvedBy: string | null; requestedBy: string | null;
  approvedArtifactHash: string | null; executionArtifactHash: string | null;
}

async function readExecution(tx: Prisma.TransactionClient, proposalId: string): Promise<ExecutionRow> {
  const rows = await tx.$queryRaw<ExecutionRow[]>`
    SELECT id, status, reconciliation_status AS "reconciliationStatus", failure_code AS "failureCode",
      lease_token_hash AS "leaseTokenHash", commit_sha AS "commitSha", branch_name AS "branchName",
      pull_request_number AS "pullRequestNumber", pull_request_url AS "pullRequestUrl"
    FROM remediation_executions WHERE remediation_id = ${proposalId}`;
  assert.equal(rows.length, 1, "exactly one durable execution per proposal");
  return rows[0]!;
}

async function readQueue(tx: Prisma.TransactionClient, proposalId: string): Promise<QueueRow> {
  const rows = await tx.$queryRaw<QueueRow[]>`
    SELECT status, retries_left AS "retriesLeft", next_attempt_at AS "nextAttemptAt", worker_id AS "workerId",
      lease_token::text AS "leaseToken", error_message AS "errorMessage", approval_state AS "approvalState",
      approved_by_identity_user_id::text AS "approvedBy", requested_by_identity_user_id::text AS "requestedBy",
      approved_artifact_hash AS "approvedArtifactHash", execution_artifact_hash AS "executionArtifactHash"
    FROM remediations WHERE id = ${proposalId}`;
  assert.equal(rows.length, 1);
  return rows[0]!;
}

const JOURNAL_TYPES = new Set(["request_intent", "remote_result_verified", "remote_mutation_rejected",
  "manual_review_required", "execution_failed", "execution_completed", "execution_retry_scheduled"]);

async function readJournal(tx: Prisma.TransactionClient, executionId: string): Promise<string[]> {
  const rows = await tx.$queryRaw<Array<{ eventType: string; stage: string | null }>>`
    SELECT event_type AS "eventType", stage FROM remediation_execution_events
    WHERE execution_id = ${executionId}::uuid ORDER BY sequence_number`;
  return rows.filter((row) => JOURNAL_TYPES.has(row.eventType)).map((row) => `${row.eventType}:${row.stage}`);
}

async function readAudits(tx: Prisma.TransactionClient, executionId: string): Promise<string[]> {
  const rows = await tx.$queryRaw<Array<{ action: string }>>`
    SELECT action FROM organization_audit_events
    WHERE target_type = 'remediation_execution' AND target_id = ${executionId} ORDER BY created_at, id`;
  return rows.map((row) => row.action);
}

async function expireLeases(tx: Prisma.TransactionClient, proposalId: string): Promise<void> {
  // NOW() is frozen at transaction start, which is exactly what the reaper compares against.
  await tx.$executeRaw`UPDATE remediation_executions SET lease_expires_at = NOW() - INTERVAL '1 second'
    WHERE remediation_id = ${proposalId}`;
  await tx.$executeRaw`UPDATE remediations SET lease_expires_at = NOW() - INTERVAL '1 second' WHERE id = ${proposalId}`;
}

type CrashKind =
  | "pre_mutation"
  | "during_mutation"
  | "after_accepted_mutation_before_verify"
  | "after_verified_mutation";

interface Scenario {
  readonly title: string;
  readonly kind: CrashKind;
  readonly crashOnHttp?: (method: string, fullUrl: string, repositoryId: string) => boolean;
  readonly crashAfterHttp?: (method: string, fullUrl: string, repositoryId: string) => boolean;
  readonly crashOnSql?: string;
  /** Mutation stages whose result was durably verified before the crash. */
  readonly verified: readonly Stage[];
  /** Mutation stage whose request_intent was committed but whose result was never recorded. */
  readonly pendingIntent: Stage | null;
}

const isPost = (suffix: string) => (method: string, url: string): boolean =>
  method === "POST" && new URL(url).pathname.endsWith(suffix);

const SCENARIOS: readonly Scenario[] = [
  { title: "1. before the first GitHub mutation (first GitHub request)",
    kind: "pre_mutation",
    crashOnHttp: (method, url, repo) => method === "GET" && new URL(url).pathname === `/repositories/${repo}`,
    verified: [], pendingIntent: null },
  { title: "2. during blob creation after request_intent",
    kind: "during_mutation",
    crashOnHttp: isPost("/git/blobs"), verified: [], pendingIntent: "blob" },
  { title: "3. during tree creation after verified blob",
    kind: "during_mutation",
    crashOnHttp: isPost("/git/trees"), verified: ["blob"], pendingIntent: "tree" },
  { title: "4. during commit creation after verified tree",
    kind: "during_mutation",
    crashOnHttp: isPost("/git/commits"), verified: ["blob", "tree"], pendingIntent: "commit" },
  { title: "5. after verified commit but before branch creation",
    kind: "after_verified_mutation",
    crashOnHttp: (method, url) => {
      const path = new URL(url).pathname;
      return method === "GET" && path.includes("/git/ref/heads/") && !path.endsWith("/git/ref/heads/main");
    },
    verified: ["blob", "tree", "commit"], pendingIntent: null },
  { title: "6. after GitHub accepts branch creation but before remote_result_verified",
    kind: "after_accepted_mutation_before_verify",
    crashAfterHttp: isPost("/git/refs"),
    verified: ["blob", "tree", "commit"], pendingIntent: "branch" },
  { title: "7. after verified branch creation but before PR creation",
    kind: "after_verified_mutation",
    crashOnHttp: (method, url) => method === "GET" && url.includes("/pulls?"),
    verified: ["blob", "tree", "commit", "branch"], pendingIntent: null },
  { title: "8. during PR creation after verified branch",
    kind: "during_mutation",
    crashOnHttp: isPost("/pulls"),
    verified: ["blob", "tree", "commit", "branch"], pendingIntent: "pull_request" },
  { title: "9. after verified PR creation but before execution completion",
    kind: "after_verified_mutation",
    crashOnSql: "SET status = 'completed'",
    verified: ["blob", "tree", "commit", "branch", "pull_request"], pendingIntent: null }
];

async function assertCleanQueueBaseline(tx: Prisma.TransactionClient): Promise<void> {
  // Ensure the isolated acceptance DB has no unrelated expired running jobs or eligible pending jobs
  // so real reaper/claim queries operate strictly on our test fixture.
  const preexistingExpired = await tx.$queryRaw<Array<{ count: bigint }>>`
    SELECT count(*) AS count FROM remediations
    WHERE status = 'running' AND lease_token IS NOT NULL AND lease_expires_at <= NOW()`;
  assert.equal(preexistingExpired[0]?.count, 0n,
    "isolated acceptance DB must not contain unrelated expired running jobs");
  const preexistingPending = await tx.$queryRaw<Array<{ count: bigint }>>`
    SELECT count(*) AS count FROM remediations
    WHERE status = 'pending' AND approval_state = 'approved' AND (next_attempt_at IS NULL OR next_attempt_at <= NOW())`;
  assert.equal(preexistingPending[0]?.count, 0n,
    "isolated acceptance DB must not contain unrelated eligible pending jobs");
}

async function runScenario(scenario: Scenario): Promise<void> {
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl! } } });
  let tenantId = "";
  try {
    await prisma.$connect();
    await inRolledBackTransaction(prisma, async (tx) => {
      await assertCleanQueueBaseline(tx);
      const fixture = await createFixture(tx, `scenario-${randomUUID()}`);
      tenantId = fixture.tenantId;
      const github = new FakeGitHub(fixture);
      const { proposalId } = fixture;

      // --- Crash: the worker dies at the planned point. -------------------------------------------------
      const dying = startProcess(tx, fixture, github, {
        ...(scenario.crashOnHttp ? { crashOnHttp: (m: string, u: string) => scenario.crashOnHttp!(m, u, fixture.repositoryId) } : {}),
        ...(scenario.crashAfterHttp ? { crashAfterHttp: (m: string, u: string) => scenario.crashAfterHttp!(m, u, fixture.repositoryId) } : {}),
        ...(scenario.crashOnSql ? { crashOnSql: scenario.crashOnSql } : {})
      });
      await dying.orchestrator.execute(fixture.lease);
      assert.equal(dying.sw.crashed, true, "the planned crash point must actually be reached");

      // Expected attempts: each verified stage exactly once, plus the in-flight/unverified stage once.
      const expectedAttempts: Record<Stage, number> = { blob: 0, tree: 0, commit: 0, branch: 0, pull_request: 0 };
      for (const stage of scenario.verified) expectedAttempts[stage] = 1;
      if (scenario.pendingIntent) expectedAttempts[scenario.pendingIntent] += 1;
      assert.deepEqual(github.mutationAttempts, expectedAttempts,
        "the dying process attempted each mutation at most once and nothing after the crash");

      if (scenario.kind === "after_accepted_mutation_before_verify") {
        assert.equal(github.hasAcceptedBranch(), true,
          "GitHub accepted the branch creation even though the worker crashed before persisting remote_result_verified");
      }

      // The dead process left a dangling lease and an unresolved journal, but wrote nothing terminal.
      const afterCrash = await readExecution(tx, proposalId);
      assert.ok(!["completed", "failed", "manual_review_required"].includes(afterCrash.status),
        `crash must not leave a terminal execution state, got ${afterCrash.status}`);
      const queueAfterCrash = await readQueue(tx, proposalId);
      assert.equal(queueAfterCrash.status, "running", "queue row still shows the abandoned lease");
      assert.notEqual(queueAfterCrash.leaseToken, null);
      const expectedPrefix = scenario.verified.flatMap((stage) => [`request_intent:${stage}`, `remote_result_verified:${stage}`]);
      if (scenario.pendingIntent) {
        assert.ok(scenario.kind === "during_mutation" || scenario.kind === "after_accepted_mutation_before_verify");
        expectedPrefix.push(`request_intent:${scenario.pendingIntent}`);
      } else {
        assert.ok(scenario.kind === "pre_mutation" || scenario.kind === "after_verified_mutation");
      }
      assert.deepEqual(await readJournal(tx, afterCrash.id), expectedPrefix,
        "journal contains exactly the intents and verified results that were durably committed before the crash");

      // --- Lease expiration: deterministic, no sleeping. ------------------------------------------------
      await expireLeases(tx, proposalId);

      // --- Restart: fresh services over durable state; run the real reaper. -----------------------------
      const restarted = startProcess(tx, fixture, github);
      const attemptsBeforeReaper = github.attempts.length;
      const reaped = await restarted.reaper.reclaimExpiredLeases();
      assert.equal(github.attempts.length, attemptsBeforeReaper, "the reaper performs no GitHub request");

      const execution = await readExecution(tx, proposalId);
      const queue = await readQueue(tx, proposalId);
      const journal = await readJournal(tx, execution.id);
      const audits = await readAudits(tx, execution.id);

      if (scenario.kind === "pre_mutation") {
        // No remote history: the only automatically retried case.
        assert.deepEqual(reaped, { requeued: 1, failed: 0, manualReview: 0 },
          "reaper requeues only the isolated fixture proposal");
        assert.equal(execution.status, "failed");
        assert.equal(execution.failureCode, "lease_lost");
        assert.equal(execution.leaseTokenHash, null);
        assert.equal(queue.status, "pending");
        assert.equal(queue.retriesLeft, 2, "one retry is consumed");
        assert.ok(queue.nextAttemptAt instanceof Date, "backoff deadline is persisted");
        assert.equal(queue.workerId, null);
        assert.equal(queue.leaseToken, null);
        assert.deepEqual(journal, ["execution_failed:execution"]);
        assert.ok(audits.includes("REMEDIATION_EXECUTION_LEASE_EXPIRED"));
        assert.ok(audits.includes("REMEDIATION_EXECUTION_RETRY_QUEUED"));
        assert.ok(!audits.includes("REMEDIATION_EXECUTION_MANUAL_REVIEW_REQUIRED"));
      } else {
        // Any remote history (pending intent or verified result) is escalated, never retried.
        assert.deepEqual(reaped, { requeued: 0, failed: 0, manualReview: 1 },
          "reaper escalates only the isolated fixture proposal");
        assert.equal(execution.status, "manual_review_required");
        assert.equal(execution.reconciliationStatus, "required");
        assert.equal(execution.failureCode, "ambiguous_remote_operation");
        assert.equal(execution.leaseTokenHash, null);
        assert.equal(queue.status, "failed");
        assert.match(queue.errorMessage ?? "", /manual review/iu);
        assert.equal(queue.workerId, null);
        assert.equal(queue.leaseToken, null);
        assert.equal(queue.nextAttemptAt, null, "no automatic retry is scheduled");
        assert.deepEqual(journal.slice(0, -1), expectedPrefix, "no journal entry was rewritten or removed");
        assert.match(journal.at(-1) ?? "", /^manual_review_required:/u);
        assert.equal(audits.filter((a) => a === "REMEDIATION_EXECUTION_MANUAL_REVIEW_REQUIRED").length, 1);
        assert.ok(!audits.includes("REMEDIATION_EXECUTION_RETRY_QUEUED"));
        assert.ok(!audits.includes("REMEDIATION_EXECUTION_COMPLETED"));
        // An escalated job must never be reclaimable by a restarted worker.
        assert.equal(await restarted.reaper.claimNextPending("restarted-worker-after-escalation"), null,
          "escalated execution with remote history cannot be reclaimed");
      }
      assert.ok(!journal.includes("execution_completed:pull_request"), "an interrupted execution is never reported completed");

      // Verified remote artifacts are preserved on the durable record; unverified ones are never invented.
      assert.equal(execution.commitSha, scenario.verified.includes("commit") ? COMMIT_SHA : null);
      if (scenario.verified.includes("branch")) assert.match(execution.branchName ?? "", /^cloudpilot\//u);
      else assert.equal(execution.branchName, null);
      assert.equal(execution.pullRequestNumber, scenario.verified.includes("pull_request") ? PR_NUMBER : null);
      assert.equal(execution.pullRequestUrl === null, !scenario.verified.includes("pull_request"));

      // Human approval is untouched and no new proposal exists.
      assert.equal(queue.approvalState, "approved");
      assert.equal(queue.approvedBy, fixture.approverId);
      assert.equal(queue.requestedBy, fixture.requesterId);
      assert.equal(queue.approvedArtifactHash, fixture.artifactHash);
      assert.equal(queue.executionArtifactHash, fixture.artifactHash);
      const proposals = await tx.$queryRaw<Array<{ count: bigint }>>`
        SELECT count(*) AS count FROM remediations WHERE tenant_id = ${fixture.tenantId}`;
      assert.equal(proposals[0]?.count, 1n, "no proposal was created or duplicated");

      // The reaper is idempotent: a second pass changes nothing for this execution.
      const reapedAgain = await restarted.reaper.reclaimExpiredLeases();
      assert.deepEqual(reapedAgain, { requeued: 0, failed: 0, manualReview: 0 }, "second reaper pass is a no-op");
      assert.deepEqual(await readJournal(tx, execution.id), journal);
      assert.deepEqual(await readAudits(tx, execution.id), audits);
      assert.equal((await readExecution(tx, proposalId)).status, execution.status);

      // A restarted worker holding the stale lease must be refused and must not touch GitHub.
      const attemptsBeforeStale = github.attempts.length;
      const stale = await restarted.orchestrator.execute(fixture.lease);
      assert.equal(stale.kind, "failed", "stale lease execution is refused");
      assert.ok(stale.kind === "failed" && ["claim", "context", "capability"].includes(stale.stage));
      assert.equal(github.attempts.length, attemptsBeforeStale, "refused execution makes no GitHub request");

      // Nothing was ever mutated twice, across crash + reaper + restart.
      assert.deepEqual(github.mutationAttempts, expectedAttempts, "no mutation was blindly repeated");
      assert.equal((await readExecution(tx, proposalId)).status, execution.status, "refused restart left the state unchanged");
      assert.deepEqual(await readJournal(tx, execution.id), journal);
    });
    const leftover = await prisma.$queryRaw<Array<{ count: bigint }>>`SELECT count(*) AS count FROM tenants WHERE id = ${tenantId}`;
    assert.equal(leftover[0]?.count, 0n, "rollback removed the fixture tenant");
  } finally {
    await prisma.$disconnect();
  }
}

function privateAddress(value: string | null): boolean {
  if (!value) return false;
  const ip = value.split("/")[0]?.replace(/^::ffff:/iu, "");
  if (!ip) return false;
  if (ip.includes(":")) return ip === "::1";
  const octets = ip.split(".").map(Number);
  return octets.length === 4 && octets.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) &&
    (octets[0] === 127 || octets[0] === 10 || (octets[0] === 172 && octets[1]! >= 16 && octets[1]! <= 31) ||
      (octets[0] === 192 && octets[1] === 168));
}

test("crash matrix connects only to the isolated acceptance database", { skip }, async () => {
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl! } } });
  try {
    await prisma.$connect();
    const identity = await prisma.$queryRaw<Array<{ database: string; username: string; address: string | null; serverPort: number }>>`
      SELECT current_database() AS database, current_user AS username,
        inet_server_addr()::text AS address, inet_server_port() AS "serverPort"`;
    assert.equal(identity[0]?.database, acceptanceDatabase!.database);
    assert.equal(identity[0]?.username, acceptanceDatabase!.username);
    assert.equal(Number(identity[0]?.serverPort), 5432, "PostgreSQL internal port for the dedicated host mapping");
    assert.ok(privateAddress(identity[0]?.address ?? null), "server address must be loopback/private");
    const trigger = await prisma.$queryRaw<Array<{ enabled: string }>>`
      SELECT tgenabled AS enabled FROM pg_trigger
      WHERE tgrelid = 'remediations'::regclass AND tgname = 'trg_remediations_execution_artifact_immutable' AND NOT tgisinternal`;
    assert.equal(trigger.length, 1);
    assert.ok(["O", "A"].includes(trigger[0]!.enabled), "artifact immutability trigger must remain enabled");
  } finally {
    await prisma.$disconnect();
  }
});

for (const scenario of SCENARIOS) {
  test(`crash matrix ${scenario.title}`, { skip, timeout: 180_000 }, async () => {
    await runScenario(scenario);
  });
}

test("crash matrix complete pre-mutation lease-expiry flow: requeue, restart, reclaim, and complete safely", {
  skip, timeout: 180_000
}, async () => {
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl! } } });
  let tenantId = "";
  try {
    await prisma.$connect();
    await inRolledBackTransaction(prisma, async (tx) => {
      await assertCleanQueueBaseline(tx);
      const fixture = await createFixture(tx, `pre-mutation-reclaim-${randomUUID()}`);
      tenantId = fixture.tenantId;
      const github = new FakeGitHub(fixture);
      const { proposalId } = fixture;

      // 1. Worker crashes before the first GitHub mutation.
      const dying = startProcess(tx, fixture, github, {
        crashOnHttp: (method, url) => method === "GET" && new URL(url).pathname === `/repositories/${fixture.repositoryId}`
      });
      await dying.orchestrator.execute(fixture.lease);
      assert.equal(dying.sw.crashed, true);
      assert.deepEqual(github.mutationAttempts, { blob: 0, tree: 0, commit: 0, branch: 0, pull_request: 0 });

      // 2. Lease expires and the restarted reaper requeues the job with backoff.
      await expireLeases(tx, proposalId);
      const restarted = startProcess(tx, fixture, github);
      const reaped = await restarted.reaper.reclaimExpiredLeases();
      assert.deepEqual(reaped, { requeued: 1, failed: 0, manualReview: 0 });

      // 3. Before the backoff deadline passes, claimNextPending must not return the job.
      assert.equal(await restarted.reaper.claimNextPending("restarted-worker"), null,
        "requeued job is not claimable before its next_attempt_at backoff deadline");

      // 4. Advance past next_attempt_at and reclaim the eligible job via real RemediationJobRepository.
      await tx.$executeRaw`UPDATE remediations SET next_attempt_at = clock_timestamp() - INTERVAL '1 second'
        WHERE id = ${proposalId}`;
      const reclaimed = await restarted.reaper.claimNextPending("restarted-worker");
      assert.ok(reclaimed, "requeued job becomes claimable after next_attempt_at passes");
      assert.equal(reclaimed.id, proposalId);
      assert.equal(reclaimed.workerId, "restarted-worker");
      assert.notEqual(reclaimed.leaseToken, fixture.lease.leaseToken, "reclaimed job receives a fresh lease token");
      assert.equal(reclaimed.retriesLeft, 2);

      // 5. Execute the reclaimed job cleanly through the restarted orchestrator.
      const outcome = await restarted.orchestrator.execute(reclaimed);
      assert.equal(outcome.kind, "draft_pull_request");
      if (outcome.kind === "draft_pull_request") {
        assert.equal(outcome.proposalId, proposalId);
        assert.equal(outcome.commitSha, COMMIT_SHA);
        assert.equal(outcome.pullRequestNumber, PR_NUMBER);
      }

      // 6. Verify durable completion, single execution of each mutation, and intact human approval.
      const execution = await readExecution(tx, proposalId);
      const queue = await readQueue(tx, proposalId);
      assert.equal(execution.status, "completed");
      assert.equal(execution.reconciliationStatus, "not_required");
      assert.equal(execution.commitSha, COMMIT_SHA);
      assert.equal(execution.pullRequestNumber, PR_NUMBER);
      assert.equal(queue.status, "open");
      assert.equal(queue.workerId, null);
      assert.equal(queue.leaseToken, null);
      assert.equal(queue.approvalState, "approved");
      assert.equal(queue.approvedBy, fixture.approverId);
      assert.deepEqual(github.mutationAttempts, { blob: 1, tree: 1, commit: 1, branch: 1, pull_request: 1 },
        "each GitHub mutation executes exactly once after pre-mutation crash recovery");
    });
    const leftover = await prisma.$queryRaw<Array<{ count: bigint }>>`SELECT count(*) AS count FROM tenants WHERE id = ${tenantId}`;
    assert.equal(leftover[0]?.count, 0n, "rollback removed the fixture tenant");
  } finally {
    await prisma.$disconnect();
  }
});

test("replacement recovery serializes duplicate requests and findings, reviews GitHub, and requires fresh approval", {
  skip: replacementDatabase ? false : "requires the dedicated replacement test database",
  timeout: 60_000
}, async () => {
  const prisma = new PrismaClient({ datasources: { db: { url: replacementDatabase!.href } } });
  try {
    const identity = await prisma.$queryRaw<Array<{ database: string; username: string }>>`
      SELECT current_database() AS database, current_user AS username`;
    assert.deepEqual(identity, [{ database: "cloudpilot_replacement_test", username: "cloudpilot_replacement_test" }]);
    await assertCleanQueueBaseline(prisma);
    const fixture = await prisma.$transaction((tx) => createFixture(tx, randomUUID()));
    const github = new FakeGitHub(fixture);
    await prisma.$transaction(async (tx) => {
      const dying = startProcess(tx, fixture, github, {
        crashAfterHttp: (method, url) => method === "POST" && url.endsWith("/git/trees")
      });
      await dying.orchestrator.execute(fixture.lease);
      assert.equal(dying.sw.crashed, true);
    }, { timeout: 15_000 });
    const execution = await readExecution(prisma, fixture.proposalId);
    const before = await readJournal(prisma, execution.id);
    assert.ok(before.includes("remote_result_verified:blob") && before.includes("request_intent:tree"));
    assert.ok(!before.includes("remote_result_verified:tree"));
    assert.equal(github.mutationAttempts.commit, 0);
    const persistence = new RemediationExecutionPersistenceService(prisma);
    const post = async (id: string, action: string, body: unknown = {}) => {
      const routes = new RemediationReconciliationApiRoutes({ resolve: async () => ({ id }) } as never,
        persistence, prisma, { expectedIssuer: "https://issuer.test" });
      let result: { status: number; data: any } | undefined;
      await routes.handle({
        method: "POST", pathname: `/api/v1/remediation-executions/${execution.id}/reconciliation/${action}`,
        identity: { userId: id, tenantId: fixture.tenantId, role: "admin" },
        parseJsonBody: async () => body, sendJson: (status: number, data: unknown) => { result = { status, data }; }
      } as never);
      assert.ok(result);
      return result;
    };
    let base = BASE_SHA;
    let branchExists = false;
    let prExists = false;
    let reads = 0;
    const fetcher: typeof fetch = async (input, options) => {
      reads++;
      assert.equal(options?.method, "GET");
      const path = new URL(String(input)).pathname;
      if (path === `/repositories/${fixture.repositoryId}`) return json({
        id: Number(fixture.repositoryId), owner: { login: "orchestrator-fixture" }, name: fixture.repositoryName, default_branch: "main"
      });
      if (path.endsWith("/commits/main")) return json({ sha: base, commit: { tree: { sha: ROOT_SHA } } });
      if (path.includes("/matching-refs/")) return json(branchExists ? [{ ref: path }] : []);
      if (path.endsWith("/pulls")) return json(prExists ? [{ number: 3 }] : []);
      if (path.endsWith(ROOT_SHA)) return json({ sha: ROOT_SHA, truncated: false, tree: [
        { path: "config", mode: "040000", type: "tree", sha: CONFIG_SHA }
      ] });
      if (path.endsWith(CONFIG_SHA)) return json({ sha: CONFIG_SHA, truncated: false, tree: [
        { path: "observability", mode: "040000", type: "tree", sha: OBS_SHA }
      ] });
      if (path.endsWith(OBS_SHA)) return json({ sha: OBS_SHA, truncated: false, tree: [] });
      throw new Error("Unexpected mocked GitHub read");
    };
    const snapshots = new GitHubTrustedRepositorySnapshotReader(prisma, { token: async () => "mock-read-token" } as never, fetcher);
    const proposals = new PrismaRemediationProposalRepository(prisma, snapshots);
    const replacementInput = { tenantId: fixture.tenantId, remediationId: fixture.proposalId,
      identityUserId: fixture.approverId, actorSubject: fixture.approverId };
    const rejectStatus = (status: number) => (error: unknown) => error instanceof RemediationProposalError && error.statusCode === status;
    assert.equal((await post(fixture.approverId, "recover-expired")).status, 409);
    await assert.rejects(proposals.createReplacement(replacementInput), rejectStatus(409));
    await expireLeases(prisma, fixture.proposalId);
    assert.equal((await post(fixture.requesterId, "recover-expired")).status, 409);
    assert.equal((await post(fixture.approverId, "recover-expired")).status, 200);
    await assert.rejects(proposals.createReplacement(replacementInput), rejectStatus(409));
    const claim = await post(fixture.approverId, "claim");
    assert.equal(claim.status, 200);
    assert.equal((await post(fixture.approverId, "resolve", {
      leaseToken: claim.data.lease.leaseToken, outcome: "failed", code: "ambiguous_remote_operation"
    })).status, 200);
    await assert.rejects(proposals.createReplacement({ ...replacementInput, identityUserId: fixture.requesterId }), rejectStatus(404));
    assert.equal(reads, 0, "ineligible and unauthorized calls cannot read GitHub");
    branchExists = true;
    await assert.rejects(proposals.createReplacement(replacementInput), /previous remediation branch/);
    branchExists = false;
    prExists = true;
    await assert.rejects(proposals.createReplacement(replacementInput), /Repository verification failed/);
    prExists = false;

    const original = await prisma.finding.findUniqueOrThrow({ where: { id: fixture.findingId } });
    const scanId = randomUUID();
    const newFindingId = randomUUID();
    await prisma.scan.create({ data: { id: scanId, tenantId: fixture.tenantId, organizationId: fixture.organizationId,
      projectId: fixture.projectId, status: "completed" } });
    await prisma.finding.create({ data: { ...original, id: newFindingId, scanId, evidenceJson: Prisma.JsonNull } });
    const race = await Promise.allSettled([
      proposals.createReplacement(replacementInput), proposals.createReplacement(replacementInput),
      proposals.create({ tenantId: fixture.tenantId, projectId: fixture.projectId, findingId: newFindingId,
        requesterIdentityUserId: fixture.approverId, actorSubject: fixture.approverId })
    ]);
    assert.ok(race[0].status === "fulfilled" || race[1].status === "fulfilled");
    assert.equal(race[2].status, "rejected", "another scan cannot create a competing remediation");
    const replacement = await proposals.createReplacement(replacementInput);
    assert.equal(replacement.replayed, true);
    assert.equal(await prisma.remediation.count({ where: { tenantId: fixture.tenantId } }), 2);
    const id = String(replacement.proposal.id);
    const next = { tenantId: fixture.tenantId, remediationId: id, identityUserId: fixture.approverId };
    const contexts = new TrustedClaimExecutionContextService(prisma);
    const jobs = new RemediationJobRepository(prisma, new PrismaRemediationExecutionLifecycle(contexts, persistence));
    assert.equal(await jobs.claimNextPending("before-approval"), null);
    base = "f".repeat(40);
    await assert.rejects(proposals.prepareExecutionArtifact(next), /repository changed after replacement review/i);
    base = BASE_SHA;
    const artifact = await proposals.prepareExecutionArtifact(next);
    assert.notEqual(artifact.artifactHash, fixture.artifactHash);
    base = "f".repeat(40);
    await assert.rejects(proposals.decide({ ...next, decision: "approve" }), /reviewed repository state changed/i);
    base = BASE_SHA;
    assert.equal((await proposals.decide({ ...next, decision: "approve" })).approvalState, "approved");
    const lease = await jobs.claimNextPending("after-approval");
    assert.ok(lease);
    assert.equal(lease.id, id);
    const verifiedContext = await contexts.prepare(lease);
    assert.ok(verifiedContext?.predecessorBranch);
    github.exposeExistingBranch(verifiedContext.predecessorBranch);
    const beforeRestart = { ...github.mutationAttempts };
    await prisma.$transaction(async (tx) => {
      const replacementWorker = startProcess(tx, fixture, github);
      const outcome = await replacementWorker.orchestrator.execute(lease);
      assert.equal(outcome.kind, "failed");
      if (outcome.kind === "failed") assert.equal(outcome.code, "source_state_mismatch");
    }, { timeout: 15_000 });
    assert.deepEqual(github.mutationAttempts, beforeRestart, "a reappearing predecessor branch blocks all writes");
    assert.equal((await readExecution(prisma, fixture.proposalId)).status, "reconciliation_resolved");
    assert.deepEqual((await readJournal(prisma, execution.id)).slice(0, before.length), before);
    assert.ok((await readAudits(prisma, execution.id)).includes("REMEDIATION_EXECUTION_RECONCILIATION_RESOLVED"));

    const siblingFinding = { ...original, requirementId: "independent-gap", evidenceJson: Prisma.JsonNull };
    const [a, b] = await Promise.all([
      prisma.finding.create({ data: { ...siblingFinding, id: randomUUID() } }),
      prisma.finding.create({ data: { ...siblingFinding, id: randomUUID(), scanId } })
    ]);
    const fromFinding = (findingId: string) => proposals.create({ tenantId: fixture.tenantId, projectId: fixture.projectId, findingId,
      requesterIdentityUserId: fixture.approverId, actorSubject: fixture.approverId });
    const acrossScans = await Promise.allSettled([fromFinding(a.id), fromFinding(b.id)]);
    assert.equal(acrossScans.filter((result) => result.status === "fulfilled").length, 1);
    const rejected = acrossScans.find((result) => result.status === "rejected");
    assert.ok(rejected && rejectStatus(409)(rejected.reason));
  } finally { await prisma.$disconnect(); }
});
