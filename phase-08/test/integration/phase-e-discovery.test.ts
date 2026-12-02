import assert from "node:assert/strict";
import { createHash, createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { PrismaClient } from "@prisma/client";
import { CloudPilotApiServer } from "../../../phase-06/src/api/server.js";
import { EntraV2ClaimsAdapter } from "../../../phase-06/src/auth/jwt-verifier.js";
import { BoundedScanRunner } from "../../../phase-06/src/jobs/scan-runner.js";
import { ArchitectureApiRoutes, PrismaArchitectureProjectStore } from "../../src/api/architecture-api.js";
import { GitHubConnectIntentApiRoutes } from "../../src/api/github-connect-intent-api.js";
import { GitHubInstallationCallbackApiRoutes } from "../../src/api/github-installation-callback-api.js";
import { GitHubInstallationRepositoriesApi } from "../../src/api/github-installation-repositories-api.js";
import { GitHubWebhookApiRoutes } from "../../src/api/github-webhook-api.js";
import { IdentityOrganizationApiRoutes } from "../../src/api/identity-organization-api.js";
import { OrganizationAuthorizationApiRoutes } from "../../src/api/organization-authorization-api.js";
import { ProjectGitHubBindingApi } from "../../src/api/project-github-binding-api.js";
import { PublicAuthApiRoutes } from "../../src/api/auth-routes.js";
import { WorkspaceGitHubImportApi } from "../../src/api/workspace-github-import-api.js";
import { resolveAuthConfigurationFromEnvironment } from "../../src/auth/auth-providers.js";
import { GitHubOAuthClient, GITHUB_OAUTH_ISSUER } from "../../src/auth/github-oauth-client.js";
import { DatabaseSessionService } from "../../src/auth/session-service.js";
import { GitHubAppUserOAuthClient } from "../../src/github/app-user-oauth.js";
import { GitHubConnectIntentService, PrismaGitHubConnectIntentStore } from "../../src/github/connect-intent.js";
import { ContentsReadInstallationTokenService } from "../../src/github/contents-read-token-service.js";
import { EnvironmentGitHubAppCredentialProvider } from "../../src/github/credential-provider.js";
import { GitHubInstallationCallbackService, PrismaGitHubInstallationCallbackStore } from "../../src/github/installation-callback.js";
import { PrismaGitHubInstallationLifecycleStore } from "../../src/github/installation-lifecycle.js";
import { GitHubAppInstallationVerifier } from "../../src/github/installation-verifier.js";
import { GitHubInstallationRepositoryClient, MetadataInstallationTokenService, PrismaInstallationDiscoveryAuthorization } from "../../src/github/repository-discovery.js";
import { GitHubAppProjectOnboardingReader } from "../../src/github/repository-onboarding-reader.js";
import { GitHubAccountProvisioningService } from "../../src/identity/github-provisioning-service.js";
import { PrismaIdentityResolver } from "../../src/identity/identity-resolver.js";
import { PrismaOrganizationAuthorizationService } from "../../src/organizations/authorization-service.js";
import { PrismaOrganizationService } from "../../src/organizations/organization-service.js";
import { PrismaProjectAdoptionService } from "../../src/organizations/project-adoption-service.js";
import { ProjectGitHubBindingService } from "../../src/organizations/project-github-binding-service.js";
import { PrismaWorkspaceAuthorizationService } from "../../src/organizations/workspace-authorization.js";
import { WorkspaceGitHubImportService } from "../../src/organizations/workspace-github-import-service.js";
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

function gitBlobSha(text: string): string {
  const buf = Buffer.from(text, "utf8");
  return createHash("sha1").update(`blob ${buf.byteLength}\0`, "utf8").update(buf).digest("hex");
}

function cookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

function storeCookies(res: Response, jar: Map<string, string>): void {
  const rawList = typeof (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie === "function"
    ? (res.headers as unknown as { getSetCookie: () => string[] }).getSetCookie()
    : [];
  for (const header of rawList) {
    const first = header.split(";")[0];
    const eq = first.indexOf("=");
    if (eq > 0) jar.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
  }
}

const isolated = Boolean(
  testUrl &&
  acceptanceDatabase?.url
);

test("Phase E persisted architecture discovery, freshness, revocation redaction, and cross-workspace isolation (PostgreSQL)", {
  skip: isolated ? false : "requires CLOUDPILOT_PHASE08_ACCEPTANCE_TEST_DATABASE_URL"
}, async (t) => {
  const prisma = new PrismaClient({ datasources: { db: { url: testUrl! } } });
  const entraTenantGuid = randomUUID();
  const aliceInstId = 8800000 + Math.floor(Math.random() * 50000);
  const repoId = 5900000 + Math.floor(Math.random() * 50000);
  const createdTenantIds: string[] = [entraTenantGuid];
  const createdUserIds: string[] = [];
  let oauthServer: http.Server | null = null;
  let apiServer: CloudPilotApiServer | null = null;

  t.after(async () => {
    try {
      await apiServer?.stop();
      if (oauthServer) {
        oauthServer.closeAllConnections();
        await new Promise<void>((resolve) => oauthServer!.close(() => resolve()));
      }
      await prisma.gitHubWebhookDelivery.deleteMany({ where: { githubInstallationId: BigInt(aliceInstId) } });
      for (const userId of createdUserIds) {
        await prisma.projectDiscoverySnapshot.deleteMany({ where: { organization: { createdByUserId: userId } } });
        await prisma.organizationAuditEvent.deleteMany({ where: { OR: [{ actorUserId: userId }, { organization: { createdByUserId: userId } }] } });
        await prisma.projectGitHubRepository.deleteMany({ where: { OR: [{ connectedByIdentityUserId: userId }, { installation: { organization: { createdByUserId: userId } } }] } });
        await prisma.organizationGitHubInstallation.deleteMany({ where: { OR: [{ connectedByIdentityUserId: userId }, { organization: { createdByUserId: userId } }] } });
        await prisma.gitHubConnectIntent.deleteMany({ where: { OR: [{ initiatedByIdentityUserId: userId }, { organization: { createdByUserId: userId } }] } });
      }
      for (const tid of createdTenantIds) {
        if (!tid) continue;
        await prisma.auditEvent.deleteMany({ where: { tenantId: tid } });
        await prisma.projectOrganizationAdoption.deleteMany({ where: { tenantId: tid } });
        await prisma.project.deleteMany({ where: { tenantId: tid } });
      }
      for (const userId of createdUserIds) {
        await prisma.authSession.deleteMany({ where: { identityUserId: userId } });
        await prisma.organizationMember.deleteMany({ where: { OR: [{ userId }, { organization: { createdByUserId: userId } }] } });
        await prisma.organization.deleteMany({ where: { createdByUserId: userId } });
        await prisma.externalIdentity.deleteMany({ where: { userId } });
        await prisma.identityUser.deleteMany({ where: { id: userId } });
      }
      await prisma.oAuthAuthState.deleteMany({ where: { stateHash: { not: "" } } });
      for (const tid of createdTenantIds) {
        await prisma.tenant.deleteMany({ where: { id: tid } });
      }
    } finally {
      await prisma.$disconnect();
    }
  });

  await prisma.$connect();
  const dbCheck = await prisma.$queryRaw<Array<{ db: string; usr: string }>>`SELECT current_database() AS db, current_user AS usr`;
  assert.equal(dbCheck[0]?.db, expectedDatabase);
  assert.equal(dbCheck[0]?.usr, expectedUsername);
  const migrations = await prisma.$queryRaw<Array<{ migration_name: string; finished_at: Date | null }>>`
    SELECT migration_name, finished_at FROM _prisma_migrations WHERE rolled_back_at IS NULL ORDER BY migration_name ASC
  `;
  assert.deepEqual(migrations.filter((m) => m.finished_at !== null).map((m) => m.migration_name), EXPECTED_MIGRATIONS);

  const suffix = randomUUID().slice(0, 8);
  const aliceGitHubId = 650000 + Math.floor(Math.random() * 50000);
  const bobGitHubId = 750000 + Math.floor(Math.random() * 50000);
  const webhookSecret = "phase-e-webhook-secret-value-123456";
  const { privateKey: appPrivKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const appPrivatePem = appPrivKey.export({ type: "pkcs1", format: "pem" }).toString();

  const loginCodes = new Map<string, { token: string; user: { id: number; login: string; name: string } }>();
  oauthServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "POST" && reqUrl.pathname === "/login/oauth/access_token") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
      const entry = loginCodes.get(form.get("code") ?? "");
      if (!entry) { res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "bad_verification_code" })); return; }
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ access_token: entry.token, scope: "read:user" }));
      return;
    }
    if (req.method === "GET" && reqUrl.pathname === "/user") {
      const match = [...loginCodes.values()].find((v) => `Bearer ${v.token}` === req.headers.authorization);
      if (!match) { res.writeHead(401).end(); return; }
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(match.user));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => oauthServer!.listen(0, "127.0.0.1", resolve));
  const oauthBaseUrl = `http://127.0.0.1:${(oauthServer.address() as AddressInfo).port}`;

  let currentMainCommitSha = "9230f16" + "0".repeat(33);
  const composeContent = "services:\n  product-service:\n    build: .\n    ports:\n      - \"127.0.0.1:8080:8080\"\n";
  const pkgContent = JSON.stringify({ name: "product-service", main: "server.js", dependencies: { express: "^4.19.2" } });
  const serverContent = [
    "const express = require('express');",
    "const app = express();",
    "app.get('/', (_req, res) => res.json({ service: 'product-service' }));",
    "app.get('/health', (_req, res) => res.json({ status: 'ok' }));",
    "app.get('/ready', (_req, res) => res.json({ status: 'ready' }));",
    "app.get('/products', (_req, res) => res.json([]));",
    "app.get('/products/:id', (req, res) => res.json({ id: req.params.id }));",
    "app.post('/products', (_req, res) => res.status(201).json({ ok: true }));"
  ].join("\n");
  const filesByPath: Record<string, string> = {
    "docker-compose.yml": composeContent,
    "package.json": pkgContent,
    "server.js": serverContent
  };
  const shaByPath = Object.fromEntries(Object.entries(filesByPath).map(([k, v]) => [k, gitBlobSha(v)]));

  let revokeRepoOnGitHub = false;
  let pauseFirstBlobGate: Promise<void> | null = null;
  const githubApiFetch: typeof fetch = async (input, init) => {
    const reqUrl = new URL(String(input));
    const pathname = reqUrl.pathname;
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "GET" && pathname === `/app/installations/${aliceInstId}`) {
      return new Response(JSON.stringify({ id: aliceInstId, account: { id: aliceGitHubId, login: `alice-${suffix}`, type: "User" }, permissions: { contents: "write", metadata: "read", pull_requests: "write" }, suspended_at: null }), { status: 200 });
    }
    if (method === "POST" && pathname === `/app/installations/${aliceInstId}/access_tokens`) {
      const reqBody = JSON.parse(String(init?.body ?? "{}")) as { permissions?: Record<string, string>; repository_ids?: number[] };
      const permissions = reqBody.permissions ?? { metadata: "read" };
      return new Response(JSON.stringify({
        token: permissions.contents === "read" ? `ghs_contents_${aliceInstId}` : `ghs_meta_${aliceInstId}`,
        expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
        permissions,
        ...(Array.isArray(reqBody.repository_ids) ? { repositories: [{ id: reqBody.repository_ids[0] }] } : {})
      }), { status: 201 });
    }
    if (pathname === "/installation/repositories") {
      return new Response(JSON.stringify({ repositories: [{ id: repoId, name: `onboarding-${suffix}`, full_name: `alice-${suffix}/onboarding-${suffix}`, owner: { login: `alice-${suffix}` }, private: true, default_branch: "main", archived: false, disabled: false }] }), { status: 200 });
    }
    if (pathname === `/repositories/${repoId}`) {
      if (revokeRepoOnGitHub) {
        return new Response(JSON.stringify({ message: "Resource not accessible by integration" }), { status: 403 });
      }
      return new Response(JSON.stringify({ id: repoId, name: `onboarding-${suffix}`, owner: { login: `alice-${suffix}` }, private: true, default_branch: "main", archived: false, disabled: false }), { status: 200 });
    }
    if (pathname === `/repos/alice-${suffix}/onboarding-${suffix}/branches/main`) {
      return new Response(JSON.stringify({ name: "main", protected: true, commit: { sha: currentMainCommitSha } }), { status: 200 });
    }
    if (pathname === `/repos/alice-${suffix}/onboarding-${suffix}/branches/feature%2Fnext`) {
      return new Response(JSON.stringify({ name: "feature/next", protected: false, commit: { sha: "b".repeat(40) } }), { status: 200 });
    }
    if (pathname === `/repos/alice-${suffix}/onboarding-${suffix}/commits/main`) {
      return new Response(JSON.stringify({ sha: currentMainCommitSha, commit: { tree: { sha: "4".repeat(40) } } }), { status: 200 });
    }
    if (pathname === `/repos/alice-${suffix}/onboarding-${suffix}/git/trees/${"4".repeat(40)}`) {
      return new Response(JSON.stringify({
        tree: Object.entries(filesByPath).map(([p, v]) => ({ path: p, type: "blob", mode: "100644", sha: shaByPath[p], size: Buffer.byteLength(v) }))
      }), { status: 200 });
    }
    for (const [p, v] of Object.entries(filesByPath)) {
      if (pathname === `/repos/alice-${suffix}/onboarding-${suffix}/git/blobs/${shaByPath[p]}`) {
        if (pauseFirstBlobGate) {
          const gate = pauseFirstBlobGate;
          pauseFirstBlobGate = null;
          await gate;
        }
        return new Response(JSON.stringify({ sha: shaByPath[p], encoding: "base64", content: Buffer.from(v, "utf8").toString("base64") }), { status: 200 });
      }
    }
    return new Response("not found", { status: 404 });
  };

  const authConfig = resolveAuthConfigurationFromEnvironment({
    GITHUB_OAUTH_CLIENT_ID: "Iv1.testclientid",
    GITHUB_OAUTH_CLIENT_SECRET: "gho_test_secret_12345",
    GITHUB_OAUTH_CALLBACK_URL: "http://localhost:5173/api/v1/auth/github/callback",
    GITHUB_OAUTH_SCOPES: "read:user",
    CLOUDPILOT_GITHUB_PROVISIONING_ENABLED: "true",
    CLOUDPILOT_ALLOWED_ORIGINS: "http://localhost:5173",
    CLOUDPILOT_FRONTEND_URL: "http://localhost:5173",
    CLOUDPILOT_COOKIE_SECURE: "false",
    CLOUDPILOT_SESSION_TTL_SECONDS: "3600"
  });
  const { publicKey: entraPublicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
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
  const sessionService = new DatabaseSessionService(prisma, authConfig.session);
  const provisioningService = new GitHubAccountProvisioningService(prisma);
  const loginOAuthClient = new GitHubOAuthClient(authConfig.githubOAuth!, { oauthBaseUrl, apiBaseUrl: oauthBaseUrl });
  const credProvider = new EnvironmentGitHubAppCredentialProvider({
    GITHUB_APP_ID: "5744455",
    GITHUB_APP_PRIVATE_KEY: appPrivatePem,
    GITHUB_APP_WEBHOOK_SECRET: webhookSecret
  });
  const metadataTokens = new MetadataInstallationTokenService(credProvider, githubApiFetch);
  const contentsTokens = new ContentsReadInstallationTokenService(credProvider, githubApiFetch);
  const verifier = new GitHubAppInstallationVerifier(credProvider, { fetchImpl: githubApiFetch });
  const lifecycle = new PrismaGitHubInstallationLifecycleStore(prisma, [metadataTokens, contentsTokens]);
  const appUserOAuth = new GitHubAppUserOAuthClient(
    { clientId: "app-client", clientSecret: "app-secret" },
    { oauthBaseUrl: "https://github.com", apiBaseUrl: "https://api.github.com", fetchImpl: githubApiFetch }
  );
  const callbackService = new GitHubInstallationCallbackService(
    new PrismaGitHubInstallationCallbackStore(prisma, organizationAuthorization),
    organizationAuthorization,
    verifier,
    undefined,
    appUserOAuth,
    lifecycle
  );
  const discoveryClient = new GitHubInstallationRepositoryClient(metadataTokens, githubApiFetch, 10_000, contentsTokens);
  const onboardingReader = new GitHubAppProjectOnboardingReader(prisma, contentsTokens, identityResolver, GITHUB_OAUTH_ISSUER, githubApiFetch, 10_000, acceptedIssuers);
  const connectIntentService = new GitHubConnectIntentService(new PrismaGitHubConnectIntentStore(prisma), { appSlug: "cloudpilot-secure-observability" });
  const bindingService = new ProjectGitHubBindingService(prisma, discoveryClient);
  const importService = new WorkspaceGitHubImportService(prisma, discoveryClient, verifier, lifecycle);

  apiServer = new CloudPilotApiServer({
    prisma,
    jwtConfig: {
      expectedIssuer: entraIssuer,
      expectedAudience: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      allowedAlgorithms: ["RS256"],
      publicKeyOrSecret: entraPublicKey,
      claimsAdapter: new EntraV2ClaimsAdapter({ expectedTenantId: entraTenantGuid, allowedClientIds: ["bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"] })
    },
    sessionAuthenticator: sessionService,
    allowedOrigins: authConfig.session.allowedOrigins,
    scanRunner: new BoundedScanRunner(prisma, { autoStart: false }),
    publicRouteExtensions: [
      new PublicAuthApiRoutes({ prisma, authConfig, sessionService, provisioningService, githubOAuthClient: loginOAuthClient }),
      new GitHubWebhookApiRoutes(credProvider, lifecycle)
    ],
    routeExtensions: [
      new IdentityOrganizationApiRoutes(identityResolver, organizationService, {
        expectedIssuer: GITHUB_OAUTH_ISSUER, acceptedIssuers, allowFirstUseProvisioning: false, organizationCreationEnabled: true, perUserOrganizationLimit: 5
      }),
      new OrganizationAuthorizationApiRoutes(identityResolver, organizationAuthorization, new PrismaProjectAdoptionService(prisma), {
        expectedIssuer: GITHUB_OAUTH_ISSUER, acceptedIssuers, allowFirstUseProvisioning: false
      }),
      new GitHubConnectIntentApiRoutes(identityResolver, organizationAuthorization, connectIntentService, {
        expectedIssuer: GITHUB_OAUTH_ISSUER, acceptedIssuers, allowFirstUseProvisioning: false
      }),
      new GitHubInstallationCallbackApiRoutes(identityResolver, callbackService, {
        expectedIssuer: GITHUB_OAUTH_ISSUER, acceptedIssuers, allowFirstUseProvisioning: false
      }),
      new GitHubInstallationRepositoriesApi(identityResolver, new PrismaInstallationDiscoveryAuthorization(prisma), discoveryClient, {
        expectedIssuer: GITHUB_OAUTH_ISSUER, acceptedIssuers, allowFirstUseProvisioning: false, verifier, lifecycle
      }),
      new ProjectGitHubBindingApi(identityResolver, bindingService, {
        expectedIssuer: GITHUB_OAUTH_ISSUER, acceptedIssuers, allowFirstUseProvisioning: false
      }),
      new WorkspaceGitHubImportApi(identityResolver, importService, {
        expectedIssuer: GITHUB_OAUTH_ISSUER, acceptedIssuers, allowFirstUseProvisioning: false
      }),
      new ArchitectureApiRoutes(new PrismaArchitectureProjectStore(prisma), undefined, undefined, onboardingReader, workspaceAuthorization)
    ],
    workspaceAuthorizer: workspaceAuthorization,
    requireWorkspaceAuthorizer: true
  });
  const port = await apiServer.start(0, "127.0.0.1");
  const apiBase = `http://127.0.0.1:${port}`;

  async function loginGitHub(code: string, id: number, login: string) {
    const jar = new Map<string, string>();
    loginCodes.set(code, { token: `tok-${code}`, user: { id, login, name: login } });
    const startRes = await fetch(`${apiBase}/api/v1/auth/github/start?returnTo=/projects`, { redirect: "manual" });
    storeCookies(startRes, jar);
    const state = new URL(startRes.headers.get("location")!).searchParams.get("state")!;
    const cbRes = await fetch(`${apiBase}/api/v1/auth/github/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`, {
      headers: { Cookie: cookieHeader(jar) }, redirect: "manual"
    });
    storeCookies(cbRes, jar);
    const sessionRes = await fetch(`${apiBase}/api/v1/auth/session`, { headers: { Cookie: cookieHeader(jar) } });
    const sessionJson = await sessionRes.json() as { authenticated: boolean; user: { id: string } };
    const meRes = await fetch(`${apiBase}/api/v1/me`, { headers: { Cookie: cookieHeader(jar) } });
    assert.equal(meRes.status, 200);
    const meJson = await meRes.json() as { organizations: Array<{ id: string }> };
    const userRow = await prisma.identityUser.findUniqueOrThrow({ where: { id: sessionJson.user.id }, select: { personalTenantId: true } });
    createdUserIds.push(sessionJson.user.id);
    if (userRow.personalTenantId) createdTenantIds.push(userRow.personalTenantId);
    return { jar, csrfToken: jar.get("cloudpilot_csrf")!, orgId: meJson.organizations[0]!.id };
  }
  const authedHeaders = (u: { jar: Map<string, string>; csrfToken: string }) => ({
    Origin: "http://localhost:5173",
    Cookie: cookieHeader(u.jar), "X-CloudPilot-CSRF": u.csrfToken, "Content-Type": "application/json"
  });

  const alice = await loginGitHub(`code-e-alice-${suffix}`, aliceGitHubId, `alice-${suffix}`);
  const bob = await loginGitHub(`code-e-bob-${suffix}`, bobGitHubId, `bob-${suffix}`);

  const intentRes = await fetch(`${apiBase}/api/v1/organizations/${alice.orgId}/github/installations/start`, { method: "POST", headers: authedHeaders(alice), body: "{}" });
  const intent = await intentRes.json() as { state: string };
  const cbInstallRes = await fetch(`${apiBase}/api/v1/github/installations/callback`, { method: "POST", headers: authedHeaders(alice), body: JSON.stringify({ state: intent.state, installationId: String(aliceInstId), setupAction: "install" }) });
  assert.equal(cbInstallRes.status, 201, await cbInstallRes.clone().text());

  const importRes = await fetch(`${apiBase}/api/v1/organizations/${alice.orgId}/github/imports`, {
    method: "POST",
    headers: authedHeaders(alice),
    body: JSON.stringify({ installationRecordId: (await prisma.organizationGitHubInstallation.findFirstOrThrow({ where: { organizationId: alice.orgId } })).id, repositoryId: String(repoId), branch: "main", name: `Product Service ${suffix}` })
  });
  assert.equal(importRes.status, 201);
  const { project } = await importRes.json() as { project: { id: string } };

  // 1. Before discovery: GET returns not_analyzed
  const preLatest = await fetch(`${apiBase}/api/v1/projects/${project.id}/github-onboarding/discovery`, { headers: { Cookie: cookieHeader(alice.jar) } });
  assert.equal(preLatest.status, 200);
  assert.equal((await preLatest.json() as { freshness: { state: string } }).freshness.state, "not_analyzed");

  // 1b. README-only repository persists cleanly with status=unsupported and valid 64-hex digest, then transitions to success when app files are added
  const savedFiles = { ...filesByPath };
  const savedShas = { ...shaByPath };
  for (const k of Object.keys(filesByPath)) delete filesByPath[k];
  for (const k of Object.keys(shaByPath)) delete shaByPath[k];
  filesByPath["README.md"] = "# Organization Test App\nPlaceholder readme.\n";
  shaByPath["README.md"] = gitBlobSha(filesByPath["README.md"]);

  const readmeDiscover = await fetch(`${apiBase}/api/v1/projects/${project.id}/github-onboarding/discover`, {
    method: "POST", headers: authedHeaders(alice), body: "{}"
  });
  assert.equal(readmeDiscover.status, 200);
  const readmeJson = await readmeDiscover.json() as { status: string; sourceDigest: string; services: unknown[] };
  assert.equal(readmeJson.status, "unsupported");
  assert.match(readmeJson.sourceDigest, /^[0-9a-f]{64}$/);
  assert.equal(readmeJson.services.length, 0);

  const readmeReload = await fetch(`${apiBase}/api/v1/projects/${project.id}/github-onboarding/discovery`, { headers: { Cookie: cookieHeader(alice.jar) } });
  assert.equal(readmeReload.status, 200);
  const readmeReloadJson = await readmeReload.json() as { freshness: { state: string }; snapshot: { status: string; sourceDigest: string } };
  assert.equal(readmeReloadJson.freshness.state, "up_to_date");
  assert.equal(readmeReloadJson.snapshot.status, "unsupported");
  assert.equal(readmeReloadJson.snapshot.sourceDigest, readmeJson.sourceDigest);

  // Restore application files and advance commit SHA -> transitions from unsupported to success
  for (const k of Object.keys(filesByPath)) delete filesByPath[k];
  for (const k of Object.keys(shaByPath)) delete shaByPath[k];
  Object.assign(filesByPath, savedFiles);
  Object.assign(shaByPath, savedShas);
  currentMainCommitSha = "9230f16" + "1".repeat(33);

  // 2. Run discovery -> persists snapshot cleanly with Express, JavaScript, 127.0.0.1:8080:8080, /health, /ready, and uninstrumented recs
  const discoverRes = await fetch(`${apiBase}/api/v1/projects/${project.id}/github-onboarding/discover`, { method: "POST", headers: authedHeaders(alice), body: "{}" });
  assert.equal(discoverRes.status, 200);
  const discoverBody = await discoverRes.json() as {
    technologies: { languages: string[]; frameworks: string[] };
    services: Array<{ name: string; portBindings: Array<{ publishedPort?: number; hostIp?: string }>; endpoints: Array<{ path: string }> }>;
    recommendations: Array<{ signal: string; instrumentationRequired?: boolean }>;
  };
  assert.ok(discoverBody.technologies.languages.includes("JavaScript"));
  assert.ok(discoverBody.technologies.frameworks.includes("Express"));
  assert.equal(discoverBody.services[0]?.portBindings[0]?.hostIp, "127.0.0.1");
  assert.equal(discoverBody.services[0]?.portBindings[0]?.publishedPort, 8080);
  assert.ok(discoverBody.services[0]?.endpoints.some((e) => e.path === "/health"));
  assert.ok(discoverBody.services[0]?.endpoints.some((e) => e.path === "/ready"));
  assert.ok(discoverBody.recommendations.some((r) => r.signal === "metric" && r.instrumentationRequired === true));

  // Project expectedModel remains null until explicit confirmation
  const projAfterDiscover = await prisma.project.findFirstOrThrow({ where: { id: project.id }, select: { expectedModel: true } });
  assert.equal(projAfterDiscover.expectedModel, null);

  // 3. Persistence across reload: GET returns saved snapshot & up_to_date
  const restored = await fetch(`${apiBase}/api/v1/projects/${project.id}/github-onboarding/discovery`, { headers: { Cookie: cookieHeader(alice.jar) } });
  assert.equal(restored.status, 200);
  const restoredJson = await restored.json() as { freshness: { state: string }; snapshot: { repository: { commitSha: string; branch: string } } };
  assert.equal(restoredJson.freshness.state, "up_to_date");
  assert.equal(restoredJson.snapshot.repository.branch, "main");
  assert.equal(restoredJson.snapshot.repository.commitSha, currentMainCommitSha);

  // 4. Cross-workspace isolation: Bob gets 404
  const bobGet = await fetch(`${apiBase}/api/v1/projects/${project.id}/github-onboarding/discovery`, { headers: { Cookie: cookieHeader(bob.jar) } });
  assert.equal(bobGet.status, 404);

  // 5. Upstream commit advances -> checkFreshness=true marks snapshot outdated
  currentMainCommitSha = "f".repeat(40);
  const staleCheck = await fetch(`${apiBase}/api/v1/projects/${project.id}/github-onboarding/discovery?checkFreshness=true`, { headers: { Cookie: cookieHeader(alice.jar) } });
  assert.equal(staleCheck.status, 200);
  const staleJson = await staleCheck.json() as { freshness: { state: string; latestCommitSha?: string }; snapshot: unknown };
  assert.equal(staleJson.freshness.state, "outdated");
  assert.equal(staleJson.freshness.latestCommitSha, "f".repeat(40));
  assert.ok(staleJson.snapshot);

  // 5b. Concurrent discovery race: older-started discovery cannot overwrite newer discovery on the same branch
  let releaseSlowDiscovery!: () => void;
  pauseFirstBlobGate = new Promise<void>((resolve) => { releaseSlowDiscovery = resolve; });
  const slowReq = fetch(`${apiBase}/api/v1/projects/${project.id}/github-onboarding/discover`, {
    method: "POST", headers: authedHeaders(alice), body: "{}"
  });
  await new Promise((r) => setTimeout(r, 60));
  currentMainCommitSha = "e".repeat(40);
  const fastReq = await fetch(`${apiBase}/api/v1/projects/${project.id}/github-onboarding/discover`, {
    method: "POST", headers: authedHeaders(alice), body: "{}"
  });
  assert.equal(fastReq.status, 200);
  releaseSlowDiscovery();
  const slowRes = await slowReq;
  assert.equal(slowRes.status, 200);
  const afterRace = await fetch(`${apiBase}/api/v1/projects/${project.id}/github-onboarding/discovery`, { headers: { Cookie: cookieHeader(alice.jar) } });
  const afterRaceJson = await afterRace.json() as { snapshot: { repository: { commitSha: string } } };
  assert.equal(afterRaceJson.snapshot.repository.commitSha, "e".repeat(40));

  // 5c. Live GitHub authorization revalidation without webhooks: private snapshot is redacted on 403
  revokeRepoOnGitHub = true;
  const noWebhookRevoke = await fetch(`${apiBase}/api/v1/projects/${project.id}/github-onboarding/discovery`, { headers: { Cookie: cookieHeader(alice.jar) } });
  assert.equal(noWebhookRevoke.status, 200);
  const noWebhookRevokeJson = await noWebhookRevoke.json() as { freshness: { state: string }; snapshot: unknown };
  assert.equal(noWebhookRevokeJson.freshness.state, "authorization_unavailable");
  assert.equal(noWebhookRevokeJson.snapshot, null);
  revokeRepoOnGitHub = false;

  // 6. Branch switch -> GET immediately marks outdated without silent reuse
  const switchRes = await fetch(`${apiBase}/api/v1/organizations/${alice.orgId}/projects/${project.id}/github-repository`, {
    method: "PATCH", headers: authedHeaders(alice), body: JSON.stringify({ branch: "feature/next" })
  });
  assert.equal(switchRes.status, 200);
  const afterBranch = await fetch(`${apiBase}/api/v1/projects/${project.id}/github-onboarding/discovery`, { headers: { Cookie: cookieHeader(alice.jar) } });
  assert.equal((await afterBranch.json() as { freshness: { state: string } }).freshness.state, "outdated");

  // 7. Revoked GitHub access via webhook -> private snapshot is redacted (authorization_unavailable, snapshot: null)
  const whBody = JSON.stringify({ action: "removed", installation: { id: aliceInstId }, repositories_removed: [{ id: repoId }] });
  const whSig = "sha256=" + createHmac("sha256", webhookSecret).update(Buffer.from(whBody, "utf8")).digest("hex");
  const whRes = await fetch(`${apiBase}/api/v1/github/webhooks`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-GitHub-Event": "installation_repositories", "X-GitHub-Delivery": `deliv-e-${suffix}`, "X-Hub-Signature-256": whSig },
    body: whBody
  });
  assert.equal(whRes.status, 200);
  const afterRevoke = await fetch(`${apiBase}/api/v1/projects/${project.id}/github-onboarding/discovery`, { headers: { Cookie: cookieHeader(alice.jar) } });
  assert.equal(afterRevoke.status, 200);
  const revokedJson = await afterRevoke.json() as { freshness: { state: string }; snapshot: unknown };
  assert.equal(revokedJson.freshness.state, "authorization_unavailable");
  assert.equal(revokedJson.snapshot, null);
});
