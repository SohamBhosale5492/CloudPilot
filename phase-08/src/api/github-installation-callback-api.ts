import type { AuthenticatedRouteContext, AuthenticatedRouteExtension } from "../../../phase-06/src/api/server.js";
import { IdentityResolutionError, type IdentityResolver } from "../identity/identity-resolver.js";
import { resolveAuthenticatedExternalIdentity, type VerifiedExternalIdentity } from "../identity/external-identity.js";
import {
  GitHubInstallationCallbackError,
  GitHubInstallationCallbackService,
  parseGitHubInstallationId,
  isValidGitHubConnectState
} from "../github/installation-callback.js";
import { GitHubInstallationVerificationError } from "../github/installation-verifier.js";

export interface GitHubInstallationCallbackRouteOptions {
  expectedIssuer: string;
  acceptedIssuers?: ReadonlySet<string>;
  allowFirstUseProvisioning: boolean;
}

export class GitHubInstallationCallbackApiRoutes implements AuthenticatedRouteExtension {
  constructor(
    private readonly identities: IdentityResolver,
    private readonly callback: GitHubInstallationCallbackService,
    private readonly options: GitHubInstallationCallbackRouteOptions
  ) {}

  async handle(context: AuthenticatedRouteContext): Promise<boolean> {
    if (context.pathname !== "/api/v1/github/installations/callback" || context.method !== "POST") return false;

    let body: unknown;
    try { body = await context.parseJsonBody(); }
    catch { context.sendJson(400, { error: "Invalid JSON request body." }); return true; }
    if (!isRecord(body)) {
      context.sendJson(400, { error: "Callback requires installationId, state, and setupAction 'install' or 'update'." });
      return true;
    }

    const keys = Object.keys(body).sort();
    const allowedRequestKeys = keys.join(",") === "setupAction,state";
    const allowedInstallKeys = keys.join(",") === "installationId,setupAction,state" || keys.join(",") === "code,installationId,setupAction,state";
    const isApprovalRequest = allowedRequestKeys && body.setupAction === "request" && isValidGitHubConnectState(body.state);
    const hasValidCode = body.code === undefined || (typeof body.code === "string" && body.code.trim().length > 0 && body.code.length <= 512);
    const isInstallOrUpdate = allowedInstallKeys &&
      typeof body.installationId === "string" && Boolean(parseGitHubInstallationId(body.installationId)) &&
      isValidGitHubConnectState(body.state) &&
      (body.setupAction === "install" || body.setupAction === "update") &&
      hasValidCode;

    if (!isApprovalRequest && !isInstallOrUpdate) {
      context.sendJson(400, { error: "Callback requires installationId, state, and setupAction 'install' or 'update'." });
      return true;
    }

    try {
      const principal: VerifiedExternalIdentity = resolveAuthenticatedExternalIdentity(
        context.identity,
        this.options.expectedIssuer,
        this.options.acceptedIssuers
      );
      const identity = await this.identities.resolve(principal, this.options.allowFirstUseProvisioning);

      if (isApprovalRequest) {
        const result = await this.callback.completeApprovalRequest({
          identityUserId: identity.id,
          state: body.state as string,
          setupAction: "request"
        });
        context.sendJson(202, result);
        return true;
      }

      const callbackInput = {
        identityUserId: identity.id,
        installationId: body.installationId as string,
        state: body.state as string,
        ...(context.identity.authProvider === "github"
          ? { actorProvider: "github", actorSubject: principal.subject }
          : {}),
        ...(typeof body.code === "string" ? { oauthCode: body.code.trim() } : {})
      };
      const result = await this.callback.complete(callbackInput);
      context.sendJson(result.alreadyConnected ? 200 : 201, result);
      return true;
    } catch (error) {
      if (error instanceof IdentityResolutionError) {
        context.sendJson(error.statusCode, { error: error.message });
        return true;
      }
      if (error instanceof GitHubInstallationCallbackError) {
        const statusCode = error.code === "intent_expired_or_consumed" || error.code === "installation_conflict" ? 409
          : error.code === "initiator_mismatch" || error.code === "installation_entitlement_denied" ? 403
            : error.code === "installation_entitlement_unverified" ? 422
              : error.code === "organization_forbidden" ? 404 : 400;
        const payload = (error.code === "installation_entitlement_denied" || error.code === "installation_entitlement_unverified")
          ? { error: error.message, code: error.code }
          : { error: error.message };
        context.sendJson(statusCode, payload);
        return true;
      }
      if (error instanceof GitHubInstallationVerificationError) {
        const statusCode = error.code === "installation_suspended" || error.code === "insufficient_permissions" ? 422
          : error.code === "github_not_found" ? 404
            : error.code === "github_unauthorized" || error.code === "github_forbidden" ? 502 : 503;
        context.sendJson(statusCode, { error: error.message });
        return true;
      }
      // Database errors are intentionally generic. No callback state, JWT,
      // credential material, or upstream response detail is returned or logged.
      context.sendJson(503, { error: "GitHub installation could not be saved. Retry the callback or start a new installation request." });
      return true;
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
