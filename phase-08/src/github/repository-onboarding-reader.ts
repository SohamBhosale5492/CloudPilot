import { Prisma, type PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { synthesizeRepositoryOnboarding, type RepositoryOnboardingPlan } from "../../../phase-01/demo-service/src/onboarding-synthesis.js";
import type { IdentityResolver } from "../identity/identity-resolver.js";
import { hasOrganizationPermission } from "../organizations/permissions.js";
import { ContentsReadInstallationTokenService, gitBlobSha } from "./contents-read-token-service.js";

const API = "https://api.github.com";
const HTTP_TIMEOUT_MS = 15_000;
const TREE_BODY_LIMIT = 2 * 1024 * 1024;
const BLOB_LIMIT_BYTES = 128 * 1024;
const TOTAL_CONTENT_LIMIT_BYTES = 448 * 1024;
const MAX_ONBOARDING_FILES = 60;
const BLOB_FETCH_CONCURRENCY = 6;
const SHA = /^[0-9a-f]{40}$/i;
const DECIMAL_ID = /^[1-9]\d{0,18}$/;

export class GitHubOnboardingError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
    this.name = "GitHubOnboardingError";
  }
}

export type DiscoveryFreshnessState =
  | "not_analyzed"
  | "up_to_date"
  | "outdated"
  | "refresh_failed"
  | "authorization_unavailable";

export interface DiscoveryFreshnessMetadata {
  state: DiscoveryFreshnessState;
  reason: string;
  latestCommitSha?: string;
}

export interface GitHubOnboardingDiscoveryResponse extends RepositoryOnboardingPlan {
  repository: {
    owner: string;
    name: string;
    private?: boolean;
    branch?: string;
    defaultBranch: string;
    commitSha: string;
    githubRepositoryId: string;
  };
  discoveredAt?: string;
  freshness?: DiscoveryFreshnessMetadata;
}

export interface PersistedDiscoveryResponse {
  snapshot: GitHubOnboardingDiscoveryResponse | null;
  freshness: DiscoveryFreshnessMetadata;
  discoveredAt: string | null;
}

export interface GitHubProjectOnboardingReader {
  discoverProject(input: { tenantId: string; projectId: string; actorSubject: string; actorIssuer?: string }): Promise<GitHubOnboardingDiscoveryResponse>;
  getLatestDiscovery?(input: {
    tenantId: string;
    projectId: string;
    actorSubject: string;
    actorIssuer?: string;
    checkFreshness?: boolean;
  }): Promise<PersistedDiscoveryResponse>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function githubSha(value: unknown): string | null {
  return typeof value === "string" && SHA.test(value) ? value.toLowerCase() : null;
}

function githubId(value: unknown): string | null {
  if (typeof value === "string" && DECIMAL_ID.test(value)) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  return null;
}

function isCandidateOnboardingPath(filePath: string): boolean {
  if (!filePath || filePath.length > 512 || filePath.includes("\\") || filePath.startsWith("/")) return false;
  const parts = filePath.split("/");
  if (parts.some((seg) => !seg || seg === "." || seg === ".." || /[\u0000-\u001f]/.test(seg))) return false;
  if (/(^|\/)(?:node_modules|\.git|dist|build|coverage|\.venv|vendor)(\/|$)/i.test(filePath)) return false;
  if (/(^|\/)\.env(?:\.|$)/i.test(filePath)) return false;
  if (/\.(?:test|spec)\.(?:ts|js|mjs|cjs|tsx|jsx)$/i.test(filePath)) return false;
  const base = parts[parts.length - 1]?.toLowerCase() ?? "";
  if (base === "dockerfile" || base.startsWith("dockerfile.") || base === "go.mod" ||
      base === "requirements.txt" || base === "pyproject.toml" || base === "pom.xml" ||
      base === "build.gradle" || base === "build.gradle.kts" || base === "yarn.lock" ||
      base === "pnpm-lock.yaml" || base === "readme.md") {
    return true;
  }
  return /\.(?:ya?ml|json|ts|js|mjs|cjs)$/i.test(filePath);
}

function pathPriority(filePath: string): number {
  const lower = filePath.toLowerCase();
  const base = lower.split("/").pop() ?? lower;
  if (/(?:^|\/)(?:docker-)?compose[^/]*\.ya?ml$/.test(lower)) return 0;
  if (/(?:^|\/)(?:k8s|kubernetes|manifests|deploy)\/.*\.ya?ml$/.test(lower)) return 1;
  if (base === "dockerfile" || base.startsWith("dockerfile.")) return 2;
  if (base === "package.json" || base === "tsconfig.json" || base === "package-lock.json" || base === "yarn.lock" || base === "pnpm-lock.yaml") return 3;
  if (lower.includes("config/observability/") || lower.startsWith("prometheus/") || lower.startsWith("monitoring/")) return 4;
  if (/\.(?:ya?ml)$/.test(lower)) return 5;
  if (base === "readme.md") return 7;
  return 6;
}

async function readBoundedJson(response: Response, limitBytes: number, signal: AbortSignal): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new GitHubOnboardingError(502, "GitHub returned an empty response.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    if (signal.aborted) throw new GitHubOnboardingError(504, "GitHub repository read timed out.");
    const item = await reader.read();
    if (item.done) break;
    size += item.value.byteLength;
    if (size > limitBytes) {
      void reader.cancel().catch(() => undefined);
      throw new GitHubOnboardingError(413, "GitHub repository metadata exceeds allowed discovery limits.");
    }
    chunks.push(item.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new GitHubOnboardingError(502, "GitHub returned malformed JSON during repository discovery.");
  }
}

export class GitHubAppProjectOnboardingReader implements GitHubProjectOnboardingReader {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly tokens: ContentsReadInstallationTokenService,
    private readonly identities: IdentityResolver,
    private readonly expectedIssuer: string,
    private readonly fetcher: typeof fetch = fetch,
    private readonly timeoutMs = HTTP_TIMEOUT_MS,
    private readonly acceptedIssuers?: ReadonlySet<string>
  ) {}

  async discoverProject(input: { tenantId: string; projectId: string; actorSubject: string; actorIssuer?: string }): Promise<GitHubOnboardingDiscoveryResponse> {
    let localUser: { id: string };
    try {
      const issuer = input.actorIssuer ?? this.expectedIssuer;
      if (this.acceptedIssuers && !this.acceptedIssuers.has(issuer)) {
        throw new Error("Untrusted issuer");
      }
      localUser = await this.identities.resolve({ issuer, subject: input.actorSubject }, false);
    } catch {
      throw new GitHubOnboardingError(403, "Verified user identity is required to inspect a connected repository.");
    }

    const project = await this.prisma.project.findFirst({
      where: { id: input.projectId, tenantId: input.tenantId },
      select: { id: true, organizationId: true }
    });
    if (!project) throw new GitHubOnboardingError(404, "Project not found.");
    if (!project.organizationId) {
      throw new GitHubOnboardingError(409, "Adopt this project into an organization and connect a GitHub repository first.");
    }

    const member = await this.prisma.organizationMember.findFirst({
      where: {
        organizationId: project.organizationId,
        userId: localUser.id,
        status: "active",
        user: { is: { status: "active" } },
        organization: { is: { status: "active" } }
      },
      select: { role: true }
    });
    if (!member || (!hasOrganizationPermission(member.role, "project:update") && !hasOrganizationPermission(member.role, "organization:integrations"))) {
      throw new GitHubOnboardingError(403, "Forbidden: insufficient organization permissions.");
    }

    const adoption = await this.prisma.projectOrganizationAdoption.findFirst({
      where: { tenantId: input.tenantId, organizationId: project.organizationId, projectId: project.id, status: "approved" },
      select: { id: true }
    });
    if (!adoption) {
      throw new GitHubOnboardingError(409, "Organization adoption must be approved before reading the connected repository.");
    }

    const binding = await this.prisma.projectGitHubRepository.findFirst({
      where: {
        tenantId: input.tenantId,
        organizationId: project.organizationId,
        projectId: project.id,
        status: "active",
        installation: { is: { organizationId: project.organizationId, status: "active", organization: { is: { status: "active" } } } }
      },
      select: {
        id: true,
        githubRepositoryId: true,
        ownerLogin: true,
        repositoryName: true,
        selectedBranch: true,
        defaultBranch: true,
        installation: { select: { githubInstallationId: true } }
      }
    });
    if (!binding) {
      throw new GitHubOnboardingError(409, "No active GitHub App repository binding is configured for this project.");
    }

    const repositoryId = binding.githubRepositoryId.toString();
    const installationId = binding.installation.githubInstallationId.toString();
    const analysisStartedAt = new Date();
    const token = await this.tokens.token(installationId, repositoryId, false);

    const repo = asRecord(await this.getJson(`/repositories/${repositoryId}`, token, installationId));
    const owner = asRecord(repo?.owner);
    const defaultBranch = typeof repo?.default_branch === "string" ? repo.default_branch : "";
    if (!repo || githubId(repo.id) !== repositoryId || owner?.login !== binding.ownerLogin ||
        repo.name !== binding.repositoryName || !defaultBranch || repo.archived === true || repo.disabled === true) {
      throw new GitHubOnboardingError(409, "Connected GitHub repository metadata changed or is unavailable.");
    }

    const persistedBranch = typeof (binding as { selectedBranch?: string | null }).selectedBranch === "string" &&
      (binding as { selectedBranch?: string | null }).selectedBranch!.length > 0
      ? (binding as { selectedBranch?: string | null }).selectedBranch!
      : null;
    const targetBranch = persistedBranch ?? defaultBranch;

    let commit: Record<string, unknown> | null;
    try {
      commit = asRecord(await this.getJson(
        `/repos/${encodeURIComponent(binding.ownerLogin)}/${encodeURIComponent(binding.repositoryName)}/commits/${encodeURIComponent(targetBranch)}`,
        token,
        installationId
      ));
    } catch (error) {
      if (error instanceof GitHubOnboardingError && (error.statusCode === 404 || error.statusCode === 409 || error.statusCode === 422)) {
        if (persistedBranch !== null) {
          throw new GitHubOnboardingError(
            409,
            `The selected branch '${targetBranch}' was not found or may have been deleted or renamed on '${binding.ownerLogin}/${binding.repositoryName}'. Update the bound branch before running discovery.`
          );
        }
        throw new GitHubOnboardingError(
          409,
          `Branch '${targetBranch}' on '${binding.ownerLogin}/${binding.repositoryName}' has no commits yet or could not be found.`
        );
      }
      throw error;
    }
    const commitSha = githubSha(commit?.sha);
    const rootTreeSha = githubSha(asRecord(asRecord(commit?.commit)?.tree)?.sha);
    if (!commitSha || !rootTreeSha) {
      throw new GitHubOnboardingError(502, `Could not resolve commit tree for branch '${targetBranch}' from GitHub.`);
    }

    const treeObj = asRecord(await this.getJson(
      `/repos/${encodeURIComponent(binding.ownerLogin)}/${encodeURIComponent(binding.repositoryName)}/git/trees/${rootTreeSha}?recursive=1`,
      token,
      installationId
    ));
    const treeEntries = Array.isArray(treeObj?.tree) ? treeObj.tree : [];
    const candidates = treeEntries
      .map(asRecord)
      .filter((entry): entry is Record<string, unknown> => Boolean(
        entry &&
        entry.type === "blob" &&
        entry.mode === "100644" &&
        typeof entry.path === "string" &&
        isCandidateOnboardingPath(entry.path) &&
        githubSha(entry.sha) &&
        (typeof entry.size !== "number" || entry.size <= BLOB_LIMIT_BYTES)
      ))
      .sort((a, b) => {
        const pa = pathPriority(String(a.path));
        const pb = pathPriority(String(b.path));
        return pa !== pb ? pa - pb : String(a.path).localeCompare(String(b.path));
      })
      .slice(0, MAX_ONBOARDING_FILES);

    const fetchedBlobs: Array<{ path: string; content: string; byteLength: number } | null> = new Array(candidates.length).fill(null);
    let nextCandidateIdx = 0;
    const workerCount = Math.min(BLOB_FETCH_CONCURRENCY, candidates.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (nextCandidateIdx < candidates.length) {
          const idx = nextCandidateIdx++;
          const entry = candidates[idx]!;
          const filePath = String(entry.path);
          const blobSha = githubSha(entry.sha)!;
          const blob = asRecord(await this.getJson(
            `/repos/${encodeURIComponent(binding.ownerLogin)}/${encodeURIComponent(binding.repositoryName)}/git/blobs/${blobSha}`,
            token,
            installationId
          ));
          if (!blob || githubSha(blob.sha) !== blobSha || blob.encoding !== "base64" || typeof blob.content !== "string") continue;
          const compactBase64 = blob.content.replace(/[\r\n\t ]/g, "");
          const bytes = Buffer.from(compactBase64, "base64");
          if (bytes.byteLength > BLOB_LIMIT_BYTES || gitBlobSha(bytes) !== blobSha) continue;
          let content: string;
          try {
            content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          } catch {
            continue;
          }
          fetchedBlobs[idx] = { path: filePath, content, byteLength: bytes.byteLength };
        }
      })
    );

    const snapshotFiles: Array<{ path: string; content: string }> = [];
    let totalBytes = 0;
    for (const item of fetchedBlobs) {
      if (!item) continue;
      if (totalBytes + item.byteLength > TOTAL_CONTENT_LIMIT_BYTES) break;
      totalBytes += item.byteLength;
      snapshotFiles.push({ path: item.path, content: item.content });
    }

    const plan = await synthesizeRepositoryOnboarding(snapshotFiles);
    const repository = {
      owner: binding.ownerLogin,
      name: binding.repositoryName,
      private: Boolean(repo.private),
      branch: targetBranch,
      defaultBranch,
      commitSha,
      githubRepositoryId: repositoryId
    };
    const discoveredAt = new Date();
    const freshness: DiscoveryFreshnessMetadata = {
      state: "up_to_date",
      reason: `Analyzed ${targetBranch} at commit ${commitSha.slice(0, 7)}.`,
      latestCommitSha: commitSha
    };

    const fullResponse: GitHubOnboardingDiscoveryResponse = {
      ...plan,
      repository,
      discoveredAt: discoveredAt.toISOString(),
      freshness
    };

    let persistedResponse: GitHubOnboardingDiscoveryResponse = fullResponse;
    if (
      typeof (this.prisma as { $transaction?: unknown }).$transaction === "function" &&
      (this.prisma as { projectDiscoverySnapshot?: unknown }).projectDiscoverySnapshot &&
      typeof (binding as { id?: unknown }).id === "string"
    ) {
      const bindingId = (binding as { id: string }).id;
      try {
        await this.prisma.$transaction(async (tx) => {
        const currentProject = await tx.project.findFirst({
          where: { id: project.id, tenantId: input.tenantId, organizationId: project.organizationId! },
          select: { archivedAt: true }
        });
        if (!currentProject || currentProject.archivedAt) {
          throw new GitHubOnboardingError(409, "Project is archived or unavailable.");
        }
        const currentBinding = await tx.projectGitHubRepository.findFirst({
          where: {
            id: bindingId,
            tenantId: input.tenantId,
            organizationId: project.organizationId!,
            projectId: project.id,
            status: "active",
            githubRepositoryId: binding.githubRepositoryId
          },
          select: { id: true, selectedBranch: true, defaultBranch: true }
        });
        const currentBranch = currentBinding?.selectedBranch ?? currentBinding?.defaultBranch ?? defaultBranch;
        if (!currentBinding || currentBranch !== targetBranch) {
          throw new GitHubOnboardingError(409, "Repository binding or selected branch changed during discovery. Re-run discovery.");
        }

        const existingSnapshot = await tx.projectDiscoverySnapshot.findFirst({
          where: { tenantId: input.tenantId, organizationId: project.organizationId!, projectId: project.id },
          select: { id: true, discoveredAt: true, commitSha: true, selectedBranch: true, repositoryBindingId: true, snapshotJson: true }
        });
        // Concurrency guard: never let an older in-flight discovery overwrite a newer persisted snapshot for the same binding & branch.
        if (
          existingSnapshot &&
          existingSnapshot.repositoryBindingId === bindingId &&
          existingSnapshot.selectedBranch === targetBranch &&
          existingSnapshot.discoveredAt > analysisStartedAt
        ) {
          const newerSnapshot = asRecord(existingSnapshot.snapshotJson) as GitHubOnboardingDiscoveryResponse | null;
          if (newerSnapshot) {
            persistedResponse = {
              ...newerSnapshot,
              discoveredAt: existingSnapshot.discoveredAt.toISOString(),
              freshness: {
                state: "up_to_date",
                reason: `Analyzed ${existingSnapshot.selectedBranch} at commit ${existingSnapshot.commitSha.slice(0, 7)}.`,
                latestCommitSha: existingSnapshot.commitSha
              }
            };
          }
          return;
        }

        await tx.projectDiscoverySnapshot.upsert({
          where: {
            tenantId_organizationId_projectId: {
              tenantId: input.tenantId,
              organizationId: project.organizationId!,
              projectId: project.id
            }
          },
          create: {
            id: randomUUID(),
            tenantId: input.tenantId,
            organizationId: project.organizationId!,
            projectId: project.id,
            repositoryBindingId: bindingId,
            githubRepositoryId: binding.githubRepositoryId,
            ownerLogin: binding.ownerLogin,
            repositoryName: binding.repositoryName,
            repositoryPrivate: Boolean(repo.private),
            selectedBranch: targetBranch,
            defaultBranch,
            commitSha,
            engineVersion: plan.engineVersion,
            analysisStatus: plan.status,
            sourceDigest: plan.sourceDigest,
            snapshotJson: fullResponse as unknown as Prisma.InputJsonValue,
            discoveredByIdentityUserId: localUser.id,
            discoveredAt
          },
          update: {
            repositoryBindingId: bindingId,
            githubRepositoryId: binding.githubRepositoryId,
            ownerLogin: binding.ownerLogin,
            repositoryName: binding.repositoryName,
            repositoryPrivate: Boolean(repo.private),
            selectedBranch: targetBranch,
            defaultBranch,
            commitSha,
            engineVersion: plan.engineVersion,
            analysisStatus: plan.status,
            sourceDigest: plan.sourceDigest,
            snapshotJson: fullResponse as unknown as Prisma.InputJsonValue,
            discoveredByIdentityUserId: localUser.id,
            discoveredAt
          },
          select: { id: true }
        });

        await tx.organizationAuditEvent.create({
          data: {
            organizationId: project.organizationId!,
            tenantId: input.tenantId,
            projectId: project.id,
            actorType: "user",
            actorUserId: localUser.id,
            action: "GITHUB_DISCOVERY_COMPLETED",
            targetType: "project",
            targetId: project.id,
            metadata: {
              repositoryId,
              owner: binding.ownerLogin,
              name: binding.repositoryName,
              selectedBranch: targetBranch,
              commitSha,
              analysisStatus: plan.status,
              engineVersion: plan.engineVersion
            } as Prisma.InputJsonValue
          },
          select: { id: true }
        });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      } catch (error) {
        if (error instanceof GitHubOnboardingError) throw error;
        const errorCode = typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "db_error";
        console.error(JSON.stringify({
          component: "github_onboarding_discovery",
          stage: "persist_snapshot",
          projectId: project.id,
          errorCode
        }));
        throw new GitHubOnboardingError(500, "Could not save repository discovery results. Please try again.");
      }
    }

    return persistedResponse;
  }

  async getLatestDiscovery(input: {
    tenantId: string;
    projectId: string;
    actorSubject: string;
    actorIssuer?: string;
    checkFreshness?: boolean;
  }): Promise<PersistedDiscoveryResponse> {
    let localUser: { id: string };
    try {
      const issuer = input.actorIssuer ?? this.expectedIssuer;
      if (this.acceptedIssuers && !this.acceptedIssuers.has(issuer)) {
        throw new Error("Untrusted issuer");
      }
      localUser = await this.identities.resolve({ issuer, subject: input.actorSubject }, false);
    } catch {
      throw new GitHubOnboardingError(403, "Verified user identity is required to inspect discovery results.");
    }

    const project = await this.prisma.project.findFirst({
      where: { id: input.projectId, tenantId: input.tenantId },
      select: { id: true, organizationId: true }
    });
    if (!project) throw new GitHubOnboardingError(404, "Project not found.");
    if (!project.organizationId) {
      return {
        snapshot: null,
        discoveredAt: null,
        freshness: { state: "not_analyzed", reason: "No GitHub repository is connected to this project." }
      };
    }

    const member = await this.prisma.organizationMember.findFirst({
      where: {
        organizationId: project.organizationId,
        userId: localUser.id,
        status: "active",
        user: { is: { status: "active" } },
        organization: { is: { status: "active" } }
      },
      select: { role: true }
    });
    if (!member) {
      throw new GitHubOnboardingError(404, "Project not found.");
    }

    const adoption = await this.prisma.projectOrganizationAdoption.findFirst({
      where: { tenantId: input.tenantId, organizationId: project.organizationId, projectId: project.id, status: "approved" },
      select: { id: true }
    });
    if (!adoption) {
      return {
        snapshot: null,
        discoveredAt: null,
        freshness: { state: "authorization_unavailable", reason: "Organization adoption is not approved for this project." }
      };
    }

    const stored = await this.prisma.projectDiscoverySnapshot.findFirst({
      where: { tenantId: input.tenantId, organizationId: project.organizationId, projectId: project.id },
      select: {
        repositoryBindingId: true,
        githubRepositoryId: true,
        repositoryPrivate: true,
        selectedBranch: true,
        commitSha: true,
        discoveredAt: true,
        snapshotJson: true
      }
    });

    if (!stored) {
      return {
        snapshot: null,
        discoveredAt: null,
        freshness: { state: "not_analyzed", reason: "No architecture discovery snapshot has been saved for this project yet." }
      };
    }

    const activeBinding = await this.prisma.projectGitHubRepository.findFirst({
      where: {
        tenantId: input.tenantId,
        organizationId: project.organizationId,
        projectId: project.id,
        status: "active",
        installation: { is: { organizationId: project.organizationId, status: "active", organization: { is: { status: "active" } } } }
      },
      select: {
        id: true,
        githubRepositoryId: true,
        ownerLogin: true,
        repositoryName: true,
        selectedBranch: true,
        defaultBranch: true,
        installation: { select: { githubInstallationId: true } }
      }
    });

    // Security invariant: never expose stored private source evidence if GitHub access/binding was revoked.
    if (!activeBinding) {
      return {
        snapshot: null,
        discoveredAt: stored.discoveredAt.toISOString(),
        freshness: {
          state: "authorization_unavailable",
          reason: "GitHub repository access is disconnected, suspended, or revoked. Reconnect GitHub access to view discovery details."
        }
      };
    }

    const currentBranch = activeBinding.selectedBranch ?? activeBinding.defaultBranch ?? stored.selectedBranch;
    const bindingChanged =
      activeBinding.id !== stored.repositoryBindingId ||
      activeBinding.githubRepositoryId !== stored.githubRepositoryId ||
      currentBranch !== stored.selectedBranch;

    let freshness: DiscoveryFreshnessMetadata = bindingChanged
      ? {
          state: "outdated",
          reason: `Active binding is ${activeBinding.ownerLogin}/${activeBinding.repositoryName} (${currentBranch}), while the saved discovery analyzed ${stored.selectedBranch}. Re-discover to analyze the current branch.`
        }
      : {
          state: "up_to_date",
          reason: `Analyzed ${stored.selectedBranch} at commit ${stored.commitSha.slice(0, 7)}.`,
          latestCommitSha: stored.commitSha
        };

    if (stored.repositoryPrivate || (!bindingChanged && input.checkFreshness)) {
      try {
        const repositoryId = activeBinding.githubRepositoryId.toString();
        const installationId = activeBinding.installation.githubInstallationId.toString();
        const token = await this.tokens.token(installationId, repositoryId, false);
        if (!bindingChanged && input.checkFreshness) {
          const commit = asRecord(await this.getJson(
            `/repos/${encodeURIComponent(activeBinding.ownerLogin)}/${encodeURIComponent(activeBinding.repositoryName)}/commits/${encodeURIComponent(currentBranch)}`,
            token,
            installationId
          ));
          const headSha = githubSha(commit?.sha);
          if (headSha && headSha !== stored.commitSha) {
            freshness = {
              state: "outdated",
              latestCommitSha: headSha,
              reason: `Branch '${currentBranch}' has newer commits on GitHub (${headSha.slice(0, 7)} vs analyzed ${stored.commitSha.slice(0, 7)}).`
            };
          }
        } else {
          // Live GitHub authorization revalidation for private repositories even when webhooks are unavailable.
          const liveRepo = asRecord(await this.getJson(`/repositories/${repositoryId}`, token, installationId));
          if (!liveRepo || githubId(liveRepo.id) !== repositoryId || liveRepo.archived === true || liveRepo.disabled === true) {
            return {
              snapshot: null,
              discoveredAt: stored.discoveredAt.toISOString(),
              freshness: {
                state: "authorization_unavailable",
                reason: "GitHub access to this private repository is no longer available."
              }
            };
          }
        }
      } catch (error) {
        if (stored.repositoryPrivate || (error instanceof GitHubOnboardingError && (error.statusCode === 401 || error.statusCode === 403 || error.statusCode === 404))) {
          return {
            snapshot: null,
            discoveredAt: stored.discoveredAt.toISOString(),
            freshness: {
              state: "authorization_unavailable",
              reason: stored.repositoryPrivate
                ? "Could not confirm live GitHub authorization for this private repository."
                : "GitHub access to this repository or branch is no longer available."
            }
          };
        }
        freshness = {
          state: "refresh_failed",
          reason: "Could not verify upstream commit freshness on GitHub; showing the last saved snapshot."
        };
      }
    }

    const baseSnapshot = asRecord(stored.snapshotJson) as GitHubOnboardingDiscoveryResponse | null;
    if (!baseSnapshot) {
      return {
        snapshot: null,
        discoveredAt: null,
        freshness: { state: "not_analyzed", reason: "Stored discovery snapshot was invalid." }
      };
    }

    const hydrated: GitHubOnboardingDiscoveryResponse = {
      ...baseSnapshot,
      discoveredAt: stored.discoveredAt.toISOString(),
      freshness
    };
    return {
      snapshot: hydrated,
      discoveredAt: stored.discoveredAt.toISOString(),
      freshness
    };
  }

  private async getJson(path: string, token: string, installationId: string): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      let response: Response;
      try {
        response = await this.fetcher(`${API}${path}`, {
          method: "GET",
          redirect: "error",
          signal: controller.signal,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28"
          }
        });
      } catch {
        throw new GitHubOnboardingError(controller.signal.aborted ? 504 : 502, "Failed to reach GitHub API during repository discovery.");
      }
      if (!response.ok) {
        try { void response.body?.cancel().catch(() => undefined); } catch { /* ignore */ }
        if (response.status === 401) this.tokens.invalidate(installationId);
        throw new GitHubOnboardingError(
          response.status === 404 ? 404 : response.status === 401 || response.status === 403 ? 403 : 502,
          "GitHub repository discovery request was rejected."
        );
      }
      return await readBoundedJson(response, TREE_BODY_LIMIT, controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }
}
