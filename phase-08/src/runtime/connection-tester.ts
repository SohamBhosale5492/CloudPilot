import {
  createGuardedTelemetryFetch,
  resolveTelemetryNetworkPolicyFromEnv,
  validateTelemetryUrl,
  type TelemetryDnsResolver,
  type TelemetryNetworkPolicy
} from "../../../phase-01/demo-service/src/telemetry-network-policy.js";

export type ConnectionTestStatus =
  | "not_configured"
  | "connection_successful"
  | "authentication_required"
  | "unreachable"
  | "network_policy_blocked"
  | "unexpected_response"
  | "connected_no_recent_telemetry"
  | "runtime_verified";

export interface TargetConnectionTestResult {
  targetKey: string;
  signal: "health" | "metric" | "log" | "trace" | "alert";
  url?: string;
  status: ConnectionTestStatus;
  httpStatus?: number;
  message: string;
  checkedAt: string;
}

export interface DirectConnectionTestOptions {
  policy?: TelemetryNetworkPolicy;
  dnsResolver?: TelemetryDnsResolver;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

function classifyFailure(err: unknown): { status: ConnectionTestStatus; message: string } {
  const msg = err instanceof Error ? err.message : String(err);
  if (/policy|blocked|metadata|loopback|private|redirect|credential|host|scheme|port/i.test(msg)) {
    return { status: "network_policy_blocked", message: "Blocked by telemetry network security policy." };
  }
  return { status: "unreachable", message: "Target endpoint could not be reached or timed out." };
}

async function probeTarget(
  targetKey: string,
  signal: TargetConnectionTestResult["signal"],
  baseUrl: string | undefined,
  probePath: string,
  options: DirectConnectionTestOptions,
  validateJson?: (data: unknown) => { status: ConnectionTestStatus; message: string }
): Promise<TargetConnectionTestResult> {
  const checkedAt = new Date().toISOString();
  if (!baseUrl || !baseUrl.trim()) {
    return { targetKey, signal, status: "not_configured", message: "Not configured.", checkedAt };
  }
  const policy = options.policy ?? resolveTelemetryNetworkPolicyFromEnv();
  const validated = validateTelemetryUrl(baseUrl.trim(), policy, {
    rejectCredentials: true,
    rejectSensitiveQueryParams: true
  });
  if (!validated.valid || !validated.sanitizedUrl) {
    return {
      targetKey,
      signal,
      status: "network_policy_blocked",
      message: validated.reason ?? "Blocked by telemetry network policy.",
      checkedAt
    };
  }
  const cleanBase = validated.sanitizedUrl.replace(/\/+$/, "");
  const probeUrl = `${cleanBase}${probePath.startsWith("/") ? probePath : `/${probePath}`}`;
  const guardedFetch = options.fetchImpl ?? createGuardedTelemetryFetch(policy, {
    dnsResolver: options.dnsResolver,
    timeoutMs: options.timeoutMs ?? 6000
  });

  try {
    const res = await guardedFetch(probeUrl, { method: "GET" });
    if (res.status === 401 || res.status === 403) {
      return {
        targetKey,
        signal,
        url: cleanBase,
        status: "authentication_required",
        httpStatus: res.status,
        message: `Endpoint responded with HTTP ${res.status}; authentication credentials are required.`,
        checkedAt
      };
    }
    if (res.status < 200 || res.status >= 300) {
      return {
        targetKey,
        signal,
        url: cleanBase,
        status: "unexpected_response",
        httpStatus: res.status,
        message: `Endpoint responded with unexpected HTTP ${res.status}.`,
        checkedAt
      };
    }
    if (validateJson) {
      let data: unknown;
      try {
        data = await res.json();
      } catch {
        return {
          targetKey,
          signal,
          url: cleanBase,
          status: "unexpected_response",
          httpStatus: res.status,
          message: "Endpoint returned HTTP 200 but response was not valid JSON.",
          checkedAt
        };
      }
      const assessed = validateJson(data);
      return {
        targetKey,
        signal,
        url: cleanBase,
        status: assessed.status,
        httpStatus: res.status,
        message: assessed.message,
        checkedAt
      };
    }
    return {
      targetKey,
      signal,
      url: cleanBase,
      status: "connection_successful",
      httpStatus: res.status,
      message: `Connected (HTTP ${res.status}). Run a scan to verify expected observability requirements.`,
      checkedAt
    };
  } catch (error) {
    const classified = classifyFailure(error);
    return {
      targetKey,
      signal,
      url: cleanBase,
      status: classified.status,
      message: classified.message,
      checkedAt
    };
  }
}

export async function testDirectTelemetryConnections(
  targetConfig: {
    prometheusBaseUrl?: string;
    healthBaseUrl?: string;
    serviceHealthUrls?: Record<string, string>;
    traceBackendUrl?: string;
    logBackendUrl?: string;
    alertBackendUrl?: string;
  },
  options: DirectConnectionTestOptions = {}
): Promise<Record<string, TargetConnectionTestResult>> {
  const tasks: Array<Promise<TargetConnectionTestResult>> = [
    probeTarget("health", "health", targetConfig.healthBaseUrl, "/health", options),
    probeTarget(
      "prometheus",
      "metric",
      targetConfig.prometheusBaseUrl,
      "/api/v1/query?query=up",
      options,
      (data) => {
        const rec = data as { status?: string; data?: { result?: unknown[] } };
        if (rec?.status !== "success" || !Array.isArray(rec.data?.result)) {
          return { status: "unexpected_response", message: "Unexpected Prometheus API response format." };
        }
        if (rec.data.result.length === 0) {
          return { status: "connected_no_recent_telemetry", message: "Connected to Prometheus, but no active series matched query `up`." };
        }
        return { status: "connection_successful", message: `Connected to Prometheus (${rec.data.result.length} active target series).` };
      }
    ),
    probeTarget(
      "loki",
      "log",
      targetConfig.logBackendUrl,
      "/loki/api/v1/labels",
      options,
      (data) => {
        const rec = data as { status?: string; data?: unknown[] };
        if (rec?.status !== "success" || !Array.isArray(rec.data)) {
          return { status: "unexpected_response", message: "Unexpected Loki API response format." };
        }
        if (rec.data.length === 0) {
          return { status: "connected_no_recent_telemetry", message: "Connected to Loki, but no log stream labels are present yet." };
        }
        return { status: "connection_successful", message: `Connected to Loki (${rec.data.length} log label(s) available).` };
      }
    ),
    probeTarget(
      "jaeger",
      "trace",
      targetConfig.traceBackendUrl,
      "/api/services",
      options,
      (data) => {
        const rec = data as { data?: unknown[] };
        if (!Array.isArray(rec?.data)) {
          return { status: "unexpected_response", message: "Unexpected Jaeger API response format." };
        }
        if (rec.data.length === 0) {
          return { status: "connected_no_recent_telemetry", message: "Connected to Jaeger, but no traced services have reported spans yet." };
        }
        return { status: "connection_successful", message: `Connected to Jaeger (${rec.data.length} traced service(s) found).` };
      }
    ),
    probeTarget(
      "alert",
      "alert",
      targetConfig.alertBackendUrl ?? targetConfig.prometheusBaseUrl,
      "/api/v1/rules",
      options,
      (data) => {
        const rec = data as { status?: string; data?: { groups?: unknown[] } };
        if (rec?.status !== "success" || !Array.isArray(rec.data?.groups)) {
          return { status: "unexpected_response", message: "Unexpected Prometheus rules API response format." };
        }
        if (rec.data.groups.length === 0) {
          return { status: "connected_no_recent_telemetry", message: "Connected to rules API, but no alert rule groups are loaded." };
        }
        return { status: "connection_successful", message: `Connected to alert rules API (${rec.data.groups.length} rule group(s)).` };
      }
    )
  ];

  if (targetConfig.serviceHealthUrls) {
    for (const [svc, url] of Object.entries(targetConfig.serviceHealthUrls)) {
      tasks.push(probeTarget(`health:${svc}`, "health", url, "/health", options));
    }
  }

  const results = await Promise.all(tasks);
  return Object.fromEntries(results.map((r) => [r.targetKey, r]));
}
