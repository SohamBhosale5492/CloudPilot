import type { AuthenticatedRouteContext, AuthenticatedRouteExtension } from "../../../phase-06/src/api/server.js";
import { resolveAuthenticatedExternalIdentity } from "../identity/external-identity.js";
import type { IdentityResolver } from "../identity/identity-resolver.js";
import type { ProjectGitHubBindingService } from "../organizations/project-github-binding-service.js";
import { ProjectGitHubBindingError } from "../organizations/project-github-binding-service.js";

export class ProjectGitHubBindingApi implements AuthenticatedRouteExtension {
  constructor(
    private identities: IdentityResolver,
    private service: ProjectGitHubBindingService,
    private options: { expectedIssuer: string; acceptedIssuers?: ReadonlySet<string>; allowFirstUseProvisioning: boolean }
  ) {}

  async handle(c: AuthenticatedRouteContext): Promise<boolean> {
    const m = c.pathname.match(/^\/api\/v1\/organizations\/([^/]+)\/projects\/([^/]+)\/github-repository$/);
    if (!m || !(c.method === "PUT" || c.method === "PATCH" || c.method === "GET" || c.method === "DELETE")) return false;
    const org = decodeURIComponent(m[1]);
    const project = decodeURIComponent(m[2]);
    try {
      const identity = await this.identities.resolve(
        resolveAuthenticatedExternalIdentity(c.identity, this.options.expectedIssuer, this.options.acceptedIssuers),
        this.options.allowFirstUseProvisioning
      );
      const base = { identityUserId: identity.id, tenantId: c.identity.tenantId, organizationId: org, projectId: project };
      if (c.method === "GET") {
        const row = await this.service.current(base);
        c.sendJson(200, {
          binding: row
            ? {
                id: row.id,
                installationRecordId: row.installationRecordId,
                repositoryId: String(row.githubRepositoryId),
                owner: row.ownerLogin,
                name: row.repositoryName,
                selectedBranch: (row as { selectedBranch?: string | null }).selectedBranch ?? null,
                defaultBranch: (row as { defaultBranch?: string | null }).defaultBranch ?? null,
                status: row.status,
                createdAt: row.createdAt.toISOString(),
                updatedAt: row.updatedAt.toISOString()
              }
            : null
        });
        return true;
      }
      if (c.method === "DELETE") {
        const result = await this.service.disconnect(base);
        c.sendJson(200, result);
        return true;
      }
      if (c.method === "PATCH") {
        let body: unknown;
        try {
          body = await c.parseJsonBody();
        } catch {
          c.sendJson(400, { error: "Invalid JSON request body." });
          return true;
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          c.sendJson(400, { error: "Request must contain only branch." });
          return true;
        }
        const record = body as Record<string, unknown>;
        const keys = Object.keys(record);
        if (keys.length !== 1 || keys[0] !== "branch" || typeof record.branch !== "string") {
          c.sendJson(400, { error: "Request must contain only branch." });
          return true;
        }
        const result = await this.service.updateBranch({ ...base, branch: record.branch });
        const row = result.binding as typeof result.binding & { selectedBranch?: string | null; defaultBranch?: string | null };
        c.sendJson(200, {
          binding: {
            id: row.id,
            installationRecordId: row.installationRecordId,
            repositoryId: String(row.githubRepositoryId),
            owner: row.ownerLogin,
            name: row.repositoryName,
            selectedBranch: row.selectedBranch ?? null,
            defaultBranch: row.defaultBranch ?? null,
            status: row.status,
            createdAt: row.createdAt.toISOString(),
            updatedAt: row.updatedAt.toISOString()
          },
          changed: result.changed
        });
        return true;
      }
      let body: unknown;
      try {
        body = await c.parseJsonBody();
      } catch {
        c.sendJson(400, { error: "Invalid JSON request body." });
        return true;
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        c.sendJson(400, { error: "Request must contain only installationRecordId, repositoryId, and optional branch." });
        return true;
      }
      const record = body as Record<string, unknown>;
      const keys = Object.keys(record).sort().join(",");
      if (
        (keys !== "installationRecordId,repositoryId" && keys !== "branch,installationRecordId,repositoryId") ||
        typeof record.installationRecordId !== "string" ||
        typeof record.repositoryId !== "string" ||
        (record.branch !== undefined && typeof record.branch !== "string")
      ) {
        c.sendJson(400, { error: "Request must contain only installationRecordId, repositoryId, and optional branch." });
        return true;
      }
      const binding = await this.service.bind({
        ...base,
        installationRecordId: record.installationRecordId,
        repositoryId: record.repositoryId,
        ...(typeof record.branch === "string" ? { branch: record.branch } : {})
      });
      const bindingRecord = binding as typeof binding & { selectedBranch?: string | null; defaultBranch?: string | null };
      c.sendJson(201, {
        binding: {
          id: binding.id,
          repositoryId: String(binding.githubRepositoryId),
          owner: binding.ownerLogin,
          name: binding.repositoryName,
          ...(bindingRecord.selectedBranch !== undefined ? { selectedBranch: bindingRecord.selectedBranch } : {}),
          ...(bindingRecord.defaultBranch !== undefined ? { defaultBranch: bindingRecord.defaultBranch } : {}),
          status: binding.status,
          createdAt: binding.createdAt.toISOString()
        }
      });
      return true;
    } catch (e) {
      if (e instanceof ProjectGitHubBindingError) {
        const status =
          e.code === "invalid" ? 400
            : (e.code === "conflict" || e.code === "archived" || e.code === "active_execution" || e.code === "empty_repository" || e.code === "branch_not_found") ? 409
              : e.code === "unavailable" ? 503 : 404;
        c.sendJson(status, {
          error:
            e.code === "active_execution" ? "Cannot modify or disconnect GitHub repository while a remediation execution is active or awaiting reconciliation."
              : e.code === "archived" ? "Project is archived. Restore it before modifying the GitHub repository binding."
                : e.code === "conflict" ? "Project or repository already has an active binding."
                  : e.code === "empty_repository" ? "Repository has no commits or branches yet."
                    : e.code === "branch_not_found" ? "Selected branch does not exist in the GitHub repository."
                      : e.code === "invalid" ? "Invalid repository binding request."
                        : e.code === "unavailable" ? "GitHub repository could not be verified."
                          : "Project or repository binding not found."
        });
        return true;
      }
      c.sendJson(503, { error: "Repository binding could not be completed." });
      return true;
    }
  }
}
