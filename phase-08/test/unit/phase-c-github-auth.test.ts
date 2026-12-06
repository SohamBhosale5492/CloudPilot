import assert from "node:assert/strict";
import test from "node:test";
import { hasRoutePermission } from "../../../phase-06/src/rbac/guard.js";
import type { AuthenticatedIdentity } from "../../../phase-06/src/auth/jwt-verifier.js";
import {
  buildPublicAuthProviderDiscovery,
  resolveAuthConfigurationFromEnvironment
} from "../../src/auth/auth-providers.js";
import { GitHubOAuthClient, GitHubOAuthClientError } from "../../src/auth/github-oauth-client.js";
import {
  AuthEndpointRateLimiter,
  PublicAuthApiRoutes,
  sanitizeReturnPath,
  type SanitizedAuthCallbackDiagnostic
} from "../../src/api/auth-routes.js";

const VALID_ENTRA_ENV = {
  OIDC_TENANT_ID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  OIDC_ISSUER: "https://login.microsoftonline.com/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/v2.0",
  OIDC_AUDIENCE: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  OIDC_ALLOWED_CLIENT_IDS: "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
};

const VALID_GITHUB_ENV = {
  GITHUB_OAUTH_CLIENT_ID: "Iv1.0123456789abcdef",
  GITHUB_OAUTH_CLIENT_SECRET: "gho_secret_0123456789abcdef",
  GITHUB_OAUTH_CALLBACK_URL: "http://localhost:5173/api/v1/auth/github/callback",
  GITHUB_OAUTH_SCOPES: "read:user"
};

test("Phase C auth config: accepts GitHub-only startup without Entra configuration", () => {
  const resolved = resolveAuthConfigurationFromEnvironment(VALID_GITHUB_ENV);
  assert.equal(resolved.jwtConfig, undefined);
  assert.equal(resolved.githubOAuth?.clientId, VALID_GITHUB_ENV.GITHUB_OAUTH_CLIENT_ID);
  assert.deepEqual(resolved.githubOAuth?.scopes, ["read:user"]);
  assert.equal(resolved.githubSelfServiceProvisioningEnabled, false);
  assert.deepEqual([...resolved.acceptedIssuers], ["https://github.com"]);
  assert.equal(resolved.primaryIssuer, "https://github.com");
  assert.equal(resolved.session.cookieSecure, false);

  const publicDiscovery = buildPublicAuthProviderDiscovery(resolved);
  assert.deepEqual(publicDiscovery, {
    providers: {
      github: { enabled: true },
      microsoft: { enabled: false }
    },
    provisioning: {
      githubSelfServiceEnabled: false
    }
  });
  assert.equal(JSON.stringify(publicDiscovery).includes("gho_secret"), false);
});

test("Phase C auth config: preserves Microsoft Entra-only startup and supports dual-provider discovery", () => {
  const entraOnly = resolveAuthConfigurationFromEnvironment(VALID_ENTRA_ENV);
  assert.ok(entraOnly.jwtConfig);
  assert.equal(entraOnly.githubOAuth, undefined);
  assert.deepEqual([...entraOnly.acceptedIssuers], [VALID_ENTRA_ENV.OIDC_ISSUER]);

  const dual = resolveAuthConfigurationFromEnvironment({
    ...VALID_ENTRA_ENV,
    ...VALID_GITHUB_ENV,
    CLOUDPILOT_GITHUB_PROVISIONING_ENABLED: "true"
  });
  assert.ok(dual.jwtConfig);
  assert.ok(dual.githubOAuth);
  assert.equal(dual.githubSelfServiceProvisioningEnabled, true);
  assert.deepEqual([...dual.acceptedIssuers].sort(), [VALID_ENTRA_ENV.OIDC_ISSUER, "https://github.com"].sort());
  const discovery = buildPublicAuthProviderDiscovery(dual);
  assert.equal(discovery.providers.github.enabled, true);
  assert.equal(discovery.providers.microsoft.enabled, true);
  assert.equal(discovery.providers.microsoft.tenantId, VALID_ENTRA_ENV.OIDC_TENANT_ID);
  assert.equal(discovery.provisioning.githubSelfServiceEnabled, true);
});

test("Phase C auth config: fails closed when neither provider is configured or unsafe config is given", () => {
  assert.throws(
    () => resolveAuthConfigurationFromEnvironment({}),
    /At least one authentication provider/i
  );

  for (const unsafeScope of ["repo", "read:user repo", "admin:org", "write:org", "workflow", "*"]) {
    assert.throws(
      () => resolveAuthConfigurationFromEnvironment({ ...VALID_GITHUB_ENV, GITHUB_OAUTH_SCOPES: unsafeScope }),
      /Unsupported GitHub login scope/i
    );
  }

  assert.throws(
    () => resolveAuthConfigurationFromEnvironment({
      ...VALID_GITHUB_ENV,
      CLOUDPILOT_ALLOWED_ORIGINS: "*"
    }),
    /wildcards/i
  );

  assert.throws(
    () => resolveAuthConfigurationFromEnvironment({
      NODE_ENV: "production",
      GITHUB_OAUTH_CLIENT_ID: "Iv1.0123456789abcdef",
      GITHUB_OAUTH_CLIENT_SECRET: "gho_secret_0123456789abcdef",
      GITHUB_OAUTH_CALLBACK_URL: "https://app.cloudpilot.example/api/v1/auth/github/callback",
      CLOUDPILOT_ALLOWED_ORIGINS: "https://app.cloudpilot.example",
      CLOUDPILOT_COOKIE_SECURE: "false"
    }),
    /CLOUDPILOT_COOKIE_SECURE must remain true in production/i
  );

  assert.throws(
    () => resolveAuthConfigurationFromEnvironment({
      ...VALID_GITHUB_ENV,
      GITHUB_OAUTH_CALLBACK_URL: "http://localhost:5173/wrong/path"
    }),
    /\/api\/v1\/auth\/github\/callback/
  );

  assert.throws(
    () => resolveAuthConfigurationFromEnvironment({
      ...VALID_GITHUB_ENV,
      CLOUDPILOT_SESSION_TTL_SECONDS: "60"
    }),
    /CLOUDPILOT_SESSION_TTL_SECONDS/
  );
});

test("Phase C GitHubOAuthClient: builds PKCE S256 authorize URL and retrieves numeric user id safely", async () => {
  let seenTokenBody = "";
  let seenAuthHeader = "";
  const client = new GitHubOAuthClient(
    {
      clientId: "cid-1",
      clientSecret: "csec-12345678",
      callbackUrl: "http://localhost:5173/api/v1/auth/github/callback",
      scopes: ["read:user"]
    },
    {
      oauthBaseUrl: "http://127.0.0.1:4100",
      apiBaseUrl: "http://127.0.0.1:4101",
      fetchImpl: (async (url, init) => {
        const target = String(url);
        if (target === "http://127.0.0.1:4100/login/oauth/access_token") {
          seenTokenBody = String(init?.body ?? "");
          assert.equal(init?.redirect, "manual");
          return new Response(JSON.stringify({ access_token: "gho_live_token_12345678", token_type: "bearer" }), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
        if (target === "http://127.0.0.1:4101/user") {
          const headers = new Headers(init?.headers);
          seenAuthHeader = headers.get("Authorization") ?? "";
          assert.equal(init?.redirect, "manual");
          return new Response(JSON.stringify({ id: 987654321, login: "octo-dev", name: "  Octo \u0000Dev  " }), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
        throw new Error(`Unexpected URL ${target}`);
      }) as typeof fetch
    }
  );

  const authUrl = new URL(client.buildAuthorizationUrl({ state: "state-abc", codeChallenge: "challenge-xyz" }));
  assert.equal(authUrl.pathname, "/login/oauth/authorize");
  assert.equal(authUrl.searchParams.get("client_id"), "cid-1");
  assert.equal(authUrl.searchParams.get("state"), "state-abc");
  assert.equal(authUrl.searchParams.get("code_challenge"), "challenge-xyz");
  assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
  assert.equal(authUrl.searchParams.get("scope"), "read:user");

  const profile = await client.exchangeCodeForProfile({
    code: "oauth-code-1234",
    codeVerifier: "verifier_abcdefghijklmnopqrstuvwxyz_0123456"
  });
  assert.deepEqual(profile, {
    subject: "987654321",
    login: "octo-dev",
    displayName: "Octo Dev"
  });
  assert.equal("accessToken" in (profile as unknown as Record<string, unknown>), false);
  assert.ok(seenTokenBody.includes("code_verifier=verifier_abcdefghijklmnopqrstuvwxyz_0123456"));
  assert.equal(seenAuthHeader, "Bearer gho_live_token_12345678");
});

test("Phase C GitHubOAuthClient: rejects invalid codes, redirects, bad payloads, oversized responses, and timeouts", async () => {
  const makeClient = (fetchImpl: typeof fetch, timeoutMs = 5000) => new GitHubOAuthClient(
    {
      clientId: "cid-1",
      clientSecret: "csec-12345678",
      callbackUrl: "http://localhost:5173/api/v1/auth/github/callback",
      scopes: ["read:user"]
    },
    { oauthBaseUrl: "http://127.0.0.1:4100", apiBaseUrl: "http://127.0.0.1:4101", fetchImpl, timeoutMs }
  );

  const verifier = "verifier_abcdefghijklmnopqrstuvwxyz_0123456";

  await assert.rejects(
    () => makeClient((async () => new Response(JSON.stringify({ error: "bad_verification_code" }), { status: 200 })) as typeof fetch)
      .exchangeCodeForProfile({ code: "bad-code", codeVerifier: verifier }),
    (error: unknown) => error instanceof GitHubOAuthClientError && error.code === "invalid_code"
  );

  await assert.rejects(
    () => makeClient((async () => new Response(null, { status: 302 })) as typeof fetch)
      .exchangeCodeForProfile({ code: "good-code", codeVerifier: verifier }),
    (error: unknown) => error instanceof GitHubOAuthClientError && error.code === "token_exchange_failed"
  );

  await assert.rejects(
    () => makeClient((async (url) => {
      if (String(url).includes("/access_token")) {
        return new Response(JSON.stringify({ access_token: "gho_valid_1234567890" }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: "not-a-number", login: "octo" }), { status: 200 });
    }) as typeof fetch).exchangeCodeForProfile({ code: "good-code", codeVerifier: verifier }),
    (error: unknown) => error instanceof GitHubOAuthClientError && error.code === "user_profile_failed"
  );

  await assert.rejects(
    () => makeClient((async (_url, init) => {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const abortError = new Error("Aborted");
          abortError.name = "AbortError";
          reject(abortError);
        });
      });
    }) as typeof fetch, 20).exchangeCodeForProfile({ code: "good-code", codeVerifier: verifier }),
    (error: unknown) => error instanceof GitHubOAuthClientError && error.code === "timeout" && error.details?.operation === "token_exchange"
  );
});

test("Phase C routing guards: sanitizeReturnPath, rate limiter, and provider-neutral RBAC route check", () => {
  assert.equal(sanitizeReturnPath(null), "/overview");
  assert.equal(sanitizeReturnPath("/projects/123?tab=scans"), "/projects/123?tab=scans");
  assert.equal(sanitizeReturnPath("//evil.example/steal"), null);
  assert.equal(sanitizeReturnPath("https://evil.example/steal"), null);
  assert.equal(sanitizeReturnPath("/\\evil.example"), null);
  assert.equal(sanitizeReturnPath("/projects/../admin"), null);

  const limiter = new AuthEndpointRateLimiter(2, 60_000, 100);
  assert.equal(limiter.allow("start:127.0.0.1", 1000), true);
  assert.equal(limiter.allow("start:127.0.0.1", 1001), true);
  assert.equal(limiter.allow("start:127.0.0.1", 1002), false);

  const githubIdentity: AuthenticatedIdentity = {
    tenantId: "gh:00000000-0000-4000-8000-000000000001",
    userId: "999111",
    roles: [],
    authProvider: "github"
  };
  assert.equal(hasRoutePermission(githubIdentity, "project:create", true), true);
  assert.equal(hasRoutePermission(githubIdentity, "project:create", false), false);

  const entraViewer: AuthenticatedIdentity = {
    tenantId: "tenant-1",
    userId: "entra-sub-1",
    roles: ["viewer"]
  };
  assert.equal(hasRoutePermission(entraViewer, "project:read", true), true);
  assert.equal(hasRoutePermission(entraViewer, "project:create", true), false);
});

test("Phase C OAuth diagnostics: surfaces sanitized incorrect_client_credentials / redirect_uri_mismatch without leaking secrets, codes, or verifiers", async () => {
  const verifier = "verifier_abcdefghijklmnopqrstuvwxyz_0123456";
  const sensitiveSecret = "super_secret_client_value_1234567890";
  const sensitiveCode = "oauth_sensitive_code_999888";

  const badCredsClient = new GitHubOAuthClient(
    {
      clientId: "cid-1",
      clientSecret: sensitiveSecret,
      callbackUrl: "http://localhost:5173/api/v1/auth/github/callback",
      scopes: ["read:user"]
    },
    {
      oauthBaseUrl: "http://127.0.0.1:4100",
      apiBaseUrl: "http://127.0.0.1:4101",
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            error: "incorrect_client_credentials",
            error_description: `Bad secret ${sensitiveSecret} or code ${sensitiveCode}`
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )) as typeof fetch
    }
  );

  await assert.rejects(
    () => badCredsClient.exchangeCodeForProfile({ code: sensitiveCode, codeVerifier: verifier }),
    (error: unknown) => {
      assert.ok(error instanceof GitHubOAuthClientError);
      assert.equal(error.code, "token_exchange_failed");
      assert.equal(error.details?.providerError, "incorrect_client_credentials");
      assert.equal(error.details?.httpStatus, 200);
      const serialized = JSON.stringify({ msg: error.message, details: error.details });
      assert.equal(serialized.includes(sensitiveSecret), false);
      assert.equal(serialized.includes(sensitiveCode), false);
      assert.equal(serialized.includes(verifier), false);
      return true;
    }
  );

  // Verify PublicAuthApiRoutes emits sanitized server-side diagnostic on callback failure
  const diagnostics: SanitizedAuthCallbackDiagnostic[] = [];
  const authConfig = resolveAuthConfigurationFromEnvironment({
    ...VALID_GITHUB_ENV,
    GITHUB_OAUTH_CLIENT_SECRET: sensitiveSecret
  });
  const routes = new PublicAuthApiRoutes({
    prisma: {} as never,
    authConfig,
    sessionService: {
      clearOAuthTransactionCookie: () => "cloudpilot_oauth_tx=; Path=/api/v1/auth/github/callback; Max-Age=0; HttpOnly",
      consumeOAuthTransaction: async () => ({ returnPath: "/overview", pkceVerifier: verifier })
    } as never,
    provisioningService: {} as never,
    githubOAuthClient: badCredsClient,
    onDiagnostic: (entry) => diagnostics.push(entry)
  });

  const headers = new Map<string, string | string[]>();
  let statusCode = 200;
  const fakeRes = {
    get statusCode() { return statusCode; },
    set statusCode(v: number) { statusCode = v; },
    getHeader: (k: string) => headers.get(k.toLowerCase()),
    setHeader: (k: string, v: string | string[]) => { headers.set(k.toLowerCase(), v); },
    end: () => {}
  };
  const callbackUrl = new URL(`http://localhost:5173/api/v1/auth/github/callback?code=${sensitiveCode}&state=valid_state_value_12345678901234`);
  const handled = await routes.handle({
    req: {
      headers: { host: "localhost:5173", cookie: "cloudpilot_oauth_tx=secret_cookie_value" },
      socket: { remoteAddress: "127.0.0.1" }
    } as never,
    res: fakeRes as never,
    method: "GET",
    pathname: callbackUrl.pathname,
    url: callbackUrl,
    sendJson: () => {},
    parseJsonBody: async () => ({}),
    authenticateBearer: async () => null
  });

  assert.equal(handled, true);
  assert.equal(statusCode, 302);
  assert.equal(headers.get("location"), "/login?authError=provider_error");
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0]!.stage, "oauth_exchange");
  assert.equal(diagnostics[0]!.outcome, "provider_error");
  assert.equal(diagnostics[0]!.errorCode, "token_exchange_failed");
  assert.equal(diagnostics[0]!.providerError, "incorrect_client_credentials");
  assert.equal(diagnostics[0]!.httpStatus, 200);
  const diagText = JSON.stringify(diagnostics);
  assert.equal(diagText.includes(sensitiveSecret), false);
  assert.equal(diagText.includes(sensitiveCode), false);
  assert.equal(diagText.includes(verifier), false);
  assert.equal(diagText.includes("secret_cookie_value"), false);
});
