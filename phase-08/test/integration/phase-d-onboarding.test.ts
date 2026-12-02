import assert from "node:assert/strict";
import { createHash, createHmac, createSign, generateKeyPairSync, randomUUID } from "node:crypto";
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
import { RemediationProposalApiRoutes } from "../../src/api/remediation-proposal-api.js";
import { PrismaRemediationProposalRepository } from "../../src/api/remediation-proposal-repo.js";
import { PrismaResourceLifecycleService, ResourceLifecycleApiRoutes } from "../../src/api/resource-lifecycle-api.js";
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
import { GitHubTrustedRepositorySnapshotReader } from "../../src/github/trusted-repository-snapshot-reader.js";
import { GitHubAccountProvisioningService } from "../../src/identity/github-provisioning-service.js";
import { PrismaIdentityResolver } from "../../src/identity/identity-resolver.js";
import { PrismaOrganizationAuthorizationService } from "../../src/organizations/authorization-service.js";
import { PrismaOrganizationService } from "../../src/organizations/organization-service.js";
import { PrismaProjectAdoptionService } from "../../src/organizations/project-adoption-service.js";
import { ProjectGitHubBindingService } from "../../src/organizations/project-github-binding-service.js";
import { PrismaWorkspaceAuthorizationService } from "../../src/organizations/workspace-authorization.js";
import { WorkspaceGitHubImportService } from "../../src/organizations/workspace-github-import-service.js";
import { RemediationExecutionArtifactPreparationService } from "../../src/remediation/execution-artifact-preparation.js";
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
    const first = header.split(";")[0] ?? "";
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const val = decodeURIComponent(first.slice(eq + 1).trim());
    if (header.toLowerCase().includes("max-age=0") || val === "") jar.delete(name);
    else jar.set(name, val);
  }
  return jar;
}

function cookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");
}

function verifyPkceS256(verifier: string, challenge: string): boolean {
  return createHash("sha256").update(verifier, "utf8").digest("base64url") === challenge;
}

function gitBlobSha(text: string): string {
  const buf = Buffer.from(text, "utf8");
  return createHash("sha1").update(`blob ${buf.byteLength}\0`, "utf8").update(buf).digest("hex");
}

const isolated = validateDedicatedDatabaseUrl(testUrl);

test("Phase D self-service GitHub repository onboarding end-to-end workflow, branch safety, webhook lifecycle, and isolation", {
  skip: isolated ? false : "requires CLOUDPILOT_PHASE08_TEST_DATABASE_URL for cloudpilot_phase08_test"
}, async (t) => {
  const prisma = new PrismaClient({ datasources: { db: { url: testUrl! } } });
  const entraTenantGuid = randomUUID();
  const entraAudience = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const entraClientId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const alicePersonalInstId = 8100000 + Math.floor(Math.random() * 50000);
  const aliceOrgInstId = 9100000 + Math.floor(Math.random() * 50000);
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
      await prisma.gitHubWebhookDelivery.deleteMany({
        where: { githubInstallationId: { in: [BigInt(alicePersonalInstId), BigInt(aliceOrgInstId)] } }
      });
      for (const userId of createdUserIds) {
        await prisma.projectDiscoverySnapshot.deleteMany({
          where: { organization: { createdByUserId: userId } }
        });
        await prisma.organizationAuditEvent.deleteMany({
          where: { OR: [{ actorUserId: userId }, { organization: { createdByUserId: userId } }] }
        });
        await prisma.projectGitHubRepository.deleteMany({
          where: { OR: [{ connectedByIdentityUserId: userId }, { installation: { organization: { createdByUserId: userId } } }] }
        });
        await prisma.organizationGitHubInstallation.deleteMany({
          where: { OR: [{ connectedByIdentityUserId: userId }, { organization: { createdByUserId: userId } }] }
        });
        await prisma.gitHubConnectIntent.deleteMany({
          where: { OR: [{ initiatedByIdentityUserId: userId }, { organization: { createdByUserId: userId } }] }
        });
      }
      for (const tid of createdTenantIds) {
        await prisma.remediation.deleteMany({ where: { tenantId: tid } });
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
    SELECT migration_name, finished_at
    FROM _prisma_migrations
    WHERE rolled_back_at IS NULL
    ORDER BY migration_name ASC
  `;
  assert.deepEqual(migrations.filter((m) => m.finished_at !== null).map((m) => m.migration_name), EXPECTED_MIGRATIONS);

  const suffix = randomUUID().slice(0, 8);
  const aliceGitHubId = 610000 + Math.floor(Math.random() * 50000);
  const bobGitHubId = 710000 + Math.floor(Math.random() * 50000);
  const privateRepoId = 5500000 + Math.floor(Math.random() * 50000);
  const webhookSecret = "phase-d-integration-webhook-secret-123456";
  const { privateKey: appPrivKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const appPrivatePem = appPrivKey.export({ type: "pkcs1", format: "pem" }).toString();

  // Stub OAuth login server
  const loginCodes = new Map<string, { challenge?: string; token: string; user: { id: number; login: string; name: string } }>();
  oauthServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "POST" && reqUrl.pathname === "/login/oauth/access_token") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
      const entry = loginCodes.get(form.get("code") ?? "");
      if (!entry || (entry.challenge && !verifyPkceS256(form.get("code_verifier") ?? "", entry.challenge))) {
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "bad_verification_code" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ access_token: entry.token, scope: "read:user" }));
      return;
    }
    if (req.method === "GET" && reqUrl.pathname === "/user") {
      const match = [...loginCodes.values()].find((v) => `Bearer ${v.token}` === req.headers.authorization);
      if (!match) {
        res.writeHead(401).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(match.user));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => oauthServer.listen(0, "127.0.0.1", resolve));
  const oauthBaseUrl = `http://127.0.0.1:${(oauthServer.address() as AddressInfo).port}`;

  // Dynamic mock GitHub API fetch capturing analyzed branch paths and simulating installation state
  let featureBranchSuspendedOnGitHub = false;
  let aliceOrgSuspendedOnGitHub = false;
  const discoveredBranchCommitCalls: string[] = [];
  const composeContent = "services:\n  checkout:\n    image: node:20\n    ports:\n      - '4010:4010'\n";
  const composeBlobSha = gitBlobSha(composeContent);
  const indexContent = "import express from 'express';\nconst app = express();\napp.get('/health', (_req, res) => res.json({ status: 'ok' }));\n";
  const indexBlobSha = gitBlobSha(indexContent);

  const githubApiFetch: typeof fetch = async (input, init) => {
    const reqUrl = new URL(String(input));
    const pathname = reqUrl.pathname;
    const method = (init?.method ?? "GET").toUpperCase();

    if (method === "POST" && pathname === "/login/oauth/access_token") {
      const bodyStr = String(init?.body ?? "");
      const form = new URLSearchParams(bodyStr);
      const code = form.get("code");
      if (code === "app-code-alice-org") {
        return new Response(JSON.stringify({ access_token: "ghu_alice_app_token" }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "bad_verification_code" }), { status: 200 });
    }
    if (pathname === "/user") {
      if (init?.headers && (init.headers as Record<string, string>).Authorization === "Bearer ghu_alice_app_token") {
        return new Response(JSON.stringify({ id: aliceGitHubId, login: `alice-${suffix}` }), { status: 200 });
      }
      return new Response("unauthorized", { status: 401 });
    }
    if (pathname === "/user/installations") {
      if (init?.headers && (init.headers as Record<string, string>).Authorization === "Bearer ghu_alice_app_token") {
        return new Response(JSON.stringify({ installations: [{ id: alicePersonalInstId }, { id: aliceOrgInstId }] }), { status: 200 });
      }
      return new Response("unauthorized", { status: 401 });
    }
    if (method === "GET" && pathname === `/app/installations/${alicePersonalInstId}`) {
      return new Response(JSON.stringify({
        id: alicePersonalInstId,
        account: { id: aliceGitHubId, login: `alice-${suffix}`, type: "User" },
        permissions: { contents: "write", metadata: "read", pull_requests: "write" },
        suspended_at: null
      }), { status: 200 });
    }
    if (method === "GET" && pathname === `/app/installations/${aliceOrgInstId}`) {
      return new Response(JSON.stringify({
        id: aliceOrgInstId,
        account: { id: 99001122, login: `alice-org-${suffix}`, type: "Organization" },
        permissions: { contents: "write", metadata: "read", pull_requests: "write" },
        suspended_at: aliceOrgSuspendedOnGitHub ? "2026-12-01T00:00:00Z" : null
      }), { status: 200 });
    }
    if (method === "POST" && (pathname === `/app/installations/${alicePersonalInstId}/access_tokens` || pathname === `/app/installations/${aliceOrgInstId}/access_tokens`)) {
      if (pathname.includes(String(aliceOrgInstId)) && aliceOrgSuspendedOnGitHub) {
        return new Response(JSON.stringify({ message: "Suspended" }), { status: 403 });
      }
      const reqBody = JSON.parse(String(init?.body ?? "{}")) as { permissions?: Record<string, string>; repository_ids?: number[] };
      const permissions = reqBody.permissions ?? { metadata: "read" };
      const instKey = pathname.includes(String(aliceOrgInstId)) ? `org-${aliceOrgInstId}` : `user-${alicePersonalInstId}`;
      const isContents = permissions.contents === "read";
      return new Response(JSON.stringify({
        token: isContents ? `ghs_contents_${instKey}` : `ghs_meta_${instKey}`,
        expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
        permissions,
        ...(Array.isArray(reqBody.repository_ids) ? { repositories: [{ id: reqBody.repository_ids[0] }] } : {})
      }), { status: 201 });
    }
    if (pathname === "/installation/repositories") {
      return new Response(JSON.stringify({
        repositories: [{
          id: privateRepoId,
          name: `checkout-${suffix}`,
          full_name: `alice-${suffix}/checkout-${suffix}`,
          owner: { login: `alice-${suffix}` },
          private: true,
          default_branch: "main",
          archived: false,
          disabled: false
        }]
      }), { status: 200 });
    }
    if (pathname === `/repositories/${privateRepoId}`) {
      return new Response(JSON.stringify({
        id: privateRepoId,
        name: `checkout-${suffix}`,
        owner: { login: `alice-${suffix}` },
        default_branch: "main",
        archived: false,
        disabled: false
      }), { status: 200 });
    }
    if (pathname === `/repos/alice-${suffix}/checkout-${suffix}/branches`) {
      return new Response(JSON.stringify([
        { name: "main", protected: true, commit: { sha: "1".repeat(40) } },
        { name: "feature/observability", protected: false, commit: { sha: "2".repeat(40) } }
      ]), { status: 200 });
    }
    if (pathname === `/repos/alice-${suffix}/checkout-${suffix}/branches/main`) {
      return new Response(JSON.stringify({
        name: "main",
        protected: true,
        commit: { sha: "1".repeat(40) }
      }), { status: 200 });
    }
    if (pathname === `/repos/alice-${suffix}/checkout-${suffix}/branches/feature%2Fobservability`) {
      if (featureBranchSuspendedOnGitHub) return new Response("not found", { status: 404 });
      return new Response(JSON.stringify({
        name: "feature/observability",
        protected: false,
        commit: { sha: "2".repeat(40) }
      }), { status: 200 });
    }
    if (pathname === `/repos/alice-${suffix}/checkout-${suffix}/commits/feature%2Fobservability`) {
      discoveredBranchCommitCalls.push(pathname);
      if (featureBranchSuspendedOnGitHub) return new Response("not found", { status: 404 });
      return new Response(JSON.stringify({
        sha: "2".repeat(40),
        commit: { tree: { sha: "3".repeat(40) } }
      }), { status: 200 });
    }
    if (pathname === `/repos/alice-${suffix}/checkout-${suffix}/git/trees/${"3".repeat(40)}`) {
      return new Response(JSON.stringify({
        tree: [
          { path: "docker-compose.yml", type: "blob", mode: "100644", sha: composeBlobSha, size: Buffer.byteLength(composeContent) },
          { path: "src/index.ts", type: "blob", mode: "100644", sha: indexBlobSha, size: Buffer.byteLength(indexContent) }
        ]
      }), { status: 200 });
    }
    if (pathname === `/repos/alice-${suffix}/checkout-${suffix}/git/blobs/${composeBlobSha}`) {
      return new Response(JSON.stringify({ sha: composeBlobSha, encoding: "base64", content: Buffer.from(composeContent, "utf8").toString("base64") }), { status: 200 });
    }
    if (pathname === `/repos/alice-${suffix}/checkout-${suffix}/git/blobs/${indexBlobSha}`) {
      return new Response(JSON.stringify({ sha: indexBlobSha, encoding: "base64", content: Buffer.from(indexContent, "utf8").toString("base64") }), { status: 200 });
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

  const { privateKey: entraPrivateKey, publicKey: entraPublicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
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
  const trustedSnapshots = new GitHubTrustedRepositorySnapshotReader(prisma, contentsTokens, githubApiFetch);
  const proposalRepo = new PrismaRemediationProposalRepository(prisma, trustedSnapshots);

  apiServer = new CloudPilotApiServer({
    prisma,
    jwtConfig: {
      expectedIssuer: entraIssuer,
      expectedAudience: entraAudience,
      allowedAlgorithms: ["RS256"],
      publicKeyOrSecret: entraPublicKey,
      claimsAdapter: new EntraV2ClaimsAdapter({ expectedTenantId: entraTenantGuid, allowedClientIds: [entraClientId] })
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
      new GitHubConnectIntentApiRoutes(identityResolver, organizationAuthorization,
        new GitHubConnectIntentService(new PrismaGitHubConnectIntentStore(prisma), { appSlug: "cloudpilot-secure-observability" }),
        { expectedIssuer: GITHUB_OAUTH_ISSUER, acceptedIssuers, allowFirstUseProvisioning: false }
      ),
      new GitHubInstallationCallbackApiRoutes(identityResolver, callbackService, {
        expectedIssuer: GITHUB_OAUTH_ISSUER, acceptedIssuers, allowFirstUseProvisioning: false
      }),
      new GitHubInstallationRepositoriesApi(identityResolver, new PrismaInstallationDiscoveryAuthorization(prisma), discoveryClient, {
        expectedIssuer: GITHUB_OAUTH_ISSUER, acceptedIssuers, allowFirstUseProvisioning: false, verifier, lifecycle
      }),
      new ProjectGitHubBindingApi(identityResolver, new ProjectGitHubBindingService(prisma, discoveryClient), {
        expectedIssuer: GITHUB_OAUTH_ISSUER, acceptedIssuers, allowFirstUseProvisioning: false
      }),
      new WorkspaceGitHubImportApi(identityResolver, new WorkspaceGitHubImportService(prisma, discoveryClient, verifier, lifecycle), {
        expectedIssuer: GITHUB_OAUTH_ISSUER, acceptedIssuers, allowFirstUseProvisioning: false
      }),
      new ResourceLifecycleApiRoutes(new PrismaResourceLifecycleService(prisma, identityResolver, GITHUB_OAUTH_ISSUER, acceptedIssuers)),
      new ArchitectureApiRoutes(new PrismaArchitectureProjectStore(prisma), undefined, undefined, onboardingReader, workspaceAuthorization),
      new RemediationProposalApiRoutes(identityResolver, proposalRepo, { expectedIssuer: GITHUB_OAUTH_ISSUER, acceptedIssuers },
        new RemediationExecutionArtifactPreparationService(proposalRepo, identityResolver, GITHUB_OAUTH_ISSUER, acceptedIssuers))
    ],
    workspaceAuthorizer: workspaceAuthorization,
    requireWorkspaceAuthorizer: true
  });

  const port = await apiServer.start(0, "127.0.0.1");
  const apiBase = `http://127.0.0.1:${port}`;

  async function loginGitHubUser(githubId: number, login: string, displayName: string) {
    const startRes = await fetch(`${apiBase}/api/v1/auth/github/start?returnTo=/projects`, { redirect: "manual" });
    assert.equal(startRes.status, 302);
    const jar = parseSetCookieMap(startRes.headers.getSetCookie());
    const authUrl = new URL(startRes.headers.get("location")!);
    const code = `code-${login}-${randomUUID()}`;
    loginCodes.set(code, { challenge: authUrl.searchParams.get("code_challenge")!, token: `gho_${login}`, user: { id: githubId, login, name: displayName } });
    const cbRes = await fetch(`${apiBase}/api/v1/auth/github/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(authUrl.searchParams.get("state")!)}`, {
      redirect: "manual",
      headers: { cookie: cookieHeader(jar) }
    });
    assert.equal(cbRes.status, 302);
    for (const [k, v] of parseSetCookieMap(cbRes.headers.getSetCookie())) jar.set(k, v);
    const meRes = await fetch(`${apiBase}/api/v1/me`, { headers: { cookie: cookieHeader(jar) } });
    assert.equal(meRes.status, 200);
    const me = await meRes.json() as { user: { id: string }; organizations: Array<{ id: string }> };
    const userRow = await prisma.identityUser.findUniqueOrThrow({ where: { id: me.user.id }, select: { personalTenantId: true } });
    createdUserIds.push(me.user.id);
    if (userRow.personalTenantId) createdTenantIds.push(userRow.personalTenantId);
    return {
      jar,
      userId: me.user.id,
      tenantId: userRow.personalTenantId!,
      orgId: me.organizations[0]!.id,
      csrf: jar.get("cloudpilot_csrf")!
    };
  }

  function authedHeaders(session: { jar: Map<string, string>; csrf: string }) {
    return {
      "Content-Type": "application/json",
      Origin: "http://localhost:5173",
      Cookie: cookieHeader(session.jar),
      "X-CloudPilot-CSRF": session.csrf
    };
  }

  // 1. Both Alice and Bob log in via self-service GitHub OAuth & receive personal workspaces
  const alice = await loginGitHubUser(aliceGitHubId, `alice-${suffix}`, "Alice Developer");
  const bob = await loginGitHubUser(bobGitHubId, `bob-${suffix}`, "Bob Attacker");

  // 2. Alice starts a connect intent and completes setup_action=request (org approval wait)
  const startIntent1 = await fetch(`${apiBase}/api/v1/organizations/${alice.orgId}/github/installations/start`, {
    method: "POST", headers: authedHeaders(alice), body: "{}"
  });
  assert.equal(startIntent1.status, 201);
  const intent1 = await startIntent1.json() as { state: string; installationUrl: string };
  assert.match(intent1.installationUrl, /cloudpilot-secure-observability\/installations\/new/);

  const requestApprovalRes = await fetch(`${apiBase}/api/v1/github/installations/callback`, {
    method: "POST",
    headers: authedHeaders(alice),
    body: JSON.stringify({ state: intent1.state, setupAction: "request" })
  });
  assert.equal(requestApprovalRes.status, 202);
  const instBeforeComplete = await fetch(`${apiBase}/api/v1/organizations/${alice.orgId}/github/installations`, {
    headers: { Cookie: cookieHeader(alice.jar) }
  });
  const instListBefore = await instBeforeComplete.json() as { pendingApprovalRequests?: Array<{ id: string }> };
  assert.equal(instListBefore.pendingApprovalRequests?.length, 1);

  // 3. Cross-user hijacking check: Bob cannot claim Alice's personal installation ID even with Bob's own intent
  const bobIntentRes = await fetch(`${apiBase}/api/v1/organizations/${bob.orgId}/github/installations/start`, {
    method: "POST", headers: authedHeaders(bob), body: "{}"
  });
  const bobIntent = await bobIntentRes.json() as { state: string };
  const bobHijackRes = await fetch(`${apiBase}/api/v1/github/installations/callback`, {
    method: "POST",
    headers: authedHeaders(bob),
    body: JSON.stringify({ installationId: String(alicePersonalInstId), state: bobIntent.state, setupAction: "install" })
  });
  assert.equal(bobHijackRes.status, 403);

  // 4. Alice completes her personal installation (User subject matches -> allowed even without code)
  const alicePersonalCb = await fetch(`${apiBase}/api/v1/github/installations/callback`, {
    method: "POST",
    headers: authedHeaders(alice),
    body: JSON.stringify({ installationId: String(alicePersonalInstId), state: intent1.state, setupAction: "install" })
  });
  assert.equal(alicePersonalCb.status, 201);
  const alicePersonalConn = await alicePersonalCb.json() as { installationRecordId: string; status: string };
  assert.equal(alicePersonalConn.status, "connected");

  // 5. Organization installation without OAuth code fails closed; with valid code it connects cleanly
  const startIntent2 = await fetch(`${apiBase}/api/v1/organizations/${alice.orgId}/github/installations/start`, {
    method: "POST", headers: authedHeaders(alice), body: "{}"
  });
  const intent2 = await startIntent2.json() as { state: string };
  const orgNoCode = await fetch(`${apiBase}/api/v1/github/installations/callback`, {
    method: "POST",
    headers: authedHeaders(alice),
    body: JSON.stringify({ installationId: String(aliceOrgInstId), state: intent2.state, setupAction: "install" })
  });
  assert.equal(orgNoCode.status, 422);

  const orgWithCode = await fetch(`${apiBase}/api/v1/github/installations/callback`, {
    method: "POST",
    headers: authedHeaders(alice),
    body: JSON.stringify({ installationId: String(aliceOrgInstId), state: intent2.state, setupAction: "install", code: "app-code-alice-org" })
  });
  assert.equal(orgWithCode.status, 201);

  // 6. Discovery lists repositories + live branches on Alice's personal installation
  const reposRes = await fetch(
    `${apiBase}/api/v1/organizations/${alice.orgId}/github/installations/${alicePersonalConn.installationRecordId}/repositories?q=checkout`,
    { headers: { Cookie: cookieHeader(alice.jar) } }
  );
  assert.equal(reposRes.status, 200);
  const reposData = await reposRes.json() as { repositories: Array<{ id: string; fullName: string; defaultBranch: string }> };
  assert.equal(reposData.repositories.length, 1);
  assert.equal(reposData.repositories[0]?.id, String(privateRepoId));

  const branchesRes = await fetch(
    `${apiBase}/api/v1/organizations/${alice.orgId}/github/installations/${alicePersonalConn.installationRecordId}/repositories/${privateRepoId}/branches`,
    { headers: { Cookie: cookieHeader(alice.jar) } }
  );
  assert.equal(branchesRes.status, 200);
  const branchData = await branchesRes.json() as { defaultBranch: string; branches: Array<{ name: string; isDefault: boolean }> };
  assert.equal(branchData.defaultBranch, "main");
  assert.deepEqual(branchData.branches.map((b) => b.name), ["main", "feature/observability"]);

  // 7. Alice atomically imports the private repository selecting branch feature/observability
  const importRes = await fetch(`${apiBase}/api/v1/organizations/${alice.orgId}/github/imports`, {
    method: "POST",
    headers: authedHeaders(alice),
    body: JSON.stringify({
      installationRecordId: alicePersonalConn.installationRecordId,
      repositoryId: String(privateRepoId),
      branch: "feature/observability",
      name: `Checkout Service ${suffix}`
    })
  });
  assert.equal(importRes.status, 201);
  const imported = await importRes.json() as {
    project: { id: string; expectedModel: unknown; targetConfig: unknown };
    binding: { id: string; selectedBranch: string; defaultBranch: string };
  };
  assert.equal(imported.project.expectedModel, null);
  assert.equal(imported.project.targetConfig, null);
  assert.equal(imported.binding.selectedBranch, "feature/observability");
  assert.equal(imported.binding.defaultBranch, "main");

  // Unconfigured imported project cannot start scans before observability setup
  const unconfiguredScanRes = await fetch(`${apiBase}/api/v1/projects/${imported.project.id}/scans`, {
    method: "POST", headers: authedHeaders(alice), body: "{}"
  });
  assert.equal(unconfiguredScanRes.status, 400);

  // Duplicate import returns 409 referencing the existing project
  const dupImportRes = await fetch(`${apiBase}/api/v1/organizations/${alice.orgId}/github/imports`, {
    method: "POST",
    headers: authedHeaders(alice),
    body: JSON.stringify({
      installationRecordId: alicePersonalConn.installationRecordId,
      repositoryId: String(privateRepoId),
      branch: "feature/observability",
      name: `Checkout Service Copy ${suffix}`
    })
  });
  assert.equal(dupImportRes.status, 409);
  const dupBody = await dupImportRes.json() as { existingProjectId?: string; code?: string };
  assert.equal(dupBody.code, "repository_already_imported");
  assert.equal(dupBody.existingProjectId, imported.project.id);

  // Bob is isolated from Alice's project and installation
  const bobReadAliceProj = await fetch(`${apiBase}/api/v1/projects/${imported.project.id}`, {
    headers: { Cookie: cookieHeader(bob.jar) }
  });
  assert.equal(bobReadAliceProj.status, 404);

  // 8. Onboarding discovery reads selectedBranch (feature/observability), NOT silent main fallback
  const discoverRes = await fetch(`${apiBase}/api/v1/projects/${imported.project.id}/github-onboarding/discover`, {
    method: "POST", headers: authedHeaders(alice), body: "{}"
  });
  assert.equal(discoverRes.status, 200);
  const discoverBody = await discoverRes.json() as { repository: { branch: string; defaultBranch: string } };
  assert.equal(discoverBody.repository.branch, "feature/observability");
  assert.ok(discoveredBranchCommitCalls.some((p) => p.endsWith("/commits/feature%2Fobservability")));

  // If selected branch disappears upstream on GitHub, discovery fails explicitly with 409 (no silent main fallback)
  featureBranchSuspendedOnGitHub = true;
  const deletedBranchDiscover = await fetch(`${apiBase}/api/v1/projects/${imported.project.id}/github-onboarding/discover`, {
    method: "POST", headers: authedHeaders(alice), body: "{}"
  });
  assert.equal(deletedBranchDiscover.status, 409);
  featureBranchSuspendedOnGitHub = false;

  // 9. Remediation proposal on non-default branch binding is explicitly rejected (409)
  const scanSeedId = randomUUID();
  const findingSeedId = randomUUID();
  await prisma.scan.create({
    data: { id: scanSeedId, tenantId: alice.tenantId, organizationId: alice.orgId, projectId: imported.project.id, status: "completed", recordOrigin: "execution" }
  });
  await prisma.finding.create({
    data: {
      id: findingSeedId, tenantId: alice.tenantId, organizationId: alice.orgId, projectId: imported.project.id, scanId: scanSeedId,
      requirementId: "req-1", ruleId: "rule-1", ruleVersion: "1", signal: "metric", outcome: "gap",
      expected: "1", observed: "0", reason: "gap", evidenceJson: {}
    }
  });
  const nonDefaultRemediation = await fetch(`${apiBase}/api/v1/projects/${imported.project.id}/remediation-proposals`, {
    method: "POST",
    headers: authedHeaders(alice),
    body: JSON.stringify({ findingId: findingSeedId })
  });
  assert.equal(nonDefaultRemediation.status, 409);

  // 9b. Live branch switching on active binding without disconnecting (preserves IDs, scans, findings & rejects unauthorized/invalid/missing branches)
  const switchToMain = await fetch(`${apiBase}/api/v1/organizations/${alice.orgId}/projects/${imported.project.id}/github-repository`, {
    method: "PATCH",
    headers: authedHeaders(alice),
    body: JSON.stringify({ branch: "main" })
  });
  assert.equal(switchToMain.status, 200);
  const switchedMain = await switchToMain.json() as {
    changed: boolean;
    binding: { id: string; repositoryId: string; installationRecordId: string; selectedBranch: string; defaultBranch: string };
  };
  assert.equal(switchedMain.changed, true);
  assert.equal(switchedMain.binding.id, imported.binding.id);
  assert.equal(switchedMain.binding.repositoryId, String(privateRepoId));
  assert.equal(switchedMain.binding.installationRecordId, alicePersonalConn.installationRecordId);
  assert.equal(switchedMain.binding.selectedBranch, "main");

  // Unchanged branch PATCH succeeds cleanly with changed=false
  const unchangedSwitch = await fetch(`${apiBase}/api/v1/organizations/${alice.orgId}/projects/${imported.project.id}/github-repository`, {
    method: "PATCH",
    headers: authedHeaders(alice),
    body: JSON.stringify({ branch: "main" })
  });
  assert.equal(unchangedSwitch.status, 200);
  assert.equal((await unchangedSwitch.json() as { changed: boolean }).changed, false);

  // Invalid branch format -> 400; missing branch on GitHub -> 409; cross-workspace Bob -> 404
  const invalidBranchSwitch = await fetch(`${apiBase}/api/v1/organizations/${alice.orgId}/projects/${imported.project.id}/github-repository`, {
    method: "PATCH",
    headers: authedHeaders(alice),
    body: JSON.stringify({ branch: "bad..branch" })
  });
  assert.equal(invalidBranchSwitch.status, 400);

  const missingBranchSwitch = await fetch(`${apiBase}/api/v1/organizations/${alice.orgId}/projects/${imported.project.id}/github-repository`, {
    method: "PATCH",
    headers: authedHeaders(alice),
    body: JSON.stringify({ branch: "nonexistent-branch" })
  });
  assert.equal(missingBranchSwitch.status, 409);

  const bobSwitch = await fetch(`${apiBase}/api/v1/organizations/${alice.orgId}/projects/${imported.project.id}/github-repository`, {
    method: "PATCH",
    headers: authedHeaders(bob),
    body: JSON.stringify({ branch: "main" })
  });
  assert.equal(bobSwitch.status, 404);

  // Switch back to non-default feature/observability; scans/findings remain preserved and branch audit event is recorded
  const switchBack = await fetch(`${apiBase}/api/v1/organizations/${alice.orgId}/projects/${imported.project.id}/github-repository`, {
    method: "PATCH",
    headers: authedHeaders(alice),
    body: JSON.stringify({ branch: "feature/observability" })
  });
  assert.equal(switchBack.status, 200);
  assert.equal((await switchBack.json() as { changed: boolean; binding: { selectedBranch: string } }).binding.selectedBranch, "feature/observability");
  assert.equal(await prisma.scan.count({ where: { projectId: imported.project.id } }), 1);
  assert.equal(await prisma.finding.count({ where: { projectId: imported.project.id } }), 1);
  const branchAuditCount = await prisma.organizationAuditEvent.count({
    where: { organizationId: alice.orgId, projectId: imported.project.id, action: "GITHUB_REPOSITORY_BRANCH_UPDATED" }
  });
  assert.equal(branchAuditCount, 2);

  // 10. Signed GitHub webhooks: suspend, duplicate delivery, unsuspend, repository removal, installation deletion
  async function postWebhook(deliveryId: string, event: string, payload: unknown) {
    const body = JSON.stringify(payload);
    const sig = "sha256=" + createHmac("sha256", webhookSecret).update(Buffer.from(body, "utf8")).digest("hex");
    return fetch(`${apiBase}/api/v1/github/webhooks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-GitHub-Event": event,
        "X-GitHub-Delivery": deliveryId,
        "X-Hub-Signature-256": sig
      },
      body
    });
  }

  // Bad signature rejected before mutation
  const badSig = await fetch(`${apiBase}/api/v1/github/webhooks`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-GitHub-Event": "installation", "X-GitHub-Delivery": "bad-sig", "X-Hub-Signature-256": "sha256=" + "0".repeat(64) },
    body: JSON.stringify({ action: "deleted", installation: { id: alicePersonalInstId } })
  });
  assert.equal(badSig.status, 401);

  const suspendRes = await postWebhook(`deliv-suspend-${suffix}`, "installation", {
    action: "suspend",
    installation: { id: alicePersonalInstId }
  });
  assert.equal(suspendRes.status, 200);
  const reposWhileSuspended = await fetch(
    `${apiBase}/api/v1/organizations/${alice.orgId}/github/installations/${alicePersonalConn.installationRecordId}/repositories`,
    { headers: { Cookie: cookieHeader(alice.jar) } }
  );
  assert.equal(reposWhileSuspended.status, 409);

  // Duplicate delivery ID replays safely
  const suspendDup = await postWebhook(`deliv-suspend-${suffix}`, "installation", {
    action: "suspend",
    installation: { id: alicePersonalInstId }
  });
  assert.equal(suspendDup.status, 200);
  assert.equal((await suspendDup.json() as { duplicate: boolean }).duplicate, true);

  // Unsuspend restores active status
  const unsuspendRes = await postWebhook(`deliv-unsuspend-${suffix}`, "installation", {
    action: "unsuspend",
    installation: { id: alicePersonalInstId }
  });
  assert.equal(unsuspendRes.status, 200);
  const discoverRestored = await fetch(`${apiBase}/api/v1/projects/${imported.project.id}/github-onboarding/discover`, {
    method: "POST", headers: authedHeaders(alice), body: "{}"
  });
  assert.equal(discoverRestored.status, 200);

  // Removing repository revokes binding immediately -> onboarding discovery fails with 409
  const removeRepoRes = await postWebhook(`deliv-remove-${suffix}`, "installation_repositories", {
    action: "removed",
    installation: { id: alicePersonalInstId },
    repositories_removed: [{ id: privateRepoId, full_name: `alice-${suffix}/checkout-${suffix}` }]
  });
  assert.equal(removeRepoRes.status, 200);
  const discoverAfterRemove = await fetch(`${apiBase}/api/v1/projects/${imported.project.id}/github-onboarding/discover`, {
    method: "POST", headers: authedHeaders(alice), body: "{}"
  });
  assert.equal(discoverAfterRemove.status, 409);

  // Deleting org installation revokes installation cleanly
  const deleteOrgRes = await postWebhook(`deliv-delete-${suffix}`, "installation", {
    action: "deleted",
    installation: { id: aliceOrgInstId }
  });
  assert.equal(deleteOrgRes.status, 200);

  // Microsoft Entra bearer identity still works alongside GitHub sessions
  const msNow = Math.floor(Date.now() / 1000);
  await prisma.tenant.create({ data: { id: entraTenantGuid, name: `MS Coexist ${suffix}` } });
  const msUser = await prisma.identityUser.create({ data: { displayName: "MS Admin", status: "active" } });
  createdUserIds.push(msUser.id);
  await prisma.externalIdentity.create({ data: { userId: msUser.id, issuer: entraIssuer, subject: `ms-${suffix}` } });
  await organizationService.create({ creatorUserId: msUser.id, displayName: `MS Workspace ${suffix}`, idempotencyKey: `ms-${suffix}` }, 5);
  const h = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify({
    ver: "2.0", idtyp: "user", iss: entraIssuer, aud: entraAudience, tid: entraTenantGuid,
    azp: entraClientId, sub: `ms-${suffix}`, roles: ["admin"], iat: msNow - 10, nbf: msNow - 10, exp: msNow + 600
  })).toString("base64url");
  const sig = createSign("RSA-SHA256").update(`${h}.${p}`).sign(entraPrivateKey, "base64url");
  const msMe = await fetch(`${apiBase}/api/v1/me`, { headers: { Authorization: `Bearer ${h}.${p}.${sig}` } });
  assert.equal(msMe.status, 200);
});
