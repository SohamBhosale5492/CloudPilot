import type {
  ExpectedAlertRequirement,
  ExpectedHealthCheckRequirement,
  ExpectedLogRequirement,
  ExpectedMetricRequirement,
  ExpectedRequirement,
  ExpectedTraceRequirement
} from "./expected-observability";
import type { MetricSample, MetricSeriesDiagnosticState, RequestMetricRequirement, TelemetryEvidence } from "./evaluation";
import { collectPrometheusRequestMetricEvidence } from "./prometheus-evidence";
import {
  DEFAULT_PUBLIC_TELEMETRY_PORTS,
  HOSTED_SAAS_POLICY,
  TelemetryNetworkPolicyError,
  createGuardedTelemetryFetch,
  validateTelemetryUrl,
  type TelemetryDnsResolver,
  type TelemetryNetworkPolicy,
  type TelemetryPrivateCidrRule
} from "./telemetry-network-policy";

export type InspectorSignal = "metric" | "log" | "trace" | "health" | "alert";
export type InspectorDiagnosticSeverity = "info" | "warning" | "error";

export type InspectorDiagnosticCode =
  | "BACKEND_UNCONFIGURED"
  | "UNSUPPORTED_ADAPTER"
  | "TARGET_INVALID"
  | "PROBE_TIMEOUT"
  | "PROBE_FAILED"
  | "SSRF_BLOCKED"
  | "RESPONSE_TOO_LARGE"
  | "STATUS_ERROR"
  | "SCRAPE_INCOMPLETE"
  | "METRIC_UNAVAILABLE"
  | "REDIRECT_LIMIT_EXCEEDED"
  | "REDIRECT_DISALLOWED";

export interface InspectorDiagnostic {
  code: InspectorDiagnosticCode;
  severity: InspectorDiagnosticSeverity;
  message: string;
  path?: string;
}

export interface InspectorProvenance {
  target: string;
  adapter: string;
  source?: string;
}

export interface InspectorEvidence<T = unknown> {
  signal: InspectorSignal;
  requirementId: string;
  collectedAt: string;
  available: boolean;
  complete: boolean;
  provenance: InspectorProvenance;
  data?: T;
  diagnostics: InspectorDiagnostic[];
}

export interface HealthEvidenceData {
  endpoint: string;
  statusCode?: number;
  statusText?: string;
  latencyMs?: number;
  probeOutcome: "healthy" | "unhealthy" | "error" | "timeout";
}

export interface MetricEvidenceData {
  samples: MetricSample[];
  source: TelemetryEvidence["source"];
  seriesState?: MetricSeriesDiagnosticState;
  rawSeriesCount?: number;
  diagnosticReason?: string;
}

export interface UnconfiguredEvidenceData {
  reason: string;
}

export interface TraceEvidenceData {
  serviceName: string;
  traceCount: number;
}

export interface AlertRuleMatch {
  name: string;
  group: string;
  state: string;
  health: string;
  query: string;
  activeAlerts?: number;
  lastEvaluation?: string;
}

export interface AlertEvidenceData {
  matchedRules: AlertRuleMatch[];
  totalLoadedRules: number;
  ruleHealthy: boolean;
  firingAlertCount?: number;
}

export interface LogEvidenceData {
  totalEntries: number;
  validJsonEntries: number;
  observedFields: string[];
  missingFields: string[];
  serviceName?: string;
  serviceLabel?: string;
}

export interface HealthInspectorOptions {
  baseUrl: string;
  requirement: ExpectedHealthCheckRequirement;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxRedirects?: number;
  allowPrivateIps?: boolean;
  telemetryNetworkPolicy?: TelemetryNetworkPolicy;
  dnsResolver?: TelemetryDnsResolver;
  collectedAt?: Date;
  fetchImpl?: typeof fetch;
}

export interface MetricInspectorOptions {
  baseUrl: string;
  requirement: ExpectedMetricRequirement | RequestMetricRequirement;
  serviceName?: string;
  route?: string;
  method?: string;
  minimumCount?: number;
  maxEvidenceAgeMs?: number;
  collectionWindowSeconds?: number;
  timeoutMs?: number;
  maxResponseBytes?: number;
  scrapeStepSeconds?: number;
  allowPrivateIps?: boolean;
  telemetryNetworkPolicy?: TelemetryNetworkPolicy;
  dnsResolver?: TelemetryDnsResolver;
  evaluatedAt?: Date;
  collectedAt?: Date;
  fetchImpl?: typeof fetch;
}

export interface TraceInspectorOptions {
  requirement: ExpectedTraceRequirement;
  backendUrl?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  allowPrivateIps?: boolean;
  telemetryNetworkPolicy?: TelemetryNetworkPolicy;
  dnsResolver?: TelemetryDnsResolver;
  fetchImpl?: typeof fetch;
  collectedAt?: Date;
}

export interface LogInspectorOptions {
  requirement: ExpectedLogRequirement;
  backendUrl?: string;
  serviceName?: string;
  serviceLabel?: string;
  lookbackMinutes?: number;
  timeoutMs?: number;
  maxResponseBytes?: number;
  allowPrivateIps?: boolean;
  telemetryNetworkPolicy?: TelemetryNetworkPolicy;
  dnsResolver?: TelemetryDnsResolver;
  fetchImpl?: typeof fetch;
  collectedAt?: Date;
}

export interface AlertInspectorOptions {
  requirement: ExpectedAlertRequirement;
  backendUrl?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  allowPrivateIps?: boolean;
  telemetryNetworkPolicy?: TelemetryNetworkPolicy;
  dnsResolver?: TelemetryDnsResolver;
  fetchImpl?: typeof fetch;
  collectedAt?: Date;
}

export interface InspectorConfiguration {
  prometheusBaseUrl?: string;
  healthBaseUrl?: string;
  traceBackendUrl?: string;
  logBackendUrl?: string;
  logServiceLabel?: string;
  logServiceName?: string;
  alertBackendUrl?: string;
  timeoutMs?: number;
  collectionWindowSeconds?: number;
  maxResponseBytes?: number;
  maxRedirects?: number;
  allowPrivateIps?: boolean;
  telemetryNetworkPolicy?: TelemetryNetworkPolicy;
  dnsResolver?: TelemetryDnsResolver;
  fetchImpl?: typeof fetch;
  metricConfigs?: Record<string, {
    serviceName: string;
    route: string;
    method?: string;
    minimumCount?: number;
    maxEvidenceAgeMs?: number;
  }>;
  collectedAt?: Date;
  evaluatedAt?: Date;
}

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024;
const DEFAULT_MAX_REDIRECTS = 3;

const SENSITIVE_QUERY_PATTERNS = [
  "token",
  "secret",
  "key",
  "auth",
  "pass",
  "pwd",
  "credential",
  "sig",
  "session",
  "bearer"
];

interface UrlValidationResult {
  valid: boolean;
  sanitizedUrl?: string;
  reason?: string;
  diagnosticCode?: InspectorDiagnosticCode;
}

export interface UrlValidationOptions {
  allowPrivateIps?: boolean;
  telemetryNetworkPolicy?: TelemetryNetworkPolicy;
  rejectCredentials?: boolean;
}

const LEGACY_TEST_PRIVATE_PORTS = new Set([80, 443, 3000, 3001, 3100, 4000, 4001, 4002, 8000, 8080, 8443, 9090, 9999, 16686]);

function createLegacyCompatiblePrivatePolicy(): TelemetryNetworkPolicy {
  const cidrRules: TelemetryPrivateCidrRule[] = [];
  for (const port of LEGACY_TEST_PRIVATE_PORTS) {
    cidrRules.push(
      { cidr: "127.0.0.0/8", family: 4, network: 0x7f000000n, prefixLength: 8, port },
      { cidr: "10.0.0.0/8", family: 4, network: 0x0a000000n, prefixLength: 8, port },
      { cidr: "172.16.0.0/12", family: 4, network: 0xac100000n, prefixLength: 12, port },
      { cidr: "192.168.0.0/16", family: 4, network: 0xc0a80000n, prefixLength: 16, port },
      { cidr: "::1/128", family: 6, network: 1n, prefixLength: 128, port }
    );
  }
  const localOrigins = new Set<string>();
  for (const port of LEGACY_TEST_PRIVATE_PORTS) {
    localOrigins.add(`http://localhost:${port}`);
    localOrigins.add(`https://localhost:${port}`);
    localOrigins.add(`http://127.0.0.1:${port}`);
    localOrigins.add(`https://127.0.0.1:${port}`);
    localOrigins.add(`http://[::1]:${port}`);
    localOrigins.add(`https://[::1]:${port}`);
  }
  return Object.freeze({
    mode: "trusted_self_hosted",
    allowedLocalOrigins: localOrigins,
    allowedPrivateOrigins: localOrigins,
    allowedPrivateCidrs: cidrRules,
    allowedPublicPorts: new Set([...DEFAULT_PUBLIC_TELEMETRY_PORTS, ...LEGACY_TEST_PRIVATE_PORTS])
  });
}

function resolveEffectivePolicy(options?: {
  telemetryNetworkPolicy?: TelemetryNetworkPolicy;
  allowPrivateIps?: boolean;
}): TelemetryNetworkPolicy {
  if (options?.telemetryNetworkPolicy) {
    return options.telemetryNetworkPolicy;
  }
  if (options?.allowPrivateIps) {
    return createLegacyCompatiblePrivatePolicy();
  }
  return HOSTED_SAAS_POLICY;
}

export function validateAndSanitizeUrl(rawUrl: string, options: UrlValidationOptions = {}): UrlValidationResult {
  const policy = resolveEffectivePolicy(options);
  const result = validateTelemetryUrl(rawUrl, policy, {
    rejectCredentials: options.rejectCredentials ?? false
  });
  return {
    valid: result.valid,
    sanitizedUrl: result.sanitizedUrl,
    reason: result.reason,
    diagnosticCode: result.diagnosticCode
  };
}

export async function inspectHealthCheck(options: HealthInspectorOptions): Promise<InspectorEvidence<HealthEvidenceData>> {
  const requirementId = options?.requirement?.id ?? "<unknown>";
  const endpoint = options?.requirement?.endpoint ?? "/";
  const now = options?.collectedAt ?? new Date();
  const collectedAt = now.toISOString();
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options?.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const maxRedirects = options?.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const policy = resolveEffectivePolicy(options);
  const fetchImpl = options?.fetchImpl ?? createGuardedTelemetryFetch(policy, {
    timeoutMs,
    maxResponseBytes: maxBytes,
    dnsResolver: options?.dnsResolver
  });

  const resolvedUrl = resolveEndpoint(options?.baseUrl, endpoint);
  const validation = validateTelemetryUrl(resolvedUrl, policy, { rejectCredentials: true });

  if (!validation.valid || !validation.sanitizedUrl) {
    return {
      signal: "health",
      requirementId,
      collectedAt,
      available: false,
      complete: false,
      provenance: {
        target: validation.sanitizedUrl ?? "<invalid-url>",
        adapter: "http-health-probe"
      },
      data: {
        endpoint,
        probeOutcome: "error"
      },
      diagnostics: [
        {
          code: validation.diagnosticCode ?? "TARGET_INVALID",
          severity: "error",
          message: validation.reason ?? "Invalid target URL."
        }
      ]
    };
  }

  const targetUrl = validation.sanitizedUrl;
  let currentUrl = targetUrl;
  let redirectsRemaining = maxRedirects;
  const startTime = Date.now();

  const controller = new AbortController();
  const timeoutTimer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    while (true) {
      const response = await fetchImpl(currentUrl, {
        method: "GET",
        signal: controller.signal,
        redirect: "manual"
      });

      if (response.status >= 300 && response.status < 400) {
        if (maxRedirects === 0) {
          clearTimeout(timeoutTimer);
          return {
            signal: "health",
            requirementId,
            collectedAt,
            available: true,
            complete: false,
            provenance: { target: currentUrl, adapter: "http-health-probe" },
            data: {
              endpoint,
              statusCode: response.status,
              statusText: response.statusText,
              latencyMs: Date.now() - startTime,
              probeOutcome: "unhealthy"
            },
            diagnostics: [
              {
                code: "REDIRECT_DISALLOWED",
                severity: "warning",
                message: `Redirect received (${response.status}) but redirects are disallowed.`
              }
            ]
          };
        }

        const locationHeader = response.headers.get("location");
        if (!locationHeader) {
          clearTimeout(timeoutTimer);
          return {
            signal: "health",
            requirementId,
            collectedAt,
            available: true,
            complete: false,
            provenance: { target: currentUrl, adapter: "http-health-probe" },
            data: {
              endpoint,
              statusCode: response.status,
              statusText: response.statusText,
              latencyMs: Date.now() - startTime,
              probeOutcome: "error"
            },
            diagnostics: [
              {
                code: "STATUS_ERROR",
                severity: "error",
                message: "Redirect response missing Location header."
              }
            ]
          };
        }

        redirectsRemaining -= 1;
        if (redirectsRemaining < 0) {
          clearTimeout(timeoutTimer);
          return {
            signal: "health",
            requirementId,
            collectedAt,
            available: false,
            complete: false,
            provenance: { target: currentUrl, adapter: "http-health-probe" },
            data: {
              endpoint,
              statusCode: response.status,
              statusText: response.statusText,
              latencyMs: Date.now() - startTime,
              probeOutcome: "error"
            },
            diagnostics: [
              {
                code: "REDIRECT_LIMIT_EXCEEDED",
                severity: "error",
                message: `Exceeded maximum redirect limit of ${maxRedirects}.`
              }
            ]
          };
        }

        const nextResolved = new URL(locationHeader, currentUrl).toString();
        const nextValidation = validateTelemetryUrl(nextResolved, policy, { rejectCredentials: true });
        if (!nextValidation.valid || !nextValidation.sanitizedUrl) {
          clearTimeout(timeoutTimer);
          return {
            signal: "health",
            requirementId,
            collectedAt,
            available: false,
            complete: false,
            provenance: { target: nextValidation.sanitizedUrl ?? nextResolved, adapter: "http-health-probe" },
            data: {
              endpoint,
              probeOutcome: "error"
            },
            diagnostics: [
              {
                code: nextValidation.diagnosticCode ?? "SSRF_BLOCKED",
                severity: "error",
                message: nextValidation.reason ?? "Redirect destination rejected by security policy."
              }
            ]
          };
        }

        currentUrl = nextValidation.sanitizedUrl;
        continue;
      }

      const latencyMs = Date.now() - startTime;
      const sizeCheck = await readBoundedBody(response, maxBytes);
      clearTimeout(timeoutTimer);

      if (!sizeCheck.ok) {
        return {
          signal: "health",
          requirementId,
          collectedAt,
          available: true,
          complete: false,
          provenance: { target: currentUrl, adapter: "http-health-probe" },
          data: {
            endpoint,
            statusCode: response.status,
            statusText: response.statusText,
            latencyMs,
            probeOutcome: "error"
          },
          diagnostics: [
            {
              code: "RESPONSE_TOO_LARGE",
              severity: "warning",
              message: `Response body exceeded bounded limit of ${maxBytes} bytes.`
            }
          ]
        };
      }

      const is2xx = response.status >= 200 && response.status < 300;
      const isDefiniteNotFound = response.status === 404;
      const diagnostics: InspectorDiagnostic[] = [];
      if (!is2xx) {
        diagnostics.push({
          code: "STATUS_ERROR",
          severity: "warning",
          message: `Health probe returned non-2xx status code ${response.status}.`
        });
      }

      return {
        signal: "health",
        requirementId,
        collectedAt,
        available: true,
        complete: is2xx || isDefiniteNotFound,
        provenance: { target: currentUrl, adapter: "http-health-probe" },
        data: {
          endpoint,
          statusCode: response.status,
          statusText: response.statusText,
          latencyMs,
          probeOutcome: is2xx ? "healthy" : "unhealthy"
        },
        diagnostics
      };
    }
  } catch (error: unknown) {
    clearTimeout(timeoutTimer);
    const latencyMs = Date.now() - startTime;
    if (error instanceof TelemetryNetworkPolicyError) {
      return {
        signal: "health",
        requirementId,
        collectedAt,
        available: false,
        complete: false,
        provenance: { target: currentUrl, adapter: "http-health-probe" },
        data: {
          endpoint,
          latencyMs,
          probeOutcome: error.diagnosticCode === "PROBE_TIMEOUT" ? "timeout" : "error"
        },
        diagnostics: [
          {
            code: error.diagnosticCode,
            severity: "error",
            message: error.message
          }
        ]
      };
    }
    const isTimeout = error instanceof Error && (error.name === "AbortError" || error.message.includes("aborted"));

    return {
      signal: "health",
      requirementId,
      collectedAt,
      available: false,
      complete: false,
      provenance: { target: currentUrl, adapter: "http-health-probe" },
      data: {
        endpoint,
        latencyMs,
        probeOutcome: isTimeout ? "timeout" : "error"
      },
      diagnostics: [
        {
          code: isTimeout ? "PROBE_TIMEOUT" : "PROBE_FAILED",
          severity: "error",
          message: isTimeout
            ? `Health probe timed out after ${timeoutMs}ms.`
            : "Health probe network request failed."
        }
      ]
    };
  }
}

export async function inspectMetric(options: MetricInspectorOptions): Promise<InspectorEvidence<MetricEvidenceData>> {
  const requirement = options?.requirement;
  const requirementId = requirement?.id ?? "<unknown>";
  const now = options?.collectedAt ?? new Date();
  const collectedAt = now.toISOString();
  const policy = resolveEffectivePolicy(options);

  const validation = validateTelemetryUrl(options?.baseUrl, policy, { rejectCredentials: true });
  if (!validation.valid || !validation.sanitizedUrl) {
    return {
      signal: "metric",
      requirementId,
      collectedAt,
      available: false,
      complete: false,
      provenance: {
        target: validation.sanitizedUrl ?? "<invalid-url>",
        adapter: "prometheus"
      },
      diagnostics: [
        {
          code: validation.diagnosticCode ?? "TARGET_INVALID",
          severity: "error",
          message: validation.reason ?? "Invalid Prometheus base URL."
        }
      ]
    };
  }

  const targetUrl = validation.sanitizedUrl;

  const requestRequirement: RequestMetricRequirement = isRequestMetricRequirement(requirement)
    ? requirement
    : {
        id: requirement.id,
        serviceName: options?.serviceName ?? "demo-service",
        metricName: requirement.metricName,
        route: options?.route ?? "/api/demo",
        method: options?.method,
        minimumCount: options?.minimumCount ?? 1,
        maxEvidenceAgeMs: options?.maxEvidenceAgeMs ?? 60_000
      };

  const telemetryEvidence = await collectPrometheusRequestMetricEvidence({
    baseUrl: targetUrl,
    requirement: requestRequirement,
    collectionWindowSeconds: options?.collectionWindowSeconds ?? 60,
    timeoutMs: options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxResponseBytes: options?.maxResponseBytes,
    evaluatedAt: options?.evaluatedAt ?? now,
    collectedAt: options?.collectedAt ?? now,
    scrapeStepSeconds: options?.scrapeStepSeconds,
    telemetryNetworkPolicy: policy,
    dnsResolver: options?.dnsResolver,
    fetchImpl: options?.fetchImpl
  });

  const diagnostics: InspectorDiagnostic[] = [];

  if (!telemetryEvidence.available) {
    const code = telemetryEvidence.diagnosticCode;
    if (code === "SSRF_BLOCKED" || code === "REDIRECT_DISALLOWED" || code === "PROBE_TIMEOUT" || code === "RESPONSE_TOO_LARGE") {
      diagnostics.push({
        code,
        severity: "error",
        message: telemetryEvidence.diagnosticReason ?? "Prometheus query blocked by telemetry network security policy."
      });
    } else {
      diagnostics.push({
        code: "METRIC_UNAVAILABLE",
        severity: "warning",
        message: telemetryEvidence.diagnosticReason ?? "Prometheus metric evidence is unavailable."
      });
    }
  } else if (!telemetryEvidence.complete) {
    diagnostics.push({
      code: "SCRAPE_INCOMPLETE",
      severity: "warning",
      message: "Prometheus scrape coverage is incomplete or unverified."
    });
  }

  return {
    signal: "metric",
    requirementId,
    collectedAt: telemetryEvidence.collectedAt,
    available: telemetryEvidence.available,
    complete: telemetryEvidence.available && telemetryEvidence.complete,
    provenance: {
      target: targetUrl,
      adapter: "prometheus",
      source: telemetryEvidence.source
    },
    data: {
      samples: telemetryEvidence.samples,
      source: telemetryEvidence.source,
      ...(telemetryEvidence.seriesState ? { seriesState: telemetryEvidence.seriesState } : {}),
      ...(telemetryEvidence.rawSeriesCount !== undefined ? { rawSeriesCount: telemetryEvidence.rawSeriesCount } : {}),
      ...(telemetryEvidence.diagnosticReason ? { diagnosticReason: telemetryEvidence.diagnosticReason } : {})
    },
    diagnostics
  };
}

export async function inspectTrace(options: TraceInspectorOptions): Promise<InspectorEvidence<TraceEvidenceData | UnconfiguredEvidenceData>> {
  const requirementId = options?.requirement?.id ?? "<unknown>";
  const collectedAt = (options?.collectedAt ?? new Date()).toISOString();
  const backendUrl = options?.backendUrl;
  if (!backendUrl) return {
    signal: "trace", requirementId, collectedAt, available: false, complete: false,
    provenance: { target: options?.requirement?.serviceName ?? "<unconfigured>", adapter: "jaeger-query" },
    data: { reason: "Jaeger trace backend is not configured for this project." },
    diagnostics: [{ code: "BACKEND_UNCONFIGURED", severity: "info", message: "Jaeger trace inspection backend is not configured." }]
  };

  const policy = resolveEffectivePolicy(options);
  const base = validateTelemetryUrl(backendUrl, policy, { rejectCredentials: true });
  if (!base.valid || !base.sanitizedUrl) return traceUnavailable(requirementId, collectedAt, "<invalid-url>", base.diagnosticCode ?? "TARGET_INVALID", base.reason ?? "Invalid Jaeger target URL.");
  const url = new URL(base.sanitizedUrl);
  url.pathname = `${url.pathname.replace(/\/$/, "")}/api/traces`;
  url.searchParams.set("service", options.requirement.serviceName);
  url.searchParams.set("lookback", "1h");
  url.searchParams.set("limit", "20");
  const validatedTarget = validateTelemetryUrl(url.toString(), policy, { rejectCredentials: true });
  if (!validatedTarget.valid || !validatedTarget.sanitizedUrl) return traceUnavailable(requirementId, collectedAt, "<invalid-url>", validatedTarget.diagnosticCode ?? "TARGET_INVALID", validatedTarget.reason ?? "Invalid Jaeger query URL.");

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxResponseBytes ?? 256 * 1024;
  const fetchImpl = options.fetchImpl ?? createGuardedTelemetryFetch(policy, {
    timeoutMs,
    maxResponseBytes: maxBytes,
    dnsResolver: options.dnsResolver
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(validatedTarget.sanitizedUrl, { method: "GET", signal: controller.signal, redirect: "manual", headers: { accept: "application/json" } });
    if (response.status >= 300 && response.status < 400) return traceUnavailable(requirementId, collectedAt, validatedTarget.sanitizedUrl, "REDIRECT_DISALLOWED", "Jaeger query redirects are not followed.", true);
    if (!response.ok) return traceUnavailable(requirementId, collectedAt, validatedTarget.sanitizedUrl, "STATUS_ERROR", `Jaeger query returned HTTP ${response.status}.`, true);
    const body = await readBoundedText(response, maxBytes);
    if (!body.ok) return traceUnavailable(requirementId, collectedAt, validatedTarget.sanitizedUrl, "RESPONSE_TOO_LARGE", "Jaeger response exceeded the configured size limit.", true);
    let parsed: unknown;
    try { parsed = JSON.parse(body.text); } catch { return traceUnavailable(requirementId, collectedAt, validatedTarget.sanitizedUrl, "STATUS_ERROR", "Jaeger returned malformed JSON.", true); }
    if (!isRecord(parsed) || !Array.isArray(parsed.data)) return traceUnavailable(requirementId, collectedAt, validatedTarget.sanitizedUrl, "STATUS_ERROR", "Jaeger response did not contain a trace data array.", true);
    let traceCount = 0;
    for (const item of parsed.data) {
      if (!isRecord(item) || !Array.isArray(item.spans) || !isRecord(item.processes)) continue;
      const serviceMatches = Object.values(item.processes).some((process) => isRecord(process) && process.serviceName === options.requirement.serviceName);
      if (serviceMatches && item.spans.length > 0) traceCount += 1;
    }
    return {
      signal: "trace", requirementId, collectedAt, available: true, complete: true,
      provenance: { target: validatedTarget.sanitizedUrl, adapter: "jaeger-query" },
      data: { serviceName: options.requirement.serviceName, traceCount }, diagnostics: []
    };
  } catch (err: unknown) {
    if (err instanceof TelemetryNetworkPolicyError) {
      return traceUnavailable(requirementId, collectedAt, validatedTarget.sanitizedUrl, err.diagnosticCode, err.message);
    }
    return traceUnavailable(requirementId, collectedAt, validatedTarget.sanitizedUrl, "PROBE_FAILED", "Jaeger query could not be completed.");
  } finally { clearTimeout(timer); }
}

function traceUnavailable(requirementId: string, collectedAt: string, target: string, code: InspectorDiagnosticCode, message: string, available = false): InspectorEvidence<UnconfiguredEvidenceData> {
  return { signal: "trace", requirementId, collectedAt, available, complete: false,
    provenance: { target, adapter: "jaeger-query" }, data: { reason: message },
    diagnostics: [{ code, severity: code === "BACKEND_UNCONFIGURED" ? "info" : "warning", message }] };
}

export async function inspectLog(
  options: LogInspectorOptions
): Promise<InspectorEvidence<LogEvidenceData | UnconfiguredEvidenceData>> {
  const requirementId = options?.requirement?.id ?? "<unknown>";
  const collectedAtDate = options?.collectedAt ?? new Date();
  const collectedAt = collectedAtDate.toISOString();
  const backendUrl = options?.backendUrl;

  if (!backendUrl) {
    return {
      signal: "log",
      requirementId,
      collectedAt,
      available: false,
      complete: false,
      provenance: {
        target: "<unconfigured>",
        adapter: "loki-query"
      },
      data: {
        reason: "Loki log backend adapter is not configured in this environment."
      },
      diagnostics: [
        {
          code: "BACKEND_UNCONFIGURED",
          severity: "info",
          message: "Log inspection backend is not configured for this project."
        }
      ]
    };
  }

  const policy = resolveEffectivePolicy(options);
  const base = validateTelemetryUrl(backendUrl, policy, { rejectCredentials: true });
  if (!base.valid || !base.sanitizedUrl) {
    return logUnavailable(
      requirementId,
      collectedAt,
      "<invalid-url>",
      base.diagnosticCode ?? "TARGET_INVALID",
      base.reason ?? "Invalid Loki target URL."
    );
  }

  const rawServiceName = options.serviceName ?? options.requirement?.serviceName ?? "demo-service";
  const serviceName = rawServiceName.trim();
  if (!serviceName || serviceName.length > 200 || !/^[a-zA-Z0-9._\-]+$/.test(serviceName)) {
    return logUnavailable(
      requirementId,
      collectedAt,
      base.sanitizedUrl,
      "TARGET_INVALID",
      "Invalid Loki serviceName selector."
    );
  }
  const rawServiceLabel = options.serviceLabel ?? "service_name";
  const serviceLabel = rawServiceLabel.trim();
  if (!serviceLabel || serviceLabel.length > 64 || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(serviceLabel)) {
    return logUnavailable(
      requirementId,
      collectedAt,
      base.sanitizedUrl,
      "TARGET_INVALID",
      "Invalid Loki serviceLabel selector."
    );
  }
  const lookbackMinutes = options.lookbackMinutes ?? 15;
  const endNs = BigInt(collectedAtDate.getTime()) * 1_000_000n;
  const startNs = endNs - BigInt(lookbackMinutes * 60 * 1000) * 1_000_000n;

  const url = new URL(base.sanitizedUrl);
  url.pathname = `${url.pathname.replace(/\/$/, "")}/loki/api/v1/query_range`;
  url.searchParams.set("query", `{${serviceLabel}="${serviceName}"}`);
  url.searchParams.set("limit", "25");
  url.searchParams.set("start", startNs.toString());
  url.searchParams.set("end", endNs.toString());

  const validatedTarget = validateTelemetryUrl(url.toString(), policy, { rejectCredentials: true });
  if (!validatedTarget.valid || !validatedTarget.sanitizedUrl) {
    return logUnavailable(
      requirementId,
      collectedAt,
      "<invalid-url>",
      validatedTarget.diagnosticCode ?? "TARGET_INVALID",
      validatedTarget.reason ?? "Invalid Loki query URL."
    );
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxResponseBytes ?? 256 * 1024;
  const fetchImpl = options.fetchImpl ?? createGuardedTelemetryFetch(policy, {
    timeoutMs,
    maxResponseBytes: maxBytes,
    dnsResolver: options.dnsResolver
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(validatedTarget.sanitizedUrl, {
      method: "GET",
      signal: controller.signal,
      redirect: "manual",
      headers: { accept: "application/json" }
    });
    if (response.status >= 300 && response.status < 400) {
      return logUnavailable(requirementId, collectedAt, validatedTarget.sanitizedUrl, "REDIRECT_DISALLOWED", "Loki query redirects are not followed.", true);
    }
    if (!response.ok) {
      return logUnavailable(requirementId, collectedAt, validatedTarget.sanitizedUrl, "STATUS_ERROR", `Loki query returned HTTP ${response.status}.`, true);
    }
    const body = await readBoundedText(response, maxBytes);
    if (!body.ok) {
      return logUnavailable(requirementId, collectedAt, validatedTarget.sanitizedUrl, "RESPONSE_TOO_LARGE", "Loki response exceeded the configured size limit.", true);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.text);
    } catch {
      return logUnavailable(requirementId, collectedAt, validatedTarget.sanitizedUrl, "STATUS_ERROR", "Loki returned malformed JSON.", true);
    }
    if (!isRecord(parsed) || parsed.status !== "success" || !isRecord(parsed.data) || !Array.isArray(parsed.data.result)) {
      return logUnavailable(requirementId, collectedAt, validatedTarget.sanitizedUrl, "STATUS_ERROR", "Loki response did not contain a valid streams result array.", true);
    }

    let totalEntries = 0;
    let validJsonEntries = 0;
    const observedFieldSet = new Set<string>();

    for (const stream of parsed.data.result) {
      if (!isRecord(stream) || !Array.isArray(stream.values)) continue;
      for (const pair of stream.values) {
        if (!Array.isArray(pair) || pair.length < 2 || typeof pair[1] !== "string") continue;
        totalEntries += 1;
        try {
          const lineObj = JSON.parse(pair[1]);
          if (isRecord(lineObj)) {
            validJsonEntries += 1;
            for (const [k, v] of Object.entries(lineObj)) {
              if (v !== undefined && v !== null && String(v).length > 0) {
                observedFieldSet.add(k);
              }
            }
          }
        } catch {
          // Non-JSON log line; counted in totalEntries but not validJsonEntries.
        }
      }
    }

    const requiredFields = Array.isArray(options.requirement?.fields) ? options.requirement.fields : [];
    const observedFields = Array.from(observedFieldSet).sort();
    const missingFields = requiredFields.filter((f) => !observedFieldSet.has(f));

    return {
      signal: "log",
      requirementId,
      collectedAt,
      available: true,
      complete: true,
      provenance: {
        target: validatedTarget.sanitizedUrl,
        adapter: "loki-query"
      },
      data: {
        totalEntries,
        validJsonEntries,
        observedFields,
        missingFields,
        serviceName,
        serviceLabel
      },
      diagnostics: []
    };
  } catch (err: unknown) {
    if (err instanceof TelemetryNetworkPolicyError) {
      return logUnavailable(requirementId, collectedAt, validatedTarget.sanitizedUrl, err.diagnosticCode, err.message);
    }
    return logUnavailable(requirementId, collectedAt, validatedTarget.sanitizedUrl, "PROBE_FAILED", "Loki log query could not be completed.");
  } finally {
    clearTimeout(timer);
  }
}

function logUnavailable(
  requirementId: string,
  collectedAt: string,
  target: string,
  code: InspectorDiagnosticCode,
  message: string,
  available = false
): InspectorEvidence<UnconfiguredEvidenceData> {
  return {
    signal: "log",
    requirementId,
    collectedAt,
    available,
    complete: false,
    provenance: { target, adapter: "loki-query" },
    data: { reason: message },
    diagnostics: [{ code, severity: code === "BACKEND_UNCONFIGURED" ? "info" : "warning", message }]
  };
}

function alertUnavailable(
  requirementId: string,
  collectedAt: string,
  target: string,
  code: InspectorDiagnosticCode,
  message: string,
  available = false
): InspectorEvidence<UnconfiguredEvidenceData> {
  return {
    signal: "alert",
    requirementId,
    collectedAt,
    available,
    complete: false,
    provenance: { target, adapter: "prometheus-rules" },
    data: { reason: message },
    diagnostics: [{ code, severity: code === "BACKEND_UNCONFIGURED" ? "info" : "warning", message }]
  };
}

export async function inspectAlert(
  options: AlertInspectorOptions
): Promise<InspectorEvidence<AlertEvidenceData | UnconfiguredEvidenceData>> {
  const requirementId = options?.requirement?.id ?? "<unknown>";
  const collectedAt = (options?.collectedAt ?? new Date()).toISOString();
  const backendUrl = options?.backendUrl;

  if (!backendUrl) {
    return {
      signal: "alert",
      requirementId,
      collectedAt,
      available: false,
      complete: false,
      provenance: {
        target: "<unconfigured>",
        adapter: "unconfigured-alert-adapter"
      },
      data: {
        reason: "Alert backend adapter is not configured in this environment."
      },
      diagnostics: [
        {
          code: "BACKEND_UNCONFIGURED",
          severity: "info",
          message: "Alert inspection backend is not configured."
        }
      ]
    };
  }

  const policy = resolveEffectivePolicy(options);
  const base = validateTelemetryUrl(backendUrl, policy, { rejectCredentials: true });
  if (!base.valid || !base.sanitizedUrl) {
    return alertUnavailable(
      requirementId,
      collectedAt,
      "<invalid-url>",
      base.diagnosticCode ?? "TARGET_INVALID",
      base.reason ?? "Invalid Prometheus alert rules target URL."
    );
  }

  const url = new URL(base.sanitizedUrl);
  url.pathname = `${url.pathname.replace(/\/$/, "")}/api/v1/rules`;
  url.searchParams.set("type", "alert");
  const validatedTarget = validateTelemetryUrl(url.toString(), policy, { rejectCredentials: true });
  if (!validatedTarget.valid || !validatedTarget.sanitizedUrl) {
    return alertUnavailable(
      requirementId,
      collectedAt,
      "<invalid-url>",
      validatedTarget.diagnosticCode ?? "TARGET_INVALID",
      validatedTarget.reason ?? "Invalid Prometheus alert rules query URL."
    );
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxResponseBytes ?? 256 * 1024;
  const fetchImpl = options.fetchImpl ?? createGuardedTelemetryFetch(policy, {
    timeoutMs,
    maxResponseBytes: maxBytes,
    dnsResolver: options.dnsResolver
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(validatedTarget.sanitizedUrl, {
      method: "GET",
      signal: controller.signal,
      redirect: "manual",
      headers: { accept: "application/json" }
    });
    if (response.status >= 300 && response.status < 400) {
      return alertUnavailable(requirementId, collectedAt, validatedTarget.sanitizedUrl, "REDIRECT_DISALLOWED", "Prometheus rules query redirects are not followed.", true);
    }
    if (!response.ok) {
      return alertUnavailable(requirementId, collectedAt, validatedTarget.sanitizedUrl, "STATUS_ERROR", `Prometheus rules query returned HTTP ${response.status}.`, true);
    }
    const body = await readBoundedText(response, maxBytes);
    if (!body.ok) {
      return alertUnavailable(requirementId, collectedAt, validatedTarget.sanitizedUrl, "RESPONSE_TOO_LARGE", "Prometheus rules response exceeded the configured size limit.", true);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.text);
    } catch {
      return alertUnavailable(requirementId, collectedAt, validatedTarget.sanitizedUrl, "STATUS_ERROR", "Prometheus rules endpoint returned malformed JSON.", true);
    }
    if (!isRecord(parsed) || parsed.status !== "success" || !isRecord(parsed.data) || !Array.isArray(parsed.data.groups)) {
      return alertUnavailable(requirementId, collectedAt, validatedTarget.sanitizedUrl, "STATUS_ERROR", "Prometheus rules response did not contain a valid groups array.", true);
    }

    let expectedAlertName = requirementId.replace(/[^a-zA-Z0-9_:]/g, "_").toLowerCase();
    if (!/^[a-zA-Z_:]/.test(expectedAlertName)) {
      expectedAlertName = `_${expectedAlertName}`;
    }

    const matchedRules: AlertRuleMatch[] = [];
    let totalLoadedRules = 0;

    for (const group of parsed.data.groups) {
      if (!isRecord(group) || typeof group.name !== "string" || !Array.isArray(group.rules)) continue;
      for (const rule of group.rules) {
        if (!isRecord(rule) || rule.type !== "alerting" || typeof rule.name !== "string") continue;
        totalLoadedRules += 1;
        const labels = isRecord(rule.labels) ? rule.labels : {};
        if (rule.name.toLowerCase() === expectedAlertName || labels.requirement_id === requirementId) {
          const state = typeof rule.state === "string" ? rule.state : "unknown";
          const alertsArr = Array.isArray(rule.alerts) ? rule.alerts : [];
          const activeAlerts = alertsArr.filter((a) => isRecord(a) && a.state === "firing").length;
          matchedRules.push({
            name: rule.name,
            group: group.name,
            state,
            health: typeof rule.health === "string" ? rule.health : "unknown",
            query: typeof rule.query === "string" ? rule.query : "",
            activeAlerts: state === "firing" ? Math.max(1, activeAlerts) : activeAlerts,
            ...(typeof rule.lastEvaluation === "string" ? { lastEvaluation: rule.lastEvaluation } : {})
          });
        }
      }
    }

    const ruleHealthy = matchedRules.length > 0 && matchedRules.every((r) => r.health === "ok");
    const firingAlertCount = matchedRules.reduce((sum, r) => sum + (r.activeAlerts ?? 0), 0);

    return {
      signal: "alert",
      requirementId,
      collectedAt,
      available: true,
      complete: true,
      provenance: {
        target: validatedTarget.sanitizedUrl,
        adapter: "prometheus-rules"
      },
      data: {
        matchedRules,
        totalLoadedRules,
        ruleHealthy,
        firingAlertCount
      },
      diagnostics: []
    };
  } catch (err: unknown) {
    if (err instanceof TelemetryNetworkPolicyError) {
      return alertUnavailable(requirementId, collectedAt, validatedTarget.sanitizedUrl, err.diagnosticCode, err.message);
    }
    return alertUnavailable(requirementId, collectedAt, validatedTarget.sanitizedUrl, "PROBE_FAILED", "Prometheus alert rules query could not be completed.");
  } finally {
    clearTimeout(timer);
  }
}

export async function inspectExpectedObservabilityRequirement(
  requirement: ExpectedRequirement,
  config: InspectorConfiguration
): Promise<InspectorEvidence> {
  switch (requirement.signal) {
    case "metric":
      if (!config.prometheusBaseUrl) {
        return {
          signal: "metric", requirementId: requirement.id, collectedAt: (config.collectedAt ?? new Date()).toISOString(),
          available: false, complete: false, provenance: { target: "<unconfigured>", adapter: "prometheus" },
          diagnostics: [{ code: "BACKEND_UNCONFIGURED", severity: "info", message: "Prometheus target is not configured for this project." }]
        };
      }
      return inspectMetric({
        baseUrl: config.prometheusBaseUrl,
        requirement: requirement.signal === "metric" && !isRequestMetricRequirement(requirement)
          ? { ...requirement, ...config.metricConfigs?.[requirement.id] }
          : requirement,
        collectionWindowSeconds: config.collectionWindowSeconds,
        timeoutMs: config.timeoutMs,
        maxResponseBytes: config.maxResponseBytes,
        allowPrivateIps: config.allowPrivateIps,
        telemetryNetworkPolicy: config.telemetryNetworkPolicy,
        dnsResolver: config.dnsResolver,
        fetchImpl: config.fetchImpl,
        collectedAt: config.collectedAt,
        evaluatedAt: config.evaluatedAt
      });

    case "health":
      if (!config.healthBaseUrl) {
        return {
          signal: "health", requirementId: requirement.id, collectedAt: (config.collectedAt ?? new Date()).toISOString(),
          available: false, complete: false, provenance: { target: "<unconfigured>", adapter: "http-health-probe" },
          data: { endpoint: requirement.endpoint, probeOutcome: "error" },
          diagnostics: [{ code: "BACKEND_UNCONFIGURED", severity: "info", message: "HTTP health target is not configured for this project." }]
        };
      }
      return inspectHealthCheck({
        baseUrl: config.healthBaseUrl,
        requirement,
        timeoutMs: config.timeoutMs,
        maxResponseBytes: config.maxResponseBytes,
        maxRedirects: config.maxRedirects,
        allowPrivateIps: config.allowPrivateIps,
        telemetryNetworkPolicy: config.telemetryNetworkPolicy,
        dnsResolver: config.dnsResolver,
        fetchImpl: config.fetchImpl,
        collectedAt: config.collectedAt
      });

    case "trace":
      return inspectTrace({
        requirement,
        backendUrl: config.traceBackendUrl,
        timeoutMs: config.timeoutMs,
        maxResponseBytes: config.maxResponseBytes,
        allowPrivateIps: config.allowPrivateIps,
        telemetryNetworkPolicy: config.telemetryNetworkPolicy,
        dnsResolver: config.dnsResolver,
        fetchImpl: config.fetchImpl,
        collectedAt: config.collectedAt
      });

    case "log":
      return inspectLog({
        requirement,
        backendUrl: config.logBackendUrl,
        serviceName: requirement.serviceName ?? config.logServiceName,
        serviceLabel: config.logServiceLabel,
        timeoutMs: config.timeoutMs,
        maxResponseBytes: config.maxResponseBytes,
        allowPrivateIps: config.allowPrivateIps,
        telemetryNetworkPolicy: config.telemetryNetworkPolicy,
        dnsResolver: config.dnsResolver,
        fetchImpl: config.fetchImpl,
        collectedAt: config.collectedAt
      });

    case "alert":
      return inspectAlert({
        requirement,
        backendUrl: config.alertBackendUrl ?? config.prometheusBaseUrl,
        timeoutMs: config.timeoutMs,
        maxResponseBytes: config.maxResponseBytes,
        allowPrivateIps: config.allowPrivateIps,
        telemetryNetworkPolicy: config.telemetryNetworkPolicy,
        dnsResolver: config.dnsResolver,
        fetchImpl: config.fetchImpl,
        collectedAt: config.collectedAt
      });

    default:
      return {
        signal: (requirement as { signal: InspectorSignal }).signal ?? "metric",
        requirementId: (requirement as { id: string }).id ?? "<unknown>",
        collectedAt: (config.collectedAt ?? new Date()).toISOString(),
        available: false,
        complete: false,
        provenance: { target: "<unknown>", adapter: "unknown" },
        diagnostics: [
          {
            code: "UNSUPPORTED_ADAPTER",
            severity: "error",
            message: `Unsupported requirement signal ${(requirement as { signal: string }).signal}.`
          }
        ]
      };
  }
}

function resolveEndpoint(baseUrl: string | undefined, endpoint: string): string {
  if (!baseUrl) {
    return endpoint;
  }
  const cleanBase = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
  const cleanEndpoint = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
  return `${cleanBase}${cleanEndpoint}`;
}

async function readBoundedBody(response: Response, maxBytes: number): Promise<{ ok: boolean }> {
  const contentLength = response.headers.get("content-length");
  if (contentLength) {
    const parsed = Number.parseInt(contentLength, 10);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      if (response.body) {
        try {
          await response.body.cancel();
        } catch {
          // ignore
        }
      }
      return { ok: false };
    }
  }

  if (!response.body) {
    return { ok: true };
  }

  const reader = response.body.getReader();
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel("Response body exceeded maxResponseBytes");
          return { ok: false };
        }
      }
    }
    return { ok: true };
  } catch {
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
    return { ok: false };
  } finally {
    reader.releaseLock();
  }
}

async function readBoundedText(response: Response, maxBytes: number): Promise<{ ok: boolean; text: string }> {
  const contentLength = response.headers.get("content-length");
  if (contentLength && Number.isFinite(Number(contentLength)) && Number(contentLength) > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, text: "" };
  }
  if (!response.body) return { ok: true, text: "" };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) { await reader.cancel("Jaeger response exceeded the configured size limit."); return { ok: false, text: "" }; }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return { ok: true, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
  } catch {
    await reader.cancel().catch(() => undefined);
    return { ok: false, text: "" };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRequestMetricRequirement(value: unknown): value is RequestMetricRequirement {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as RequestMetricRequirement).serviceName === "string" &&
    typeof (value as RequestMetricRequirement).route === "string" &&
    typeof (value as RequestMetricRequirement).minimumCount === "number"
  );
}
