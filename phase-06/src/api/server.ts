import http from "node:http";
import { randomUUID } from "node:crypto";
import { URL } from "node:url";
import { PrismaClient, type Project } from "@prisma/client";
import { classifyJwtVerificationFailure, isDevelopmentEnvironment, logDevelopmentIssuerMismatch, verifyJwtToken, JwtVerifierConfig, AuthenticatedIdentity } from "../auth/jwt-verifier.js";
import { hasPermission, hasRoutePermission, Permission } from "../rbac/guard.js";
import { ProjectRepository, InvalidCursorError, type CreateProjectInput } from "../db/project-repo.js";
import { ScanRepository } from "../db/scan-repo.js";
import { FindingRepository } from "../db/finding-repo.js";
import { AuditRepository } from "../db/audit-repo.js";
import { checkDatabaseConnection } from "../db/client.js";
import { BoundedScanRunner, ActiveScanConflictError, ScanQueueFullError } from "../jobs/scan-runner.js";
import { validateProjectCreatePayload, sanitizeErrorDetails } from "./validation.js";
import {
  resolveTelemetryNetworkPolicyFromEnv,
  type TelemetryNetworkPolicy
} from "../../../phase-01/demo-service/src/telemetry-network-policy.js";
import type { ExpectedObservabilityModel } from "../../../phase-01/demo-service/src/expected-observability.js";

function parseLimitParam(param: string | null): number | undefined {
  if (!param) return undefined;
  const parsed = Number.parseInt(param, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export type WorkspacePermission =
  | "project:read"
  | "project:create"
  | "project:update"
  | "project:delete"
  | "scan:read"
  | "scan:create"
  | "finding:read"
  | "audit:read"
  | "remediation:read";

export interface WorkspaceProjectAccess {
  readonly identityUserId: string;
  readonly organizationId: string;
  readonly project: Project;
}

export interface WorkspaceAuthorizer {
  listAuthorizedOrganizationIds(
    identity: AuthenticatedIdentity,
    permission: WorkspacePermission,
    requestedOrganizationId?: string
  ): Promise<{ readonly identityUserId: string; readonly organizationIds: readonly string[] }>;

  authorizeProject(
    identity: AuthenticatedIdentity,
    projectId: string,
    permission: WorkspacePermission
  ): Promise<WorkspaceProjectAccess>;

  createProjectInOrganization(
    identity: AuthenticatedIdentity,
    organizationId: string,
    input: CreateProjectInput
  ): Promise<Project>;
}

export interface PublicRouteContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  method: string;
  pathname: string;
  url: URL;
  parseJsonBody(): Promise<unknown>;
  sendJson(statusCode: number, data: unknown): void;
  authenticateBearer(req: http.IncomingMessage, requestId: string): Promise<AuthenticatedIdentity | null>;
}

export interface PublicRouteExtension {
  handle(context: PublicRouteContext): Promise<boolean>;
  initialize?(): Promise<void>;
  shutdown?(): Promise<void>;
}

export interface SessionAuthenticationResult {
  status: "authenticated" | "unauthenticated" | "csrf_forbidden" | "none";
  identity?: AuthenticatedIdentity;
  error?: string;
}

export interface SessionAuthenticator {
  authenticateRequest(
    req: http.IncomingMessage,
    method: string
  ): Promise<SessionAuthenticationResult>;
}

export interface ServerConfig {
  port?: number;
  host?: string;
  prisma: PrismaClient;
  jwtConfig?: JwtVerifierConfig;
  sessionAuthenticator?: SessionAuthenticator;
  allowedOrigins?: readonly string[];
  scanRunner?: BoundedScanRunner;
  fetchImpl?: typeof fetch;
  telemetryNetworkPolicy?: TelemetryNetworkPolicy;
  publicRouteExtensions?: PublicRouteExtension[];
  routeExtensions?: AuthenticatedRouteExtension[];
  workspaceAuthorizer?: WorkspaceAuthorizer;
  requireWorkspaceAuthorizer?: boolean;
}

/** A route extension runs only after the server's standard JWT authentication. */
export interface AuthenticatedRouteContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  method: string;
  pathname: string;
  url: URL;
  identity: AuthenticatedIdentity;
  parseJsonBody(): Promise<unknown>;
  sendJson(statusCode: number, data: unknown): void;
}

export interface AuthenticatedRouteExtension {
  handle(context: AuthenticatedRouteContext): Promise<boolean>;
  initialize?(): Promise<void>;
  shutdown?(): Promise<void>;
}

export class CloudPilotApiServer {
  private server: http.Server | null = null;
  private startPromise: Promise<number> | null = null;
  private stopPromise: Promise<void> | null = null;
  private lifecycleStopped = false;
  private lifecycleReady = false;
  private readonly prisma: PrismaClient;
  private readonly jwtConfig?: JwtVerifierConfig;
  private readonly sessionAuthenticator?: SessionAuthenticator;
  private readonly allowedOrigins: ReadonlySet<string>;
  private readonly projectRepo: ProjectRepository;
  private readonly scanRepo: ScanRepository;
  private readonly findingRepo: FindingRepository;
  private readonly auditRepo: AuditRepository;
  private readonly scanRunner: BoundedScanRunner;
  private readonly publicRouteExtensions: PublicRouteExtension[];
  private readonly routeExtensions: AuthenticatedRouteExtension[];
  private readonly workspaceAuthorizer?: WorkspaceAuthorizer;
  private readonly telemetryNetworkPolicy: TelemetryNetworkPolicy;

  constructor(private readonly config: ServerConfig) {
    if ((config.requireWorkspaceAuthorizer || process.env.NODE_ENV === "production") && !config.workspaceAuthorizer) {
      throw new Error("WorkspaceAuthorizer is required when running in production or workspace-isolated mode.");
    }
    if (!config.jwtConfig && !config.sessionAuthenticator) {
      throw new Error("At least one authentication provider (JWT verifier or session authenticator) is required.");
    }
    this.prisma = config.prisma;
    this.jwtConfig = config.jwtConfig;
    this.sessionAuthenticator = config.sessionAuthenticator;
    this.allowedOrigins = new Set((config.allowedOrigins ?? []).map((origin) => origin.trim()).filter(Boolean));
    this.projectRepo = new ProjectRepository(this.prisma);
    this.scanRepo = new ScanRepository(this.prisma);
    this.findingRepo = new FindingRepository(this.prisma);
    this.auditRepo = new AuditRepository(this.prisma);
    this.telemetryNetworkPolicy = config.telemetryNetworkPolicy ?? resolveTelemetryNetworkPolicyFromEnv();
    this.scanRunner = config.scanRunner ?? new BoundedScanRunner(this.prisma, {
      fetchImpl: config.fetchImpl,
      telemetryNetworkPolicy: this.telemetryNetworkPolicy
    });
    this.publicRouteExtensions = config.publicRouteExtensions ?? [];
    this.routeExtensions = config.routeExtensions ?? [];
    this.workspaceAuthorizer = config.workspaceAuthorizer;
  }

  start(port = this.config.port ?? 0, host = this.config.host ?? "127.0.0.1"): Promise<number> {
    if (this.startPromise) return this.startPromise;
    if (this.lifecycleStopped) return Promise.reject(new Error("API server has already been stopped."));
    this.startPromise = this.startInternal(port, host);
    return this.startPromise;
  }

  private async startInternal(port: number, host: string): Promise<number> {
    try {
      await this.scanRunner.initialize();
      for (const extension of this.publicRouteExtensions) {
        await extension.initialize?.();
      }
      for (const extension of this.routeExtensions) {
        await extension.initialize?.();
      }

      return await new Promise<number>((resolve, reject) => {
        this.server = http.createServer((req, res) => {
          this.handleRequest(req, res).catch((err) => {
            const statusCode =
              err && typeof err === "object" && "statusCode" in err && typeof (err as { statusCode: unknown }).statusCode === "number"
                ? (err as { statusCode: number }).statusCode
                : 500;
            this.sendJson(res, statusCode, { error: sanitizeErrorDetails(err) });
          });
        });

        this.server.once("error", reject);
        this.server.listen(port, host, () => {
          this.server?.removeAllListeners("error");
          this.lifecycleReady = true;
          const addr = this.server?.address();
          if (typeof addr === "object" && addr !== null) resolve(addr.port);
          else resolve(port);
        });
      });
    } catch (error) {
      this.lifecycleReady = false;
      try {
        if (this.server?.listening) await this.closeHttpServer();
        else this.server = null;
      } catch {
        this.server = null;
      }
      try {
        await this.cleanupRuntime();
      } catch {
        // Preserve the startup error; all cleanup steps are attempted independently.
      }
      this.lifecycleStopped = true;
      this.stopPromise = Promise.resolve();
      throw error;
    }
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.lifecycleReady = false;
    this.lifecycleStopped = true;
    this.stopPromise = this.stopRuntime();
    return this.stopPromise;
  }

  private async stopRuntime(): Promise<void> {
    let firstError: unknown;
    try {
      await this.closeHttpServer();
    } catch (error) {
      firstError = error;
    }
    try {
      await this.cleanupRuntime();
    } catch (error) {
      firstError ??= error;
    }
    if (firstError) throw firstError;
  }

  private async closeHttpServer(): Promise<void> {
    const server = this.server;
    if (!server) return;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    this.server = null;
  }

  private async cleanupRuntime(): Promise<void> {
    let firstError: unknown;
    for (const extension of [...this.routeExtensions].reverse()) {
      try {
        await extension.shutdown?.();
      } catch (error) {
        firstError ??= error;
      }
    }
    for (const extension of [...this.publicRouteExtensions].reverse()) {
      try {
        await extension.shutdown?.();
      } catch (error) {
        firstError ??= error;
      }
    }
    try {
      await this.scanRunner.shutdown();
    } catch (error) {
      firstError ??= error;
    }
    if (firstError) throw firstError;
  }

  private sendJson(res: http.ServerResponse, statusCode: number, data: unknown): void {
    res.statusCode = statusCode;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify(data));
  }

  private async parseJsonBody(req: http.IncomingMessage): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      const MAX_BODY_BYTES = 512 * 1024; // 512KB

      req.on("data", (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_BODY_BYTES) {
          reject(new Error("Request body too large."));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });

      req.on("end", () => {
        if (chunks.length === 0) {
          resolve({});
          return;
        }
        try {
          const raw = Buffer.concat(chunks).toString("utf8");
          resolve(JSON.parse(raw));
        } catch {
          reject(new Error("Invalid JSON in request body."));
        }
      });

      req.on("error", reject);
    });
  }

  private applyCorsHeaders(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    const origin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : undefined;
    if (!origin) return true;
    res.setHeader("Vary", "Origin");
    if (this.allowedOrigins.size === 0 || !this.allowedOrigins.has(origin)) {
      return false;
    }
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-CloudPilot-CSRF, Idempotency-Key");
    return true;
  }

  private async authenticateBearer(req: http.IncomingMessage, requestId: string): Promise<AuthenticatedIdentity | null> {
    const authHeader = req.headers["authorization"];
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      console.warn(JSON.stringify({ category: "malformed_token", requestId }));
      return null;
    }
    if (!this.jwtConfig) {
      console.warn(JSON.stringify({ category: "other_verification_failure", requestId }));
      return null;
    }

    const token = authHeader.slice("Bearer ".length).trim();
    const result = await verifyJwtToken(token, this.jwtConfig);
    if (!result.valid || !result.securityContext) {
      const category = classifyJwtVerificationFailure(result) ?? "other_verification_failure";
      if (isDevelopmentEnvironment() && category === "issuer_mismatch") {
        logDevelopmentIssuerMismatch(token, this.jwtConfig.expectedIssuer, requestId);
        return null;
      }
      console.warn(JSON.stringify({ category, requestId }));
      return null;
    }

    return {
      ...result.securityContext.identity,
      issuer: this.jwtConfig.expectedIssuer,
      authProvider: this.jwtConfig.claimsAdapter ? "entra" : "jwt"
    };
  }

  private async authenticateRequest(
    req: http.IncomingMessage,
    method: string,
    requestId: string
  ): Promise<{ identity?: AuthenticatedIdentity; statusCode?: number; error?: string }> {
    const authHeader = req.headers["authorization"];
    if (authHeader !== undefined) {
      const bearerIdentity = await this.authenticateBearer(req, requestId);
      if (!bearerIdentity) {
        return { statusCode: 401, error: "Unauthorized: Missing, invalid, or expired authentication token." };
      }
      return { identity: bearerIdentity };
    }

    if (this.sessionAuthenticator) {
      const sessionResult = await this.sessionAuthenticator.authenticateRequest(req, method);
      if (sessionResult.status === "authenticated" && sessionResult.identity) {
        return { identity: sessionResult.identity };
      }
      if (sessionResult.status === "csrf_forbidden") {
        return { statusCode: 403, error: sessionResult.error ?? "Forbidden: CSRF validation failed." };
      }
      if (sessionResult.status === "unauthenticated") {
        return { statusCode: 401, error: sessionResult.error ?? "Unauthorized: Invalid or expired session." };
      }
    }

    console.warn(JSON.stringify({ category: "malformed_token", requestId }));
    return { statusCode: 401, error: "Unauthorized: Missing, invalid, or expired authentication token." };
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const parsedUrl = new URL(req.url ?? "/", "http://localhost");
    const pathname = parsedUrl.pathname;

    // 1. Health Endpoints (No Auth Required)
    if (method === "GET" && pathname === "/health/liveness") {
      this.sendJson(res, 200, { status: "ok" });
      return;
    }

    if (method === "GET" && pathname === "/health/readiness") {
      if (!this.lifecycleReady || this.lifecycleStopped) {
        this.sendJson(res, 503, { status: "unready" });
        return;
      }
      const dbHealth = await checkDatabaseConnection(this.prisma);
      if (dbHealth.ok && this.lifecycleReady && !this.lifecycleStopped) {
        this.sendJson(res, 200, { status: "ready" });
      } else {
        this.sendJson(res, 503, { status: "unready" });
      }
      return;
    }

    // 2. CORS preflight & origin checks for /api/v1 routes
    const originAllowed = this.applyCorsHeaders(req, res);
    if (method === "OPTIONS" && pathname.startsWith("/api/v1")) {
      res.statusCode = originAllowed ? 204 : 403;
      res.end();
      return;
    }

    // 3. Explicit public authentication / discovery endpoints (/api/v1/auth/*)
    if (!pathname.startsWith("/api/v1")) {
      this.sendJson(res, 404, { error: "Route not found." });
      return;
    }

    const requestId = randomUUID();
    res.setHeader("X-Request-ID", requestId);

    for (const extension of this.publicRouteExtensions) {
      const handled = await extension.handle({
        req,
        res,
        method,
        pathname,
        url: parsedUrl,
        parseJsonBody: () => this.parseJsonBody(req),
        sendJson: (statusCode, data) => this.sendJson(res, statusCode, data),
        authenticateBearer: (incomingReq, reqId) => this.authenticateBearer(incomingReq, reqId)
      });
      if (handled) return;
    }

    // 4. Authentication for all protected /api/v1 routes
    const authResult = await this.authenticateRequest(req, method, requestId);
    if (!authResult.identity) {
      this.sendJson(res, authResult.statusCode ?? 401, {
        error: authResult.error ?? "Unauthorized: Missing, invalid, or expired authentication token."
      });
      return;
    }
    const identity = authResult.identity;

    const tenantId = identity.tenantId;

    // Phase-specific handlers share the API server's authentication lifecycle.
    for (const extension of this.routeExtensions) {
      const handled = await extension.handle({
        req,
        res,
        method,
        pathname,
        url: parsedUrl,
        identity,
        parseJsonBody: () => this.parseJsonBody(req),
        sendJson: (statusCode, data) => this.sendJson(res, statusCode, data)
      });
      if (handled) return;
    }

    // 3. Route Dispatch
    // ─── GET /api/v1/projects ───
    if (method === "GET" && pathname === "/api/v1/projects") {
      if (!hasRoutePermission(identity, "project:read", Boolean(this.workspaceAuthorizer))) {
        this.sendJson(res, 403, { error: "Forbidden: insufficient permissions." });
        return;
      }

      const rawIncludeArchived = parsedUrl.searchParams.get("includeArchived");
      if (rawIncludeArchived !== null && rawIncludeArchived !== "true" && rawIncludeArchived !== "false") {
        this.sendJson(res, 400, { error: "Invalid includeArchived query parameter." });
        return;
      }
      const requestedOrganizationId = parsedUrl.searchParams.get("organizationId") ?? undefined;
      const limit = parseLimitParam(parsedUrl.searchParams.get("limit"));
      const cursor = parsedUrl.searchParams.get("cursor") ?? undefined;

      if (this.workspaceAuthorizer) {
        const access = await this.workspaceAuthorizer.listAuthorizedOrganizationIds(
          identity,
          "project:read",
          requestedOrganizationId
        );
        const result = await this.projectRepo.list(tenantId, {
          limit,
          cursor,
          organizationIds: access.organizationIds,
          ...(rawIncludeArchived === "true" ? { includeArchived: true } : {})
        });
        this.sendJson(res, 200, result);
        return;
      }

      const result = await this.projectRepo.list(tenantId, {
        limit,
        cursor,
        ...(rawIncludeArchived === "true" ? { includeArchived: true } : {})
      });
      this.sendJson(res, 200, result);
      return;
    }

    // ─── POST /api/v1/projects and POST /api/v1/organizations/:orgId/projects ───
    const orgProjectMatch = pathname.match(/^\/api\/v1\/organizations\/([^/]+)\/projects$/);
    if (method === "POST" && (pathname === "/api/v1/projects" || orgProjectMatch !== null)) {
      if (!hasRoutePermission(identity, "project:create", Boolean(this.workspaceAuthorizer))) {
        this.sendJson(res, 403, { error: "Forbidden: insufficient permissions." });
        return;
      }

      let body: unknown;
      try {
        body = await this.parseJsonBody(req);
      } catch (bodyErr) {
        this.sendJson(res, 400, { error: (bodyErr as Error).message });
        return;
      }

      const pathOrgId = orgProjectMatch ? decodeURIComponent(orgProjectMatch[1]) : undefined;
      if (orgProjectMatch && (!pathOrgId || pathOrgId.includes("/"))) {
        this.sendJson(res, 400, { error: "Invalid organization ID." });
        return;
      }

      const val = validateProjectCreatePayload(body, this.telemetryNetworkPolicy);
      if (!val.valid || !val.data) {
        this.sendJson(res, 400, { error: val.error });
        return;
      }

      if (this.workspaceAuthorizer) {
        if (pathOrgId && val.data.organizationId && pathOrgId !== val.data.organizationId) {
          this.sendJson(res, 400, { error: "Request organizationId does not match the path organization ID." });
          return;
        }
        const targetOrgId = pathOrgId ?? val.data.organizationId;
        if (!targetOrgId) {
          this.sendJson(res, 400, { error: "Field 'organizationId' is required to create an organization-scoped project." });
          return;
        }
        const project = await this.workspaceAuthorizer.createProjectInOrganization(identity, targetOrgId, {
          name: val.data.name,
          repositoryUrl: val.data.repositoryUrl,
          expectedModel: val.data.expectedModel,
          targetConfig: val.data.targetConfig
        });
        this.sendJson(res, 201, { project });
        return;
      }

      // Standalone Phase 06 compatibility mode (no Phase 08 organization authorizer mounted)
      const existing = await this.projectRepo.findByName(tenantId, val.data.name);
      if (existing) {
        this.sendJson(res, 409, { error: `Project named '${val.data.name}' already exists in tenant.` });
        return;
      }

      const project = await this.projectRepo.create(tenantId, val.data);
      await this.auditRepo.record({
        tenantId,
        actorId: identity.userId,
        action: "PROJECT_CREATED",
        resourceType: "project",
        resourceId: project.id,
        projectId: project.id,
        metadata: { name: project.name }
      });

      this.sendJson(res, 201, { project });
      return;
    }

    // ─── Audit Events: GET /api/v1/audit-events ───
    if (method === "GET" && pathname === "/api/v1/audit-events") {
      if (!hasRoutePermission(identity, "audit:read", Boolean(this.workspaceAuthorizer))) {
        this.sendJson(res, 403, { error: "Forbidden: insufficient permissions." });
        return;
      }

      const limit = parseLimitParam(parsedUrl.searchParams.get("limit"));
      const cursor = parsedUrl.searchParams.get("cursor") ?? undefined;
      if (this.workspaceAuthorizer) {
        const requestedOrganizationId = parsedUrl.searchParams.get("organizationId") ?? undefined;
        const access = await this.workspaceAuthorizer.listAuthorizedOrganizationIds(
          identity,
          "audit:read",
          requestedOrganizationId
        );
        const result = await this.auditRepo.listForOrganizations(tenantId, access.organizationIds, { limit, cursor });
        this.sendJson(res, 200, result);
        return;
      }

      const result = await this.auditRepo.list(tenantId, { limit, cursor });
      this.sendJson(res, 200, result);
      return;
    }

    // Dynamic routes under /api/v1/projects/:projectId
    const projectRouteMatch = pathname.match(/^\/api\/v1\/projects\/([^/]+)(.*)$/);
    if (!projectRouteMatch) {
      this.sendJson(res, 404, { error: "Route not found." });
      return;
    }

    const projectId = projectRouteMatch[1];
    const subPath = projectRouteMatch[2]; // e.g. "", "/scans", "/scans/123", "/scans/123/findings"

    // Resolve project + workspace authorization
    let project: Project | null;
    let projectOrganizationId: string | null = null;
    let actorIdentityUserId: string | null = null;
    if (this.workspaceAuthorizer) {
      const requiredPerm: WorkspacePermission =
        method === "DELETE" && subPath === "" ? "project:delete" :
        method === "POST" && subPath === "/scans" ? "scan:create" :
        subPath.endsWith("/findings") ? "finding:read" :
        subPath.startsWith("/scans") ? "scan:read" : "project:read";
      if (!hasRoutePermission(identity, requiredPerm, Boolean(this.workspaceAuthorizer))) {
        this.sendJson(res, 403, { error: "Forbidden: insufficient permissions." });
        return;
      }
      const access = await this.workspaceAuthorizer.authorizeProject(identity, projectId, requiredPerm);
      project = access.project;
      projectOrganizationId = access.organizationId;
      actorIdentityUserId = access.identityUserId;
    } else {
      project = await this.projectRepo.findById(tenantId, projectId);
      if (!project) {
        // Return 404 for cross-tenant isolation and non-existent records
        this.sendJson(res, 404, { error: "Project not found." });
        return;
      }
      projectOrganizationId = (project as { organizationId?: string | null }).organizationId ?? null;
    }

    // ─── GET /api/v1/projects/:id ───
    if (method === "GET" && subPath === "") {
      if (!hasRoutePermission(identity, "project:read", Boolean(this.workspaceAuthorizer))) {
        this.sendJson(res, 403, { error: "Forbidden: insufficient permissions." });
        return;
      }
      this.sendJson(res, 200, { project });
      return;
    }

    // ─── DELETE /api/v1/projects/:id ───
    if (method === "DELETE" && subPath === "") {
      if (!hasRoutePermission(identity, "project:delete", Boolean(this.workspaceAuthorizer))) {
        this.sendJson(res, 403, { error: "Forbidden: insufficient permissions." });
        return;
      }
      await this.projectRepo.delete(tenantId, projectId);
      await this.auditRepo.record({
        tenantId,
        actorId: identity.userId,
        ...(actorIdentityUserId ? { actorIdentityUserId } : {}),
        action: "PROJECT_DELETED",
        resourceType: "project",
        resourceId: projectId,
        projectId
      });
      this.sendJson(res, 200, { success: true });
      return;
    }

    // ─── POST /api/v1/projects/:id/scans ───
    if (method === "POST" && subPath === "/scans") {
      if (!hasRoutePermission(identity, "scan:create", Boolean(this.workspaceAuthorizer))) {
        this.sendJson(res, 403, { error: "Forbidden: insufficient permissions." });
        return;
      }
      if ((project as { archivedAt?: Date | null }).archivedAt) {
        this.sendJson(res, 409, { error: "Project is archived. Restore it before starting a scan." });
        return;
      }

      let body: Record<string, unknown> = {};
      try {
        body = (await this.parseJsonBody(req)) as Record<string, unknown>;
      } catch {
        // empty body is allowed
      }

      const candidateModel = (body.modelOverride ?? project.expectedModel) as { requirements?: unknown } | null | undefined;
      if (!candidateModel || !Array.isArray(candidateModel.requirements) || candidateModel.requirements.length === 0) {
        this.sendJson(res, 400, {
          error: "Scan cannot start because this project has no configured expected observability requirements yet."
        });
        return;
      }

      const targetCfg = (project.targetConfig ?? {}) as Record<string, unknown>;
      const explicitMetricConfigs = (targetCfg.metricConfigs && typeof targetCfg.metricConfigs === "object" && !Array.isArray(targetCfg.metricConfigs))
        ? targetCfg.metricConfigs as Record<string, Record<string, unknown>>
        : {};
      const sourceAnalysisCfg = (targetCfg.sourceAnalysis && typeof targetCfg.sourceAnalysis === "object" && !Array.isArray(targetCfg.sourceAnalysis))
        ? targetCfg.sourceAnalysis as Record<string, unknown>
        : undefined;
      const sourceMetricConfigs = (sourceAnalysisCfg?.metricConfigs && typeof sourceAnalysisCfg.metricConfigs === "object" && !Array.isArray(sourceAnalysisCfg.metricConfigs))
        ? sourceAnalysisCfg.metricConfigs as Record<string, Record<string, unknown>>
        : {};
      const missingMetricIds: string[] = [];
      for (const reqItem of candidateModel.requirements) {
        if (!reqItem || typeof reqItem !== "object") continue;
        const r = reqItem as Record<string, unknown>;
        if (r.signal !== "metric" || typeof r.id !== "string") continue;
        const cfg = explicitMetricConfigs[r.id] ?? sourceMetricConfigs[r.id];
        const validCfg = Boolean(
          cfg &&
          typeof cfg.serviceName === "string" && cfg.serviceName.trim() &&
          typeof cfg.route === "string" && cfg.route.startsWith("/") &&
          typeof cfg.minimumCount === "number" && Number.isFinite(cfg.minimumCount) &&
          typeof cfg.maxEvidenceAgeMs === "number" && Number.isFinite(cfg.maxEvidenceAgeMs) && cfg.maxEvidenceAgeMs > 0
        );
        if (!validCfg) missingMetricIds.push(r.id);
      }
      if (typeof targetCfg.prometheusBaseUrl === "string" && targetCfg.prometheusBaseUrl.trim() && missingMetricIds.length > 0) {
        this.sendJson(res, 400, {
          error: `Scan cannot start because metric requirement(s) [${missingMetricIds.join(", ")}] are missing metric evaluation configuration (serviceName, route, minimumCount, maxEvidenceAgeMs). Reconcile or edit these metric requirements before scanning.`
        });
        return;
      }

      // Check active scan conflict
      const active = await this.scanRepo.findActiveScanForProject(tenantId, projectId);
      if (active) {
        this.sendJson(res, 409, { error: `An active scan (${active.id}) is already pending or running for this project.` });
        return;
      }

      let scan: import("@prisma/client").Scan;
      try {
        scan = await this.scanRepo.create({
          tenantId,
          ...(projectOrganizationId ? { organizationId: projectOrganizationId } : {}),
          projectId,
          triggeredById: identity.userId,
          modelOverride: body.modelOverride
        });
      } catch (createErr) {
        if (createErr instanceof ActiveScanConflictError) {
          this.sendJson(res, 409, { error: createErr.message });
          return;
        }
        throw createErr;
      }

      await this.auditRepo.record({
        tenantId,
        ...(projectOrganizationId ? { organizationId: projectOrganizationId } : {}),
        ...(actorIdentityUserId ? { actorIdentityUserId } : {}),
        actorId: identity.userId,
        action: "SCAN_TRIGGERED",
        resourceType: "scan",
        resourceId: scan.id,
        projectId
      });

      try {
        await this.scanRunner.enqueue({
          tenantId,
          projectId,
          scanId: scan.id,
          actorId: identity.userId,
          modelOverride: body.modelOverride as ExpectedObservabilityModel | undefined
        });
      } catch (enqueueErr) {
        // Rollback / mark scan as failed in DB so it doesn't permanently block subsequent scans
        await this.scanRepo.updateStatus(tenantId, scan.id, {
          status: "failed",
          error: enqueueErr instanceof Error ? enqueueErr.message : String(enqueueErr),
          completedAt: new Date()
        });

        if (enqueueErr instanceof ActiveScanConflictError) {
          this.sendJson(res, 409, { error: enqueueErr.message });
          return;
        }
        if (enqueueErr instanceof ScanQueueFullError) {
          this.sendJson(res, 429, { error: enqueueErr.message });
          return;
        }
        throw enqueueErr;
      }

      this.sendJson(res, 202, {
        scanId: scan.id,
        status: scan.status,
        projectId: scan.projectId,
        createdAt: scan.createdAt
      });
      return;
    }

    // ─── GET /api/v1/projects/:id/scans ───
    if (method === "GET" && subPath === "/scans") {
      if (!hasRoutePermission(identity, "scan:read", Boolean(this.workspaceAuthorizer))) {
        this.sendJson(res, 403, { error: "Forbidden: insufficient permissions." });
        return;
      }

      const limit = parseLimitParam(parsedUrl.searchParams.get("limit"));
      const cursor = parsedUrl.searchParams.get("cursor") ?? undefined;
      const result = await this.scanRepo.listByProject(tenantId, projectId, { limit, cursor });
      this.sendJson(res, 200, result);
      return;
    }

    // Subpaths under /api/v1/projects/:id/scans/:scanId
    const scanMatch = subPath.match(/^\/scans\/([^/]+)(.*)$/);
    if (!scanMatch) {
      this.sendJson(res, 404, { error: "Route not found." });
      return;
    }

    const scanId = scanMatch[1];
    const scanSubPath = scanMatch[2]; // e.g. "", "/findings"

    const scan = await this.scanRepo.findById(tenantId, scanId);
    if (!scan || scan.projectId !== projectId) {
      this.sendJson(res, 404, { error: "Scan not found." });
      return;
    }

    // ─── GET /api/v1/projects/:id/scans/:scanId ───
    if (method === "GET" && scanSubPath === "") {
      if (!hasRoutePermission(identity, "scan:read", Boolean(this.workspaceAuthorizer))) {
        this.sendJson(res, 403, { error: "Forbidden: insufficient permissions." });
        return;
      }
      this.sendJson(res, 200, { scan });
      return;
    }

    // ─── GET /api/v1/projects/:id/scans/:scanId/findings ───
    if (method === "GET" && scanSubPath === "/findings") {
      if (!hasRoutePermission(identity, "finding:read", Boolean(this.workspaceAuthorizer))) {
        this.sendJson(res, 403, { error: "Forbidden: insufficient permissions." });
        return;
      }

      const limit = parseLimitParam(parsedUrl.searchParams.get("limit"));
      const cursor = parsedUrl.searchParams.get("cursor") ?? undefined;
      const result = await this.findingRepo.listByScan(tenantId, scanId, { limit, cursor });
      this.sendJson(res, 200, result);
      return;
    }

    this.sendJson(res, 404, { error: "Route not found." });
  }
}
