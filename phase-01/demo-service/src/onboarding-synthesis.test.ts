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
  assert.equal(plan.suggestedTargetConfig.prometheusBaseUrl, "http://localhost:9090");
  assert.equal(plan.suggestedTargetConfig.traceBackendUrl, "http://localhost:16686");
  assert.equal(plan.suggestedTargetConfig.logBackendUrl, "http://localhost:3100");
  assert.equal(plan.suggestedTargetConfig.healthBaseUrl, "http://localhost:4000");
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
