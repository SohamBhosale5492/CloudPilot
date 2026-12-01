import type { AuthenticatedRouteContext, AuthenticatedRouteExtension } from "../../../phase-06/src/api/server.js";
import type { IdentityResolver } from "../identity/identity-resolver.js";
import { resolveAuthenticatedExternalIdentity, type VerifiedExternalIdentity } from "../identity/external-identity.js";
import type { GitHubInstallationLifecycleStore } from "../github/installation-lifecycle.js";
import type { GitHubAppInstallationVerifier } from "../github/installation-verifier.js";
import {
  PrismaInstallationDiscoveryAuthorization,
  GitHubInstallationRepositoryClient,
  RepositoryDiscoveryError,
  type RepositoryMetadata
} from "../github/repository-discovery.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DECIMAL_ID = /^[1-9]\d{0,18}$/;

export interface GitHubInstallationRepositoriesApiOptions {
  expectedIssuer: string;
  acceptedIssuers?: ReadonlySet<string>;
  allowFirstUseProvisioning: boolean;
  verifier?: GitHubAppInstallationVerifier;
  lifecycle?: GitHubInstallationLifecycleStore;
}

export class GitHubInstallationRepositoriesApi implements AuthenticatedRouteExtension {
  constructor(
    private identities: IdentityResolver,
    private auth: PrismaInstallationDiscoveryAuthorization,
    private github: GitHubInstallationRepositoryClient,
    private options: GitHubInstallationRepositoriesApiOptions
  ) {}

  async handle(c: AuthenticatedRouteContext): Promise<boolean> {
    const list = c.pathname.match(/^\/api\/v1\/organizations\/([^/]+)\/github\/installations$/);
    const repos = c.pathname.match(/^\/api\/v1\/organizations\/([^/]+)\/github\/installations\/([^/]+)\/repositories$/);
    const branches = c.pathname.match(/^\/api\/v1\/organizations\/([^/]+)\/github\/installations\/([^/]+)\/repositories\/([^/]+)\/branches$/);
    if (c.method !== "GET" || (!list && !repos && !branches)) return false;

    const orgId = decodeURIComponent((list ?? repos ?? branches)![1]);
    if (!UUID.test(orgId)) {
      c.sendJson(404, { error: "Organization not found." });
      return true;
    }

    try {
      const identity = await this.identities.resolve(
        resolveAuthenticatedExternalIdentity(c.identity, this.options.expectedIssuer, this.options.acceptedIssuers) as VerifiedExternalIdentity,
        this.options.allowFirstUseProvisioning
      );

      if (list) {
        const rows = await this.auth.installations(identity.id, orgId);
        if (!rows) {
          c.sendJson(404, { error: "Organization not found." });
          return true;
        }
        const pendingApproval = typeof this.auth.pendingApprovalRequests === "function"
          ? await this.auth.pendingApprovalRequests(identity.id, orgId)
          : null;
        c.sendJson(200, {
          installations: rows.map((x) => {
            const entry = x as {
              id: string;
              githubAccountLogin: string;
              githubAccountType: string;
              status: string;
              createdAt: Date;
              disconnectedAt?: Date | null;
            };
            return {
              id: entry.id,
              accountLogin: entry.githubAccountLogin,
              accountType: entry.githubAccountType,
              status: entry.status,
              connectedAt: entry.createdAt.toISOString(),
              ...(entry.disconnectedAt ? { disconnectedAt: entry.disconnectedAt.toISOString() } : {})
            };
          }),
          ...(pendingApproval && pendingApproval.length > 0
            ? {
                pendingApprovalRequests: pendingApproval.map((p) => ({
                  id: p.id,
                  requestedAt: (p.requestedAt ?? p.expiresAt).toISOString(),
                  expiresAt: p.expiresAt.toISOString()
                }))
              }
            : {})
        });
        return true;
      }

      const recordId = decodeURIComponent((repos ?? branches)![2]);
      if (!UUID.test(recordId)) {
        c.sendJson(404, { error: "Installation not found." });
        return true;
      }

      const pageParam = c.url.searchParams.getAll("page");
      const sizeParam = c.url.searchParams.getAll("perPage");
      if (pageParam.length > 1 || sizeParam.length > 1) {
        c.sendJson(400, { error: "Pagination parameters are invalid." });
        return true;
      }
      const parse = (v: string | undefined, d: number, max: number) => {
        if (v === undefined) return d;
        if (!/^[1-9]\d*$/.test(v)) return null;
        const n = Number(v);
        return Number.isSafeInteger(n) && n <= max ? n : null;
      };
      const page = parse(pageParam[0], 1, 10);
      const perPage = parse(sizeParam[0], repos ? 30 : 100, 100);
      if (page === null || perPage === null) {
        c.sendJson(400, { error: "Pagination parameters are invalid." });
        return true;
      }

      let installation: { githubInstallationId: bigint } | null = null;
      if (typeof this.auth.resolveWithStatus === "function") {
        const detailed = await this.auth.resolveWithStatus(identity.id, orgId, recordId);
        if (!detailed) {
          c.sendJson(404, { error: "Installation not found." });
          return true;
        }
        if (detailed.status === "suspended") {
          c.sendJson(409, {
            error: "This GitHub App installation is suspended on GitHub. Unsuspend it in GitHub settings to continue.",
            code: "installation_suspended"
          });
          return true;
        }
        if (detailed.status !== "active") {
          c.sendJson(409, {
            error: "This GitHub App installation has been revoked or disconnected. Reconnect GitHub to continue.",
            code: "installation_revoked"
          });
          return true;
        }
        installation = detailed;
      } else {
        installation = await this.auth.resolve(identity.id, orgId, recordId);
        if (!installation) {
          c.sendJson(404, { error: "Installation not found." });
          return true;
        }
      }

      const githubInstallationId = String(installation.githubInstallationId);

      if (branches) {
        const repoId = decodeURIComponent(branches[3]);
        if (!DECIMAL_ID.test(repoId)) {
          c.sendJson(400, { error: "Invalid repository ID." });
          return true;
        }
        let verifiedRepo: RepositoryMetadata | null;
        try {
          verifiedRepo = await this.github.verifyRepository(githubInstallationId, repoId);
        } catch (err) {
          if (await this.syncIfUnavailable(c, githubInstallationId, err)) return true;
          throw err;
        }
        if (!verifiedRepo) {
          c.sendJson(404, { error: "Repository not found under this GitHub App installation." });
          return true;
        }
        const branchResult = await this.github.listBranches(
          githubInstallationId,
          verifiedRepo.id,
          verifiedRepo.owner,
          verifiedRepo.name,
          page,
          perPage
        );
        c.sendJson(200, {
          repositoryId: verifiedRepo.id,
          fullName: verifiedRepo.fullName,
          defaultBranch: verifiedRepo.defaultBranch,
          emptyRepository: branchResult.emptyRepository,
          branches: branchResult.branches.map((branch) => ({
            ...branch,
            isDefault: verifiedRepo.defaultBranch !== null && branch.name === verifiedRepo.defaultBranch
          })),
          page,
          perPage,
          hasNextPage: branchResult.hasNextPage
        });
        return true;
      }

      const searchParam = c.url.searchParams.get("q");
      if (searchParam !== null && searchParam.trim().length > 0) {
        const query = searchParam.trim().toLowerCase();
        if (query.length > 100) {
          c.sendJson(400, { error: "Search query must not exceed 100 characters." });
          return true;
        }
        try {
          const allMatches: RepositoryMetadata[] = [];
          for (let currentPage = 1; currentPage <= 10; currentPage += 1) {
            const batch = await this.github.list(githubInstallationId, currentPage, 100);
            for (const item of batch.repositories) {
              if (item.fullName.toLowerCase().includes(query)) allMatches.push(item);
            }
            if (!batch.hasNextPage) break;
          }
          const offset = (page - 1) * perPage;
          const sliced = allMatches.slice(offset, offset + perPage);
          c.sendJson(200, {
            repositories: sliced,
            page,
            perPage,
            hasNextPage: offset + perPage < allMatches.length,
            totalMatches: allMatches.length
          });
          return true;
        } catch (err) {
          if (await this.syncIfUnavailable(c, githubInstallationId, err)) return true;
          throw err;
        }
      }

      let result;
      try {
        result = await this.github.list(githubInstallationId, page, perPage);
      } catch (err) {
        if (await this.syncIfUnavailable(c, githubInstallationId, err)) return true;
        throw err;
      }
      c.sendJson(200, { ...result, page, perPage, hasNextPage: page < 10 && page * perPage < 1000 && result.hasNextPage });
      return true;
    } catch (e) {
      if (e instanceof RepositoryDiscoveryError) {
        const status = e.code === "unauthorized" ? 502 : e.code === "forbidden" ? 403 : e.code === "not_found" ? 404 : e.code === "rate_limited" ? 429 : e.code === "timeout" ? 504 : 503;
        c.sendJson(status, { error: "GitHub repository discovery is unavailable." });
        return true;
      }
      c.sendJson(503, { error: "GitHub repository discovery is unavailable." });
      return true;
    }
  }

  private async syncIfUnavailable(
    c: AuthenticatedRouteContext,
    githubInstallationId: string,
    err: unknown
  ): Promise<boolean> {
    if (!this.options.verifier || !this.options.lifecycle) return false;
    if (!(err instanceof RepositoryDiscoveryError) || (err.code !== "forbidden" && err.code !== "not_found")) {
      return false;
    }
    try {
      await this.options.verifier.verify(githubInstallationId);
      return false;
    } catch (verifyErr) {
      const code = (verifyErr as { code?: string })?.code;
      if (code === "installation_suspended") {
        await this.options.lifecycle.syncInstallationStatus({
          githubInstallationId,
          status: "suspended",
          auditAction: "GITHUB_INSTALLATION_SUSPENDED",
          actorSystemId: "github-sync",
          metadata: { source: "discovery_preflight" }
        }).catch(() => undefined);
        c.sendJson(409, {
          error: "This GitHub App installation was suspended on GitHub. Unsuspend it in GitHub settings and retry.",
          code: "installation_suspended"
        });
        return true;
      }
      if (code === "installation_not_found") {
        await this.options.lifecycle.syncInstallationStatus({
          githubInstallationId,
          status: "revoked",
          auditAction: "GITHUB_INSTALLATION_REVOKED",
          actorSystemId: "github-sync",
          metadata: { source: "discovery_preflight" }
        }).catch(() => undefined);
        c.sendJson(409, {
          error: "This GitHub App installation was uninstalled or revoked on GitHub. Reconnect GitHub to continue.",
          code: "installation_revoked"
        });
        return true;
      }
      return false;
    }
  }
}
