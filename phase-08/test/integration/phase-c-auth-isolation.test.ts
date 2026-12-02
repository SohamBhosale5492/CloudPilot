import assert from "node:assert/strict";
import { createHash, createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { PrismaClient } from "@prisma/client";
import { CloudPilotApiServer } from "../../../phase-06/src/api/server.js";
import { EntraV2ClaimsAdapter } from "../../../phase-06/src/auth/jwt-verifier.js";
import { BoundedScanRunner } from "../../../phase-06/src/jobs/scan-runner.js";
import { PublicAuthApiRoutes } from "../../src/api/auth-routes.js";
import { IdentityOrganizationApiRoutes } from "../../src/api/identity-organization-api.js";
import { OrganizationAuthorizationApiRoutes } from "../../src/api/organization-authorization-api.js";
import { PrismaResourceLifecycleService, ResourceLifecycleApiRoutes } from "../../src/api/resource-lifecycle-api.js";
import { ArchitectureApiRoutes, PrismaArchitectureProjectStore } from "../../src/api/architecture-api.js";
import { resolveAuthConfigurationFromEnvironment } from "../../src/auth/auth-providers.js";
import { GitHubOAuthClient, GITHUB_OAUTH_ISSUER } from "../../src/auth/github-oauth-client.js";
import { DatabaseSessionService } from "../../src/auth/session-service.js";
import { GitHubAccountProvisioningService } from "../../src/identity/github-provisioning-service.js";
import { PrismaIdentityResolver } from "../../src/identity/identity-resolver.js";
import { PrismaOrganizationAuthorizationService } from "../../src/organizations/authorization-service.js";
import { PrismaOrganizationService } from "../../src/organizations/organization-service.js";
import { PrismaProjectAdoptionService } from "../../src/organizations/project-adoption-service.js";
import { PrismaWorkspaceAuthorizationService } from "../../src/organizations/workspace-authorization.js";
import { parsePhase08AcceptanceDatabase } from "./acceptance-database.js";

const acceptanceDatabase = parsePhase08AcceptanceDatabase(process.env.CLOUDPILOT_PHASE08_ACCEPTANCE_TEST_DATABASE_URL);
const testUrl = acceptanceDatabase?.url ?? process.env.CLOUDPILOT_PHASE08_TEST_DATABASE_URL;
const expectedDatabase = acceptanceDatabase?.database ?? "cloudpilot_phase08_test";
const expectedUsername = acceptanceDatabase?.username ?? "cloudpilot_phase08_test";

const EXPECTED_MIGRATIONS = [
  "20261014000000_init",
  "20261023000000_durable_jobs",
  "20261023100000_remediation",
  "20261023110000_remediation_composite_fk",
  "20261030100000_remediation_worker_leases",
  "20261030110000_remediation_lease_token",
  "20261101120000_saas_identity_organizations",
  "20261101130000_phase06_scan_lease_token",
  "20261101140000_organization_project_ownership_foundation",
  "20261105120000_github_integration_persistence",
  "20261105150000_remediation_approval_foundation",
  "20261105160000_remediation_execution_artifact",
  "20261106120000_remediation_execution_persistence",
  "20261107130000_system_recovery_lease",
  "20261108120000_remote_mutation_rejected",
  "20261109120000_remediation_execution_retry",
  "20261110120000_allow_mutation_rejection_resource_type",
  "20261111120000_runtime_lock_helpers",
  "20261112120000_scan_origin_provenance",
  "20261128150000_resource_lifecycle_archival",
  "20261129180000_organization_scoped_project_names",
  "20261201100000_phase_c_github_auth_sessions",
  "20261201150000_phase_d_github_onboarding",
  "20261202100000_phase_e_discovery_snapshots",
  "20261202150000_phase_f_runtime_connectors"
];

function validateDedicatedDatabaseUrl(value: string | undefined): boolean {
  if (!value) return false;
  if (acceptanceDatabase) {
    assert.equal(value, acceptanceDatabase.url);
    return true;
  }
  const url = new URL(value);
  return ["postgres:", "postgresql:"].includes(url.protocol) &&
    ["127.0.0.1", "localhost", "::1"].includes(url.hostname) &&
    url.port === "56432" &&
    decodeURIComponent(url.pathname.slice(1)) === "cloudpilot_phase08_test";
}

function parseSetCookieMap(setCookieHeaders: string[]): Map<string, string> {
  const jar = new Map<string, string>();
  for (const header of setCookieHeaders) {
    const firstPart = header.split(";")[0] ?? "";
    const eq = firstPart.indexOf("=");
    if (eq <= 0) continue;
    const name = firstPart.slice(0, eq).trim();
    const val = decodeURIComponent(firstPart.slice(eq + 1).trim());
    if (header.toLowerCase().includes("max-age=0") || val === "") {
      jar.delete(name);
    } else {
      jar.set(name, val);
    }
  }
  return jar;
}

function formatCookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");
}

function verifyPkceS256(verifier: string, expectedChallenge: string): boolean {
  const actual = createHash("sha256").update(verifier, "utf8").digest("base64url");
  return actual === expectedChallenge;
}

const VALID_EXPECTED_MODEL = {
  schemaVersion: "v1",
  requirements: [
    {
      id: "req-health",
      signal: "health",
      target: "http://127.0.0.1:4002/ready",
      expectedStatus: 200
    }
  ]
};

const isolated = validateDedicatedDatabaseUrl(testUrl);

test("Phase C GitHub OAuth flow, session cookies, CSRF, provisioning & strict workspace isolation (PostgreSQL)", {
  skip: isolated ? false : "requires CLOUDPILOT_PHASE08_TEST_DATABASE_URL for cloudpilot_phase08_test"
}, async (t) => {
  const prisma = new PrismaClient({ datasources: { db: { url: testUrl! } } });
  await prisma.$connect();

  const dbCheck = await prisma.$queryRaw<Array<{ db: string; usr: string }>>`SELECT current_database() AS db, current_user AS usr`;
  assert.equal(dbCheck[0]?.db, expectedDatabase);
  assert.equal(dbCheck[0]?.usr, expectedUsername);

  const migrations = await prisma.$queryRaw<Array<{ migration_name: string; finished_at: Date | null; rolled_back_at: Date | null }>>`
    SELECT migration_name, finished_at, rolled_back_at
    FROM _prisma_migrations
    WHERE rolled_back_at IS NULL
    ORDER BY migration_name ASC
  `;
  const finishedNames = migrations.filter((m) => m.finished_at !== null).map((m) => m.migration_name);
  assert.deepEqual(finishedNames, EXPECTED_MIGRATIONS);

  // Local stub GitHub OAuth + API server simulating GitHub authorization code exchange & /user lookup
  const codeToUser = new Map<string, { codeChallenge?: string; accessToken: string; user: { id: number; login: string; name: string } }>();
  const stubServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "POST" && reqUrl.pathname === "/login/oauth/access_token") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
      const code = form.get("code") ?? "";
      const verifier = form.get("code_verifier") ?? "";
      const entry = codeToUser.get(code);
      if (!entry || (entry.codeChallenge && !verifyPkceS256(verifier, entry.codeChallenge))) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "bad_verification_code" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ access_token: entry.accessToken, token_type: "bearer", scope: "read:user" }));
      return;
    }
    if (req.method === "GET" && reqUrl.pathname === "/user") {
      const authHeader = req.headers.authorization ?? "";
      const matched = [...codeToUser.values()].find((entry) => `Bearer ${entry.accessToken}` === authHeader);
      if (!matched) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "Bad credentials" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(matched.user));
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => stubServer.listen(0, "127.0.0.1", resolve));
  const stubBaseUrl = `http://127.0.0.1:${(stubServer.address() as AddressInfo).port}`;

  const suffix = randomUUID().slice(0, 8);
  const microsoftSubject = `entra-sub-${suffix}`;
  const entraTenantGuid = randomUUID();
  const microsoftTenantId = entraTenantGuid;
  const sharedEmail = `shared-${suffix}@example.com`;
  const githubIdA = 700000 + Math.floor(Math.random() * 100000);
  const githubIdB = 800000 + Math.floor(Math.random() * 100000);
  const githubIdConcurrent = 900000 + Math.floor(Math.random() * 100000);
  const githubIdDisabled = 950000 + Math.floor(Math.random() * 100000);

  let currentProvisioningEnabled = true;
  let currentNow = new Date();
  const mutableAuthConfig = resolveAuthConfigurationFromEnvironment({
    GITHUB_OAUTH_CLIENT_ID: "Iv1.testclientid",
    GITHUB_OAUTH_CLIENT_SECRET: "gho_test_secret_value_12345",
    GITHUB_OAUTH_CALLBACK_URL: "http://localhost:5173/api/v1/auth/github/callback",
    GITHUB_OAUTH_SCOPES: "read:user",
    CLOUDPILOT_GITHUB_PROVISIONING_ENABLED: "true",
    CLOUDPILOT_ALLOWED_ORIGINS: "http://localhost:5173",
    CLOUDPILOT_FRONTEND_URL: "http://localhost:5173",
    CLOUDPILOT_COOKIE_SECURE: "false",
    CLOUDPILOT_SESSION_TTL_SECONDS: "3600"
  });
  const dynamicAuthConfig = new Proxy(mutableAuthConfig, {
    get(target, prop) {
      if (prop === "githubSelfServiceProvisioningEnabled") return currentProvisioningEnabled;
      return Reflect.get(target, prop);
    }
  });

  const { privateKey: entraPrivateKey, publicKey: entraPublicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const entraAllowedClient = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const entraAudience = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const entraIssuer = `https://login.microsoftonline.com/${entraTenantGuid}/v2.0`;
  const acceptedIssuers = new Set([GITHUB_OAUTH_ISSUER, entraIssuer]);
  const identityResolver = new PrismaIdentityResolver(prisma);
  const organizationService = new PrismaOrganizationService(prisma);
  const organizationAuthorization = new PrismaOrganizationAuthorizationService(prisma);
  const workspaceAuthorization = new PrismaWorkspaceAuthorizationService(prisma, identityResolver, {
    expectedIssuer: GITHUB_OAUTH_ISSUER,
    acceptedIssuers,
    allowFirstUseProvisioning: false
  });
  const sessionService = new DatabaseSessionService(prisma, dynamicAuthConfig.session, () => currentNow);
  const provisioningService = new GitHubAccountProvisioningService(prisma, () => currentNow);
  const githubOAuthClient = new GitHubOAuthClient(dynamicAuthConfig.githubOAuth!, {
    oauthBaseUrl: stubBaseUrl,
    apiBaseUrl: stubBaseUrl
  });

  function signEntraJwt(claims: Record<string, unknown>): string {
    const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" }), "utf8").toString("base64url");
    const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
    const signingInput = `${header}.${payload}`;
    const signature = createSign("RSA-SHA256").update(signingInput).sign(entraPrivateKey, "base64url");
    return `${signingInput}.${signature}`;
  }

  const apiServer = new CloudPilotApiServer({
    prisma,
    jwtConfig: {
      expectedIssuer: entraIssuer,
      expectedAudience: entraAudience,
      allowedAlgorithms: ["RS256"],
      publicKeyOrSecret: entraPublicKey,
      claimsAdapter: new EntraV2ClaimsAdapter({
        expectedTenantId: entraTenantGuid,
        allowedClientIds: [entraAllowedClient]
      })
    },
    sessionAuthenticator: sessionService,
    allowedOrigins: dynamicAuthConfig.session.allowedOrigins,
    scanRunner: new BoundedScanRunner(prisma, { autoStart: false }),
    publicRouteExtensions: [
      new PublicAuthApiRoutes({
        prisma,
        authConfig: dynamicAuthConfig,
        sessionService,
        provisioningService,
        githubOAuthClient
      })
    ],
    routeExtensions: [
      new IdentityOrganizationApiRoutes(identityResolver, organizationService, {
        expectedIssuer: GITHUB_OAUTH_ISSUER,
        acceptedIssuers,
        allowFirstUseProvisioning: false,
        organizationCreationEnabled: true,
        perUserOrganizationLimit: 5
      }),
      new OrganizationAuthorizationApiRoutes(
        identityResolver,
        organizationAuthorization,
        new PrismaProjectAdoptionService(prisma),
        { expectedIssuer: GITHUB_OAUTH_ISSUER, acceptedIssuers, allowFirstUseProvisioning: false }
      ),
      new ResourceLifecycleApiRoutes(
        new PrismaResourceLifecycleService(prisma, identityResolver, GITHUB_OAUTH_ISSUER, acceptedIssuers)
      ),
      new ArchitectureApiRoutes(
        new PrismaArchitectureProjectStore(prisma),
        undefined,
        undefined,
        undefined,
        workspaceAuthorization
      )
    ],
    workspaceAuthorizer: workspaceAuthorization,
    requireWorkspaceAuthorizer: true
  });

  const port = await apiServer.start(0, "127.0.0.1");
  const apiBase = `http://127.0.0.1:${port}`;

  const createdTenantIds: string[] = [microsoftTenantId];
  const createdUserIds: string[] = [];

  t.after(async () => {
    await apiServer.stop();
    await new Promise<void>((resolve) => stubServer.close(() => resolve()));
    // Clean up only the records created by this test run in strict FK order
    for (const userId of createdUserIds) {
      await prisma.organizationAuditEvent.deleteMany({
        where: { OR: [{ actorUserId: userId }, { organization: { createdByUserId: userId } }] }
      });
    }
    for (const tid of createdTenantIds) {
      await prisma.auditEvent.deleteMany({ where: { tenantId: tid } });
      await prisma.projectOrganizationAdoption.deleteMany({ where: { tenantId: tid } });
      await prisma.project.deleteMany({ where: { tenantId: tid } });
    }
    for (const userId of createdUserIds) {
      await prisma.authSession.deleteMany({ where: { identityUserId: userId } });
      await prisma.organizationMember.deleteMany({
        where: { OR: [{ userId }, { organization: { createdByUserId: userId } }] }
      });
      await prisma.organization.deleteMany({ where: { createdByUserId: userId } });
      await prisma.externalIdentity.deleteMany({ where: { userId } });
      await prisma.identityUser.deleteMany({ where: { id: userId } });
    }
    await prisma.oAuthAuthState.deleteMany({ where: { stateHash: { not: "" } } });
    for (const tid of createdTenantIds) {
      await prisma.tenant.deleteMany({ where: { id: tid } });
    }
    await prisma.$disconnect();
  });

  // Seed legacy / existing Microsoft Entra user + personal project sharing the same email as GitHub User A
  await prisma.tenant.create({ data: { id: microsoftTenantId, name: `Entra Tenant ${suffix}` } });
  const msUser = await prisma.identityUser.create({
    data: {
      email: sharedEmail,
      emailVerifiedAt: new Date(),
      displayName: "Microsoft User",
      status: "active"
    }
  });
  createdUserIds.push(msUser.id);
  await prisma.externalIdentity.create({
    data: {
      userId: msUser.id,
      issuer: entraIssuer,
      subject: microsoftSubject
    }
  });
  const msOrg = await organizationService.create(
    { creatorUserId: msUser.id, displayName: `MS Org ${suffix}`, idempotencyKey: `ms-org-${suffix}` },
    5
  );
  const nowEpoch = Math.floor(Date.now() / 1000);
  const msBearerToken = signEntraJwt({
    ver: "2.0",
    idtyp: "user",
    iss: entraIssuer,
    aud: entraAudience,
    tid: entraTenantGuid,
    azp: entraAllowedClient,
    sub: microsoftSubject,
    roles: ["admin"],
    iat: nowEpoch - 5,
    exp: nowEpoch + 3600
  });
  const msCreateRes = await fetch(`${apiBase}/api/v1/projects`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${msBearerToken}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      organizationId: msOrg.organization.id,
      name: `Demo Store Existing ${suffix}`,
      expectedModel: VALID_EXPECTED_MODEL
    })
  });
  assert.equal(msCreateRes.status, 201);
  const { project: msProject } = await msCreateRes.json() as { project: { id: string } };

  // Helper to perform full GitHub OAuth start -> callback login with real cookie jar
  async function performGitHubLogin(
    user: { id: number; login: string; name: string },
    options?: {
      returnTo?: string;
      jar?: Map<string, string>;
      overrideState?: string;
      overrideQuery?: string;
    }
  ) {
    const jar = options?.jar ?? new Map<string, string>();
    const startRes = await fetch(
      `${apiBase}/api/v1/auth/github/start${options?.returnTo ? `?returnTo=${encodeURIComponent(options.returnTo)}` : ""}`,
      {
        redirect: "manual",
        headers: jar.size ? { Cookie: formatCookieHeader(jar) } : {}
      }
    );
    assert.equal(startRes.status, 302);
    const startCookies = parseSetCookieMap(startRes.headers.getSetCookie());
    for (const [k, v] of startCookies) jar.set(k, v);

    const authorizeUrl = new URL(startRes.headers.get("location")!);
    const state = options?.overrideState ?? authorizeUrl.searchParams.get("state")!;
    const codeChallenge = authorizeUrl.searchParams.get("code_challenge")!;
    const code = `code_${randomUUID()}`;
    codeToUser.set(code, {
      codeChallenge,
      accessToken: `gho_token_${randomUUID()}`,
      user
    });

    const callbackQuery = options?.overrideQuery ?? `?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;
    const callbackRes = await fetch(`${apiBase}/api/v1/auth/github/callback${callbackQuery}`, {
      redirect: "manual",
      headers: { Cookie: formatCookieHeader(jar) }
    });
    const callbackCookies = parseSetCookieMap(callbackRes.headers.getSetCookie());
    for (const [k, v] of callbackCookies) {
      jar.set(k, v);
    }
    if (!callbackCookies.has("cloudpilot_oauth_tx")) {
      jar.delete("cloudpilot_oauth_tx");
    }
    return { jar, callbackRes, state, code };
  }

  // 1. Discovery never exposes secret
  const providersRes = await fetch(`${apiBase}/api/v1/auth/providers`);
  assert.equal(providersRes.status, 200);
  const providersBody = await providersRes.json() as { providers: { github: { enabled: boolean }; microsoft: { enabled: boolean } } };
  assert.equal(providersBody.providers.github.enabled, true);
  assert.equal(providersBody.providers.microsoft.enabled, false);
  assert.equal(JSON.stringify(providersBody).includes("gho_test_secret"), false);

  // 2. Security failure cases on OAuth callback
  const cancelRes = await performGitHubLogin(
    { id: githubIdA, login: `user-a-${suffix}`, name: "Alice Dev" },
    { overrideQuery: "?error=access_denied" }
  );
  assert.equal(cancelRes.callbackRes.status, 302);
  assert.equal(cancelRes.callbackRes.headers.get("location"), "http://localhost:5173/login?authError=cancelled");
  assert.equal(cancelRes.jar.has("cloudpilot_session"), false);

  const missingCookieRes = await fetch(`${apiBase}/api/v1/auth/github/callback?code=abc&state=some_very_long_fake_state_value_123456`, {
    redirect: "manual"
  });
  assert.equal(missingCookieRes.status, 302);
  assert.equal(missingCookieRes.headers.get("location"), "http://localhost:5173/login?authError=state_invalid");

  // Wrong code verification
  const badCodeStart = await fetch(`${apiBase}/api/v1/auth/github/start`, { redirect: "manual" });
  const badCodeJar = parseSetCookieMap(badCodeStart.headers.getSetCookie());
  const badCodeState = new URL(badCodeStart.headers.get("location")!).searchParams.get("state")!;
  const badCodeCb = await fetch(`${apiBase}/api/v1/auth/github/callback?code=nonexistent&state=${encodeURIComponent(badCodeState)}`, {
    redirect: "manual",
    headers: { Cookie: formatCookieHeader(badCodeJar) }
  });
  assert.equal(badCodeCb.status, 302);
  assert.equal(badCodeCb.headers.get("location"), "http://localhost:5173/login?authError=invalid_code");

  // Untrusted returnTo rejected at /start with 400 (open redirect protection)
  const untrustedReturnRes = await fetch(`${apiBase}/api/v1/auth/github/start?returnTo=${encodeURIComponent("//evil.example/phish")}`, {
    redirect: "manual"
  });
  assert.equal(untrustedReturnRes.status, 400);
  assert.equal(untrustedReturnRes.headers.getSetCookie().length, 0);

  // Valid login for User A
  const userALogin = await performGitHubLogin(
    { id: githubIdA, login: `user-a-${suffix}`, name: "Alice Dev" },
    { returnTo: "/overview" }
  );
  assert.equal(userALogin.callbackRes.status, 302);
  assert.equal(userALogin.callbackRes.headers.get("location"), "http://localhost:5173/overview");
  assert.ok(userALogin.jar.has("cloudpilot_session"));
  assert.ok(userALogin.jar.has("cloudpilot_csrf"));
  assert.equal(
    userALogin.callbackRes.headers.getSetCookie().some((c) => c.startsWith("cloudpilot_session=") && c.includes("HttpOnly") && c.includes("SameSite=Lax")),
    true
  );

  // Replayed OAuth state fails cleanly
  const replayRes = await fetch(`${apiBase}/api/v1/auth/github/callback?code=reused&state=${encodeURIComponent(userALogin.state)}`, {
    redirect: "manual",
    headers: { Cookie: formatCookieHeader(userALogin.jar) }
  });
  assert.equal(replayRes.status, 302);
  assert.equal(replayRes.headers.get("location"), "http://localhost:5173/login?authError=state_invalid");

  // 3. Session resolution, raw GitHub token rejection, and workspace isolation (empty initial project list!)
  const sessionARes = await fetch(`${apiBase}/api/v1/auth/session`, {
    headers: { Cookie: formatCookieHeader(userALogin.jar) }
  });
  assert.equal(sessionARes.status, 200);
  const sessionABody = await sessionARes.json() as {
    authenticated: boolean;
    authProvider: string;
    user: { id: string; subject: string; displayName: string };
    organizations: Array<{ id: string; displayName: string; role: string }>;
    capabilities: string[];
  };
  assert.equal(sessionABody.authenticated, true);
  assert.equal(sessionABody.authProvider, "github");
  assert.equal(sessionABody.user.subject, String(githubIdA));
  assert.equal(sessionABody.organizations.length, 1);
  assert.equal(sessionABody.organizations[0]!.role, "owner");
  assert.ok(sessionABody.capabilities.includes("project:create"));
  assert.notEqual(sessionABody.user.id, msUser.id);
  createdUserIds.push(sessionABody.user.id);

  const userARow = await prisma.identityUser.findUniqueOrThrow({ where: { id: sessionABody.user.id } });
  assert.ok(userARow.personalTenantId?.startsWith("gh:"));
  createdTenantIds.push(userARow.personalTenantId!);

  // Raw provider access_token as Bearer must be rejected
  const rawTokenRes = await fetch(`${apiBase}/api/v1/projects`, {
    headers: { Authorization: "Bearer gho_some_github_token" }
  });
  assert.equal(rawTokenRes.status, 401);

  // User A does NOT see Microsoft User's Demo Store project
  const userAProjectsInitial = await fetch(`${apiBase}/api/v1/projects`, {
    headers: { Cookie: formatCookieHeader(userALogin.jar) }
  });
  assert.equal(userAProjectsInitial.status, 200);
  const userAProjectsBody = await userAProjectsInitial.json() as { items: unknown[] };
  assert.deepEqual(userAProjectsBody.items, []);

  // Returning User A reuses existing personal workspace and rotates session cookie (old token revoked)
  const oldJarA = new Map(userALogin.jar);
  const userALogin2 = await performGitHubLogin(
    { id: githubIdA, login: `user-a-${suffix}`, name: "Alice Dev" },
    { jar: new Map(userALogin.jar) }
  );
  assert.equal(userALogin2.callbackRes.status, 302);
  assert.notEqual(userALogin2.jar.get("cloudpilot_session"), oldJarA.get("cloudpilot_session"));
  // Old session cookie invalidated by rotation
  const oldSessionCheck = await fetch(`${apiBase}/api/v1/projects`, {
    headers: { Cookie: formatCookieHeader(oldJarA) }
  });
  assert.equal(oldSessionCheck.status, 401);
  const orgsAfterReturn = await prisma.organizationMember.count({ where: { userId: sessionABody.user.id } });
  assert.equal(orgsAfterReturn, 1);

  // 4. CSRF protection on mutations
  const csrfMissingRes = await fetch(`${apiBase}/api/v1/projects`, {
    method: "POST",
    headers: {
      Cookie: formatCookieHeader(userALogin2.jar),
      Origin: "http://localhost:5173",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ organizationId: sessionABody.organizations[0]!.id, name: "Missing CSRF" })
  });
  assert.equal(csrfMissingRes.status, 403);

  const wrongOriginRes = await fetch(`${apiBase}/api/v1/projects`, {
    method: "POST",
    headers: {
      Cookie: formatCookieHeader(userALogin2.jar),
      Origin: "https://evil.example",
      "X-CloudPilot-CSRF": userALogin2.jar.get("cloudpilot_csrf")!,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ organizationId: sessionABody.organizations[0]!.id, name: "Bad Origin" })
  });
  assert.equal(wrongOriginRes.status, 403);

  // User A creates a project inside their personal workspace with valid CSRF + Origin
  const createProjARes = await fetch(`${apiBase}/api/v1/projects`, {
    method: "POST",
    headers: {
      Cookie: formatCookieHeader(userALogin2.jar),
      Origin: "http://localhost:5173",
      "X-CloudPilot-CSRF": userALogin2.jar.get("cloudpilot_csrf")!,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      organizationId: sessionABody.organizations[0]!.id,
      name: `Alice Service ${suffix}`,
      expectedModel: VALID_EXPECTED_MODEL
    })
  });
  assert.equal(createProjARes.status, 201);
  const { project: projectA } = await createProjARes.json() as {
    project: { id: string; tenantId: string; organizationId: string };
  };
  assert.equal(projectA.tenantId, userARow.personalTenantId);
  assert.equal(projectA.organizationId, sessionABody.organizations[0]!.id);

  // 5. GitHub User B logs in -> strict isolation from User A AND from Microsoft user
  const userBLogin = await performGitHubLogin({ id: githubIdB, login: `user-b-${suffix}`, name: "Bob Dev" });
  const sessionBRes = await fetch(`${apiBase}/api/v1/auth/session`, {
    headers: { Cookie: formatCookieHeader(userBLogin.jar) }
  });
  const sessionBBody = await sessionBRes.json() as { user: { id: string }; organizations: Array<{ id: string }> };
  createdUserIds.push(sessionBBody.user.id);
  const userBRow = await prisma.identityUser.findUniqueOrThrow({ where: { id: sessionBBody.user.id } });
  createdTenantIds.push(userBRow.personalTenantId!);
  assert.notEqual(userBRow.personalTenantId, userARow.personalTenantId);

  const userBListProjects = await fetch(`${apiBase}/api/v1/projects`, {
    headers: { Cookie: formatCookieHeader(userBLogin.jar) }
  });
  assert.deepEqual((await userBListProjects.json() as { items: unknown[] }).items, []);

  // User B cannot read/update/archive/delete or list scans/findings for User A's project or Microsoft User's project
  for (const targetProjId of [projectA.id, msProject.id]) {
    const getOther = await fetch(`${apiBase}/api/v1/projects/${targetProjId}`, {
      headers: { Cookie: formatCookieHeader(userBLogin.jar) }
    });
    assert.equal(getOther.status, 404);

    const listOtherScans = await fetch(`${apiBase}/api/v1/projects/${targetProjId}/scans`, {
      headers: { Cookie: formatCookieHeader(userBLogin.jar) }
    });
    assert.equal(listOtherScans.status, 404);

    const patchOther = await fetch(`${apiBase}/api/v1/projects/${targetProjId}`, {
      method: "PATCH",
      headers: {
        Cookie: formatCookieHeader(userBLogin.jar),
        Origin: "http://localhost:5173",
        "X-CloudPilot-CSRF": userBLogin.jar.get("cloudpilot_csrf")!,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ name: "Tampered" })
    });
    assert.equal(patchOther.status, 404);

    const archiveOther = await fetch(`${apiBase}/api/v1/projects/${targetProjId}/archive`, {
      method: "POST",
      headers: {
        Cookie: formatCookieHeader(userBLogin.jar),
        Origin: "http://localhost:5173",
        "X-CloudPilot-CSRF": userBLogin.jar.get("cloudpilot_csrf")!
      }
    });
    assert.equal(archiveOther.status, 404);

    const delOther = await fetch(`${apiBase}/api/v1/projects/${targetProjId}`, {
      method: "DELETE",
      headers: {
        Cookie: formatCookieHeader(userBLogin.jar),
        Origin: "http://localhost:5173",
        "X-CloudPilot-CSRF": userBLogin.jar.get("cloudpilot_csrf")!
      }
    });
    assert.equal(delOther.status, 404);
  }

  // User B cannot pass User A's organizationId when creating a project
  const forgedOrgRes = await fetch(`${apiBase}/api/v1/projects`, {
    method: "POST",
    headers: {
      Cookie: formatCookieHeader(userBLogin.jar),
      Origin: "http://localhost:5173",
      "X-CloudPilot-CSRF": userBLogin.jar.get("cloudpilot_csrf")!,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      organizationId: sessionABody.organizations[0]!.id,
      name: "Forged Org Project"
    })
  });
  assert.ok([403, 404].includes(forgedOrgRes.status));

  // Microsoft User authenticates cleanly for own project, but cannot see User A's or User B's personal projects
  const msGetOwnProj = await fetch(`${apiBase}/api/v1/projects/${msProject.id}`, {
    headers: { Authorization: `Bearer ${msBearerToken}` }
  });
  assert.equal(msGetOwnProj.status, 200);

  const msGetUserAProj = await fetch(`${apiBase}/api/v1/projects/${projectA.id}`, {
    headers: { Authorization: `Bearer ${msBearerToken}` }
  });
  assert.equal(msGetUserAProj.status, 404);

  // 6. Concurrent first logins create exactly 1 user and 1 personal workspace
  const concurrentResults = await Promise.all([
    provisioningService.provisionOrResolve(
      { subject: String(githubIdConcurrent), login: `race-${suffix}`, displayName: "Race User" },
      true
    ),
    provisioningService.provisionOrResolve(
      { subject: String(githubIdConcurrent), login: `race-${suffix}`, displayName: "Race User" },
      true
    )
  ]);
  assert.equal(concurrentResults[0].identityUserId, concurrentResults[1].identityUserId);
  assert.equal(concurrentResults[0].personalOrganizationId, concurrentResults[1].personalOrganizationId);
  createdUserIds.push(concurrentResults[0].identityUserId);
  createdTenantIds.push(concurrentResults[0].tenantId);

  // 7. Disabling self-service provisioning blocks new user login without affecting returning User A
  currentProvisioningEnabled = false;
  const blockedNewLogin = await performGitHubLogin({
    id: githubIdDisabled,
    login: `blocked-${suffix}`,
    name: "Blocked User"
  });
  assert.equal(blockedNewLogin.callbackRes.status, 302);
  assert.equal(blockedNewLogin.callbackRes.headers.get("location"), "http://localhost:5173/login?authError=registration_disabled");

  const returningUserALogin = await performGitHubLogin(
    { id: githubIdA, login: `user-a-${suffix}`, name: "Alice Dev" },
    { jar: new Map(userALogin2.jar) }
  );
  assert.equal(returningUserALogin.callbackRes.status, 302);
  assert.equal(returningUserALogin.callbackRes.headers.get("location"), "http://localhost:5173/overview");
  currentProvisioningEnabled = true;

  // 8. Logout revokes active session immediately
  const logoutNoCsrf = await fetch(`${apiBase}/api/v1/auth/logout`, {
    method: "POST",
    headers: { Cookie: formatCookieHeader(returningUserALogin.jar), Origin: "http://localhost:5173" }
  });
  assert.equal(logoutNoCsrf.status, 403);

  const logoutOk = await fetch(`${apiBase}/api/v1/auth/logout`, {
    method: "POST",
    headers: {
      Cookie: formatCookieHeader(returningUserALogin.jar),
      Origin: "http://localhost:5173",
      "X-CloudPilot-CSRF": returningUserALogin.jar.get("cloudpilot_csrf")!
    }
  });
  assert.equal(logoutOk.status, 200);
  assert.deepEqual(await logoutOk.json(), { ok: true });

  const afterLogoutProjects = await fetch(`${apiBase}/api/v1/projects`, {
    headers: { Cookie: formatCookieHeader(returningUserALogin.jar) }
  });
  assert.equal(afterLogoutProjects.status, 401);

  // 9. Suspended user or revoked membership is denied even with valid unexpired session cookie
  await prisma.identityUser.update({ where: { id: sessionBBody.user.id }, data: { status: "suspended" } });
  const suspendedRes = await fetch(`${apiBase}/api/v1/projects`, {
    headers: { Cookie: formatCookieHeader(userBLogin.jar) }
  });
  assert.equal(suspendedRes.status, 401);

  const userALogin3 = await performGitHubLogin({ id: githubIdA, login: `user-a-${suffix}`, name: "Alice Dev" });
  await prisma.organizationMember.updateMany({
    where: { userId: sessionABody.user.id },
    data: { status: "revoked", revokedAt: new Date() }
  });
  const revokedMembershipRes = await fetch(`${apiBase}/api/v1/projects/${projectA.id}`, {
    headers: { Cookie: formatCookieHeader(userALogin3.jar) }
  });
  assert.ok([403, 404].includes(revokedMembershipRes.status));

  // Session expiry rejects previously valid session cleanly
  currentNow = new Date(currentNow.getTime() + 4000 * 1000);
  const expiredRes = await fetch(`${apiBase}/api/v1/projects`, {
    headers: { Cookie: formatCookieHeader(userALogin3.jar) }
  });
  assert.equal(expiredRes.status, 401);
});
