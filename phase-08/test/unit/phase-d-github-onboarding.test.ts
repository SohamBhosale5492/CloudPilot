import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import test from "node:test";
import type { PublicRouteContext } from "../../../phase-06/src/api/server.js";
import { GitHubWebhookApiRoutes } from "../../src/api/github-webhook-api.js";
import { GitHubInstallationCallbackApiRoutes } from "../../src/api/github-installation-callback-api.js";
import { ProjectGitHubBindingApi } from "../../src/api/project-github-binding-api.js";
import { GitHubAppUserOAuthClient } from "../../src/github/app-user-oauth.js";
import { isValidGitBranchName, normalizeGitBranchName } from "../../src/github/branch-validation.js";
import {
  GitHubInstallationCallbackError,
  GitHubInstallationCallbackService
} from "../../src/github/installation-callback.js";
import {
  GitHubInstallationRepositoryClient,
  MetadataInstallationTokenService,
  RepositoryDiscoveryError
} from "../../src/github/repository-discovery.js";
import { ContentsReadInstallationTokenService } from "../../src/github/contents-read-token-service.js";
import { WorkspaceGitHubImportError, WorkspaceGitHubImportService } from "../../src/organizations/workspace-github-import-service.js";

function signedHeaders(secret: string, body: string, deliveryId = "deliv-1", event = "installation") {
  const sig = "sha256=" + createHmac("sha256", secret).update(Buffer.from(body, "utf8")).digest("hex");
  return {
    "content-type": "application/json",
    "x-github-event": event,
    "x-github-delivery": deliveryId,
    "x-hub-signature-256": sig
  };
}

function makeWebhookContext(method: string, headers: Record<string, string>, rawBody: string): {
  ctx: PublicRouteContext;
  response: { status: number; body: unknown };
} {
  const req = Readable.from([Buffer.from(rawBody, "utf8")]) as unknown as IncomingMessage;
  req.headers = headers;
  (req as { socket?: { remoteAddress?: string } }).socket = { remoteAddress: "127.0.0.1" };
  const response = { status: 0, body: null as unknown };
  const ctx: PublicRouteContext = {
    req,
    res: { setHeader() {} } as unknown as ServerResponse,
    method,
    pathname: "/api/v1/github/webhooks",
    url: new URL("http://127.0.0.1/api/v1/github/webhooks"),
    async parseJsonBody() { return JSON.parse(rawBody); },
    sendJson(statusCode, data) { response.status = statusCode; response.body = data; },
    async authenticateBearer() { return null; }
  };
  return { ctx, response };
}

test("Git branch validation accepts standard branch names and rejects unsafe Git refs", () => {
  for (const ok of ["main", "master", "develop", "release/v1.2.3", "feature/obs_setup-1"]) {
    assert.equal(isValidGitBranchName(ok), true);
    assert.equal(normalizeGitBranchName(`  ${ok} `), ok);
  }
  for (const bad of ["", "  ", "../evil", "a..b", "a b", "feat~1", "feat^2", "feat:bar", "feat?q", "feat*x", "feat[0]", "feat\\x", "/lead", "trail/", "double//slash", ".hidden", "dir/.dot", "name.lock", "@", "ref@{1}", "line\nbreak"]) {
    assert.equal(isValidGitBranchName(bad), false, `expected invalid branch: ${bad}`);
  }
});

test("GitHubWebhookApiRoutes rejects missing secret (503) and invalid HMAC signatures (401)", async () => {
  let touched = false;
  const unconfigured = new GitHubWebhookApiRoutes(
    { async getWebhookVerificationSecret() { throw new Error("missing"); } } as never,
    {
      async recordWebhookDelivery() { touched = true; return "inserted"; },
      async finalizeWebhookDelivery() {},
      async syncInstallationStatus() { return 0; },
      async revokeInstallationRepositories() { return 0; }
    }
  );
  const res1 = makeWebhookContext("POST", signedHeaders("sec", '{"action":"deleted"}'), '{"action":"deleted"}');
  await unconfigured.handle(res1.ctx);
  assert.equal(res1.response.status, 503);
  assert.equal(touched, false);

  const configured = new GitHubWebhookApiRoutes(
    { async getWebhookVerificationSecret() { return "super-secret-webhook-key-12345"; } } as never,
    {
      async recordWebhookDelivery() { touched = true; return "inserted"; },
      async finalizeWebhookDelivery() {},
      async syncInstallationStatus() { return 0; },
      async revokeInstallationRepositories() { return 0; }
    }
  );
  const badSig = makeWebhookContext("POST", {
    "content-type": "application/json",
    "x-github-event": "installation",
    "x-github-delivery": "d-bad",
    "x-hub-signature-256": "sha256=" + "0".repeat(64)
  }, '{"action":"deleted"}');
  await configured.handle(badSig.ctx);
  assert.equal(badSig.response.status, 401);
  assert.equal(touched, false);
});

test("GitHubWebhookApiRoutes processes signed installation/repo events and deduplicates X-GitHub-Delivery", async () => {
  const secret = "webhook-hmac-test-secret-0123456789";
  const seenDeliveries = new Map<string, string>();
  const syncCalls: Array<Record<string, unknown>> = [];
  const repoRevokeCalls: Array<Record<string, unknown>> = [];
  const finalized: Array<{ deliveryId: string; status: string }> = [];

  const routes = new GitHubWebhookApiRoutes(
    { async getWebhookVerificationSecret() { return secret; } } as never,
    {
      async recordWebhookDelivery(input) {
        const existing = seenDeliveries.get(input.deliveryId);
        if (existing) return existing === input.payloadHash ? "duplicate" : "conflict";
        seenDeliveries.set(input.deliveryId, input.payloadHash);
        return "inserted";
      },
      async finalizeWebhookDelivery(deliveryId, status) {
        finalized.push({ deliveryId, status });
      },
      async syncInstallationStatus(input) {
        syncCalls.push(input as unknown as Record<string, unknown>);
        return 1;
      },
      async revokeInstallationRepositories(input) {
        repoRevokeCalls.push(input as unknown as Record<string, unknown>);
        return input.repositoryIds.length;
      }
    }
  );

  // Use a > 2^53 installation ID and repo ID to prove lossless BigInt JSON extraction
  const suspendPayload = '{"action":"suspend","installation":{"id":9007199254740999}}';
  const r1 = makeWebhookContext("POST", signedHeaders(secret, suspendPayload, "deliv-suspend", "installation"), suspendPayload);
  await routes.handle(r1.ctx);
  assert.equal(r1.response.status, 200);
  assert.equal(syncCalls.length, 1);
  assert.equal(syncCalls[0]!.githubInstallationId, "9007199254740999");
  assert.equal(syncCalls[0]!.status, "suspended");

  // Exact delivery replay must return 200 idempotently without re-syncing
  const r1Replay = makeWebhookContext("POST", signedHeaders(secret, suspendPayload, "deliv-suspend", "installation"), suspendPayload);
  await routes.handle(r1Replay.ctx);
  assert.equal(r1Replay.response.status, 200);
  assert.deepEqual((r1Replay.response.body as { duplicate: boolean }).duplicate, true);
  assert.equal(syncCalls.length, 1);

  // Conflicting payload under same delivery ID must fail with 409
  const tamperedPayload = '{"action":"unsuspend","installation":{"id":9007199254740999}}';
  const r1Conflict = makeWebhookContext("POST", signedHeaders(secret, tamperedPayload, "deliv-suspend", "installation"), tamperedPayload);
  await routes.handle(r1Conflict.ctx);
  assert.equal(r1Conflict.response.status, 409);

  // Removed repositories revoke active bindings cleanly with lossless 64-bit IDs
  const removedPayload = '{"action":"removed","installation":{"id":4242},"repositories_removed":[{"id":9007199254740997,"full_name":"acme/private-api"}]}';
  const r2 = makeWebhookContext("POST", signedHeaders(secret, removedPayload, "deliv-remove", "installation_repositories"), removedPayload);
  await routes.handle(r2.ctx);
  assert.equal(r2.response.status, 200);
  assert.equal(repoRevokeCalls.length, 1);
  assert.deepEqual(repoRevokeCalls[0]!.repositoryIds, ["9007199254740997"]);
});

test("Installation callback verifies GitHub user entitlement and handles org admin approval request", async () => {
  const validState = "s".repeat(43);
  const stateHash = "hash";
  void stateHash;
  let approvalRecorded = false;
  let consumed = false;

  const store = {
    async findIntent() {
      return {
        id: "intent-1",
        organizationId: "11111111-1111-4111-8111-111111111111",
        initiatedByIdentityUserId: "user-1",
        stateHash: "abc",
        expiresAt: new Date("2030-01-01T00:00:00Z"),
        consumedAt: consumed ? new Date() : null
      };
    },
    async persistVerifiedInstallation() {
      consumed = true;
      return { installationRecordId: "inst-rec-1", alreadyConnected: false };
    },
    async recordApprovalRequest() {
      approvalRecorded = true;
      return { organizationId: "11111111-1111-4111-8111-111111111111", requestedAt: new Date("2026-12-01T12:00:00Z") };
    }
  };
  const auth = { async authorize() { return { role: "owner", permission: "organization:integrations:manage" }; } } as never;

  // User OAuth verifier stub against GitHub endpoints
  const appOAuthClient = new GitHubAppUserOAuthClient(
    { clientId: "app-client-id", clientSecret: "app-client-secret" },
    {
      oauthBaseUrl: "https://github.com",
      apiBaseUrl: "https://api.github.com",
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/login/oauth/access_token")) {
          return new Response(JSON.stringify({ access_token: "ghu_valid_short_lived_token" }), { status: 200 });
        }
        if (url.endsWith("/user")) {
          return new Response(JSON.stringify({ id: 555001, login: "alice" }), { status: 200 });
        }
        if (url.includes("/user/installations")) {
          return new Response(JSON.stringify({ installations: [{ id: 888999 }] }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }
    }
  );

  // 1. Personal User account mismatch must fail closed without consuming intent
  const userInstallVerifier = {
    async verify(id: string) {
      return {
        installationId: BigInt(id),
        accountId: 999999n, // Bob's GitHub ID, NOT Alice's (555001)
        accountLogin: "bob",
        accountType: "User" as const,
        permissions: { contents: "write", metadata: "read" }
      };
    }
  };
  const svcUserMismatch = new GitHubInstallationCallbackService(store, auth, userInstallVerifier, () => new Date("2026-12-01T12:00:00Z"), appOAuthClient);
  await assert.rejects(
    svcUserMismatch.complete({
      identityUserId: "user-1",
      installationId: "777001",
      state: validState,
      actorProvider: "github",
      actorSubject: "555001"
    }),
    (err: unknown) => err instanceof GitHubInstallationCallbackError && err.code === "installation_entitlement_denied"
  );
  assert.equal(consumed, false);

  // 2. Organization account without OAuth code must fail closed unverified
  const orgInstallVerifier = {
    async verify(id: string) {
      return {
        installationId: BigInt(id),
        accountId: 777777n,
        accountLogin: "acme-org",
        accountType: "Organization" as const,
        permissions: { contents: "write", metadata: "read" }
      };
    }
  };
  const svcOrg = new GitHubInstallationCallbackService(store, auth, orgInstallVerifier, () => new Date("2026-12-01T12:00:00Z"), appOAuthClient);
  await assert.rejects(
    svcOrg.complete({
      identityUserId: "user-1",
      installationId: "888999",
      state: validState,
      actorProvider: "github",
      actorSubject: "555001"
    }),
    (err: unknown) => err instanceof GitHubInstallationCallbackError && err.code === "installation_entitlement_unverified"
  );

  // 3. Organization installation WITH matching OAuth code and /user/installations entry succeeds
  const connected = await svcOrg.complete({
    identityUserId: "user-1",
    installationId: "888999",
    state: validState,
    actorProvider: "github",
    actorSubject: "555001",
    oauthCode: "oauth-code-123"
  });
  assert.equal(connected.status, "connected");
  assert.equal(connected.accountLogin, "acme-org");

  // 4. Approval request (setupAction=request) succeeds without installationId and rejects with installationId in HTTP API
  consumed = false;
  const reqResult = await svcOrg.completeApprovalRequest({ identityUserId: "user-1", state: validState, setupAction: "request" });
  assert.equal(reqResult.status, "awaiting_github_approval");
  assert.equal(approvalRecorded, true);

  const api = new GitHubInstallationCallbackApiRoutes(
    { async resolve() { return { id: "user-1" }; } } as never,
    svcOrg,
    { expectedIssuer: "https://github.com", allowFirstUseProvisioning: false }
  );
  const badBody = JSON.stringify({ installationId: "888999", state: validState, setupAction: "request" });
  const badReq = Readable.from([Buffer.from(badBody, "utf8")]) as unknown as IncomingMessage;
  badReq.headers = { "content-type": "application/json" };
  let badStatus = 0;
  await api.handle({
    req: badReq,
    res: {} as ServerResponse,
    method: "POST",
    pathname: "/api/v1/github/installations/callback",
    url: new URL("http://127.0.0.1/api/v1/github/installations/callback"),
    identity: { userId: "555001", tenantId: "gh:t", roles: ["admin"] },
    async parseJsonBody() { return JSON.parse(badBody); },
    sendJson(code) { badStatus = code; }
  });
  assert.equal(badStatus, 400);
});

test("GitHubInstallationRepositoryClient discovers branches with ContentsRead token and handles empty repositories", async () => {
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/access_tokens")) {
      return new Response(JSON.stringify({
        token: "ghs_test_token",
        expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
        permissions: url.includes("empty") || url.includes("contents") ? { contents: "read", metadata: "read" } : { contents: "read", metadata: "read" },
        repositories: [{ id: 101 }]
      }), { status: 201 });
    }
    if (url.includes("/repos/acme/empty/branches")) {
      return new Response(JSON.stringify({ message: "Git Repository is empty." }), { status: 409 });
    }
    if (url.endsWith("/repos/acme/api/branches?per_page=100&page=1")) {
      return new Response(JSON.stringify([
        { name: "main", protected: true, commit: { sha: "a".repeat(40) } },
        { name: "feature/telemetry", protected: false, commit: { sha: "b".repeat(40) } }
      ]), { status: 200 });
    }
    if (url.endsWith("/repos/acme/api/branches/feature%2Ftelemetry")) {
      return new Response(JSON.stringify({
        name: "feature/telemetry",
        protected: false,
        commit: { sha: "b".repeat(40) }
      }), { status: 200 });
    }
    if (url.includes("/repos/acme/api/branches/missing")) {
      return new Response("not found", { status: 404 });
    }
    if (url.endsWith("/repos/acme/api/branches?per_page=1&page=1")) {
      return new Response(JSON.stringify([{ name: "main", protected: true, commit: { sha: "a".repeat(40) } }]), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  const creds = {
    async getAppAuthenticationCredentials() {
      // Only dummy test object; test overrides token directly via branchTokens.token spy below
      return { appId: 1, privateKeyPem: "unused" };
    }
  };
  const metaTokens = new MetadataInstallationTokenService(creds, fetcher);
  const contentTokens = new ContentsReadInstallationTokenService(creds, fetcher);
  contentTokens.token = async () => "ghs_repo_scoped_read";

  const client = new GitHubInstallationRepositoryClient(metaTokens, fetcher, 10_000, contentTokens);
  const branches = await client.listBranches("99", "101", "acme", "api", 1, 100);
  assert.equal(branches.emptyRepository, false);
  assert.equal(branches.branches.length, 2);
  assert.equal(branches.branches[1]?.name, "feature/telemetry");

  const empty = await client.listBranches("99", "101", "acme", "empty", 1, 100);
  assert.equal(empty.emptyRepository, true);
  assert.deepEqual(empty.branches, []);

  const verified = await client.verifyBranch("99", "101", "acme", "api", "feature/telemetry");
  assert.equal(verified.name, "feature/telemetry");

  await assert.rejects(
    client.verifyBranch("99", "101", "acme", "api", "missing"),
    (err: unknown) => err instanceof RepositoryDiscoveryError && err.code === "branch_not_found"
  );
});

test("WorkspaceGitHubImportService blocks suspended installations and duplicate repository imports", async () => {
  const prismaSuspended = {
    organizationMember: { async findFirst() { return { role: "owner" }; } },
    organizationGitHubInstallation: { async findFirst() { return { id: "22222222-2222-4222-8222-222222222222", githubInstallationId: 55n, status: "suspended", githubAccountLogin: "alice" }; } }
  } as never;
  const svcSuspended = new WorkspaceGitHubImportService(prismaSuspended, {} as never);
  await assert.rejects(
    svcSuspended.importRepositoryProject({
      identityUserId: "u1",
      tenantId: "t1",
      actorSubject: "555",
      organizationId: "11111111-1111-4111-8111-111111111111",
      installationRecordId: "22222222-2222-4222-8222-222222222222",
      repositoryId: "12345",
      name: "demo"
    }),
    (err: unknown) => err instanceof WorkspaceGitHubImportError && err.statusCode === 409 && err.details?.code === "installation_suspended"
  );

  const prismaDup = {
    organizationMember: { async findFirst() { return { role: "owner" }; } },
    organizationGitHubInstallation: { async findFirst() { return { id: "22222222-2222-4222-8222-222222222222", githubInstallationId: 55n, status: "active", githubAccountLogin: "alice" }; } },
    projectGitHubRepository: {
      async findFirst() {
        return { id: "b1", projectId: "proj-existing", ownerLogin: "alice", repositoryName: "payments", project: { id: "proj-existing", name: "Payments API" } };
      }
    }
  } as never;
  const svcDup = new WorkspaceGitHubImportService(prismaDup, {} as never);
  await assert.rejects(
    svcDup.importRepositoryProject({
      identityUserId: "u1",
      tenantId: "t1",
      actorSubject: "555",
      organizationId: "11111111-1111-4111-8111-111111111111",
      installationRecordId: "22222222-2222-4222-8222-222222222222",
      repositoryId: "12345",
      name: "new-name"
    }),
    (err: unknown) => err instanceof WorkspaceGitHubImportError && err.statusCode === 409 && err.details?.existingProjectId === "proj-existing"
  );
});

test("ProjectGitHubBindingApi PATCH validates { branch } strictly and returns updated binding", async () => {
  let receivedBranch: string | null = null;
  const identities = { async resolve() { return { id: "user-1" }; } } as never;
  const service = {
    async updateBranch(input: { branch: string }) {
      receivedBranch = input.branch;
      return {
        binding: {
          id: "binding-1",
          installationRecordId: "inst-1",
          repositoryId: 1479593594n,
          githubRepositoryId: 1479593594n,
          ownerLogin: "Bhosalesoham675",
          repositoryName: "cloudpilot-onboarding-test",
          selectedBranch: input.branch,
          defaultBranch: "main",
          status: "active",
          createdAt: new Date("2026-12-01T00:00:00Z"),
          updatedAt: new Date("2026-12-01T01:00:00Z")
        },
        changed: true
      };
    }
  } as never;
  const api = new ProjectGitHubBindingApi(identities, service, {
    expectedIssuer: "https://github.com/login/oauth",
    allowFirstUseProvisioning: false
  });

  const makeCtx = (body: unknown) => {
    let status = 0;
    let payload: unknown = null;
    return {
      pathname: "/api/v1/organizations/11111111-1111-4111-8111-111111111111/projects/proj-1/github-repository",
      method: "PATCH",
      identity: { issuer: "https://github.com/login/oauth", subject: "123", tenantId: "t1", userId: "u1", roles: ["admin"] },
      async parseJsonBody() { return body; },
      sendJson(s: number, d: unknown) { status = s; payload = d; },
      result: () => ({ status, payload })
    };
  };

  const badExtra = makeCtx({ branch: "test/branch", extra: true });
  await api.handle(badExtra as never);
  assert.equal(badExtra.result().status, 400);

  const badType = makeCtx({ branch: 123 });
  await api.handle(badType as never);
  assert.equal(badType.result().status, 400);

  const valid = makeCtx({ branch: "test/phase-d-branch" });
  await api.handle(valid as never);
  assert.equal(receivedBranch, "test/phase-d-branch");
  assert.equal(valid.result().status, 200);
  const resPayload = valid.result().payload as { changed: boolean; binding: { selectedBranch: string } };
  assert.equal(resPayload.changed, true);
  assert.equal(resPayload.binding.selectedBranch, "test/phase-d-branch");
});
