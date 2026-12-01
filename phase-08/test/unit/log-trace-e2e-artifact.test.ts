import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import YAML from "yaml";
import { inspectExpectedObservabilityRequirement } from "../../../phase-01/demo-service/src/inspectors.js";
import { evaluateExpectedObservabilityModel } from "../../../phase-01/demo-service/src/gap-engine.js";
import type { ExpectedObservabilityModel } from "../../../phase-01/demo-service/src/expected-observability.js";
import {
  planRemediation,
  validateLoggingConfigYaml,
  validateTracingConfigYaml,
  type FindingSummary
} from "../../../phase-07/src/remediation/planner.js";
import {
  renderExecutionArtifact,
  verifyExecutionArtifact,
  type ArtifactScope
} from "../../src/remediation/execution-artifact.js";
import { ContentsReadInstallationTokenService } from "../../src/github/contents-read-token-service.js";
import { GitHubTrustedRepositorySnapshotReader } from "../../src/github/trusted-repository-snapshot-reader.js";
import {
  ArtifactOnlyGitHubClient,
  githubMutationRequestFingerprint,
  githubMutationTarget
} from "../../src/github/artifact-only-github-client.js";
import { GITHUB_ARTIFACT_WRITER_PERMISSIONS } from "../../src/github/app-token-service.js";

const ORG_ID = "33333333-3333-4333-8333-333333333333";
const PROJECT_ID = "a62f6a92-bbec-4146-b9ec-79ccfb170765";
const USER_ID = "44444444-4444-4444-8444-444444444444";
const BINDING_ID = "fdac51c6-c6b1-4b2c-ae87-20620aaee63c";
const INSTALLATION_RECORD_ID = "66666666-6666-4666-8666-666666666666";
const REPO_ID = "1458880572";
const INSTALL_ID = "1234567890123";
const COMMIT_SHA = "a".repeat(40);
const ROOT_TREE_SHA = "b".repeat(40);
const CONFIG_TREE_SHA = "c".repeat(40);
const OBS_TREE_SHA = "d".repeat(40);
const NEW_TREE_SHA = "e".repeat(40);

function gitBlobSha(content: string | Uint8Array): string {
  const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  return createHash("sha1").update(`blob ${bytes.byteLength}\0`, "utf8").update(bytes).digest("hex");
}

function makeScope(proposalId: string): ArtifactScope {
  return {
    proposalId,
    tenantId: "tenant-demo",
    organizationId: ORG_ID,
    projectId: PROJECT_ID,
    repositoryBindingId: BINDING_ID,
    githubRepositoryId: REPO_ID,
    installationRecordId: INSTALLATION_RECORD_ID,
    planHash: "b".repeat(64)
  };
}

function createTrustedSnapshotHarness(fileName: "logging.yaml" | "tracing.yaml", fileContent: string) {
  const pair = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" }
  });
  const credentials = {
    async getAppAuthenticationCredentials() {
      return { appId: 22, privateKeyPem: pair.privateKey };
    }
  };
  const blobSha = gitBlobSha(fileContent);
  const encoded = Buffer.from(fileContent, "utf8").toString("base64");

  const tx = {
    organizationMember: { async findFirst() { return { role: "operator" }; } },
    project: { async findFirst() { return { id: PROJECT_ID }; } },
    projectOrganizationAdoption: { async findFirst() { return { id: "adoption-1" }; } },
    projectGitHubRepository: {
      async findFirst() {
        return {
          id: BINDING_ID,
          githubRepositoryId: BigInt(REPO_ID),
          installationRecordId: INSTALLATION_RECORD_ID,
          ownerLogin: "SohamBhosale5492",
          repositoryName: "cloudpilot-demo-store",
          installation: {
            id: INSTALLATION_RECORD_ID,
            githubInstallationId: BigInt(INSTALL_ID),
            organizationId: ORG_ID,
            status: "active"
          }
        };
      }
    }
  };
  const prisma = { ...tx, async $transaction(cb: (txArg: any) => Promise<any>) { return cb(tx); } } as any;

  const fetcher: typeof fetch = (async (input) => {
    const url = String(input);
    if (url.includes("/app/installations/")) {
      return new Response(JSON.stringify({
        token: "short-lived-read-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        permissions: { contents: "read", metadata: "read" },
        repositories: [{ id: Number(REPO_ID) }]
      }), { status: 201 });
    }
    if (url.endsWith(`/repositories/${REPO_ID}`)) {
      return new Response(JSON.stringify({
        id: Number(REPO_ID),
        name: "cloudpilot-demo-store",
        owner: { login: "SohamBhosale5492" },
        default_branch: "main",
        archived: false,
        disabled: false
      }), { status: 200 });
    }
    if (url.includes("/commits/main")) {
      return new Response(JSON.stringify({
        sha: COMMIT_SHA,
        commit: { tree: { sha: ROOT_TREE_SHA } }
      }), { status: 200 });
    }
    if (url.endsWith(`/git/trees/${ROOT_TREE_SHA}`)) {
      return new Response(JSON.stringify({
        tree: [{ path: "config", mode: "040000", type: "tree", sha: CONFIG_TREE_SHA }]
      }), { status: 200 });
    }
    if (url.endsWith(`/git/trees/${CONFIG_TREE_SHA}`)) {
      return new Response(JSON.stringify({
        tree: [{ path: "observability", mode: "040000", type: "tree", sha: OBS_TREE_SHA }]
      }), { status: 200 });
    }
    if (url.endsWith(`/git/trees/${OBS_TREE_SHA}`)) {
      return new Response(JSON.stringify({
        tree: [{ path: fileName, mode: "100644", type: "blob", sha: blobSha }]
      }), { status: 200 });
    }
    if (url.endsWith(`/git/blobs/${blobSha}`)) {
      return new Response(JSON.stringify({
        sha: blobSha,
        encoding: "base64",
        size: Buffer.byteLength(fileContent, "utf8"),
        content: encoded
      }), { status: 200 });
    }
    throw new Error(`Unexpected snapshot fetch URL: ${url}`);
  }) as typeof fetch;

  const tokens = new ContentsReadInstallationTokenService(credentials, fetcher, 2000);
  const reader = new GitHubTrustedRepositorySnapshotReader(prisma, tokens, fetcher, 2000);
  return { reader, blobSha };
}

async function assertArtifactClientSupportsPath(
  fileName: "logging.yaml" | "tracing.yaml",
  filePath: string,
  originalContent: string,
  renderedContent: string
): Promise<void> {
  const originalBlobSha = gitBlobSha(originalContent);
  const renderedBytes = new Uint8Array(Buffer.from(renderedContent, "utf8"));
  const renderedBlobSha = gitBlobSha(renderedBytes);

  const client = new ArtifactOnlyGitHubClient(
    {
      token: "writer-token",
      installationId: INSTALL_ID,
      repositoryId: REPO_ID,
      permissions: GITHUB_ARTIFACT_WRITER_PERMISSIONS,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString()
    },
    {
      fetchImpl: (async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "GET" && url.endsWith(`/repositories/${REPO_ID}`)) {
          return new Response(
            `{"id":${REPO_ID},"name":"cloudpilot-demo-store","owner":{"login":"SohamBhosale5492"},"default_branch":"main","archived":false,"disabled":false}`,
            { status: 200 }
          );
        }
        if (method === "GET" && url.endsWith(`/git/commits/${COMMIT_SHA}`)) {
          return new Response(
            JSON.stringify({ sha: COMMIT_SHA, tree: { sha: ROOT_TREE_SHA }, parents: [] }),
            { status: 200 }
          );
        }
        if (method === "GET" && url.endsWith(`/git/trees/${ROOT_TREE_SHA}`)) {
          return new Response(
            JSON.stringify({ sha: ROOT_TREE_SHA, truncated: false, tree: [{ path: "config", mode: "040000", type: "tree", sha: CONFIG_TREE_SHA }] }),
            { status: 200 }
          );
        }
        if (method === "GET" && url.endsWith(`/git/trees/${CONFIG_TREE_SHA}`)) {
          return new Response(
            JSON.stringify({ sha: CONFIG_TREE_SHA, truncated: false, tree: [{ path: "observability", mode: "040000", type: "tree", sha: OBS_TREE_SHA }] }),
            { status: 200 }
          );
        }
        if (method === "GET" && url.endsWith(`/git/trees/${OBS_TREE_SHA}`)) {
          return new Response(
            JSON.stringify({ sha: OBS_TREE_SHA, truncated: false, tree: [{ path: fileName, mode: "100644", type: "blob", sha: originalBlobSha }] }),
            { status: 200 }
          );
        }
        if (method === "POST" && url.endsWith("/git/blobs")) {
          return new Response(JSON.stringify({ sha: renderedBlobSha }), { status: 201 });
        }
        if (method === "POST" && url.endsWith("/git/trees")) {
          return new Response(JSON.stringify({ sha: NEW_TREE_SHA }), { status: 201 });
        }
        if (method === "GET" && url.endsWith(`/git/trees/${NEW_TREE_SHA}`)) {
          return new Response(
            JSON.stringify({ sha: NEW_TREE_SHA, truncated: false, tree: [{ path: "config", mode: "040000", type: "tree", sha: CONFIG_TREE_SHA }] }),
            { status: 200 }
          );
        }
        throw new Error(`Unexpected ArtifactOnlyGitHubClient call: ${method} ${url}`);
      }) as typeof fetch
    }
  );

  const repo = await client.resolveRepository();
  const baseEntry = await client.resolvePathAtCommit(repo, COMMIT_SHA, filePath);
  assert.ok(baseEntry);
  assert.equal(baseEntry.sha, originalBlobSha);

  const baseCommit = await client.readCommit(repo, COMMIT_SHA);
  const blobTarget = githubMutationTarget(repo, "/git/blobs");
  const blobBody = JSON.stringify({ content: Buffer.from(renderedBytes).toString("base64"), encoding: "base64" });
  const blob = await client.createBlob(repo, renderedBytes, {
    executionId: "exec-1",
    attempt: 1,
    operationKey: "op-blob",
    stage: "blob",
    requestHash: "1".repeat(64),
    requestFingerprint: githubMutationRequestFingerprint("POST", blobTarget, blobBody)
  });

  const treeTarget = githubMutationTarget(repo, "/git/trees");
  const treeBody = JSON.stringify({
    base_tree: ROOT_TREE_SHA,
    tree: [{ path: filePath, mode: "100644", type: "blob", sha: renderedBlobSha }]
  });
  const createdTree = await client.createTree(
    repo,
    baseCommit,
    [{ path: filePath, mode: "100644", blob }],
    {
      executionId: "exec-1",
      attempt: 1,
      operationKey: "op-tree",
      stage: "tree",
      requestHash: "2".repeat(64),
      requestFingerprint: githubMutationRequestFingerprint("POST", treeTarget, treeBody)
    }
  );
  assert.equal(createdTree.sha, NEW_TREE_SHA);
}

test("isolated E2E: log gap detection -> trusted snapshot reader -> verified immutable artifact -> execution client -> post-remediation pass", async () => {
  const model: ExpectedObservabilityModel = {
    schemaVersion: "cloudpilot.expected-observability.v1",
    serviceId: "cloudpilot-demo-store",
    requirements: [
      {
        id: "order_service_structured_logs",
        signal: "log",
        serviceName: "order-service",
        fields: ["timestamp", "level", "service", "message", "correlation_id"]
      }
    ]
  };

  let capturedLokiQuery = "";
  const baselineEvidence = await inspectExpectedObservabilityRequirement(model.requirements[0]!, {
    logBackendUrl: "http://127.0.0.1:3100",
    logServiceLabel: "service",
    allowPrivateIps: true,
    fetchImpl: (async (input) => {
      const url = new URL(String(input));
      capturedLokiQuery = url.searchParams.get("query") ?? "";
      return new Response(
        JSON.stringify({
          status: "success",
          data: {
            resultType: "streams",
            result: [{
              stream: { service: "order-service", level: "info" },
              values: [[
                "1795792407012000000",
                JSON.stringify({
                  timestamp: "2026-11-27T15:13:27.011Z",
                  level: "info",
                  service: "order-service",
                  message: "POST /orders 201"
                })
              ]]
            }]
          }
        }),
        { status: 200 }
      );
    }) as typeof fetch
  });

  assert.equal(capturedLokiQuery, '{service="order-service"}');
  const baselineFindings = evaluateExpectedObservabilityModel(model, [baselineEvidence], { evaluatedAt: new Date() });
  assert.equal(baselineFindings.length, 1);
  assert.equal(baselineFindings[0]!.outcome, "gap");
  assert.match(baselineFindings[0]!.observed, /correlation_id/);

  const findingSummary: FindingSummary = {
    requirementId: baselineFindings[0]!.requirementId,
    ruleId: baselineFindings[0]!.rule.id,
    ruleVersion: baselineFindings[0]!.rule.version,
    signal: baselineFindings[0]!.signal,
    outcome: baselineFindings[0]!.outcome,
    expected: baselineFindings[0]!.expected,
    observed: baselineFindings[0]!.observed,
    reason: baselineFindings[0]!.reason,
    evidenceJson: {
      logServiceLabel: "service",
      requirement: {
        id: "order_service_structured_logs",
        signal: "log",
        service: "order-service",
        fields: ["timestamp", "level", "service", "message", "correlation_id"]
      },
      evidence: baselineEvidence
    }
  };

  const patch = planRemediation(findingSummary);
  assert.equal(patch.filePath, "config/observability/logging.yaml");

  const baselineLoggingYaml = [
    "# cloudpilot:logging",
    "logging:",
    "  format: json",
    "  service_label: service",
    "  required_fields:",
    "    - timestamp",
    "    - level",
    "    - service",
    "    - message",
    "",
    "services:",
    "  api-gateway:",
    "    enabled: true",
    "    structured_json: true",
    "    required_fields:",
    "      - timestamp",
    "      - level",
    "      - service",
    "      - message",
    "      - correlation_id",
    "  order-service:",
    "    enabled: true",
    "    structured_json: true",
    "    required_fields:",
    "      - timestamp",
    "      - level",
    "      - service",
    "      - message",
    ""
  ].join("\n");

  const { reader } = createTrustedSnapshotHarness("logging.yaml", baselineLoggingYaml);
  const snapshot = await reader.readSnapshot({
    identityUserId: USER_ID,
    tenantId: "tenant-demo",
    organizationId: ORG_ID,
    projectId: PROJECT_ID,
    repositoryBindingId: BINDING_ID,
    installationRecordId: INSTALLATION_RECORD_ID,
    immutableRepositoryId: REPO_ID,
    filePath: patch.filePath
  });
  assert.equal(snapshot.filePath, "config/observability/logging.yaml");
  assert.equal(snapshot.file.content, baselineLoggingYaml);

  const scope = makeScope("7cabc27d-3f3e-4d1e-9c93-4d9c8115acbe");
  const sealed = renderExecutionArtifact({
    scope,
    finding: findingSummary,
    snapshot,
    createdAt: new Date("2026-11-28T13:30:00.000Z")
  });

  assert.equal(verifyExecutionArtifact(sealed.artifact, sealed.artifactHash, scope), true);
  assert.equal(sealed.artifact.operation, "update");
  assert.equal(sealed.artifact.filePath, "config/observability/logging.yaml");
  validateLoggingConfigYaml(sealed.artifact.renderedContent);

  await assertArtifactClientSupportsPath(
    "logging.yaml",
    "config/observability/logging.yaml",
    baselineLoggingYaml,
    sealed.artifact.renderedContent
  );

  const parsed = YAML.parse(sealed.artifact.renderedContent) as {
    services: Record<string, { required_fields: string[] }>;
  };
  assert.deepEqual(parsed.services["order-service"]!.required_fields, [
    "timestamp", "level", "service", "message", "correlation_id"
  ]);
  assert.deepEqual(parsed.services["api-gateway"]!.required_fields, [
    "timestamp", "level", "service", "message", "correlation_id"
  ]);

  const remediatedEvidence = await inspectExpectedObservabilityRequirement(model.requirements[0]!, {
    logBackendUrl: "http://127.0.0.1:3100",
    logServiceLabel: "service",
    allowPrivateIps: true,
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          status: "success",
          data: {
            resultType: "streams",
            result: [{
              stream: { service: "order-service", level: "info" },
              values: [[
                "1795792409012000000",
                JSON.stringify({
                  timestamp: "2026-11-27T15:13:29.011Z",
                  level: "info",
                  service: "order-service",
                  message: "POST /orders 201",
                  correlation_id: "corr-abc123"
                })
              ]]
            }]
          }
        }),
        { status: 200 }
      )) as typeof fetch
  });
  const remediatedFindings = evaluateExpectedObservabilityModel(model, [remediatedEvidence], { evaluatedAt: new Date() });
  assert.equal(remediatedFindings[0]!.outcome, "pass");
});

test("isolated E2E: trace gap detection -> trusted snapshot reader -> verified immutable artifact -> execution client -> post-remediation pass", async () => {
  const model: ExpectedObservabilityModel = {
    schemaVersion: "cloudpilot.expected-observability.v1",
    serviceId: "cloudpilot-demo-store",
    requirements: [
      {
        id: "order_service_distributed_tracing",
        signal: "trace",
        serviceName: "order-service"
      }
    ]
  };

  const baselineEvidence = await inspectExpectedObservabilityRequirement(model.requirements[0]!, {
    traceBackendUrl: "http://127.0.0.1:16686",
    allowPrivateIps: true,
    fetchImpl: (async () => new Response(JSON.stringify({ data: [] }), { status: 200 })) as typeof fetch
  });

  const baselineFindings = evaluateExpectedObservabilityModel(model, [baselineEvidence], { evaluatedAt: new Date() });
  assert.equal(baselineFindings.length, 1);
  assert.equal(baselineFindings[0]!.outcome, "gap");

  const findingSummary: FindingSummary = {
    requirementId: baselineFindings[0]!.requirementId,
    ruleId: baselineFindings[0]!.rule.id,
    ruleVersion: baselineFindings[0]!.rule.version,
    signal: baselineFindings[0]!.signal,
    outcome: baselineFindings[0]!.outcome,
    expected: baselineFindings[0]!.expected,
    observed: baselineFindings[0]!.observed,
    reason: baselineFindings[0]!.reason,
    evidenceJson: { evidence: baselineEvidence }
  };

  const patch = planRemediation(findingSummary);
  assert.equal(patch.filePath, "config/observability/tracing.yaml");

  const baselineTracingYaml = [
    "# cloudpilot:tracing",
    "tracing:",
    "  enabled: true",
    "  service_name: api-gateway",
    "  propagators:",
    "    - tracecontext",
    "    - baggage",
    "  otlp_endpoint: http://otel-collector:4318/v1/traces",
    "  sample_ratio: 1.0",
    "",
    "services:",
    "  api-gateway:",
    "    enabled: true",
    "  product-service:",
    "    enabled: true",
    "  order-service:",
    "    enabled: false",
    ""
  ].join("\n");

  const { reader } = createTrustedSnapshotHarness("tracing.yaml", baselineTracingYaml);
  const snapshot = await reader.readSnapshot({
    identityUserId: USER_ID,
    tenantId: "tenant-demo",
    organizationId: ORG_ID,
    projectId: PROJECT_ID,
    repositoryBindingId: BINDING_ID,
    installationRecordId: INSTALLATION_RECORD_ID,
    immutableRepositoryId: REPO_ID,
    filePath: patch.filePath
  });
  assert.equal(snapshot.filePath, "config/observability/tracing.yaml");
  assert.equal(snapshot.file.content, baselineTracingYaml);

  const scope = makeScope("proposal-trace-1");
  const sealed = renderExecutionArtifact({
    scope,
    finding: findingSummary,
    snapshot,
    createdAt: new Date("2026-11-28T13:30:00.000Z")
  });

  assert.equal(verifyExecutionArtifact(sealed.artifact, sealed.artifactHash, scope), true);
  assert.equal(sealed.artifact.operation, "update");
  assert.equal(sealed.artifact.filePath, "config/observability/tracing.yaml");
  validateTracingConfigYaml(sealed.artifact.renderedContent);

  await assertArtifactClientSupportsPath(
    "tracing.yaml",
    "config/observability/tracing.yaml",
    baselineTracingYaml,
    sealed.artifact.renderedContent
  );

  const parsed = YAML.parse(sealed.artifact.renderedContent) as {
    tracing: { enabled: boolean; propagators: string[]; otlp_endpoint: string };
    services: Record<string, { enabled: boolean }>;
  };
  assert.equal(parsed.tracing.enabled, true);
  assert.equal(parsed.services["order-service"]!.enabled, true);
  assert.equal(parsed.services["api-gateway"]!.enabled, true);
  assert.equal(parsed.services["product-service"]!.enabled, true);
  assert.deepEqual(parsed.tracing.propagators, ["tracecontext", "baggage"]);
  assert.equal(parsed.tracing.otlp_endpoint, "http://otel-collector:4318/v1/traces");

  const remediatedEvidence = await inspectExpectedObservabilityRequirement(model.requirements[0]!, {
    traceBackendUrl: "http://127.0.0.1:16686",
    allowPrivateIps: true,
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          data: [{
            traceID: "11223344556677889900aabbccddeeff",
            spans: [{ spanID: "1", operationName: "POST /orders", processID: "p1" }],
            processes: { p1: { serviceName: "order-service" } }
          }]
        }),
        { status: 200 }
      )) as typeof fetch
  });
  const remediatedFindings = evaluateExpectedObservabilityModel(model, [remediatedEvidence], { evaluatedAt: new Date() });
  assert.equal(remediatedFindings[0]!.outcome, "pass");
});
