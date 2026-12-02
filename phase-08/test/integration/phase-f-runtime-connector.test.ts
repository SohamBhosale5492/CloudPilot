import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { PrismaClient } from "@prisma/client";
import { CloudPilotApiServer } from "../../../phase-06/src/api/server.js";
import { EntraV2ClaimsAdapter } from "../../../phase-06/src/auth/jwt-verifier.js";
import { BoundedScanRunner } from "../../../phase-06/src/jobs/scan-runner.js";
import { PublicAuthApiRoutes } from "../../src/api/auth-routes.js";
import { IdentityOrganizationApiRoutes } from "../../src/api/identity-organization-api.js";
import { PublicConnectorApiRoutes, RuntimeSetupApiRoutes } from "../../src/api/runtime-setup-api.js";
import { resolveAuthConfigurationFromEnvironment } from "../../src/auth/auth-providers.js";
import { GitHubOAuthClient, GITHUB_OAUTH_ISSUER } from "../../src/auth/github-oauth-client.js";
import { DatabaseSessionService } from "../../src/auth/session-service.js";
import { GitHubAccountProvisioningService } from "../../src/identity/github-provisioning-service.js";
import { PrismaIdentityResolver } from "../../src/identity/identity-resolver.js";
import { PrismaOrganizationService } from "../../src/organizations/organization-service.js";
import { PrismaWorkspaceAuthorizationService } from "../../src/organizations/workspace-authorization.js";
import { PrismaConnectorTelemetryBridge, RuntimeConnectorService } from "../../src/runtime/connector-service.js";
import { parsePhase08AcceptanceDatabase } from "./acceptance-database.js";

const acceptanceDatabase = parsePhase08AcceptanceDatabase(process.env.CLOUDPILOT_PHASE08_ACCEPTANCE_TEST_DATABASE_URL);
const testUrl = acceptanceDatabase?.url ?? process.env.CLOUDPILOT_PHASE08_TEST_DATABASE_URL;
const isolated = Boolean(testUrl && acceptanceDatabase?.url);

function cookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

function storeCookies(res: Response, jar: Map<string, string>): void {
  const rawList = typeof (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie === "function"
    ? (res.headers as unknown as { getSetCookie: () => string[] }).getSetCookie()
    : [];
  for (const header of rawList) {
    const first = header.split(";")[0]!;
    const eq = first.indexOf("=");
    if (eq > 0) jar.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
  }
}

test("Phase F direct runtime scans, disabled connector contract, and isolation (PostgreSQL)", {
  skip: isolated ? false : "requires CLOUDPILOT_PHASE08_ACCEPTANCE_TEST_DATABASE_URL"
}, async (t) => {
  const prisma = new PrismaClient({ datasources: { db: { url: testUrl! } } });
  const entraTenantGuid = randomUUID();
  const createdTenantIds: string[] = [entraTenantGuid];
  const createdUserIds: string[] = [];
  const createdStateHashes: string[] = [];
  let oauthServer: http.Server | null = null;
  let targetAppServer: http.Server | null = null;
  let apiServer: CloudPilotApiServer | null = null;

  t.after(async () => {
    try {
      await apiServer?.stop();
      if (oauthServer) { oauthServer.closeAllConnections(); await new Promise<void>((r) => oauthServer!.close(() => r())); }
      if (targetAppServer) { targetAppServer.closeAllConnections(); await new Promise<void>((r) => targetAppServer!.close(() => r())); }
      for (const userId of createdUserIds) {
        await prisma.runtimeConnectorJob.deleteMany({ where: { project: { organization: { createdByUserId: userId } } } });
        await prisma.runtimeConnector.deleteMany({ where: { organization: { createdByUserId: userId } } });
        await prisma.projectRuntimeSetup.deleteMany({ where: { organization: { createdByUserId: userId } } });
        await prisma.organizationAuditEvent.deleteMany({ where: { OR: [{ actorUserId: userId }, { organization: { createdByUserId: userId } }] } });
      }
      for (const tid of createdTenantIds) {
        if (!tid) continue;
        await prisma.finding.deleteMany({ where: { tenantId: tid } });
        await prisma.scan.deleteMany({ where: { tenantId: tid } });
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
      await prisma.oAuthAuthState.deleteMany({ where: { stateHash: { in: createdStateHashes } } });
      for (const tid of createdTenantIds) {
        if (!tid) continue;
        await prisma.tenant.deleteMany({ where: { id: tid } });
      }
    } finally {
      await prisma.$disconnect();
    }
  });

  await prisma.$connect();
  const suffix = randomUUID().slice(0, 8);
  const loginCodes = new Map<string, { token: string; user: { id: number; login: string; name: string } }>();

  oauthServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "POST" && reqUrl.pathname === "/login/oauth/access_token") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
      const entry = loginCodes.get(form.get("code") ?? "");
      if (!entry) { res.writeHead(200).end(JSON.stringify({ error: "bad_verification_code" })); return; }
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
  await new Promise<void>((r) => oauthServer!.listen(0, "127.0.0.1", r));
  const oauthBaseUrl = `http://127.0.0.1:${(oauthServer.address() as AddressInfo).port}`;

  targetAppServer = http.createServer((req, res) => {
    if (req.url === "/health") { res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ status: "ok" })); return; }
    if (req.url === "/ready") { res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ready: true })); return; }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => targetAppServer!.listen(0, "127.0.0.1", r));
  const targetAppBaseUrl = `http://127.0.0.1:${(targetAppServer.address() as AddressInfo).port}`;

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
  const workspaceAuthorization = new PrismaWorkspaceAuthorizationService(prisma, identityResolver, {
    expectedIssuer: GITHUB_OAUTH_ISSUER, acceptedIssuers, allowFirstUseProvisioning: false
  });
  const sessionService = new DatabaseSessionService(prisma, authConfig.session);
  const provisioningService = new GitHubAccountProvisioningService(prisma);
  const loginOAuthClient = new GitHubOAuthClient(authConfig.githubOAuth!, { oauthBaseUrl, apiBaseUrl: oauthBaseUrl });
  const connectorService = new RuntimeConnectorService(prisma);
  const localPolicy = {
    mode: "trusted_local_development" as const,
    allowedLocalOrigins: new Set([targetAppBaseUrl]),
    allowedPrivateOrigins: new Set<string>(),
    allowedPrivateCidrs: [],
    allowedPublicPorts: new Set([443])
  };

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
    telemetryNetworkPolicy: localPolicy,
    scanRunner: new BoundedScanRunner(prisma, {
      autoStart: true,
      pollIntervalMs: 100,
      telemetryNetworkPolicy: localPolicy,
      connectorBridge: new PrismaConnectorTelemetryBridge(prisma, connectorService, 5000)
    }),
    publicRouteExtensions: [
      new PublicAuthApiRoutes({ prisma, authConfig, sessionService, provisioningService, githubOAuthClient: loginOAuthClient }),
      new PublicConnectorApiRoutes(connectorService)
    ],
    routeExtensions: [
      new IdentityOrganizationApiRoutes(identityResolver, organizationService, {
        expectedIssuer: GITHUB_OAUTH_ISSUER, acceptedIssuers, allowFirstUseProvisioning: false, organizationCreationEnabled: true, perUserOrganizationLimit: 5
      }),
      new RuntimeSetupApiRoutes(prisma, connectorService, workspaceAuthorization, localPolicy)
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
    createdStateHashes.push(createHash("sha256").update(state, "utf8").digest("hex"));
    const cbRes = await fetch(`${apiBase}/api/v1/auth/github/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`, {
      headers: { Cookie: cookieHeader(jar) }, redirect: "manual"
    });
    storeCookies(cbRes, jar);
    const sessionJson = await (await fetch(`${apiBase}/api/v1/auth/session`, { headers: { Cookie: cookieHeader(jar) } })).json() as { user: { id: string } };
    const meJson = await (await fetch(`${apiBase}/api/v1/me`, { headers: { Cookie: cookieHeader(jar) } })).json() as { organizations: Array<{ id: string }> };
    const userRow = await prisma.identityUser.findUniqueOrThrow({ where: { id: sessionJson.user.id }, select: { personalTenantId: true } });
    createdUserIds.push(sessionJson.user.id);
    if (userRow.personalTenantId) createdTenantIds.push(userRow.personalTenantId);
    return { jar, csrf: jar.get("cloudpilot_csrf")!, orgId: meJson.organizations[0]!.id };
  }
  const authed = (u: { jar: Map<string, string>; csrf: string }) => ({
    Origin: "http://localhost:5173",
    Cookie: cookieHeader(u.jar),
    "X-CloudPilot-CSRF": u.csrf,
    "Content-Type": "application/json"
  });

  const alice = await loginGitHub(`f-alice-${suffix}`, 660001, `alice-f-${suffix}`);
  const bob = await loginGitHub(`f-bob-${suffix}`, 660002, `bob-f-${suffix}`);

  const projRes = await fetch(`${apiBase}/api/v1/projects`, {
    method: "POST",
    headers: authed(alice),
    body: JSON.stringify({
      name: `Phase F Onboarding ${suffix}`,
      organizationId: alice.orgId,
      expectedModel: {
        schemaVersion: "cloudpilot.expected-observability.v1",
        serviceId: "product-service",
        requirements: [{ id: "h-ready", signal: "health", kind: "http", endpoint: "/ready", serviceName: "product-service" }]
      },
      targetConfig: { healthBaseUrl: targetAppBaseUrl }
    })
  });
  assert.equal(projRes.status, 201);
  const { project } = await projRes.json() as { project: { id: string } };

  // The experimental connector is unavailable; direct mode remains usable.
  const setupUrl = `${apiBase}/api/v1/projects/${project.id}/runtime-setup`;
  const setupBody = (connectionMode: string) => JSON.stringify({ deploymentEnvironment: "local_computer", connectionMode, monitoringStatus: "needs_monitoring" });
  assert.equal((await fetch(setupUrl, { method: "PUT", headers: authed(alice), body: setupBody("connector") })).status, 503);
  assert.equal((await fetch(setupUrl, { method: "PUT", headers: authed(bob), body: setupBody("direct") })).status, 404);
  assert.equal((await fetch(setupUrl, { method: "PUT", headers: authed(alice), body: setupBody("direct") })).status, 200);
  assert.equal((await fetch(setupUrl, { headers: { Cookie: cookieHeader(bob.jar) } })).status, 404);
  assert.equal((await fetch(`${apiBase}/api/v1/projects/${project.id}/connectors/enroll`, { method: "POST", headers: authed(alice), body: "{}" })).status, 503);
  for (const route of ["register", "poll", "jobs/example/result"]) {
    assert.equal((await fetch(`${apiBase}/api/v1/connectors/${route}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 503);
  }
  const actor = createdUserIds[0]!;
  const tenant = await prisma.identityUser.findUniqueOrThrow({ where: { id: actor }, select: { personalTenantId: true } });
  const seeded = await prisma.runtimeConnector.create({ data: { tenantId: tenant.personalTenantId!, organizationId: alice.orgId, projectId: project.id,
    name: "fixture", environment: "local_computer", status: "active", createdByIdentityUserId: actor } });
  assert.equal((await fetch(`${apiBase}/api/v1/projects/${project.id}/connectors/${seeded.id}/rotate`, { method: "POST", headers: authed(alice), body: "{}" })).status, 503);
  assert.equal((await fetch(`${apiBase}/api/v1/projects/${project.id}/connectors/${seeded.id}/revoke`, { method: "POST", headers: authed(bob), body: "{}" })).status, 404);
  assert.equal((await fetch(`${apiBase}/api/v1/projects/${project.id}/connectors/${seeded.id}/revoke`, { method: "POST", headers: authed(alice), body: "{}" })).status, 200);
  const evidence = await new PrismaConnectorTelemetryBridge(prisma, connectorService).inspectViaConnector({
    tenantId: tenant.personalTenantId!, projectId: project.id, scanId: "fixture", requirement: { id: "h-ready", signal: "health", kind: "http", endpoint: "/ready" },
    inspectorConfig: { healthBaseUrl: targetAppBaseUrl }, signal: new AbortController().signal
  });
  assert.equal(evidence.available, false);
  assert.equal(evidence.complete, false);
  const scanRes = await fetch(`${apiBase}/api/v1/projects/${project.id}/scans`, { method: "POST", headers: authed(alice), body: "{}" });
  assert.equal(scanRes.status, 202);
  const scanJson = await scanRes.json() as { scanId?: string; scan?: { id: string }; id?: string };
  const scanId = scanJson.scanId ?? scanJson.scan?.id ?? scanJson.id!;
  let finalStatus = "pending";
  for (let i = 0; i < 40; i++) {
    const row = await prisma.scan.findUniqueOrThrow({ where: { id: scanId }, select: { status: true, error: true } });
    if (row.status === "completed" || row.status === "failed") { assert.equal(row.error, null); finalStatus = row.status; break; }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  assert.equal(finalStatus, "completed");
  const findings = await prisma.finding.findMany({ where: { scanId }, select: { outcome: true, requirementId: true } });
  assert.deepEqual(findings.map(f => [f.requirementId, f.outcome]), [["h-ready", "pass"]]);
});
