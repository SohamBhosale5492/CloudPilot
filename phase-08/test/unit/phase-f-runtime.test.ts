import assert from "node:assert/strict";
import test from "node:test";
import { testDirectTelemetryConnections } from "../../src/runtime/connection-tester.js";
import { executeConnectorOperation, isOriginAllowlisted } from "../../src/runtime/connector-agent.js";
import { generateMonitoringArtifacts } from "../../src/runtime/monitoring-artifacts.js";

test("testDirectTelemetryConnections classifies configured, auth-required, empty-telemetry, and policy-blocked targets", async () => {
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes(":4000/health")) return new Response("ok", { status: 200 });
    if (url.includes(":9090/api/v1/query")) return new Response(JSON.stringify({ status: "success", data: { result: [] } }), { status: 200 });
    if (url.includes(":3100/loki/api/v1/labels")) return new Response("unauthorized", { status: 401 });
    if (url.includes(":16686/api/services")) return new Response("bad gateway", { status: 502 });
    return new Response(JSON.stringify({ status: "success", data: { groups: [{ name: "g1" }] } }), { status: 200 });
  };

  const results = await testDirectTelemetryConnections(
    {
      healthBaseUrl: "http://127.0.0.1:4000",
      prometheusBaseUrl: "http://127.0.0.1:9090",
      logBackendUrl: "http://127.0.0.1:3100",
      traceBackendUrl: "http://127.0.0.1:16686",
      alertBackendUrl: "http://169.254.169.254"
    },
    {
      policy: {
        mode: "trusted_local_development",
        allowedLocalOrigins: new Set([
          "http://127.0.0.1:4000",
          "http://127.0.0.1:9090",
          "http://127.0.0.1:3100",
          "http://127.0.0.1:16686"
        ]),
        allowedPrivateOrigins: new Set(),
        allowedPrivateCidrs: [],
        allowedPublicPorts: new Set([443])
      },
      fetchImpl: mockFetch
    }
  );

  assert.equal(results.health?.status, "connection_successful");
  assert.equal(results.prometheus?.status, "connected_no_recent_telemetry");
  assert.equal(results.loki?.status, "authentication_required");
  assert.equal(results.jaeger?.status, "unexpected_response");
  assert.equal(results.alert?.status, "network_policy_blocked");
});

test("generateMonitoringArtifacts produces valid YAML customized to discovered services and detects port conflicts", () => {
  const bundle = generateMonitoringArtifacts({
    projectName: "customer-billing",
    services: [
      {
        id: "compose:compose.yaml:billing-api",
        name: "billing-api",
        role: "application",
        workloadType: "compose-service",
        deploymentType: "Docker Compose",
        languages: ["JavaScript"],
        runtimes: ["Node.js"],
        frameworks: ["Express"],
        ports: ["9090:9090"],
        portBindings: [{ raw: "9090:9090", publishedPort: 9090, targetPort: 9090, protocol: "tcp" }],
        dependencies: [],
        endpoints: [
          { method: "GET", path: "/ready", kind: "readiness", evidence: { path: "server.js", line: 5, claim: "ready" } }
        ],
        observabilityAssessment: {} as never,
        source: { file: "compose.yaml", format: "docker-compose" }
      }
    ]
  });

  assert.equal(bundle.validatedYamlCount, 5);
  assert.ok(bundle.portConflicts.some((c) => c.includes("9090")));
  const promFile = bundle.files.find((f) => f.path === "prometheus.yml");
  assert.ok(promFile);
  assert.match(promFile.content, /billing-api/);
  assert.doesNotMatch(promFile.content, /demo-store|api-gateway/i);
});

test("connector-agent rejects non-allowlisted destinations and metadata endpoints", async () => {
  assert.equal(isOriginAllowlisted("http://169.254.169.254/latest/meta-data", ["http://169.254.169.254"]), false);
  assert.equal(isOriginAllowlisted("http://127.0.0.1:8080/health", ["http://127.0.0.1:8080"]), true);
  assert.equal(isOriginAllowlisted("http://127.0.0.1:9999/health", ["http://127.0.0.1:8080"]), false);

  const blocked = await executeConnectorOperation({
    operationType: "health_check",
    requestPayload: {
      requirement: { id: "h1", signal: "health", kind: "http", endpoint: "/health", serviceName: "product-service" },
      config: { healthBaseUrl: "http://127.0.0.1:9999" }
    },
    approvedOrigins: ["http://127.0.0.1:8080"],
    allowLocalPrivateTargets: true
  });
  assert.equal(blocked.resultStatus, "policy_blocked");
  const sensitive = await executeConnectorOperation({
    operationType: "health_check",
    requestPayload: {
      requirement: { id: "h1", signal: "health", kind: "http", endpoint: "/health" },
      config: { healthBaseUrl: "http://user:synthetic-secret@127.0.0.1:8080/?token=synthetic-secret" }
    },
    approvedOrigins: ["http://127.0.0.1:8080"],
    allowLocalPrivateTargets: true
  });
  assert.equal(sensitive.resultStatus, "policy_blocked");
  assert.equal(JSON.stringify(sensitive).includes("synthetic-secret"), false);
});
