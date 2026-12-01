import type { PrismaClient } from "@prisma/client";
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
const SHA = /^[0-9a-f]{40}$/i;
const DECIMAL_ID = /^[1-9]\d{0,18}$/;

export class GitHubOnboardingError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
    this.name = "GitHubOnboardingError";
  }
}

export interface GitHubOnboardingDiscoveryResponse extends RepositoryOnboardingPlan {
  repository: {
    owner: string;
    name: string;
    branch?: string;
    defaultBranch: string;
    commitSha: string;
    githubRepositoryId: string;
  };
}

export interface GitHubProjectOnboardingReader {
  discoverProject(input: { tenantId: string; projectId: string; actorSubject: string }): Promise<GitHubOnboardingDiscoveryResponse>;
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
  return /\.(?:ya?ml|json|ts|js|mjs|cjs)$/i.test(filePath);
}

function pathPriority(filePath: string): number {
  const lower = filePath.toLowerCase();
  if (/(?:^|\/)(?:docker-)?compose[^/]*\.ya?ml$/.test(lower)) return 0;
  if (/(?:^|\/)(?:k8s|kubernetes|manifests|deploy)\/.*\.ya?ml$/.test(lower)) return 1;
  if (lower.endsWith("package.json")) return 2;
  if (lower.includes("config/observability/") || lower.startsWith("prometheus/") || lower.startsWith("monitoring/")) return 3;
  if (/\.(?:ya?ml)$/.test(lower)) return 4;
  return 5;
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
      if (error instanceof GitHubOnboardingError && (error.statusCode === 404 || error.statusCode === 422) && persistedBranch !== null) {
        throw new GitHubOnboardingError(
          409,
          `The selected branch '${targetBranch}' was not found or may have been deleted or renamed on '${binding.ownerLogin}/${binding.repositoryName}'. Update the bound branch before running discovery.`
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

    const snapshotFiles: Array<{ path: string; content: string }> = [];
    let totalBytes = 0;
    for (const entry of candidates) {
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
      if (totalBytes + bytes.byteLength > TOTAL_CONTENT_LIMIT_BYTES) break;
      let content: string;
      try {
        content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        continue;
      }
      totalBytes += bytes.byteLength;
      snapshotFiles.push({ path: filePath, content });
    }

    const plan = await synthesizeRepositoryOnboarding(snapshotFiles);
    return {
      ...plan,
      repository: {
        owner: binding.ownerLogin,
        name: binding.repositoryName,
        branch: targetBranch,
        defaultBranch,
        commitSha,
        githubRepositoryId: repositoryId
      }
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
