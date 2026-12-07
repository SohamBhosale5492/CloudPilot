import assert from "node:assert/strict";
import test from "node:test";
import { synthesizeRepositoryOnboarding } from "./onboarding-synthesis.js";

test("synthesizes multi-service facts, config-gated metrics, Loki label, health, traces, and alerts from generic repo files", async () => {
  const files = [
    {
      path: "docker-compose.yml",
      content: [
        "services:",
        "  gateway:",
        "    build: ./gateway",
        "    ports: [\"4000:4000\"]",
        "    depends_on: [orders]",
        "  orders:",
        "    build: ./orders",
        "    ports: [\"4002:4002\"]",
        "  prometheus:",
        "    image: prom/prometheus:v2.53.0",
        "    ports: [\"9090:9090\"]",
        "  jaeger:",
        "    image: jaegertracing/all-in-one:1.58",
        "    ports: [\"16686:16686\"]",
        "  loki:",
        "    image: grafana/loki:2.9.8",
        "    ports: [\"3100:3100\"]"
      ].join("\n")
    },
    {
      path: "gateway/package.json",
      content: "{\"name\":\"edge-gateway\"}"
    },
    {
      path: "gateway/src/app.ts",
      content: [
        "import express from 'express';",
        "const app = express();",
        "app.get('/health', (_req, res) => res.json({ ok: true }));",
        "app.get('/api/items', handler);"
      ].join("\n")
    },
    {
      path: "orders/package.json",
      content: "{\"name\":\"orders-api\"}"
    },
    {
      path: "orders/src/metrics.ts",
      content: [
        "import { Counter } from 'prom-client';",
        "const config = loadMetricsConfig();",
        "export const placedCounter = new Counter({",
        "  name: 'checkout_completed_total',",
        "  labelNames: ['service', 'status']",
        "});"
      ].join("\n")
    },
    {
      path: "orders/src/app.ts",
      content: [
        "import express from 'express';",
        "const app = express();",
        "app.get('/ready', async (_req, res) => { await db.query('SELECT 1'); res.json({ ready: true }); });",
        "app.post('/orders', createOrderHandler);"
      ].join("\n")
    },
    {
      path: "orders/src/logger.ts",
      content: [
        "export function logLine(message: string, correlation_id: string) {",
        "  console.log(JSON.stringify({ level: 'info', service: 'orders', message, correlation_id }));",
        "  const payload = { streams: [{ stream: { service: 'orders' }, values: [] }] };",
        "  return payload;",
        "}"
      ].join("\n")
    },
    {
      path: "orders/src/tracing.ts",
      content: "import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node'; const p = new NodeTracerProvider();"
    },
    {
      path: "config/observability/metrics.yaml",
      content: [
        "metrics:",
        "  - id: checkout-completed",
        "    metricName: checkout_completed_total",
        "    route: /orders",
        "    method: POST",
        "    enabled: false"
      ].join("\n")
    },
    {
      path: "prometheus/alert-rules.yaml",
      content: [
        "groups:",
        "  - name: service-alerts",
        "    rules:",
        "      - alert: orders_heartbeat_missing",
        "        expr: absent(up{job=\"orders\"})",
        "        labels:",
        "          severity: critical"
      ].join("\n")
    }
  ];

  const plan = await synthesizeRepositoryOnboarding(files);
  assert.equal(plan.status, "success");
  assert.equal(plan.suggestedTargetConfig.prometheusBaseUrl, "http://127.0.0.1:9090");
  assert.equal(plan.suggestedTargetConfig.alertBackendUrl, "http://127.0.0.1:9090");
  assert.equal(plan.suggestedTargetConfig.traceBackendUrl, "http://127.0.0.1:16686");
  assert.equal(plan.suggestedTargetConfig.logBackendUrl, "http://127.0.0.1:3100");
  assert.equal(plan.suggestedTargetConfig.healthBaseUrl, "http://127.0.0.1:4002");
  assert.deepEqual(plan.suggestedTargetConfig.serviceHealthUrls, {
    gateway: "http://127.0.0.1:4000",
    orders: "http://127.0.0.1:4002"
  });
  assert.equal(plan.suggestedTargetConfig.logServiceLabel, "service");

  const metricRec = plan.recommendations.find((r) => r.signal === "metric" && r.requirement.signal === "metric" && r.requirement.metricName === "checkout_completed_total");
  assert.ok(metricRec);
  assert.equal(metricRec.confidence, "medium");
  assert.deepEqual(metricRec.metricConfig, {
    serviceName: "orders",
    route: "/orders",
    method: "POST",
    minimumCount: 1,
    maxEvidenceAgeMs: 60_000
  });

  assert.ok(plan.recommendations.some((r) => r.signal === "health" && r.serviceName === "orders" && r.requirement.signal === "health" && r.requirement.endpoint === "/ready"));
  assert.ok(plan.recommendations.some((r) => r.signal === "log" && r.serviceName === "orders" && r.requirement.signal === "log" && r.requirement.fields.includes("correlation_id")));
  assert.ok(plan.recommendations.some((r) => r.signal === "trace" && r.serviceName === "orders"));
  assert.ok(plan.recommendations.some((r) => r.signal === "alert" && r.id === "orders-heartbeat-missing" && r.requirement.signal === "alert" && r.requirement.condition === "absent(up{job=\"orders\"})"));
});

test("keeps alert recommendation opt-in under human inputs when no alert YAML is declared", async () => {
  const plan = await synthesizeRepositoryOnboarding([
    { path: "package.json", content: "{\"name\":\"billing-api\"}" },
    { path: "src/app.ts", content: "import express from 'express'; const app = express(); app.get('/health', (_q, s) => s.send('ok'));" }
  ]);
  const alertDraft = plan.recommendations.find((r) => r.signal === "alert");
  assert.ok(alertDraft);
  assert.equal(alertDraft.confidence, "needs_input");
  assert.equal(alertDraft.selectedByDefault, false);
  assert.ok(plan.humanInputs.some((h) => h.key === "alertRuleCondition"));
  assert.ok(plan.humanInputs.some((h) => h.key === "logServiceLabel"));
});

test("detects uninstrumented Express service with ports, health/ready endpoints, and opt-in recommendations", async () => {
  const plan = await synthesizeRepositoryOnboarding([
    {
      path: "package.json",
      content: JSON.stringify({
        name: "product-service",
        scripts: { start: "node server.js" },
        dependencies: { express: "^4.19.2" }
      })
    },
    {
      path: "package-lock.json",
      content: "{\"name\":\"product-service\",\"lockfileVersion\":3}"
    },
    {
      path: "Dockerfile",
      content: "FROM node:20-alpine\nEXPOSE 8080\nCMD [\"node\", \"server.js\"]\n"
    },
    {
      path: "compose.yaml",
      content: [
        "services:",
        "  product-service:",
        "    build: .",
        "    ports:",
        "      - \"127.0.0.1:8080:8080\""
      ].join("\n")
    },
    {
      path: "server.js",
      content: [
        "const express = require('express');",
        "const app = express();",
        "app.get('/', (_req, res) => res.json({ service: 'product-service' }));",
        "app.get('/health', (_req, res) => res.json({ status: 'ok' }));",
        "app.get('/ready', (_req, res) => res.json({ ready: true }));",
        "app.route('/products').get((_req, res) => res.json([])).post((_req, res) => res.status(201).json({}));",
        "app.get('/products/:id', (_req, res) => res.json({ id: 1 }));",
        "app.listen(8080);"
      ].join("\n")
    }
  ]);

  assert.equal(plan.engineVersion, "cloudpilot.discovery.v2");
  assert.ok(plan.technologies.runtimes.includes("Node.js"));
  assert.ok(plan.technologies.frameworks.includes("Express"));
  assert.ok(plan.technologies.deploymentTypes.includes("Docker"));

  const svc = plan.services.find((s) => s.name === "product-service");
  assert.ok(svc);
  assert.ok(svc.portBindings.some((p) => p.raw === "127.0.0.1:8080:8080"));
  assert.ok(svc.endpoints.some((e) => e.path === "/health"));
  assert.ok(svc.endpoints.some((e) => e.path === "/ready"));
  assert.ok(svc.endpoints.some((e) => e.path === "/products" && e.method === "GET"));
  assert.ok(svc.endpoints.some((e) => e.path === "/products" && e.method === "POST"));

  const healthPaths = plan.recommendations
    .filter((r) => r.signal === "health")
    .map((r) => (r.requirement.signal === "health" ? r.requirement.endpoint : undefined));
  assert.ok(healthPaths.includes("/health"));
  assert.ok(healthPaths.includes("/ready"));

  const setupRecs = plan.recommendations.filter((r) => r.instrumentationRequired === true);
  assert.ok(setupRecs.length >= 1);
  for (const rec of setupRecs) {
    assert.equal(rec.selectedByDefault, false);
  }

  const reqCountRecs = plan.recommendations.filter((r) => r.requirement.signal === "metric" && r.requirement.metricName === "http_requests_total");
  assert.ok(reqCountRecs.some((r) => r.metricConfig?.method === "GET" && r.metricConfig?.route === "/products"));
  assert.ok(reqCountRecs.some((r) => r.metricConfig?.method === "POST" && r.metricConfig?.route === "/products"));

  const latencyRecs = plan.recommendations.filter((r) => r.requirement.signal === "metric" && r.requirement.metricName === "http_request_duration_seconds_count");
  assert.ok(latencyRecs.some((r) => r.metricConfig?.method === "GET" && r.metricConfig?.route === "/products"));
  assert.ok(latencyRecs.some((r) => r.metricConfig?.method === "POST" && r.metricConfig?.route === "/products"));

  const errCounterRec = plan.recommendations.find((r) => r.requirement.signal === "metric" && r.requirement.metricName === "http_server_errors_total");
  assert.ok(errCounterRec);
  assert.match(errCounterRec.title, /error counter/i);
  assert.match(errCounterRec.rationale, /not an error-rate ratio/i);
});

test("parses Compose long-form ports and classifies multi-service dependencies", async () => {
  const plan = await synthesizeRepositoryOnboarding([
    {
      path: "compose.yaml",
      content: [
        "services:",
        "  api:",
        "    image: node:20",
        "    ports:",
        "      - target: 3000",
        "        published: \"3000\"",
        "        host_ip: 127.0.0.1",
        "        protocol: tcp",
        "    depends_on:",
        "      - postgres",
        "      - redis",
        "      - rabbitmq",
        "  postgres:",
        "    image: postgres:16",
        "  redis:",
        "    image: redis:7",
        "  rabbitmq:",
        "    image: rabbitmq:3"
      ].join("\n")
    }
  ]);

  const apiSvc = plan.services.find((s) => s.name === "api");
  assert.ok(apiSvc);
  assert.ok(apiSvc.portBindings.some((p) => p.targetPort === 3000 && p.publishedPort === 3000 && p.hostIp === "127.0.0.1"));
  assert.equal(plan.services.find((s) => s.name === "postgres")?.role, "database");
  assert.equal(plan.services.find((s) => s.name === "redis")?.role, "cache");
  assert.equal(plan.services.find((s) => s.name === "rabbitmq")?.role, "broker");
});

test("emits limited manifest-only notes for Python/Go/Java and does not invent services for README-only repos", async () => {
  const polyglotPlan = await synthesizeRepositoryOnboarding([
    { path: "requirements.txt", content: "fastapi==0.110.0\n" },
    { path: "go.mod", content: "module example.com/svc\ngo 1.22\n" },
    { path: "pom.xml", content: "<project><artifactId>orders</artifactId></project>" }
  ]);
  assert.ok(polyglotPlan.technologies.languages.includes("Python"));
  assert.ok(polyglotPlan.technologies.languages.includes("Go"));
  assert.ok(polyglotPlan.technologies.languages.includes("Java"));
  assert.ok(polyglotPlan.technologies.unsupportedEcosystemNotes.length >= 1);
  assert.ok(polyglotPlan.status === "success" || polyglotPlan.status === "partial");
  assert.match(polyglotPlan.sourceDigest, /^[0-9a-f]{64}$/);

  const readmeOnly = await synthesizeRepositoryOnboarding([
    { path: "README.md", content: "# Empty Repo\nJust docs." }
  ]);
  const readmeOnlyRepeat = await synthesizeRepositoryOnboarding([
    { path: "README.md", content: "# Empty Repo\nJust docs." }
  ]);
  assert.equal(readmeOnly.services.length, 0);
  assert.equal(readmeOnly.status, "unsupported");
  assert.match(readmeOnly.sourceDigest, /^[0-9a-f]{64}$/);
  assert.equal(readmeOnly.sourceDigest, readmeOnlyRepeat.sourceDigest);

  const emptyRepo = await synthesizeRepositoryOnboarding([]);
  assert.equal(emptyRepo.services.length, 0);
  assert.equal(emptyRepo.status, "invalid");
  assert.match(emptyRepo.sourceDigest, /^[0-9a-f]{64}$/);
});

test("classifies init containers as infrastructure, does not mark monitoring infra configured, and scopes metrics config per service", async () => {
  const plan = await synthesizeRepositoryOnboarding([
    {
      path: "docker-compose.yml",
      content: [
        "services:",
        "  api-gateway:",
        "    build: ./api-gateway",
        "    ports:",
        "      - \"127.0.0.1:4000:4000\"",
        "  order-service:",
        "    build: ./order-service",
        "    ports:",
        "      - \"127.0.0.1:4002:4002\"",
        "  jaeger-storage-init:",
        "    image: postgres:16",
        "  prometheus:",
        "    image: prom/prometheus:latest",
        "  blackbox-exporter:",
        "    image: prom/blackbox-exporter:latest"
      ].join("\n")
    },
    {
      path: "config/observability/metrics.yaml",
      content: [
        "metrics:",
        "  - id: gateway-request-metric",
        "    metricName: store_http_requests_total",
        "    serviceName: api-gateway",
        "    route: /api/products",
        "    method: GET"
      ].join("\n")
    },
    {
      path: "api-gateway/package.json",
      content: JSON.stringify({ name: "api-gateway", dependencies: { express: "^4.19.2", "prom-client": "^15.0.0" } })
    },
    {
      path: "api-gateway/server.js",
      content: [
        "const express = require('express');",
        "const prom = require('prom-client');",
        "const c = new prom.Counter({ name: 'store_http_requests_total', help: 'req', labelNames: ['service', 'method', 'route', 'status_code'] });",
        "const app = express();",
        "app.get('/api/products', (_req, res) => res.json([]));"
      ].join("\n")
    },
    {
      path: "order-service/package.json",
      content: JSON.stringify({ name: "order-service", dependencies: { express: "^4.19.2", "prom-client": "^15.0.0" } })
    },
    {
      path: "order-service/server.js",
      content: [
        "const express = require('express');",
        "const prom = require('prom-client');",
        "const c = new prom.Counter({ name: 'store_http_requests_total', help: 'req', labelNames: ['service', 'method', 'route', 'status_code'] });",
        "const app = express();",
        "app.post('/orders', (_req, res) => res.status(201).json({}));"
      ].join("\n")
    }
  ]);

  assert.equal(plan.services.find((s) => s.name === "jaeger-storage-init")?.role, "infrastructure");
  for (const monName of ["prometheus", "blackbox-exporter"]) {
    const mon = plan.services.find((s) => s.name === monName);
    assert.ok(mon);
    assert.equal(mon.observabilityAssessment.metrics.status, "unsupported");
    assert.equal(mon.observabilityAssessment.logs.status, "unsupported");
    assert.equal(mon.observabilityAssessment.traces.status, "unsupported");
  }

  const orderMetricRec = plan.recommendations.find((r) => r.serviceName === "order-service" && r.requirement.signal === "metric");
  assert.ok(orderMetricRec);
  assert.equal(orderMetricRec.metricConfig?.route, "/orders");
  assert.equal(orderMetricRec.metricConfig?.method, "POST");
});

test("associates custom business counters with call-site route/method and marks ambiguous fallbacks as needing confirmation", async () => {
  const plan = await synthesizeRepositoryOnboarding([
    {
      path: "docker-compose.yml",
      content: [
        "services:",
        "  order-service:",
        "    build: ./order-service",
        "    ports:",
        "      - \"127.0.0.1:4002:4002\""
      ].join("\n")
    },
    {
      path: "order-service/package.json",
      content: JSON.stringify({ name: "order-service", dependencies: { express: "^4.19.2", "prom-client": "^15.0.0" } })
    },
    {
      path: "order-service/src/metrics.ts",
      content: [
        "import client from 'prom-client';",
        "const ordersPlacedCounter = new client.Counter({ name: 'store_orders_placed_total', help: 'orders', labelNames: ['service', 'route', 'method', 'status'] });",
        "const ambiguousCounter = new client.Counter({ name: 'order_events_total', help: 'events', labelNames: ['service', 'route', 'method'] });",
        "export function recordOrderPlaced() {",
        "  ordersPlacedCounter.inc({ service: 'order-service', route: '/orders', method: 'POST', status: 'success' });",
        "}",
        "export { ambiguousCounter };"
      ].join("\n")
    },
    {
      path: "order-service/src/routes.ts",
      content: [
        "import express from 'express';",
        "const app = express();",
        "app.get('/orders', (_req, res) => res.json([]));",
        "app.post('/orders', (_req, res) => res.status(201).json({}));"
      ].join("\n")
    }
  ]);

  const placedRec = plan.recommendations.find((r) => r.requirement.signal === "metric" && r.requirement.metricName === "store_orders_placed_total");
  assert.ok(placedRec);
  assert.equal(placedRec.metricConfig?.route, "/orders");
  assert.equal(placedRec.metricConfig?.method, "POST");
  assert.equal(placedRec.selectedByDefault, true);

  const ambiguousRec = plan.recommendations.find((r) => r.requirement.signal === "metric" && r.requirement.metricName === "order_events_total");
  assert.ok(ambiguousRec);
  assert.equal(ambiguousRec.confidence, "needs_input");
  assert.equal(ambiguousRec.selectedByDefault, false);
});
