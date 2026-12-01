import type { AuthenticatedRouteContext, AuthenticatedRouteExtension } from "../../../phase-06/src/api/server.js";
import { resolveAuthenticatedExternalIdentity } from "../identity/external-identity.js";
import { IdentityResolutionError, IdentityResolver } from "../identity/identity-resolver.js";
import {
  WorkspaceGitHubImportError,
  WorkspaceGitHubImportService
} from "../organizations/workspace-github-import-service.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ALLOWED_BODY_KEYS = new Set(["installationRecordId", "repositoryId", "name", "branch"]);

export interface WorkspaceGitHubImportApiOptions {
  readonly expectedIssuer: string;
  readonly acceptedIssuers?: ReadonlySet<string>;
  readonly allowFirstUseProvisioning: boolean;
}

export class WorkspaceGitHubImportApi implements AuthenticatedRouteExtension {
  constructor(
    private readonly identities: IdentityResolver,
    private readonly importer: WorkspaceGitHubImportService,
    private readonly options: WorkspaceGitHubImportApiOptions
  ) {}

  async handle(context: AuthenticatedRouteContext): Promise<boolean> {
    const match = context.pathname.match(/^\/api\/v1\/organizations\/([^/]+)\/github\/imports$/);
    if (!match || context.method !== "POST") return false;

    let organizationId: string;
    try {
      organizationId = decodeURIComponent(match[1]);
    } catch {
      organizationId = "";
    }
    if (!UUID.test(organizationId)) {
      context.sendJson(400, { error: "Invalid organization ID." });
      return true;
    }

    let rawBody: unknown;
    try {
      rawBody = await context.parseJsonBody();
    } catch {
      context.sendJson(400, { error: "Invalid JSON request body." });
      return true;
    }
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      context.sendJson(400, { error: "Request body must be a JSON object." });
      return true;
    }
    const body = rawBody as Record<string, unknown>;
    for (const key of Object.keys(body)) {
      if (!ALLOWED_BODY_KEYS.has(key)) {
        context.sendJson(400, { error: "Request contains unsupported parameters." });
        return true;
      }
    }
    if (
      typeof body.installationRecordId !== "string" ||
      typeof body.repositoryId !== "string" ||
      typeof body.name !== "string" ||
      (body.branch !== undefined && typeof body.branch !== "string")
    ) {
      context.sendJson(400, { error: "installationRecordId, repositoryId, and name are required strings." });
      return true;
    }

    try {
      const principal = resolveAuthenticatedExternalIdentity(
        context.identity,
        this.options.expectedIssuer,
        this.options.acceptedIssuers
      );
      const user = await this.identities.resolve(principal, this.options.allowFirstUseProvisioning);
      const result = await this.importer.importRepositoryProject({
        identityUserId: user.id,
        tenantId: context.identity.tenantId,
        actorSubject: principal.subject,
        organizationId,
        installationRecordId: body.installationRecordId,
        repositoryId: body.repositoryId,
        name: body.name,
        ...(body.branch !== undefined ? { branch: body.branch } : {})
      });
      context.sendJson(201, result);
      return true;
    } catch (error) {
      if (error instanceof IdentityResolutionError) {
        context.sendJson(error.statusCode, { error: error.message });
        return true;
      }
      if (error instanceof WorkspaceGitHubImportError) {
        context.sendJson(error.statusCode, {
          error: error.message,
          ...(error.details ?? {})
        });
        return true;
      }
      throw error;
    }
  }
}
