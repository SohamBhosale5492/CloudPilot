import assert from "node:assert/strict";
import test from "node:test";
import type { PrismaClient, Scan } from "@prisma/client";
import { BoundedScanRunner } from "../../src/jobs/scan-runner.js";
import { createTrustedLocalPolicy } from "../../../phase-01/demo-service/src/telemetry-network-policy.js";

const localTestPolicy = createTrustedLocalPolicy([
  "http://127.0.0.1:3000",
  "http://127.0.0.1:4000",
  "http://127.0.0.1:4001",
  "http://127.0.0.1:4002",
  "http://127.0.0.1:9090",
  "http://127.0.0.1:3100",
  "http://127.0.0.1:16686"
]);

function setup(
  expectedModel: unknown,
  targetConfig: Record<string, unknown> = { healthBaseUrl: "http://127.0.0.1:3000" }
) {
  const state: { completed?: unknown[]; failed?: string } = {};
  const runner = new BoundedScanRunner({} as PrismaClient, { autoStart: false, telemetryNetworkPolicy: localTestPolicy });
  Object.assign(runner as unknown as Record<string, unknown>, {
    scanRepo: {
      recordRunningAudit: async () => true,
      renewLease: async () => true,
      completeScanWithFindings: async (_lease: unknown, findings: unknown[]) => { state.completed = findings; },
      failScanWithLease: async (_lease: unknown, error: string) => { state.failed = error; return true; }
    },
    projectRepo: {
      findById: async () => ({
        targetConfig, expectedModel
      })
    }
  });
  const scan = {
    id: "scan-1", tenantId: "tenant-1", projectId: "project-1", status: "running", triggeredById: "user-1",
    workerId: "worker-1", leaseToken: "11111111-1111-4111-8111-111111111111", modelOverride: null
  } as unknown as Scan;
  return { runner, scan, state };
}

const healthModel = {
  schemaVersion: "cloudpilot.expected-observability.v1", serviceId: "demo-service",
  requirements: [{ id: "health", signal: "health", kind: "http", endpoint: "/health" }]
};

test("scan persists the collected health evidence beside its deterministic finding", async () => {
  const { runner, scan, state } = setup(healthModel);
  await runner.executeClaimedScan(scan, async () => new Response("healthy", { status: 200 }));
  assert.equal(state.failed, undefined);
  assert.equal(state.completed?.length, 1);
  const finding = state.completed?.[0] as { outcome: string; evidenceJson: { evidence: { available: boolean; data: { statusCode: number } } } };
  assert.equal(finding.outcome, "pass");
  assert.equal(finding.evidenceJson.evidence.available, true);
  assert.equal(finding.evidenceJson.evidence.data.statusCode, 200);
  await runner.shutdown();
});

test("telemetry connection failure is persisted as unknown evidence, not an empty successful scan", async () => {
  const { runner, scan, state } = setup(healthModel);
  await runner.executeClaimedScan(scan, async () => { throw new Error("ECONNREFUSED"); });
  assert.equal(state.failed, undefined);
  const finding = state.completed?.[0] as { outcome: string; evidenceJson: { evidence: { available: boolean; diagnostics: Array<{ code: string }> } } };
  assert.equal(finding.outcome, "unknown");
  assert.equal(finding.evidenceJson.evidence.available, false);
  assert.equal(finding.evidenceJson.evidence.diagnostics[0]?.code, "PROBE_FAILED");
  await runner.shutdown();
});

test("scan with absent or empty expected requirements fails explicitly instead of completing with zero findings", async () => {
  for (const model of [null, { schemaVersion: "cloudpilot.expected-observability.v1", serviceId: "empty", requirements: [] }]) {
    const { runner, scan, state } = setup(model);
    await runner.executeClaimedScan(scan);
    assert.match(state.failed ?? "", /expected observability model has no requirements/);
    assert.equal(state.completed, undefined);
    await runner.shutdown();
  }
});

const metricModel = {
  schemaVersion: "cloudpilot.expected-observability.v1",
  serviceId: "demo-service",
  requirements: [{
    id: "demo-request-metric",
    signal: "metric",
    metricName: "demo_http_server_requests_total",
    dimensions: ["method", "route", "status_code"]
  }]
};

const metricTargetConfig = {
  prometheusBaseUrl: "http://127.0.0.1:9090",
  metricConfigs: {
    "demo-request-metric": {
      serviceName: "demo-service",
      route: "/api/demo",
      method: "GET",
      minimumCount: 1,
      maxEvidenceAgeMs: 60_000
    }
  }
};

function createPrometheusMockFetch(options: { coverageWindowSeconds?: number; resultValue: string }) {
  const capturedQueries: Array<{ path: string; query: string | null; start?: number; end?: number; step?: string | null }> = [];
  const fetchImpl: typeof fetch = async (request) => {
    const url = new URL(String(request));
    if (url.pathname.endsWith("/query_range")) {
      const start = Number(url.searchParams.get("start"));
      const end = Number(url.searchParams.get("end"));
      const step = url.searchParams.get("step");
      capturedQueries.push({ path: url.pathname, query: url.searchParams.get("query"), start, end, step });
      const coverageStart = options.coverageWindowSeconds === undefined ? start : end - options.coverageWindowSeconds;
      const steps = Math.round((end - coverageStart) / 5);
      const values: Array<[number, string]> = [];
      for (let i = 0; i <= steps; i += 1) {
        const ts = i === steps ? end : coverageStart + i * 5;
        values.push([ts, String(ts)]);
      }
      return new Response(JSON.stringify({
        status: "success",
        data: { resultType: "matrix", result: [{ metric: { job: "otel-collector", instance: "otel-collector:8889" }, values }] }
      }), { status: 200, headers: { "content-type": "application/json" } });
    }

    const promQl = url.searchParams.get("query") ?? "";
    capturedQueries.push({ path: url.pathname, query: promQl });
    const result = promQl.includes("exported_job=")
      ? []
      : [{
          metric: {
            service_name: "demo-service",
            job: "otel-collector",
            instance: "otel-collector:8889",
            route: "/api/demo",
            method: "GET",
            status_code: "200"
          },
          value: [Number(url.searchParams.get("time")), options.resultValue]
        }];
    return new Response(JSON.stringify({
      status: "success",
      data: { resultType: "vector", result }
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetchImpl, capturedQueries };
}

test("scan passes collectionWindowSeconds=300 to Prometheus inspector and preserves increase() pass evaluation", async () => {
  const { runner, scan, state } = setup(metricModel, metricTargetConfig);
  const { fetchImpl, capturedQueries } = createPrometheusMockFetch({ resultValue: "10.17" });

  await runner.executeClaimedScan(scan, fetchImpl);
  assert.equal(state.failed, undefined);
  assert.equal(state.completed?.length, 1);

  const coverageCall = capturedQueries.find((entry) => entry.path.endsWith("/query_range"));
  assert.ok(coverageCall);
  assert.equal(Math.round((coverageCall.end ?? 0) - (coverageCall.start ?? 0)), 300);
  assert.equal(coverageCall.step, "5s");

  const instantQueries = capturedQueries.filter((entry) => entry.path.endsWith("/query")).map((entry) => entry.query ?? "");
  assert.equal(instantQueries.length, 2);
  for (const promQl of instantQueries) {
    assert.match(promQl, /increase\(demo_http_server_requests_total\{[^}]+\}\[300s\]\)/);
    assert.doesNotMatch(promQl, /\[60s\]/);
  }

  const finding = state.completed?.[0] as {
    outcome: string;
    observed: string;
    evidenceJson: { evidence: { available: boolean; complete: boolean; data: { samples: Array<{ value: number }> } } };
  };
  assert.equal(finding.outcome, "pass");
  assert.equal(finding.observed, "Found 1 distinct matching series with aggregate value 10.17.");
  assert.equal(finding.evidenceJson.evidence.available, true);
  assert.equal(finding.evidenceJson.evidence.complete, true);
  assert.equal(finding.evidenceJson.evidence.data.samples[0]?.value, 10.17);
  await runner.shutdown();
});

test("scan keeps strict 300s scrape coverage validation when only 60s of scrapes exist", async () => {
  const { runner, scan, state } = setup(metricModel, metricTargetConfig);
  const { fetchImpl } = createPrometheusMockFetch({ coverageWindowSeconds: 60, resultValue: "10.17" });

  await runner.executeClaimedScan(scan, fetchImpl);
  assert.equal(state.failed, undefined);
  assert.equal(state.completed?.length, 1);

  const finding = state.completed?.[0] as {
    outcome: string;
    evidenceJson: { evidence: { available: boolean; complete: boolean } };
  };
  assert.equal(finding.evidenceJson.evidence.available, true);
  assert.equal(finding.evidenceJson.evidence.complete, false);
  assert.equal(finding.outcome, "unknown");
  await runner.shutdown();
});

test("scan evaluates direct-scraped Demo Store Prometheus metrics as pass for present services and gap for missing order-service", async () => {
  const demoStoreModel = {
    schemaVersion: "cloudpilot.expected-observability.v1",
    serviceId: "cloudpilot-demo-store",
    requirements: [
      {
        id: "gateway-request-metric",
        signal: "metric",
        metricName: "store_http_requests_total",
        dimensions: ["service", "method", "route", "status_code"]
      },
      {
        id: "product-views-metric",
        signal: "metric",
        metricName: "store_product_views_total",
        dimensions: ["service", "method", "route", "product_id"]
      },
      {
        id: "order-service-request-metric",
        signal: "metric",
        metricName: "store_http_requests_total",
        dimensions: ["service", "method", "route", "status_code"]
      }
    ]
  };

  const demoStoreTargetConfig = {
    prometheusBaseUrl: "http://127.0.0.1:9090/",
    metricConfigs: {
      "gateway-request-metric": {
        serviceName: "api-gateway",
        route: "/api/products",
        method: "GET",
        minimumCount: 1,
        maxEvidenceAgeMs: 60_000
      },
      "product-views-metric": {
        serviceName: "product-service",
        route: "/products",
        method: "GET",
        minimumCount: 1,
        maxEvidenceAgeMs: 60_000
      },
      "order-service-request-metric": {
        serviceName: "order-service",
        route: "/orders",
        method: "POST",
        minimumCount: 1,
        maxEvidenceAgeMs: 60_000
      }
    }
  };

  const { runner, scan, state } = setup(demoStoreModel, demoStoreTargetConfig);
  const fetchImpl: typeof fetch = async (request) => {
    const url = new URL(String(request));
    if (url.pathname.endsWith("/query_range")) {
      const start = Number(url.searchParams.get("start"));
      const end = Number(url.searchParams.get("end"));
      const steps = Math.round((end - start) / 5);
      const values: Array<[number, string]> = [];
      for (let i = 0; i <= steps; i += 1) {
        const ts = i === steps ? end : start + i * 5;
        values.push([ts, String(ts)]);
      }
      return new Response(JSON.stringify({
        status: "success",
        data: { resultType: "matrix", result: [{ metric: { job: "otel-collector", instance: "otel-collector:8889" }, values }] }
      }), { status: 200, headers: { "content-type": "application/json" } });
    }

    const promQl = url.searchParams.get("query") ?? "";
    const time = Number(url.searchParams.get("time"));
    let result: unknown[] = [];

    if (!promQl.includes("exported_job=")) {
      if (promQl.includes('store_http_requests_total') && promQl.includes('service="api-gateway"')) {
        result = [{
          metric: {
            service: "api-gateway",
            exported_service: "api-gateway",
            job: "api-gateway",
            instance: "api-gateway:4000",
            route: "/api/products",
            method: "GET",
            status_code: "200"
          },
          value: [time, "1.02"]
        }];
      } else if (promQl.includes('store_product_views_total') && promQl.includes('service="product-service"')) {
        result = [{
          metric: {
            service: "product-service",
            exported_service: "product-service",
            job: "product-service",
            instance: "product-service:4001",
            route: "/products",
            method: "GET"
          },
          value: [time, "1.02"]
        }];
      }
    }

    return new Response(JSON.stringify({
      status: "success",
      data: { resultType: "vector", result }
    }), { status: 200, headers: { "content-type": "application/json" } });
  };

  await runner.executeClaimedScan(scan, fetchImpl);
  assert.equal(state.failed, undefined);
  assert.equal(state.completed?.length, 3);

  const byRequirement = new Map(
    (state.completed as Array<{
      requirementId: string;
      outcome: string;
      observed: string;
      evidenceJson: { evidence: { available: boolean; complete: boolean; data: { samples: Array<{ value: number }> } } };
    }>).map((finding) => [finding.requirementId, finding])
  );

  const gateway = byRequirement.get("gateway-request-metric");
  assert.equal(gateway?.outcome, "pass");
  assert.equal(gateway?.evidenceJson.evidence.available, true);
  assert.equal(gateway?.evidenceJson.evidence.complete, true);
  assert.equal(gateway?.evidenceJson.evidence.data.samples.length, 1);
  assert.equal(gateway?.evidenceJson.evidence.data.samples[0]?.value, 1.02);

  const productViews = byRequirement.get("product-views-metric");
  assert.equal(productViews?.outcome, "pass");
  assert.equal(productViews?.evidenceJson.evidence.available, true);
  assert.equal(productViews?.evidenceJson.evidence.complete, true);
  assert.equal(productViews?.evidenceJson.evidence.data.samples.length, 1);
  assert.equal(productViews?.evidenceJson.evidence.data.samples[0]?.value, 1.02);

  const orderService = byRequirement.get("order-service-request-metric");
  assert.equal(orderService?.outcome, "gap");
  assert.equal(orderService?.evidenceJson.evidence.available, true);
  assert.equal(orderService?.evidenceJson.evidence.complete, true);
  assert.equal(orderService?.evidenceJson.evidence.data.samples.length, 0);
  await runner.shutdown();
});

test("scan propagates alert condition and severity into evidenceJson for targeted planner remediation without affecting non-alert findings", async () => {
  const mixedModel = {
    schemaVersion: "cloudpilot.expected-observability.v1",
    serviceId: "cloudpilot-demo-store",
    requirements: [
      {
        id: "store_order_service_heartbeat_alert",
        signal: "alert",
        associatedSignal: "health",
        condition: 'up{job="order-service"} == 0',
        severity: "warning"
      },
      {
        id: "health",
        signal: "health",
        kind: "http",
        endpoint: "/health"
      }
    ]
  };

  const targetConfig = {
    healthBaseUrl: "http://127.0.0.1:4002",
    alertBackendUrl: "http://127.0.0.1:9090"
  };

  const { runner, scan, state } = setup(mixedModel, targetConfig);
  const fetchImpl: typeof fetch = async (request) => {
    const url = new URL(String(request));
    if (url.pathname.endsWith("/api/v1/rules")) {
      return new Response(JSON.stringify({
        status: "success",
        data: { groups: [] }
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.pathname.endsWith("/health")) {
      return new Response("healthy", { status: 200 });
    }
    throw new Error(`Unexpected request: ${url.toString()}`);
  };

  await runner.executeClaimedScan(scan, fetchImpl);
  assert.equal(state.failed, undefined);
  assert.equal(state.completed?.length, 2);

  type PersistedFinding = {
    requirementId: string;
    ruleId: string;
    ruleVersion: string;
    signal: string;
    outcome: string;
    expected: string;
    observed: string;
    reason: string;
    evidenceJson: Record<string, unknown>;
  };

  const byRequirement = new Map(
    (state.completed as PersistedFinding[]).map((finding) => [finding.requirementId, finding])
  );

  const alertFinding = byRequirement.get("store_order_service_heartbeat_alert");
  assert.ok(alertFinding);
  assert.equal(alertFinding.outcome, "gap");
  assert.equal(alertFinding.evidenceJson.expr, 'up{job="order-service"} == 0');
  assert.equal(alertFinding.evidenceJson.severity, "warning");
  assert.ok("provenance" in alertFinding.evidenceJson);
  assert.ok("evidence" in alertFinding.evidenceJson);
  assert.equal(alertFinding.evidenceJson.sourceEvidence, null);
  assert.equal(alertFinding.evidenceJson.sourceModelDigest, null);

  const healthFinding = byRequirement.get("health");
  assert.ok(healthFinding);
  assert.equal(healthFinding.outcome, "pass");
  assert.equal("expr" in healthFinding.evidenceJson, false);
  assert.equal("severity" in healthFinding.evidenceJson, false);
  assert.ok("provenance" in healthFinding.evidenceJson);
  assert.ok("evidence" in healthFinding.evidenceJson);

  await runner.shutdown();
});



test("scan populates health requirement service and endpoint in evidenceJson without deriving from requirementId", async () => {
  const model = {
    schemaVersion: "cloudpilot.expected-observability.v1",
    serviceId: "cloudpilot-demo-store",
    requirements: [
      { id: "req_orders_total", signal: "metric", metricName: "demo_orders_total", dimensions: ["method", "route"] },
      { id: "order_service_readiness_health", signal: "health", kind: "http", endpoint: "/ready" }
    ]
  };
  const targetConfig = {
    prometheusBaseUrl: "http://127.0.0.1:9090",
    healthBaseUrl: "http://127.0.0.1:4002",
    metricConfigs: {
      req_orders_total: {
        serviceName: "order-service",
        route: "/orders",
        method: "POST",
        minimumCount: 1,
        maxEvidenceAgeMs: 60_000
      }
    }
  };
  const { runner, scan, state } = setup(model, targetConfig);
  await runner.executeClaimedScan(scan, async (input) => {
    const url = String(input);
    if (url.endsWith("/ready")) {
      return new Response(JSON.stringify({ status: "NOT_CONFIGURED" }), { status: 404 });
    }
    return new Response(JSON.stringify({ status: "success", data: { resultType: "vector", result: [] } }), { status: 200 });
  });
  assert.equal(state.failed, undefined);
  const healthFinding = state.completed?.find(
    (item) => (item as { requirementId?: string }).requirementId === "order_service_readiness_health"
  ) as {
    signal: string;
    outcome: string;
    evidenceJson: { requirement?: { id: string; signal: string; kind: string; endpoint: string; service?: string } };
  } | undefined;
  assert.ok(healthFinding);
  assert.equal(healthFinding.signal, "health");
  assert.equal(healthFinding.outcome, "gap");
  assert.deepEqual(healthFinding.evidenceJson.requirement, {
    id: "order_service_readiness_health",
    signal: "health",
    kind: "http",
    endpoint: "/ready",
    service: "order-service"
  });
  await runner.shutdown();
});

test("scan resolves explicit health requirement serviceName when multiple metric services exist", async () => {
  const model = {
    schemaVersion: "cloudpilot.expected-observability.v1",
    serviceId: "cloudpilot-demo-store",
    requirements: [
      { id: "gateway-request-metric", signal: "metric", metricName: "store_http_requests_total", dimensions: ["service"] },
      { id: "order-service-request-metric", signal: "metric", metricName: "store_http_requests_total", dimensions: ["service"] },
      { id: "order_service_readiness_health", signal: "health", kind: "http", endpoint: "/ready", serviceName: "order-service" }
    ]
  };
  const targetConfig = {
    prometheusBaseUrl: "http://127.0.0.1:9090",
    healthBaseUrl: "http://127.0.0.1:4002",
    metricConfigs: {
      "gateway-request-metric": { serviceName: "api-gateway", route: "/api/products", method: "GET", minimumCount: 1, maxEvidenceAgeMs: 60_000 },
      "order-service-request-metric": { serviceName: "order-service", route: "/orders", method: "POST", minimumCount: 1, maxEvidenceAgeMs: 60_000 }
    }
  };
  const { runner, scan, state } = setup(model, targetConfig);
  await runner.executeClaimedScan(scan, async (input) => {
    const url = String(input);
    if (url.endsWith("/ready")) return new Response(JSON.stringify({ status: "NOT_CONFIGURED" }), { status: 404 });
    return new Response(JSON.stringify({ status: "success", data: { resultType: "vector", result: [] } }), { status: 200 });
  });
  assert.equal(state.failed, undefined);
  const healthFinding = state.completed?.find(
    (item) => (item as { requirementId?: string }).requirementId === "order_service_readiness_health"
  ) as {
    outcome: string;
    evidenceJson: { requirement?: { id: string; signal: string; kind: string; endpoint: string; service?: string } };
  } | undefined;
  assert.ok(healthFinding);
  assert.equal(healthFinding.outcome, "gap");
  assert.deepEqual(healthFinding.evidenceJson.requirement, {
    id: "order_service_readiness_health",
    signal: "health",
    kind: "http",
    endpoint: "/ready",
    service: "order-service"
  });
  await runner.shutdown();
});

test("scan marks health finding unknown without service when multiple services exist and serviceName is omitted", async () => {
  const model = {
    schemaVersion: "cloudpilot.expected-observability.v1",
    serviceId: "cloudpilot-demo-store",
    requirements: [
      { id: "gateway-request-metric", signal: "metric", metricName: "store_http_requests_total", dimensions: ["service"] },
      { id: "order-service-request-metric", signal: "metric", metricName: "store_http_requests_total", dimensions: ["service"] },
      { id: "order_service_readiness_health", signal: "health", kind: "http", endpoint: "/ready" }
    ]
  };
  const targetConfig = {
    prometheusBaseUrl: "http://127.0.0.1:9090",
    healthBaseUrl: "http://127.0.0.1:4002",
    metricConfigs: {
      "gateway-request-metric": { serviceName: "api-gateway", route: "/api/products", method: "GET", minimumCount: 1, maxEvidenceAgeMs: 60_000 },
      "order-service-request-metric": { serviceName: "order-service", route: "/orders", method: "POST", minimumCount: 1, maxEvidenceAgeMs: 60_000 }
    }
  };
  const { runner, scan, state } = setup(model, targetConfig);
  await runner.executeClaimedScan(scan, async (input) => {
    const url = String(input);
    if (url.endsWith("/ready")) return new Response(JSON.stringify({ status: "NOT_CONFIGURED" }), { status: 404 });
    return new Response(JSON.stringify({ status: "success", data: { resultType: "vector", result: [] } }), { status: 200 });
  });
  assert.equal(state.failed, undefined);
  const healthFinding = state.completed?.find(
    (item) => (item as { requirementId?: string }).requirementId === "order_service_readiness_health"
  ) as {
    outcome: string;
    reason: string;
    evidenceJson: { requirement?: { id: string; signal: string; kind: string; endpoint: string; service?: string } };
  } | undefined;
  assert.ok(healthFinding);
  assert.equal(healthFinding.outcome, "unknown");
  assert.match(healthFinding.reason, /ambiguous/i);
  assert.equal(healthFinding.evidenceJson.requirement?.service, undefined);
  await runner.shutdown();
});

test("scan uses configured logServiceLabel and explicit log serviceName and populates requirement evidence", async () => {
  const model = {
    schemaVersion: "cloudpilot.expected-observability.v1",
    serviceId: "cloudpilot-demo-store",
    requirements: [
      { id: "gateway-request-metric", signal: "metric", metricName: "store_http_requests_total", dimensions: ["service"] },
      { id: "order-service-request-metric", signal: "metric", metricName: "store_http_requests_total", dimensions: ["service"] },
      {
        id: "order_service_structured_logs",
        signal: "log",
        serviceName: "order-service",
        fields: ["timestamp", "level", "service", "message", "correlation_id"]
      }
    ]
  };
  const targetConfig = {
    prometheusBaseUrl: "http://127.0.0.1:9090",
    logBackendUrl: "http://127.0.0.1:3100",
    logServiceLabel: "service",
    metricConfigs: {
      "gateway-request-metric": { serviceName: "api-gateway", route: "/api/products", method: "GET", minimumCount: 1, maxEvidenceAgeMs: 60_000 },
      "order-service-request-metric": { serviceName: "order-service", route: "/orders", method: "POST", minimumCount: 1, maxEvidenceAgeMs: 60_000 }
    }
  };
  let lokiQuery = "";
  const { runner, scan, state } = setup(model, targetConfig);
  await runner.executeClaimedScan(scan, async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/loki/api/v1/query_range")) {
      lokiQuery = url.searchParams.get("query") ?? "";
      return new Response(JSON.stringify({
        status: "success",
        data: {
          resultType: "streams",
          result: [{
            stream: { service: "order-service", level: "info" },
            values: [["1700000000000000000", JSON.stringify({ timestamp: "2026-11-27T15:00:00Z", level: "info", service: "order-service", message: "POST /orders 201" })]]
          }]
        }
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ status: "success", data: { resultType: "vector", result: [] } }), { status: 200 });
  });

  assert.equal(state.failed, undefined);
  assert.equal(lokiQuery, '{service="order-service"}');
  const logFinding = state.completed?.find(
    (item) => (item as { requirementId?: string }).requirementId === "order_service_structured_logs"
  ) as {
    outcome: string;
    observed: string;
    evidenceJson: {
      logServiceLabel?: string;
      requirement?: { id: string; signal: string; fields: string[]; service?: string };
    };
  } | undefined;
  assert.ok(logFinding);
  assert.equal(logFinding.outcome, "gap");
  assert.match(logFinding.observed, /correlation_id/);
  assert.equal(logFinding.evidenceJson.logServiceLabel, "service");
  assert.deepEqual(logFinding.evidenceJson.requirement, {
    id: "order_service_structured_logs",
    signal: "log",
    fields: ["timestamp", "level", "service", "message", "correlation_id"],
    service: "order-service"
  });
  await runner.shutdown();
});

test("scan marks log finding unknown without querying Loki when multiple services exist and serviceName is omitted", async () => {
  const model = {
    schemaVersion: "cloudpilot.expected-observability.v1",
    serviceId: "cloudpilot-demo-store",
    requirements: [
      { id: "gateway-request-metric", signal: "metric", metricName: "store_http_requests_total", dimensions: ["service"] },
      { id: "order-service-request-metric", signal: "metric", metricName: "store_http_requests_total", dimensions: ["service"] },
      { id: "ambiguous_logs", signal: "log", fields: ["timestamp", "level", "message"] }
    ]
  };
  const targetConfig = {
    prometheusBaseUrl: "http://127.0.0.1:9090",
    logBackendUrl: "http://127.0.0.1:3100",
    logServiceLabel: "service",
    metricConfigs: {
      "gateway-request-metric": { serviceName: "api-gateway", route: "/api/products", method: "GET", minimumCount: 1, maxEvidenceAgeMs: 60_000 },
      "order-service-request-metric": { serviceName: "order-service", route: "/orders", method: "POST", minimumCount: 1, maxEvidenceAgeMs: 60_000 }
    }
  };
  let lokiCalled = false;
  const { runner, scan, state } = setup(model, targetConfig);
  await runner.executeClaimedScan(scan, async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/loki/api/v1/query_range")) lokiCalled = true;
    return new Response(JSON.stringify({ status: "success", data: { resultType: "vector", result: [] } }), { status: 200 });
  });
  assert.equal(lokiCalled, false);
  const logFinding = state.completed?.find(
    (item) => (item as { requirementId?: string }).requirementId === "ambiguous_logs"
  ) as { outcome: string; reason: string } | undefined;
  assert.ok(logFinding);
  assert.equal(logFinding.outcome, "unknown");
  assert.match(logFinding.reason, /ambiguous/i);
  await runner.shutdown();
});
