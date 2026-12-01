import test from "node:test";
import assert from "node:assert/strict";
import { validateProjectCreatePayload, validateProjectTargetConfig, sanitizeErrorDetails } from "../../src/api/validation.js";
import {
  HOSTED_SAAS_POLICY,
  createTrustedLocalPolicy,
  createTrustedSelfHostedPolicy
} from "../../../phase-01/demo-service/src/telemetry-network-policy.js";

test("telemetry target validation rejects private/local URLs under default hosted SaaS policy", () => {
  for (const input of [
    { prometheusBaseUrl: "http://127.0.0.1:9090" },
    { healthBaseUrl: "http://localhost:3000" },
    { traceBackendUrl: "http://jaeger:16686" },
    { logBackendUrl: "http://10.0.0.5:3100" }
  ]) {
    assert.equal(validateProjectTargetConfig(input).valid, false);
    assert.equal(validateProjectTargetConfig(input, HOSTED_SAAS_POLICY).valid, false);
  }
});

test("telemetry target validation accepts HTTP Prometheus, health, and Jaeger targets with explicit local/self-hosted policies", () => {
  const selfHosted = createTrustedSelfHostedPolicy([
    "http://127.0.0.1:9090",
    "http://localhost:3000",
    "http://jaeger:16686"
  ]);
  const result = validateProjectTargetConfig({
    prometheusBaseUrl: "http://127.0.0.1:9090",
    healthBaseUrl: "http://localhost:3000",
    traceBackendUrl: "http://jaeger:16686",
    metricConfigs: { requests: { serviceName: "demo-service", route: "/api/demo", method: "GET", minimumCount: 1, maxEvidenceAgeMs: 60_000 } }
  }, selfHosted);
  assert.equal(result.valid, true);
  assert.equal(result.data?.metricConfigs?.requests?.minimumCount, 1);
  assert.equal(result.data?.traceBackendUrl, "http://jaeger:16686/");

  const publicResult = validateProjectTargetConfig({
    prometheusBaseUrl: "https://metrics.example.com",
    healthBaseUrl: "https://health.example.com"
  });
  assert.equal(publicResult.valid, true);
});

test("telemetry target validation rejects malformed URLs, credentials, unsupported adapters, and invalid metric rules", () => {
  for (const input of [
    { prometheusBaseUrl: "not a URL" },
    { healthBaseUrl: "ftp://localhost/health" },
    { prometheusBaseUrl: "http://user:secret@localhost:9090" },
    { traceBackendUrl: "ftp://localhost:16686" },
    { metricConfigs: { requests: { serviceName: "", route: "api", minimumCount: -1, maxEvidenceAgeMs: 0 } } }
  ]) assert.equal(validateProjectTargetConfig(input).valid, false);
});

test("validateProjectCreatePayload: valid project payload", () => {
  const localPolicy = createTrustedLocalPolicy(["http://localhost:8080", "http://localhost:9090"]);
  const result = validateProjectCreatePayload({
    name: "payment-service",
    repositoryUrl: "https://github.com/cloudpilot/payment-service",
    targetConfig: {
      healthBaseUrl: "http://localhost:8080",
      prometheusBaseUrl: "http://localhost:9090"
    },
    expectedModel: {
      service: "payment-service",
      version: "1.0.0",
      requirements: []
    }
  }, localPolicy);

  assert.equal(result.valid, true);
  assert.equal(result.data?.name, "payment-service");
  assert.equal(result.data?.repositoryUrl, "https://github.com/cloudpilot/payment-service");
  assert.equal(result.data?.targetConfig?.healthBaseUrl, "http://localhost:8080/");
});

test("validateProjectCreatePayload: rejects missing or empty name", () => {
  const res1 = validateProjectCreatePayload({ name: "" });
  assert.equal(res1.valid, false);
  assert.match(res1.error ?? "", /Field 'name' is required/i);

  const res2 = validateProjectCreatePayload({});
  assert.equal(res2.valid, false);

  const res3 = validateProjectCreatePayload({ name: "   " });
  assert.equal(res3.valid, false);
});

test("validateProjectCreatePayload: rejects name longer than 100 chars", () => {
  const res = validateProjectCreatePayload({ name: "a".repeat(101) });
  assert.equal(res.valid, false);
  assert.match(res.error ?? "", /cannot exceed 100 characters/i);
});

test("validateProjectCreatePayload: rejects invalid repositoryUrl", () => {
  const res = validateProjectCreatePayload({
    name: "test-svc",
    repositoryUrl: "not-a-valid-url"
  });
  assert.equal(res.valid, false);
  assert.match(res.error ?? "", /Invalid 'repositoryUrl'/i);
});

test("validateProjectCreatePayload: redacts credentials from repositoryUrl", () => {
  const res = validateProjectCreatePayload({
    name: "test-svc",
    repositoryUrl: "https://user:secretpass@github.com/org/repo.git"
  });
  assert.equal(res.valid, true);
  // Redacted userinfo
  assert.ok(!res.data?.repositoryUrl?.includes("secretpass"));
});

test("sanitizeErrorDetails: strips bearer tokens and query credentials", () => {
  const err1 = new Error("Failed connecting with Bearer eyJhbGciOi... secret token");
  const sanitized1 = sanitizeErrorDetails(err1);
  assert.ok(!sanitized1.includes("eyJhbGciOi"));
  assert.ok(sanitized1.includes("[REDACTED]"));

  const err2 = "Error at https://example.com/api?token=secret123&key=abc456";
  const sanitized2 = sanitizeErrorDetails(err2);
  assert.ok(!sanitized2.includes("secret123"));
  assert.ok(!sanitized2.includes("abc456"));
});

test("validateProjectCreatePayload: validates optional targetConfig.logServiceLabel", () => {
  const localPolicy = createTrustedLocalPolicy(["http://127.0.0.1:3100"]);
  const valid = validateProjectCreatePayload({
    name: "demo-store",
    targetConfig: {
      logBackendUrl: "http://127.0.0.1:3100",
      logServiceLabel: "service"
    }
  }, localPolicy);
  assert.equal(valid.valid, true);
  assert.equal(valid.data?.targetConfig?.logServiceLabel, "service");

  const invalid = validateProjectCreatePayload({
    name: "demo-store",
    targetConfig: {
      logBackendUrl: "http://127.0.0.1:3100",
      logServiceLabel: 'service"} or {job="x'
    }
  }, localPolicy);
  assert.equal(invalid.valid, false);
  assert.match(invalid.error ?? "", /logServiceLabel/i);
});
