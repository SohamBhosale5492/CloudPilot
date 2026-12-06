import type { AuthenticatedRouteContext, AuthenticatedRouteExtension } from "../../../phase-06/src/api/server.js";
import { hasRoutePermission } from "../../../phase-06/src/rbac/guard.js";
import type { IdentityResolver } from "../identity/identity-resolver.js";
import { IdentityResolutionError } from "../identity/identity-resolver.js";
import { resolveAuthenticatedExternalIdentity, type VerifiedExternalIdentity } from "../identity/external-identity.js";
import { RemediationProposalError, type RemediationProposalStore } from "./remediation-proposal-repo.js";
import type { RemediationExecutionArtifactPreparationService } from "../remediation/execution-artifact-preparation.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function decodePathId(value: string): string | null {
  try { return decodeURIComponent(value); } catch { return null; }
}

function readPageOptions(context: AuthenticatedRouteContext): { limit: number; cursor?: string; includeArchived?: boolean } | null {
  const limits = context.url.searchParams.getAll("limit");
  const cursors = context.url.searchParams.getAll("cursor");
  const includeArchiveds = context.url.searchParams.getAll("includeArchived");
  if (limits.length > 1 || cursors.length > 1 || includeArchiveds.length > 1) return null;

  let limit = 20;
  if (limits.length === 1) {
    if (!/^(?:[1-9]\d*)$/.test(limits[0])) return null;
    limit = Number(limits[0]);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) return null;
  }

  let cursor: string | undefined;
  if (cursors.length === 1) {
    cursor = cursors[0];
    if (!cursor || !UUID.test(cursor)) return null;
  }

  let includeArchived = false;
  if (includeArchiveds.length === 1) {
    if (includeArchiveds[0] !== "true" && includeArchiveds[0] !== "false") return null;
    includeArchived = includeArchiveds[0] === "true";
  }

  return { limit, ...(cursor ? { cursor } : {}), ...(includeArchived ? { includeArchived: true } : {}) };
}

export interface RemediationProposalApiOptions {
  expectedIssuer: string;
  acceptedIssuers?: ReadonlySet<string>;
}

function sendKnownError(context: AuthenticatedRouteContext, error: unknown): boolean {
  if (error instanceof IdentityResolutionError || error instanceof RemediationProposalError) {
    context.sendJson(error.statusCode, { error: error.message, ...(error instanceof RemediationProposalError && error.details ? error.details : {}) });
    return true;
  }
  return false;
}

/** Proposal and approval routes deliberately have no scheduler/GitHub dependency. */
export class RemediationProposalApiRoutes implements AuthenticatedRouteExtension {
  constructor(
    private readonly identities: IdentityResolver,
    private readonly proposals: RemediationProposalStore,
    private readonly options: RemediationProposalApiOptions,
    private readonly artifactPreparation?: RemediationExecutionArtifactPreparationService
  ) {}

  async handle(context: AuthenticatedRouteContext): Promise<boolean> {
    const projectProposals = context.pathname.match(/^\/api\/v1\/projects\/([^/]+)\/remediation-proposals$/);
    if (projectProposals && context.method === "GET") {
      const projectId = decodePathId(projectProposals[1]);
      if (!projectId || !UUID.test(projectId)) {
        context.sendJson(400, { error: "Invalid project ID." });
        return true;
      }
      if (!hasRoutePermission(context.identity, "remediation:read", true)) {
        context.sendJson(403, { error: "Forbidden: insufficient permissions." });
        return true;
      }
      const options = readPageOptions(context);
      if (!options) {
        context.sendJson(400, { error: "Invalid limit or cursor." });
        return true;
      }
      try {
        const localUser = await this.resolveIdentity(context);
        const page = await this.proposals.listByProject({
          tenantId: context.identity.tenantId,
          projectId,
          identityUserId: localUser.id,
          limit: options.limit,
          cursor: options.cursor,
          ...(options.includeArchived ? { includeArchived: true } : {})
        });
        context.sendJson(200, {
          items: page.items,
          nextCursor: page.nextCursor,
          hasMore: page.hasMore
        });
      } catch (error) {
        if (!sendKnownError(context, error)) throw error;
      }
      return true;
    }

    const create = context.pathname.match(/^\/api\/v1\/projects\/([^/]+)\/remediation-proposals$/);
    if (create && context.method === "POST") {
      const projectId = decodePathId(create[1]);
      if (!projectId || !UUID.test(projectId)) {
        context.sendJson(400, { error: "Invalid project ID." });
        return true;
      }
      if (!hasRoutePermission(context.identity, "remediation:create", true)) {
        context.sendJson(403, { error: "Forbidden: insufficient permissions." });
        return true;
      }
      let body: unknown;
      try { body = await context.parseJsonBody(); }
      catch { context.sendJson(400, { error: "Invalid JSON request body." }); return true; }
      if (!body || typeof body !== "object" || Array.isArray(body) ||
          Object.keys(body as Record<string, unknown>).length !== 1 ||
          typeof (body as Record<string, unknown>).findingId !== "string" ||
          !UUID.test((body as Record<string, string>).findingId)) {
        context.sendJson(400, { error: "Request body must contain only a valid findingId." });
        return true;
      }
      try {
        const localUser = await this.resolveIdentity(context);
        const result = await this.proposals.create({
          tenantId: context.identity.tenantId,
          projectId,
          findingId: (body as Record<string, string>).findingId,
          requesterIdentityUserId: localUser.id,
          actorSubject: context.identity.userId
        });
        context.sendJson(result.replayed ? 200 : 202, { proposal: result.proposal, replayed: result.replayed });
      } catch (error) {
        if (!sendKnownError(context, error)) throw error;
      }
      return true;
    }

    const proposal = context.pathname.match(/^\/api\/v1\/remediation-proposals\/([^/]+)(?:\/(approve|reject|prepare-artifact|replacement|cancel|archive|restore))?$/);
    if (!proposal || !(context.method === "GET" && !proposal[2] || context.method === "POST" && proposal[2])) return false;
    const remediationId = decodePathId(proposal[1]);
    if (!remediationId || !UUID.test(remediationId)) {
      context.sendJson(404, { error: "Remediation proposal not found." });
      return true;
    }
    if (context.method === "GET" && !hasRoutePermission(context.identity, "remediation:read", true)) {
      context.sendJson(403, { error: "Forbidden: insufficient permissions." });
      return true;
    }

    try {
      if (context.method === "GET") {
        const localUser = await this.resolveIdentity(context);
        const result = await this.proposals.read({
          tenantId: context.identity.tenantId,
          remediationId,
          identityUserId: localUser.id
        });
        context.sendJson(200, { proposal: result });
      } else if (proposal[2] === "cancel") {
        if (!hasRoutePermission(context.identity, "remediation:create", true)) {
          context.sendJson(403, { error: "Forbidden: insufficient permissions." });
          return true;
        }
        if (!this.proposals.cancel) {
          context.sendJson(503, { error: "Proposal cancellation is unavailable." });
          return true;
        }
        const localUser = await this.resolveIdentity(context);
        const result = await this.proposals.cancel({
          tenantId: context.identity.tenantId,
          remediationId,
          identityUserId: localUser.id
        });
        context.sendJson(200, result);
      } else if (proposal[2] === "archive" || proposal[2] === "restore") {
        if (!hasRoutePermission(context.identity, "remediation:create", true)) {
          context.sendJson(403, { error: "Forbidden: insufficient permissions." });
          return true;
        }
        if (!this.proposals.setArchived) {
          context.sendJson(503, { error: "Remediation archival is unavailable." });
          return true;
        }
        const localUser = await this.resolveIdentity(context);
        const result = await this.proposals.setArchived({
          tenantId: context.identity.tenantId,
          remediationId,
          identityUserId: localUser.id,
          archived: proposal[2] === "archive"
        });
        context.sendJson(200, result);
      } else if (proposal[2] === "replacement") {
        if (!hasRoutePermission(context.identity, "remediation:create", true)) {
          context.sendJson(403, { error: "Forbidden: insufficient permissions." });
          return true;
        }
        if (!this.proposals.createReplacement) {
          context.sendJson(503, { error: "Remediation replacement is unavailable." });
          return true;
        }
        const localUser = await this.resolveIdentity(context);
        const result = await this.proposals.createReplacement({
          tenantId: context.identity.tenantId, remediationId, identityUserId: localUser.id, actorSubject: context.identity.userId
        });
        context.sendJson(result.replayed ? 200 : 202, result);
      } else if (proposal[2] === "prepare-artifact") {
        if (!this.artifactPreparation) {
          context.sendJson(503, { error: "Execution artifact preparation is unavailable." });
          return true;
        }
        if (!hasRoutePermission(context.identity, "remediation:create", true)) {
          context.sendJson(403, { error: "Forbidden: insufficient permissions." });
          return true;
        }
        let body: unknown;
        try { body = await context.parseJsonBody(); }
        catch { context.sendJson(400, { error: "Invalid JSON request body." }); return true; }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          context.sendJson(400, { error: "Artifact preparation does not accept caller-supplied execution data." });
          return true;
        }
        const record = body as Record<string, unknown>;
        const keys = Object.keys(record);
        if (keys.some((k) => k !== "pullRequestMode")) {
          context.sendJson(400, { error: "Artifact preparation does not accept caller-supplied execution data." });
          return true;
        }
        let pullRequestMode: "regular" | "draft" | undefined;
        if (Object.hasOwn(record, "pullRequestMode")) {
          if (record.pullRequestMode !== "regular" && record.pullRequestMode !== "draft") {
            context.sendJson(400, { error: "pullRequestMode must be 'regular' or 'draft'." });
            return true;
          }
          pullRequestMode = record.pullRequestMode;
        }
        const result = await this.artifactPreparation.prepare({
          tenantId: context.identity.tenantId,
          remediationId,
          identity: resolveAuthenticatedExternalIdentity(
            context.identity,
            this.options.expectedIssuer,
            this.options.acceptedIssuers
          ),
          ...(pullRequestMode !== undefined ? { pullRequestMode } : {})
        });
        context.sendJson(200, { artifactHash: result.artifactHash, replayed: result.replayed });
      } else {
        const localUser = await this.resolveIdentity(context);
        const result = await this.proposals.decide({
          tenantId: context.identity.tenantId,
          remediationId,
          identityUserId: localUser.id,
          decision: proposal[2] as "approve" | "reject"
        });
        if (result.kind === "conflict") {
          context.sendJson(409, { error: result.message, approvalState: result.approvalState });
        } else {
          context.sendJson(200, { remediationId, approvalState: result.approvalState, status: result.status });
        }
      }
    } catch (error) {
      if (!sendKnownError(context, error)) throw error;
    }
    return true;
  }

  private resolveIdentity(context: AuthenticatedRouteContext) {
    const identity: VerifiedExternalIdentity = resolveAuthenticatedExternalIdentity(
      context.identity,
      this.options.expectedIssuer,
      this.options.acceptedIssuers
    );
    // Proposal operations never provision identities implicitly.
    return this.identities.resolve(identity, false);
  }
}
