import { JwksKeyResolver } from "../../../phase-06/src/auth/jwks-resolver.js";
import { EntraV2ClaimsAdapter, type JwtVerifierConfig } from "../../../phase-06/src/auth/jwt-verifier.js";

const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_SESSION_TTL_SECONDS = 8 * 60 * 60; // 8 hours
const MIN_SESSION_TTL_SECONDS = 300;
const MAX_SESSION_TTL_SECONDS = 86_400;
const DEFAULT_GITHUB_SCOPES = ["read:user"] as const;
const SAFE_GITHUB_IDENTITY_SCOPES = new Set(["read:user", "user:email"]);

export interface AuthProviderEnvironment {
  NODE_ENV?: string;
  // Microsoft Entra OIDC (optional when GitHub auth is configured)
  OIDC_ISSUER?: string;
  OIDC_AUDIENCE?: string;
  OIDC_TENANT_ID?: string;
  OIDC_ALLOWED_CLIENT_IDS?: string;
  OIDC_JWKS_URI?: string;
  // GitHub OAuth App (optional when Entra OIDC is configured)
  GITHUB_OAUTH_CLIENT_ID?: string;
  GITHUB_OAUTH_CLIENT_SECRET?: string;
  GITHUB_OAUTH_CALLBACK_URL?: string;
  GITHUB_OAUTH_SCOPES?: string;
  // Provisioning & Session controls
  CLOUDPILOT_GITHUB_PROVISIONING_ENABLED?: string;
  CLOUDPILOT_SESSION_TTL_SECONDS?: string;
  CLOUDPILOT_COOKIE_SECURE?: string;
  CLOUDPILOT_ALLOWED_ORIGINS?: string;
  CLOUDPILOT_FRONTEND_URL?: string;
}

export interface GitHubOAuthConfiguration {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly callbackUrl: string;
  readonly scopes: readonly string[];
}

export interface MicrosoftPublicDiscoveryConfig {
  readonly enabled: true;
  readonly tenantId: string;
  readonly clientId: string;
  readonly apiClientId: string;
}

export interface SessionConfiguration {
  readonly ttlSeconds: number;
  readonly cookieSecure: boolean;
  readonly allowedOrigins: readonly string[];
  readonly frontendBaseUrl: string;
}

export interface ResolvedAuthConfiguration {
  readonly jwtConfig?: JwtVerifierConfig;
  readonly microsoftPublic?: MicrosoftPublicDiscoveryConfig;
  readonly githubOAuth?: GitHubOAuthConfiguration;
  readonly githubSelfServiceProvisioningEnabled: boolean;
  readonly acceptedIssuers: ReadonlySet<string>;
  readonly primaryIssuer: string;
  readonly session: SessionConfiguration;
}

export interface PublicAuthProviderDiscovery {
  readonly providers: {
    readonly github: {
      readonly enabled: boolean;
    };
    readonly microsoft: {
      readonly enabled: boolean;
      readonly tenantId?: string;
      readonly clientId?: string;
      readonly apiClientId?: string;
    };
  };
  readonly provisioning: {
    readonly githubSelfServiceEnabled: boolean;
  };
}

function hasAnyValue(values: Array<string | undefined>): boolean {
  return values.some((value) => typeof value === "string" && value.trim().length > 0);
}

function parseOptionalBoolean(value: string | undefined, name: string, defaultValue: boolean): boolean {
  if (value === undefined || value.trim() === "") return defaultValue;
  const trimmed = value.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  throw new Error(`${name} must be 'true' or 'false'.`);
}

function parseSessionTtlSeconds(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return DEFAULT_SESSION_TTL_SECONDS;
  const trimmed = value.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    throw new Error(`CLOUDPILOT_SESSION_TTL_SECONDS must be an integer between ${MIN_SESSION_TTL_SECONDS} and ${MAX_SESSION_TTL_SECONDS}.`);
  }
  const seconds = Number(trimmed);
  if (!Number.isSafeInteger(seconds) || seconds < MIN_SESSION_TTL_SECONDS || seconds > MAX_SESSION_TTL_SECONDS) {
    throw new Error(`CLOUDPILOT_SESSION_TTL_SECONDS must be an integer between ${MIN_SESSION_TTL_SECONDS} and ${MAX_SESSION_TTL_SECONDS}.`);
  }
  return seconds;
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "[::1]" || normalized === "::1";
}

function parseOriginUrl(raw: string, varName: string, allowLoopbackHttp: boolean): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${varName} entry must be a valid URL.`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== "/") {
    throw new Error(`${varName} entries must be bare origins (scheme, host, optional port) without path, query, or credentials.`);
  }
  if (parsed.protocol === "https:") {
    return parsed.origin;
  }
  if (allowLoopbackHttp && parsed.protocol === "http:" && isLoopbackHost(parsed.hostname)) {
    return parsed.origin;
  }
  throw new Error(`${varName} must use https: (or loopback http: only outside production).`);
}

function parseAllowedOrigins(env: AuthProviderEnvironment, isProduction: boolean): string[] {
  const raw = env.CLOUDPILOT_ALLOWED_ORIGINS?.trim();
  if (!raw) {
    return isProduction ? [] : ["http://localhost:5173", "http://127.0.0.1:5173"];
  }
  if (raw.includes("*")) {
    throw new Error("CLOUDPILOT_ALLOWED_ORIGINS must not contain wildcards.");
  }
  const entries = raw.split(",").map((item) => item.trim()).filter(Boolean);
  if (entries.length === 0) {
    throw new Error("CLOUDPILOT_ALLOWED_ORIGINS must list at least one explicit origin when specified.");
  }
  return [...new Set(entries.map((entry) => parseOriginUrl(entry, "CLOUDPILOT_ALLOWED_ORIGINS", !isProduction)))];
}

function parseFrontendBaseUrl(
  env: AuthProviderEnvironment,
  allowedOrigins: readonly string[],
  isProduction: boolean
): string {
  const raw = env.CLOUDPILOT_FRONTEND_URL?.trim();
  if (raw) {
    return parseOriginUrl(raw, "CLOUDPILOT_FRONTEND_URL", !isProduction);
  }
  return allowedOrigins[0] ?? (isProduction ? "" : "http://localhost:5173");
}

function parseGitHubCallbackUrl(raw: string | undefined, isProduction: boolean): string {
  const trimmed = raw?.trim();
  if (!trimmed) {
    throw new Error("GITHUB_OAUTH_CALLBACK_URL is required when GitHub authentication is configured.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("GITHUB_OAUTH_CALLBACK_URL must be a valid URL.");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("GITHUB_OAUTH_CALLBACK_URL must not contain credentials, query parameters, or fragments.");
  }
  if (parsed.pathname !== "/api/v1/auth/github/callback") {
    throw new Error("GITHUB_OAUTH_CALLBACK_URL must point to path '/api/v1/auth/github/callback'.");
  }
  if (parsed.protocol === "https:") {
    return parsed.toString();
  }
  if (!isProduction && parsed.protocol === "http:" && isLoopbackHost(parsed.hostname)) {
    return parsed.toString();
  }
  throw new Error("GITHUB_OAUTH_CALLBACK_URL must use https: (or loopback http: in non-production development).");
}

function parseGitHubScopes(raw: string | undefined): readonly string[] {
  if (raw === undefined) {
    return DEFAULT_GITHUB_SCOPES;
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return [];
  }
  const scopes = trimmed.split(/[\s,]+/).filter(Boolean);
  for (const scope of scopes) {
    if (!SAFE_GITHUB_IDENTITY_SCOPES.has(scope)) {
      throw new Error(`Unsupported GitHub login scope '${scope}'. Sign-in permits only minimal identity scopes.`);
    }
  }
  return [...new Set(scopes)];
}

export function resolveEntraJwtConfigIfConfigured(
  env: AuthProviderEnvironment
): { jwtConfig: JwtVerifierConfig; microsoftPublic: MicrosoftPublicDiscoveryConfig } | null {
  const hasAnyOidc = hasAnyValue([
    env.OIDC_ISSUER,
    env.OIDC_AUDIENCE,
    env.OIDC_TENANT_ID,
    env.OIDC_ALLOWED_CLIENT_IDS,
    env.OIDC_JWKS_URI
  ]);
  if (!hasAnyOidc) {
    return null;
  }

  const issuer = env.OIDC_ISSUER?.trim();
  const audience = env.OIDC_AUDIENCE?.trim();
  const tenantId = env.OIDC_TENANT_ID?.trim().toLowerCase();
  const allowedClientIds = env.OIDC_ALLOWED_CLIENT_IDS?.split(",").map((value) => value.trim().toLowerCase());
  if (!issuer || !audience || !tenantId || !allowedClientIds?.length || allowedClientIds.some((clientId) => !clientId)) {
    throw new Error("OIDC_ISSUER, OIDC_AUDIENCE, OIDC_TENANT_ID, and OIDC_ALLOWED_CLIENT_IDS are required when Microsoft Entra authentication is configured.");
  }
  if (!GUID_PATTERN.test(tenantId)) throw new Error("OIDC_TENANT_ID must be a GUID.");
  if (!GUID_PATTERN.test(audience)) throw new Error("OIDC_AUDIENCE must be the Entra v2 API application ID GUID.");
  if (allowedClientIds.some((clientId) => !GUID_PATTERN.test(clientId))) {
    throw new Error("OIDC_ALLOWED_CLIENT_IDS must be a comma-separated list of client application ID GUIDs.");
  }
  let issuerUrl: URL;
  try {
    issuerUrl = new URL(issuer);
  } catch {
    throw new Error("OIDC_ISSUER must be a valid HTTPS URL.");
  }
  const expectedIssuerPath = `/${tenantId}/v2.0`;
  if (issuerUrl.protocol !== "https:" || issuerUrl.hostname !== "login.microsoftonline.com" ||
      issuerUrl.pathname !== expectedIssuerPath || issuerUrl.search || issuerUrl.hash || issuerUrl.username || issuerUrl.password) {
    throw new Error("OIDC_ISSUER must be the exact single-tenant Entra v2 issuer URL.");
  }
  if (env.OIDC_JWKS_URI?.trim()) {
    let jwksUrl: URL;
    try {
      jwksUrl = new URL(env.OIDC_JWKS_URI.trim());
    } catch {
      throw new Error("OIDC_JWKS_URI must be a valid HTTPS URL.");
    }
    if (jwksUrl.protocol !== "https:" || jwksUrl.username || jwksUrl.password) {
      throw new Error("OIDC_JWKS_URI must be a valid HTTPS URL without embedded credentials.");
    }
  }

  const jwtConfig: JwtVerifierConfig = {
    expectedIssuer: issuer,
    expectedAudience: audience,
    allowedAlgorithms: ["RS256", "ES256"],
    claimsAdapter: new EntraV2ClaimsAdapter({ expectedTenantId: tenantId, allowedClientIds }),
    keyResolver: new JwksKeyResolver({
      expectedIssuer: issuer,
      ...(env.OIDC_JWKS_URI?.trim() ? { jwksUri: env.OIDC_JWKS_URI.trim() } : {})
    })
  };

  return {
    jwtConfig,
    microsoftPublic: {
      enabled: true,
      tenantId,
      clientId: allowedClientIds[0]!,
      apiClientId: audience
    }
  };
}

export function resolveGitHubOAuthConfigIfConfigured(
  env: AuthProviderEnvironment,
  isProduction: boolean
): GitHubOAuthConfiguration | null {
  const hasAnyGitHub = hasAnyValue([
    env.GITHUB_OAUTH_CLIENT_ID,
    env.GITHUB_OAUTH_CLIENT_SECRET,
    env.GITHUB_OAUTH_CALLBACK_URL
  ]);
  if (!hasAnyGitHub) {
    return null;
  }

  const clientId = env.GITHUB_OAUTH_CLIENT_ID?.trim();
  const clientSecret = env.GITHUB_OAUTH_CLIENT_SECRET?.trim();
  if (!clientId || clientId.length > 128 || /\s/.test(clientId)) {
    throw new Error("GITHUB_OAUTH_CLIENT_ID is invalid or missing.");
  }
  if (!clientSecret || clientSecret.length < 8 || clientSecret.length > 512 || /[\s\u0000-\u001f\u007f]/.test(clientSecret)) {
    throw new Error("GITHUB_OAUTH_CLIENT_SECRET is invalid or missing.");
  }
  const callbackUrl = parseGitHubCallbackUrl(env.GITHUB_OAUTH_CALLBACK_URL, isProduction);
  const scopes = parseGitHubScopes(env.GITHUB_OAUTH_SCOPES);

  return Object.freeze({
    clientId,
    clientSecret,
    callbackUrl,
    scopes
  });
}

export function resolveAuthConfigurationFromEnvironment(
  env: AuthProviderEnvironment = process.env as AuthProviderEnvironment
): ResolvedAuthConfiguration {
  const isProduction = env.NODE_ENV?.trim().toLowerCase() === "production";
  const entra = resolveEntraJwtConfigIfConfigured(env);
  const githubOAuth = resolveGitHubOAuthConfigIfConfigured(env, isProduction);

  if (!entra && !githubOAuth) {
    throw new Error("At least one authentication provider (Microsoft Entra OIDC or GitHub OAuth) must be configured.");
  }

  const githubSelfServiceProvisioningEnabled = parseOptionalBoolean(
    env.CLOUDPILOT_GITHUB_PROVISIONING_ENABLED,
    "CLOUDPILOT_GITHUB_PROVISIONING_ENABLED",
    false
  );

  const ttlSeconds = parseSessionTtlSeconds(env.CLOUDPILOT_SESSION_TTL_SECONDS);
  const allowedOrigins = parseAllowedOrigins(env, isProduction);
  const frontendBaseUrl = parseFrontendBaseUrl(env, allowedOrigins, isProduction);
  if (isProduction && frontendBaseUrl && !allowedOrigins.includes(frontendBaseUrl)) {
    allowedOrigins.push(frontendBaseUrl);
  }
  const defaultSecureCookie = isProduction ||
    frontendBaseUrl.startsWith("https://") ||
    (githubOAuth?.callbackUrl.startsWith("https://") ?? false);
  const cookieSecure = parseOptionalBoolean(env.CLOUDPILOT_COOKIE_SECURE, "CLOUDPILOT_COOKIE_SECURE", defaultSecureCookie);
  if (isProduction && !cookieSecure) {
    throw new Error("CLOUDPILOT_COOKIE_SECURE must remain true in production.");
  }
  if (isProduction && allowedOrigins.length === 0) {
    throw new Error("CLOUDPILOT_ALLOWED_ORIGINS must list explicit trusted HTTPS origins in production.");
  }

  const acceptedIssuers = new Set<string>();
  if (entra) acceptedIssuers.add(entra.jwtConfig.expectedIssuer);
  if (githubOAuth) acceptedIssuers.add("https://github.com");

  const primaryIssuer = entra?.jwtConfig.expectedIssuer ?? "https://github.com";

  return {
    ...(entra ? { jwtConfig: entra.jwtConfig, microsoftPublic: entra.microsoftPublic } : {}),
    ...(githubOAuth ? { githubOAuth } : {}),
    githubSelfServiceProvisioningEnabled,
    acceptedIssuers,
    primaryIssuer,
    session: {
      ttlSeconds,
      cookieSecure,
      allowedOrigins,
      frontendBaseUrl
    }
  };
}

export function buildPublicAuthProviderDiscovery(config: ResolvedAuthConfiguration): PublicAuthProviderDiscovery {
  return {
    providers: {
      github: {
        enabled: Boolean(config.githubOAuth)
      },
      microsoft: config.microsoftPublic
        ? {
            enabled: true,
            tenantId: config.microsoftPublic.tenantId,
            clientId: config.microsoftPublic.clientId,
            apiClientId: config.microsoftPublic.apiClientId
          }
        : {
            enabled: false
          }
    },
    provisioning: {
      githubSelfServiceEnabled: Boolean(config.githubOAuth) && config.githubSelfServiceProvisioningEnabled
    }
  };
}
