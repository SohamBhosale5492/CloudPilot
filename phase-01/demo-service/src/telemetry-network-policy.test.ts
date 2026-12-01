import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { evaluateExpectedObservabilityModel } from "./gap-engine";
import {
  inspectAlert,
  inspectHealthCheck,
  inspectLog,
  inspectMetric,
  inspectTrace
} from "./inspectors";
import { collectPrometheusRequestMetricEvidence } from "./prometheus-evidence";
import {
  HOSTED_SAAS_POLICY,
  TelemetryNetworkPolicyError,
  createGuardedTelemetryFetch,
  createHostedSaasPolicy,
  createTrustedLocalPolicy,
  createTrustedSelfHostedPolicy,
  resolveTelemetryNetworkPolicyFromEnv,
  validateTelemetryUrl,
  type TelemetryDnsResolver
} from "./telemetry-network-policy";

async function withHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  fn: (serverUrl: string, port: number) => Promise<void>
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    await fn(`http://127.0.0.1:${address.port}`, address.port);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

test("hosted SaaS fail-closed policy rejects loopback, private, link-local, metadata, IPv6, malformed, credentialed, and blocked-port URLs", () => {
  const defaultPolicy = resolveTelemetryNetworkPolicyFromEnv({});
  assert.equal(defaultPolicy.mode, "hosted_saas");

  const blockedTargets = [
    // Loopback (IPv4, localhost, shorthand, integer, octal, hex, IPv6, IPv4-mapped IPv6)
    "http://127.0.0.1/health",
    "http://127.0.0.2:8080/health",
    "http://127.1/health",
    "http://127.0.1/health",
    "http://0177.0.0.1/health",
    "http://2130706433/health",
    "http://0x7f000001/health",
    "http://localhost/health",
    "http://sub.localhost:9090/metrics",
    "http://[::1]/health",
    "http://[0:0:0:0:0:0:0:1]/health",
    "http://[::ffff:127.0.0.1]/health",
    "http://[::ffff:7f00:1]/health",
    // Private RFC1918, CGNAT, documentation/benchmarking, IPv6 ULA
    "http://10.0.0.1/metrics",
    "http://172.16.0.1/metrics",
    "http://172.31.255.254/metrics",
    "http://192.168.1.1/metrics",
    "http://100.64.0.1/metrics",
    "http://[fc00::1]/metrics",
    "http://[fd12:3456:789a::1]/metrics",
    // Metadata, link-local, unspecified, multicast, broadcast, transition tunnels, zone IDs
    "http://169.254.169.254/latest/meta-data",
    "http://[::ffff:169.254.169.254]/latest",
    "http://[::ffff:a9fe:a9fe]/latest",
    "http://168.63.129.16/machine",
    "http://100.100.100.200/latest",
    "http://metadata.google.internal/computeMetadata/v1",
    "http://sub.metadata.google.internal/",
    "http://metadata/compute",
    "http://[fd00:ec2::254]/latest",
    "http://0.0.0.0/health",
    "http://[::]/health",
    "http://[fe80::1]/health",
    "http://[fe80::1%25eth0]/health",
    "http://[ff02::1]/health",
    "http://224.0.0.1/health",
    "http://255.255.255.255/health",
    "http://[2002:7f00:0001::]/health",
    "http://[64:ff9b::169.254.169.254]/health",
    "http://[2001:db8::1]/health",
    // Internal single-label & internal suffixes
    "http://prometheus:9090",
    "http://jaeger.internal:16686",
    "http://loki.local:3100",
    "http://prometheus.monitoring.svc.cluster.local:9090",
    // Sensitive non-telemetry infrastructure ports
    "https://metrics.example.com:22/health",
    "https://metrics.example.com:5432/health",
    "https://metrics.example.com:6379/health",
    "https://metrics.example.com:2375/containers/json",
    // Embedded credentials & unsupported schemes / malformed
    "https://user:pass@metrics.example.com/health",
    "ftp://metrics.example.com/health",
    "file:///etc/passwd",
    "gopher://127.0.0.1:6379/_INFO",
    "http://metrics.example.com\n/health",
    "not-a-url"
  ];

  for (const target of blockedTargets) {
    const result = validateTelemetryUrl(target, defaultPolicy, { rejectCredentials: true });
    assert.equal(result.valid, false, `Expected '${target}' to be rejected under hosted_saas`);
  }

  // Permitted public targets in hosted_saas
  for (const ok of [
    "https://metrics.example.com/health",
    "https://prometheus.example.com:9090",
    "https://jaeger.example.org:16686",
    "http://93.184.216.34/health"
  ]) {
    const result = validateTelemetryUrl(ok, defaultPolicy, { rejectCredentials: true });
    assert.equal(result.valid, true, `Expected '${ok}' to be allowed under hosted_saas, got ${result.reason}`);
  }
});

test("deployment policy configuration fails closed on invalid or empty configuration and never exposes unrestricted private access", () => {
  assert.throws(() => resolveTelemetryNetworkPolicyFromEnv({ CLOUDPILOT_TELEMETRY_NETWORK_MODE: "" }), /Invalid CLOUDPILOT_TELEMETRY_NETWORK_MODE/);
  assert.throws(() => resolveTelemetryNetworkPolicyFromEnv({ CLOUDPILOT_TELEMETRY_NETWORK_MODE: "permissive" }), /Invalid CLOUDPILOT_TELEMETRY_NETWORK_MODE/);
  assert.throws(() => resolveTelemetryNetworkPolicyFromEnv({ CLOUDPILOT_TELEMETRY_ALLOWED_PUBLIC_PORTS: "5432" }), /blocked infrastructure port/i);

  // Trusted local development with empty allowlist denies all local targets
  const emptyLocal = resolveTelemetryNetworkPolicyFromEnv({ CLOUDPILOT_TELEMETRY_NETWORK_MODE: "trusted_local_development" });
  assert.equal(validateTelemetryUrl("http://127.0.0.1:9090", emptyLocal).valid, false);
  assert.equal(validateTelemetryUrl("http://10.0.0.1:9090", emptyLocal).valid, false);

  // Reject unsafe local allowlist configs
  assert.throws(() => createTrustedLocalPolicy(["http://10.0.0.1:9090"]), /loopback host/);
  assert.throws(() => createTrustedLocalPolicy(["http://127.0.0.1:*"]), /Invalid/);
  assert.throws(() => createTrustedLocalPolicy(["http://127.0.0.1"]), /explicit port/);
  assert.throws(() => createTrustedLocalPolicy(["http://127.0.0.1:5432"]), /prohibited port/);

  // Trusted local development permits ONLY approved local origins
  const demoLocal = resolveTelemetryNetworkPolicyFromEnv({
    CLOUDPILOT_TELEMETRY_NETWORK_MODE: "trusted_local_development",
    CLOUDPILOT_TELEMETRY_ALLOWED_LOCAL_TARGETS: "http://127.0.0.1:4002,http://127.0.0.1:9090"
  });
  assert.equal(validateTelemetryUrl("http://127.0.0.1:4002/ready", demoLocal).valid, true);
  assert.equal(validateTelemetryUrl("http://127.0.0.1:9090/api/v1/query", demoLocal).valid, true);
  assert.equal(validateTelemetryUrl("http://127.0.0.1:8888/health", demoLocal).valid, false);
  assert.equal(validateTelemetryUrl("http://localhost:9090/api/v1/query", demoLocal).valid, false);
  assert.equal(validateTelemetryUrl("http://10.0.0.1:9090/api/v1/query", demoLocal).valid, false);
  assert.equal(validateTelemetryUrl("http://169.254.169.254/latest", demoLocal).valid, false);

  // Trusted self-hosted permits ONLY explicit private origins/CIDRs and blocks metadata/wildcards
  assert.throws(() => createTrustedSelfHostedPolicy(["*"]), /Wildcard/);
  assert.throws(() => createTrustedSelfHostedPolicy(["0.0.0.0/0:9090"]), /prefix between/);
  assert.throws(() => createTrustedSelfHostedPolicy(["0.0.0.0/8:9090"]), /prohibited/);
  assert.throws(() => createTrustedSelfHostedPolicy(["169.254.0.0/16:80"]), /prohibited|always-blocked/);
  assert.throws(() => createTrustedSelfHostedPolicy(["http://metadata.google.internal:80"]), /cannot be allowlisted/);

  const selfHosted = resolveTelemetryNetworkPolicyFromEnv({
    CLOUDPILOT_TELEMETRY_NETWORK_MODE: "trusted_self_hosted",
    CLOUDPILOT_TELEMETRY_ALLOWED_PRIVATE_TARGETS: "10.20.0.0/16:9090,https://loki.corp.internal:3100"
  });
  assert.equal(validateTelemetryUrl("http://10.20.5.12:9090/api/v1/query", selfHosted).valid, true);
  assert.equal(validateTelemetryUrl("https://loki.corp.internal:3100/loki/api/v1/query_range", selfHosted).valid, true);
  assert.equal(validateTelemetryUrl("http://10.99.5.12:9090/api/v1/query", selfHosted).valid, false);
  assert.equal(validateTelemetryUrl("http://192.168.1.50:9090/api/v1/query", selfHosted).valid, false);
  assert.equal(validateTelemetryUrl("http://169.254.169.254/latest", selfHosted).valid, false);
});

test("guarded transport rejects unsafe or mixed DNS results before connecting and stops DNS rebinding / TOCTOU", async () => {
  let serverHits = 0;
  await withHttpServer((_req, res) => {
    serverHits += 1;
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
  }, async (_url, port) => {
    // 1. Mixed DNS (public + metadata) fails closed in hosted_saas before socket open
    const mixedDns: TelemetryDnsResolver = async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "169.254.169.254", family: 4 }
    ];
    const saasFetch = createGuardedTelemetryFetch(createHostedSaasPolicy([80, 443, port]), { dnsResolver: mixedDns });
    await assert.rejects(
      saasFetch(`http://mixed.example.com:${port}/health`),
      (err: unknown) => err instanceof TelemetryNetworkPolicyError && err.diagnosticCode === "SSRF_BLOCKED" && !err.message.includes("169.254")
    );
    assert.equal(serverHits, 0);

    // 2. Single-lookup pinned socket prevents mid-request DNS rebinding TOCTOU:
    // dnsResolver returns 127.0.0.1 (allowed in strictSelfHosted for specific port & 127.0.0.1/32),
    // and returns 127.0.0.2 on a subsequent resolution. Guarded transport resolves once and pins!
    let dnsCalls = 0;
    const rebindingDns: TelemetryDnsResolver = async () => {
      dnsCalls += 1;
      if (dnsCalls === 1) return [{ address: "127.0.0.1", family: 4 }];
      return [{ address: "127.0.0.2", family: 4 }];
    };
    const strictSelfHosted = createTrustedSelfHostedPolicy([`127.0.0.1/32:${port}`], [80, 443, port]);
    const guarded = createGuardedTelemetryFetch(strictSelfHosted, { dnsResolver: rebindingDns });

    const firstRes = await guarded(`http://rebind.example.com:${port}/health`);
    assert.equal(firstRes.status, 200);
    assert.equal(dnsCalls, 1, "Single request must perform exactly one DNS resolution and pin the validated IP");
    assert.equal(serverHits, 1);

    // Second request observes rebinding to unapproved 127.0.0.2 -> rejected before socket connect
    await assert.rejects(
      guarded(`http://rebind.example.com:${port}/health`),
      (err: unknown) => err instanceof TelemetryNetworkPolicyError && err.diagnosticCode === "SSRF_BLOCKED"
    );
    assert.equal(serverHits, 1);
  });
});

test("guarded transport ignores HTTP_PROXY/HTTPS_PROXY, revalidates/blocks redirects, and enforces timeouts and byte limits", async () => {
  let proxyHits = 0;
  let redirectTargetHits = 0;
  let targetHits = 0;

  await withHttpServer((_req, res) => {
    proxyHits += 1;
    res.writeHead(200);
    res.end("proxy-trap");
  }, async (proxyUrl) => {
    await withHttpServer((_req, res) => {
      redirectTargetHits += 1;
      res.writeHead(200);
      res.end("unapproved-redirect-target");
    }, async (unapprovedUrl) => {
      await withHttpServer((req, res) => {
        targetHits += 1;
        if (req.url === "/ok") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "ok" }));
          return;
        }
        if (req.url === "/redirect-unapproved") {
          res.writeHead(302, { location: unapprovedUrl });
          res.end();
          return;
        }
        if (req.url === "/slow") {
          setTimeout(() => {
            if (!res.destroyed) {
              res.writeHead(200);
              res.end("too-late");
            }
          }, 500);
          return;
        }
        if (req.url === "/huge") {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("A".repeat(4096));
        }
      }, async (targetUrl, _targetPort) => {
        const prevHttpProxy = process.env.HTTP_PROXY;
        const prevHttpsProxy = process.env.HTTPS_PROXY;
        process.env.HTTP_PROXY = proxyUrl;
        process.env.HTTPS_PROXY = proxyUrl;
        try {
          const policy = createTrustedLocalPolicy([targetUrl]);
          const guardedFetch = createGuardedTelemetryFetch(policy, { timeoutMs: 80, maxResponseBytes: 512 });

          // 1. Proxy env vars are bypassed
          const okRes = await guardedFetch(`${targetUrl}/ok`);
          assert.equal(okRes.status, 200);
          assert.equal(proxyHits, 0);
          assert.equal(targetHits, 1);

          // 2. Manual redirect revalidation inside inspectHealthCheck rejects redirect to unapproved port
          const healthEvidence = await inspectHealthCheck({
            baseUrl: targetUrl,
            requirement: { id: "h-redir", signal: "health", kind: "http", endpoint: "/redirect-unapproved" },
            telemetryNetworkPolicy: policy,
            fetchImpl: guardedFetch
          });
          assert.equal(healthEvidence.available, false);
          assert.equal(healthEvidence.diagnostics[0]?.code, "SSRF_BLOCKED");
          assert.equal(redirectTargetHits, 0);

          // 3. Prometheus metrics reject redirects rather than following them
          const promRes = await collectPrometheusRequestMetricEvidence({
            baseUrl: `${targetUrl}/redirect-unapproved`,
            requirement: {
              id: "m-redir",
              serviceName: "svc",
              metricName: "http_requests_total",
              route: "/",
              minimumCount: 1,
              maxEvidenceAgeMs: 60_000
            },
            collectionWindowSeconds: 60,
            timeoutMs: 200,
            telemetryNetworkPolicy: policy,
            fetchImpl: guardedFetch
          });
          assert.equal(promRes.available, false);
          assert.equal(redirectTargetHits, 0);

          // 4. Timeout enforced
          const timeoutEv = await inspectHealthCheck({
            baseUrl: targetUrl,
            requirement: { id: "h-slow", signal: "health", kind: "http", endpoint: "/slow" },
            timeoutMs: 50,
            telemetryNetworkPolicy: policy,
            fetchImpl: createGuardedTelemetryFetch(policy, { timeoutMs: 50 })
          });
          assert.equal(timeoutEv.available, false);
          assert.equal(timeoutEv.diagnostics[0]?.code, "PROBE_TIMEOUT");

          // 5. Response size limit enforced
          const hugeEv = await inspectHealthCheck({
            baseUrl: targetUrl,
            requirement: { id: "h-huge", signal: "health", kind: "http", endpoint: "/huge" },
            maxResponseBytes: 512,
            telemetryNetworkPolicy: policy,
            fetchImpl: createGuardedTelemetryFetch(policy, { maxResponseBytes: 512 })
          });
          assert.equal(hugeEv.available, false);
          assert.equal(hugeEv.diagnostics[0]?.code, "RESPONSE_TOO_LARGE");
        } finally {
          if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY;
          else process.env.HTTP_PROXY = prevHttpProxy;
          if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
          else process.env.HTTPS_PROXY = prevHttpsProxy;
        }
      });
    });
  });
});

test("all five telemetry inspectors enforce hosted_saas policy and preserve unknown evidence semantics without gaps", async () => {
  let networkAttempts = 0;
  const unexpectedFetch: typeof fetch = async () => {
    networkAttempts += 1;
    throw new Error("Should not attempt outbound fetch for policy-blocked targets");
  };

  const blockedTarget = "http://127.0.0.1:9090";

  const metricEvidence = await inspectMetric({
    baseUrl: blockedTarget,
    requirement: { id: "req-metric", signal: "metric", metricName: "requests_total", dimensions: [] },
    telemetryNetworkPolicy: HOSTED_SAAS_POLICY,
    fetchImpl: unexpectedFetch
  });
  const healthEvidence = await inspectHealthCheck({
    baseUrl: "http://169.254.169.254",
    requirement: { id: "req-health", signal: "health", kind: "http", endpoint: "/latest/meta-data" },
    telemetryNetworkPolicy: HOSTED_SAAS_POLICY,
    fetchImpl: unexpectedFetch
  });
  const traceEvidence = await inspectTrace({
    requirement: { id: "req-trace", signal: "trace", serviceName: "demo" },
    backendUrl: "http://10.0.0.15:16686",
    telemetryNetworkPolicy: HOSTED_SAAS_POLICY,
    fetchImpl: unexpectedFetch
  });
  const logEvidence = await inspectLog({
    requirement: { id: "req-log", signal: "log", fields: ["timestamp", "level"] },
    backendUrl: "http://localhost:3100",
    telemetryNetworkPolicy: HOSTED_SAAS_POLICY,
    fetchImpl: unexpectedFetch
  });
  const alertEvidence = await inspectAlert({
    requirement: { id: "req-alert", signal: "alert", associatedSignal: "health", condition: "up == 0", severity: "warning" },
    backendUrl: blockedTarget,
    telemetryNetworkPolicy: HOSTED_SAAS_POLICY,
    fetchImpl: unexpectedFetch
  });

  assert.equal(networkAttempts, 0);
  for (const ev of [metricEvidence, healthEvidence, traceEvidence, logEvidence, alertEvidence]) {
    assert.equal(ev.available, false);
    assert.equal(ev.complete, false);
    assert.equal(ev.diagnostics[0]?.code, "SSRF_BLOCKED");
  }

  const findings = evaluateExpectedObservabilityModel(
    {
      schemaVersion: "cloudpilot.expected-observability.v1",
      serviceId: "demo",
      requirements: [
        { id: "req-metric", signal: "metric", metricName: "requests_total", dimensions: [] },
        { id: "req-health", signal: "health", kind: "http", endpoint: "/latest/meta-data" },
        { id: "req-trace", signal: "trace", serviceName: "demo" },
        { id: "req-log", signal: "log", fields: ["timestamp", "level"] },
        { id: "req-alert", signal: "alert", associatedSignal: "health", condition: "up == 0", severity: "warning" }
      ]
    },
    [metricEvidence, healthEvidence, traceEvidence, logEvidence, alertEvidence],
    { maxHealthEvidenceAgeMs: 60_000 }
  );

  assert.equal(findings.length, 5);
  for (const finding of findings) {
    assert.equal(finding.outcome, "unknown", `Expected blocked ${finding.signal} finding to stay unknown, got ${finding.outcome}`);
    assert.match(finding.observed, /blocked by deployment network security policy/i);
    assert.match(finding.reason, /does not indicate missing instrumentation/i);
  }
});
