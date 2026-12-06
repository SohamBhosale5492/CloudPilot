import type http from "node:http";
import type { PrismaClient } from "@prisma/client";
import type { PublicRouteContext, PublicRouteExtension } from "../../../phase-06/src/api/server.js";
import type { AuthenticatedIdentity } from "../../../phase-06/src/auth/jwt-verifier.js";
import { hasOrganizationPermission, type OrganizationPermission, type OrganizationRole } from "../organizations/permissions.js";
import {
  buildPublicAuthProviderDiscovery,
  type ResolvedAuthConfiguration
} from "../auth/auth-providers.js";
import { GitHubOAuthClient, GitHubOAuthClientError, GITHUB_OAUTH_ISSUER } from "../auth/github-oauth-client.js";
import {
  appendSetCookies,
  DatabaseSessionService,
  OAuthStateValidationError
} from "../auth/session-service.js";
import {
  AccountProvisioningError,
  GitHubAccountProvisioningService
} from "../identity/github-provisioning-service.js";

const ALL_ORG_PERMISSIONS: readonly OrganizationPermission[] = [
  "organization:read",
  "organization:update",
  "organization:members:manage",
  "organization:integrations",
  "organization:integrations:manage",
  "organization:transfer",
  "organization:delete",
  "project:read",
  "project:create",
  "project:update",
  "project:delete",
  "scan:read",
  "scan:create",
  "finding:read",
  "audit:read",
  "remediation:create",
  "remediation:approve",
  "remediation:read"
];

export function computeCapabilitiesForRoles(roles: readonly OrganizationRole[]): OrganizationPermission[] {
  const granted = new Set<OrganizationPermission>();
  for (const role of roles) {
    for (const permission of ALL_ORG_PERMISSIONS) {
      if (hasOrganizationPermission(role, permission)) {
        granted.add(permission);
      }
    }
  }
  return [...granted];
}

export function sanitizeReturnPath(raw: string | null): string | null {
  if (raw === null || raw === "") return "/overview";
  if (raw.length > 256) return null;
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.startsWith("/\\")) return null;
  if (/[\u0000-\u001f\u007f\\]/.test(raw) || raw.includes("..")) return null;
  try {
    const parsed = new URL(raw, "https://cloudpilot.invalid");
    if (parsed.origin !== "https://cloudpilot.invalid") return null;
    if (parsed.pathname.includes("..")) return null;
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

interface AuthRateWindow {
  startedAt: number;
  count: number;
}

export class AuthEndpointRateLimiter {
  private readonly windows = new Map<string, AuthRateWindow>();

  constructor(
    private readonly maxRequests = 30,
    private readonly windowMs = 60_000,
    private readonly maxKeys = 10_000
  ) {}

  allow(clientKey: string, now = Date.now()): boolean {
    for (const [key, entry] of this.windows) {
      if (now - entry.startedAt >= this.windowMs) {
        this.windows.delete(key);
      }
    }
    let current = this.windows.get(clientKey);
    if (!current) {
      if (this.windows.size >= this.maxKeys) return false;
      current = { startedAt: now, count: 0 };
      this.windows.set(clientKey, current);
    }
    if (now - current.startedAt >= this.windowMs) {
      current.startedAt = now;
      current.count = 0;
    }
    if (current.count >= this.maxRequests) {
      return false;
    }
    current.count += 1;
    return true;
  }
}

export interface SanitizedAuthCallbackDiagnostic {
  readonly component: "github_oauth_callback";
  readonly stage: "authorize_redirect" | "state_validation" | "oauth_exchange" | "account_provisioning";
  readonly outcome: "cancelled" | "state_invalid" | "invalid_code" | "registration_disabled" | "account_suspended" | "provider_error";
  readonly errorCode: string;
  readonly providerError?: string;
  readonly httpStatus?: number;
  readonly operation?: "token_exchange" | "user_profile";
  readonly timestamp: string;
}

function sanitizeDiagnosticToken(value: string | null | undefined): string {
  if (!value) return "unknown";
  const trimmed = value.trim();
  return /^[A-Za-z0-9_.-]{1,64}$/.test(trimmed) ? trimmed.toLowerCase() : "unrecognized_error";
}

function defaultDiagnosticLogger(entry: SanitizedAuthCallbackDiagnostic): void {
  process.stderr.write(`${JSON.stringify(entry)}\n`);
}

export interface PublicAuthApiRoutesOptions {
  readonly prisma: PrismaClient;
  readonly authConfig: ResolvedAuthConfiguration;
  readonly sessionService: DatabaseSessionService;
  readonly provisioningService: GitHubAccountProvisioningService;
  readonly githubOAuthClient?: GitHubOAuthClient;
  readonly rateLimiter?: AuthEndpointRateLimiter;
  readonly onDiagnostic?: (entry: SanitizedAuthCallbackDiagnostic) => void;
}

export class PublicAuthApiRoutes implements PublicRouteExtension {
  private readonly prisma: PrismaClient;
  private readonly authConfig: ResolvedAuthConfiguration;
  private readonly sessionService: DatabaseSessionService;
  private readonly provisioningService: GitHubAccountProvisioningService;
  private readonly githubOAuthClient?: GitHubOAuthClient;
  private readonly rateLimiter: AuthEndpointRateLimiter;
  private readonly onDiagnostic: (entry: SanitizedAuthCallbackDiagnostic) => void;

  constructor(options: PublicAuthApiRoutesOptions) {
    this.prisma = options.prisma;
    this.authConfig = options.authConfig;
    this.sessionService = options.sessionService;
    this.provisioningService = options.provisioningService;
    this.githubOAuthClient = options.githubOAuthClient ?? (
      options.authConfig.githubOAuth ? new GitHubOAuthClient(options.authConfig.githubOAuth) : undefined
    );
    this.rateLimiter = options.rateLimiter ?? new AuthEndpointRateLimiter();
    this.onDiagnostic = options.onDiagnostic ?? defaultDiagnosticLogger;
  }

  async handle(context: PublicRouteContext): Promise<boolean> {
    const { method, pathname } = context;

    if (method === "GET" && pathname === "/api/v1/auth/providers") {
      context.res.setHeader("Cache-Control", "no-store");
      context.sendJson(200, buildPublicAuthProviderDiscovery(this.authConfig));
      return true;
    }

    if (method === "GET" && pathname === "/api/v1/auth/session") {
      context.res.setHeader("Cache-Control", "no-store");
      await this.handleGetSession(context);
      return true;
    }

    if (method === "POST" && pathname === "/api/v1/auth/logout") {
      context.res.setHeader("Cache-Control", "no-store");
      await this.handleLogout(context);
      return true;
    }

    if (method === "GET" && pathname === "/api/v1/auth/github/start") {
      context.res.setHeader("Cache-Control", "no-store");
      await this.handleGitHubStart(context);
      return true;
    }

    if (method === "GET" && pathname === "/api/v1/auth/github/callback") {
      context.res.setHeader("Cache-Control", "no-store");
      await this.handleGitHubCallback(context);
      return true;
    }

    return false;
  }

  private rateLimitClientKey(req: http.IncomingMessage, bucket: string): string {
    return `${bucket}:${req.socket.remoteAddress ?? "unknown"}`;
  }

  private async handleGetSession(context: PublicRouteContext): Promise<void> {
    let identity: AuthenticatedIdentity | null = null;
    if (context.req.headers.authorization !== undefined) {
      identity = await context.authenticateBearer(context.req, "session-lookup");
    } else {
      const sessionAuth = await this.sessionService.authenticateRequest(context.req, "GET");
      if (sessionAuth.status === "authenticated" && sessionAuth.identity) {
        identity = sessionAuth.identity;
      }
    }

    if (!identity) {
      context.sendJson(200, {
        authenticated: false,
        authProvider: null,
        user: null,
        organizations: [],
        capabilities: []
      });
      return;
    }

    const issuer = identity.issuer ?? this.authConfig.primaryIssuer;
    if (!this.authConfig.acceptedIssuers.has(issuer)) {
      context.sendJson(200, {
        authenticated: false,
        authProvider: null,
        user: null,
        organizations: [],
        capabilities: []
      });
      return;
    }

    const external = await this.prisma.externalIdentity.findUnique({
      where: { issuer_subject: { issuer, subject: identity.userId } },
      include: { user: true }
    });

    if (!external || external.user.status !== "active") {
      context.sendJson(200, {
        authenticated: false,
        authProvider: null,
        user: null,
        organizations: [],
        capabilities: []
      });
      return;
    }

    const memberships = await this.prisma.organizationMember.findMany({
      where: {
        userId: external.user.id,
        status: "active",
        organization: { is: { status: "active" } }
      },
      include: {
        organization: {
          select: { id: true, displayName: true, status: true, createdAt: true }
        }
      },
      orderBy: { createdAt: "asc" }
    });

    const organizations = memberships.map((membership) => ({
      id: membership.organization.id,
      displayName: membership.organization.displayName,
      status: membership.organization.status,
      role: membership.role,
      createdAt: membership.organization.createdAt
    }));

    const orgRoles = memberships
      .map((m) => m.role)
      .filter((r): r is OrganizationRole => r === "owner" || r === "admin" || r === "operator" || r === "viewer");
    const capabilities = computeCapabilitiesForRoles(orgRoles);

    context.sendJson(200, {
      authenticated: true,
      authProvider: identity.authProvider ?? (issuer === GITHUB_OAUTH_ISSUER ? "github" : "entra"),
      user: {
        id: external.user.id,
        subject: identity.userId,
        displayName: external.user.displayName ?? identity.displayName ?? null,
        email: external.user.emailVerifiedAt ? external.user.email : null,
        status: external.user.status,
        createdAt: external.user.createdAt
      },
      organizations,
      capabilities
    });
  }

  private async handleLogout(context: PublicRouteContext): Promise<void> {
    if (!this.rateLimiter.allow(this.rateLimitClientKey(context.req, "logout"))) {
      context.sendJson(429, { error: "Too many logout requests. Please wait and try again." });
      return;
    }

    const hasSessionCookie = Boolean(this.sessionService.readSessionCookieToken(context.req));
    if (hasSessionCookie) {
      const check = await this.sessionService.authenticateRequest(context.req, "POST");
      if (check.status === "csrf_forbidden") {
        context.sendJson(403, { error: check.error ?? "Forbidden: CSRF validation failed." });
        return;
      }
    }

    const clearCookies = await this.sessionService.revokeSessionByRequest(context.req);
    appendSetCookies(context.res, clearCookies);
    context.sendJson(200, { ok: true });
  }

  private async handleGitHubStart(context: PublicRouteContext): Promise<void> {
    if (!this.githubOAuthClient || !this.authConfig.githubOAuth) {
      context.sendJson(404, { error: "GitHub authentication is not enabled." });
      return;
    }
    if (!this.rateLimiter.allow(this.rateLimitClientKey(context.req, "github-start"))) {
      context.sendJson(429, { error: "Too many sign-in attempts. Please wait and try again." });
      return;
    }

    const returnPath = sanitizeReturnPath(context.url.searchParams.get("returnTo"));
    if (!returnPath) {
      context.sendJson(400, { error: "Invalid returnTo redirect target." });
      return;
    }

    const { state, codeChallenge, txCookieHeader } = await this.sessionService.createOAuthTransaction(returnPath);
    const authorizeUrl = this.githubOAuthClient.buildAuthorizationUrl({ state, codeChallenge });

    appendSetCookies(context.res, [txCookieHeader]);
    context.res.statusCode = 302;
    context.res.setHeader("Location", authorizeUrl);
    context.res.end();
  }

  private resolveFrontendRedirectTarget(req: http.IncomingMessage, pathAndQuery: string): string {
    const allowedOrigins = new Set(this.authConfig.session.allowedOrigins);
    const hostHeader = typeof req.headers.host === "string" ? req.headers.host.trim() : "";
    if (hostHeader) {
      const protocol = this.authConfig.session.cookieSecure ? "https:" : "http:";
      const requestOrigin = `${protocol}//${hostHeader}`;
      if (allowedOrigins.has(requestOrigin)) {
        return pathAndQuery;
      }
    }
    const base = this.authConfig.session.frontendBaseUrl;
    return base ? `${base}${pathAndQuery}` : pathAndQuery;
  }

  private redirectToLoginError(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    code: "cancelled" | "state_invalid" | "invalid_code" | "registration_disabled" | "account_suspended" | "provider_error"
  ): void {
    res.statusCode = 302;
    res.setHeader("Location", this.resolveFrontendRedirectTarget(req, `/login?authError=${encodeURIComponent(code)}`));
    res.end();
  }

  private async handleGitHubCallback(context: PublicRouteContext): Promise<void> {
    if (!this.githubOAuthClient || !this.authConfig.githubOAuth) {
      context.sendJson(404, { error: "GitHub authentication is not enabled." });
      return;
    }

    appendSetCookies(context.res, [this.sessionService.clearOAuthTransactionCookie()]);

    if (!this.rateLimiter.allow(this.rateLimitClientKey(context.req, "github-callback"))) {
      context.sendJson(429, { error: "Too many sign-in callback attempts. Please wait and try again." });
      return;
    }

    const oauthError = context.url.searchParams.get("error");
    if (oauthError) {
      const outcome = oauthError === "access_denied" ? "cancelled" : "provider_error";
      this.onDiagnostic({
        component: "github_oauth_callback",
        stage: "authorize_redirect",
        outcome,
        errorCode: "oauth_authorize_error",
        providerError: sanitizeDiagnosticToken(oauthError),
        timestamp: new Date().toISOString()
      });
      this.redirectToLoginError(context.req, context.res, outcome);
      return;
    }

    const code = context.url.searchParams.get("code") ?? "";
    const state = context.url.searchParams.get("state") ?? "";
    if (!code || !state) {
      this.onDiagnostic({
        component: "github_oauth_callback",
        stage: "state_validation",
        outcome: "state_invalid",
        errorCode: "missing_code_or_state",
        timestamp: new Date().toISOString()
      });
      this.redirectToLoginError(context.req, context.res, "state_invalid");
      return;
    }

    let consumed: { returnPath: string; pkceVerifier: string };
    try {
      consumed = await this.sessionService.consumeOAuthTransaction(context.req, state);
    } catch (error) {
      if (error instanceof OAuthStateValidationError) {
        this.onDiagnostic({
          component: "github_oauth_callback",
          stage: "state_validation",
          outcome: "state_invalid",
          errorCode: error.code,
          timestamp: new Date().toISOString()
        });
        this.redirectToLoginError(context.req, context.res, "state_invalid");
        return;
      }
      throw error;
    }

    let profile;
    try {
      profile = await this.githubOAuthClient.exchangeCodeForProfile({
        code,
        codeVerifier: consumed.pkceVerifier
      });
    } catch (error) {
      if (error instanceof GitHubOAuthClientError) {
        const outcome = error.code === "invalid_code" ? "invalid_code" : "provider_error";
        this.onDiagnostic({
          component: "github_oauth_callback",
          stage: "oauth_exchange",
          outcome,
          errorCode: error.code,
          ...(error.details?.providerError ? { providerError: error.details.providerError } : {}),
          ...(error.details?.httpStatus !== undefined ? { httpStatus: error.details.httpStatus } : {}),
          ...(error.details?.operation ? { operation: error.details.operation } : {}),
          timestamp: new Date().toISOString()
        });
        this.redirectToLoginError(context.req, context.res, outcome);
        return;
      }
      this.onDiagnostic({
        component: "github_oauth_callback",
        stage: "oauth_exchange",
        outcome: "provider_error",
        errorCode: "unexpected_exchange_error",
        timestamp: new Date().toISOString()
      });
      this.redirectToLoginError(context.req, context.res, "provider_error");
      return;
    }

    let provisioned;
    try {
      provisioned = await this.provisioningService.provisionOrResolve(
        profile,
        this.authConfig.githubSelfServiceProvisioningEnabled
      );
    } catch (error) {
      if (error instanceof AccountProvisioningError) {
        const outcome = error.code === "registration_disabled"
          ? "registration_disabled"
          : error.code === "account_suspended"
            ? "account_suspended"
            : "provider_error";
        this.onDiagnostic({
          component: "github_oauth_callback",
          stage: "account_provisioning",
          outcome,
          errorCode: error.code,
          timestamp: new Date().toISOString()
        });
        this.redirectToLoginError(context.req, context.res, outcome);
        return;
      }
      throw error;
    }

    const priorSessionCookieToken = this.sessionService.readSessionCookieToken(context.req);
    const { setCookieHeaders } = await this.sessionService.createSession({
      identityUserId: provisioned.identityUserId,
      tenantId: provisioned.tenantId,
      issuer: GITHUB_OAUTH_ISSUER,
      subject: profile.subject,
      authProvider: "github",
      displayName: provisioned.displayName,
      priorSessionCookieToken
    });

    appendSetCookies(context.res, setCookieHeaders);
    const safeReturnPath = sanitizeReturnPath(consumed.returnPath) ?? "/overview";
    context.res.statusCode = 302;
    context.res.setHeader("Location", this.resolveFrontendRedirectTarget(context.req, safeReturnPath));
    context.res.end();
  }
}
