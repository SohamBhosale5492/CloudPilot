import type {
  MetricSample,
  MetricSeriesDiagnosticState,
  RequestMetricRequirement,
  TelemetryEvidence
} from "./evaluation";
import {
  HOSTED_SAAS_POLICY,
  TelemetryNetworkPolicyError,
  createGuardedTelemetryFetch,
  validateTelemetryUrl,
  type TelemetryDnsResolver,
  type TelemetryNetworkPolicy
} from "./telemetry-network-policy";

export interface PrometheusEvidenceOptions {
  baseUrl: string;
  requirement: RequestMetricRequirement;
  collectionWindowSeconds: number;
  timeoutMs: number;
  maxResponseBytes?: number;
  evaluatedAt?: Date;
  collectedAt?: Date;
  scrapeStepSeconds?: number;
  telemetryNetworkPolicy?: TelemetryNetworkPolicy;
  dnsResolver?: TelemetryDnsResolver;
  fetchImpl?: typeof fetch;
}

interface PrometheusQueryResponse {
  status?: unknown;
  error?: unknown;
  data?: {
    resultType?: unknown;
    result?: unknown;
  };
}

type PrometheusApiResult =
  | { ok: true; body: PrometheusQueryResponse }
  | { ok: false; diagnosticCode?: string; diagnosticReason?: string };

type CoverageResult =
  | { status: "complete" | "incomplete" }
  | { status: "unavailable"; diagnosticCode?: string; diagnosticReason?: string };

export type PrometheusServiceLabel = "exported_job" | "service_name" | "service" | "exported_service";

const PROMETHEUS_SERVICE_LABEL = "exported_job";
const PROMETHEUS_SERVICE_NAME_LABEL = "service_name";
const PROMETHEUS_DIRECT_SERVICE_LABEL = "service";
const PROMETHEUS_EXPORTED_SERVICE_LABEL = "exported_service";
const PROMETHEUS_SERVICE_ALIASES: readonly PrometheusServiceLabel[] = [
  PROMETHEUS_SERVICE_LABEL,
  PROMETHEUS_SERVICE_NAME_LABEL,
  PROMETHEUS_DIRECT_SERVICE_LABEL,
  PROMETHEUS_EXPORTED_SERVICE_LABEL
];
const PROMETHEUS_ROUTE_LABEL = "route";
const PROMETHEUS_METHOD_LABEL = "method";
const PROMETHEUS_STATUS_LABEL = "status_code";
const PROMETHEUS_SCRAPE_JOB = "otel-collector";
const DEFAULT_SCRAPE_STEP_SECONDS = 5;
const PROMETHEUS_METRIC_NAME_PATTERN = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const SUPPORTED_RESULT_LABELS = new Set([
  PROMETHEUS_SERVICE_LABEL,
  PROMETHEUS_SERVICE_NAME_LABEL,
  PROMETHEUS_DIRECT_SERVICE_LABEL,
  PROMETHEUS_EXPORTED_SERVICE_LABEL,
  PROMETHEUS_ROUTE_LABEL,
  PROMETHEUS_METHOD_LABEL,
  PROMETHEUS_STATUS_LABEL,
  "job",
  "instance",
  "__name__"
]);

const HISTORICAL_LOOKBACK_WINDOW = "7d";
const DEFAULT_PROMETHEUS_MAX_RESPONSE_BYTES = 1024 * 1024;
const ACTIVITY_COUNTER_NAMES = [
  "store_http_requests_total",
  "http_requests_total",
  "http_server_requests_total",
  "store_product_views_total",
  "store_orders_placed_total"
] as const;

export async function collectPrometheusRequestMetricEvidence(options: PrometheusEvidenceOptions): Promise<TelemetryEvidence> {
  const queryTime = validDateOrUndefined(options?.evaluatedAt) ?? new Date();
  const validation = validateOptions(options);

  if (validation !== undefined) {
    return unavailableEvidence(collectedAtIso(queryTime, validDateOrUndefined(options?.collectedAt)));
  }

  const policy = options.telemetryNetworkPolicy ?? HOSTED_SAAS_POLICY;
  const maxBytes = options.maxResponseBytes ?? DEFAULT_PROMETHEUS_MAX_RESPONSE_BYTES;
  const targetValidation = validateTelemetryUrl(options.baseUrl, policy, { rejectCredentials: true });
  if (!targetValidation.valid || !targetValidation.sanitizedUrl) {
    return unavailableEvidence(
      collectedAtIso(queryTime, validDateOrUndefined(options?.collectedAt)),
      targetValidation.diagnosticCode ?? "SSRF_BLOCKED",
      targetValidation.reason ?? "Prometheus target rejected by telemetry network security policy."
    );
  }

  const fetchImpl = options.fetchImpl ?? createGuardedTelemetryFetch(policy, {
    timeoutMs: options.timeoutMs,
    maxResponseBytes: maxBytes,
    dnsResolver: options.dnsResolver
  });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs);

  try {
    const coverage = await collectScrapeCoverage(options, queryTime, fetchImpl, controller.signal, maxBytes);
    const collectedAt = collectedAtIso(queryTime, validDateOrUndefined(options.collectedAt) ?? new Date());

    if (coverage.status === "unavailable") {
      return unavailableEvidence(collectedAt, coverage.diagnosticCode, coverage.diagnosticReason);
    }

    const primaryQuery = await queryMetricVector(
      options,
      queryTime,
      buildPrometheusRequestMetricQuery(options.requirement, options.collectionWindowSeconds, PROMETHEUS_SERVICE_LABEL),
      fetchImpl,
      controller.signal,
      maxBytes
    );

    if (!primaryQuery.ok) {
      return unavailableEvidence(collectedAt, primaryQuery.diagnosticCode, primaryQuery.diagnosticReason);
    }

    let rawResults = primaryQuery.result;

    // Fallback to OpenTelemetry service_name (Collector) and direct-scraped service/exported_service labels when exported_job yields zero series.
    if (rawResults.length === 0) {
      const fallbackQuery = await queryMetricVector(
        options,
        queryTime,
        buildPrometheusFallbackMetricQuery(options.requirement, options.collectionWindowSeconds),
        fetchImpl,
        controller.signal,
        maxBytes
      );

      if (!fallbackQuery.ok) {
        return unavailableEvidence(collectedAt, fallbackQuery.diagnosticCode, fallbackQuery.diagnosticReason);
      }

      rawResults = fallbackQuery.result;
    }

    const samples: MetricSample[] = [];

    for (const item of rawResults) {
      const sample = normalizePrometheusResult(item, options.requirement);

      if (sample === undefined) {
        return partialEvidence(collectedAt);
      }

      samples.push(sample);
    }

    if (samples.length === 0 && coverage.status === "complete") {
      const diagnostic = await inspectEmptyIncreaseDiagnostics(
        options,
        queryTime,
        fetchImpl,
        controller.signal,
        maxBytes
      );

      if (!diagnostic.ok) {
        return unavailableEvidence(collectedAt, diagnostic.diagnosticCode, diagnostic.diagnosticReason);
      }

      return {
        source: "prometheus",
        collectedAt,
        available: true,
        complete: true,
        samples,
        seriesState: diagnostic.seriesState,
        ...(diagnostic.rawSeriesCount !== undefined ? { rawSeriesCount: diagnostic.rawSeriesCount } : {}),
        ...(diagnostic.diagnosticReason ? { diagnosticReason: diagnostic.diagnosticReason } : {})
      };
    }

    return {
      source: "prometheus",
      collectedAt,
      available: true,
      complete: coverage.status === "complete",
      samples
    };
  } catch (err: unknown) {
    if (err instanceof TelemetryNetworkPolicyError) {
      return unavailableEvidence(
        collectedAtIso(queryTime, validDateOrUndefined(options?.collectedAt)),
        err.diagnosticCode,
        err.message
      );
    }
    return unavailableEvidence(collectedAtIso(queryTime, validDateOrUndefined(options?.collectedAt)));
  } finally {
    clearTimeout(timeout);
  }
}

export function buildPrometheusRequestMetricQuery(
  requirement: RequestMetricRequirement,
  collectionWindowSeconds: number,
  serviceLabel: PrometheusServiceLabel = PROMETHEUS_SERVICE_LABEL
): string {
  if (!isValidPrometheusMetricName(requirement.metricName)) {
    throw new Error("Invalid Prometheus metric name.");
  }

  if (!PROMETHEUS_SERVICE_ALIASES.includes(serviceLabel)) {
    throw new Error("Invalid Prometheus service label.");
  }

  const includeCollectorJob =
    serviceLabel === PROMETHEUS_SERVICE_LABEL || serviceLabel === PROMETHEUS_SERVICE_NAME_LABEL;
  const increaseExpr = buildIncreaseExpression(requirement, collectionWindowSeconds, serviceLabel, includeCollectorJob);

  return `sum by (${serviceLabel},${PROMETHEUS_ROUTE_LABEL},${PROMETHEUS_METHOD_LABEL},${PROMETHEUS_STATUS_LABEL},job,instance) (${increaseExpr})`;
}

export function buildPrometheusFallbackMetricQuery(
  requirement: RequestMetricRequirement,
  collectionWindowSeconds: number
): string {
  if (!isValidPrometheusMetricName(requirement.metricName)) {
    throw new Error("Invalid Prometheus metric name.");
  }

  const otelServiceNameExpr = buildIncreaseExpression(
    requirement,
    collectionWindowSeconds,
    PROMETHEUS_SERVICE_NAME_LABEL,
    true
  );
  const directServiceExpr = buildIncreaseExpression(
    requirement,
    collectionWindowSeconds,
    PROMETHEUS_DIRECT_SERVICE_LABEL,
    false
  );
  const exportedServiceExpr = buildIncreaseExpression(
    requirement,
    collectionWindowSeconds,
    PROMETHEUS_EXPORTED_SERVICE_LABEL,
    false
  );

  return `sum by (${PROMETHEUS_SERVICE_NAME_LABEL},${PROMETHEUS_DIRECT_SERVICE_LABEL},${PROMETHEUS_EXPORTED_SERVICE_LABEL},${PROMETHEUS_ROUTE_LABEL},${PROMETHEUS_METHOD_LABEL},${PROMETHEUS_STATUS_LABEL},job,instance) ` +
    `(${otelServiceNameExpr} or ${directServiceExpr} or ${exportedServiceExpr})`;
}

function buildSelectorMatchers(
  requirement: Pick<RequestMetricRequirement, "serviceName" | "route" | "method">,
  serviceLabel: PrometheusServiceLabel,
  includeCollectorJob: boolean,
  includeRouteAndMethod = true
): string {
  const matchers = [
    `${serviceLabel}="${escapePrometheusLabelValue(requirement.serviceName)}"`
  ];

  if (includeCollectorJob) {
    matchers.push(`job="${PROMETHEUS_SCRAPE_JOB}"`);
  }

  if (includeRouteAndMethod) {
    matchers.push(`${PROMETHEUS_ROUTE_LABEL}="${escapePrometheusLabelValue(requirement.route)}"`);
    if (requirement.method !== undefined) {
      matchers.push(`${PROMETHEUS_METHOD_LABEL}="${escapePrometheusLabelValue(requirement.method)}"`);
    }
  }

  return matchers.join(",");
}

function buildIncreaseExpression(
  requirement: RequestMetricRequirement,
  collectionWindowSeconds: number,
  serviceLabel: PrometheusServiceLabel,
  includeCollectorJob: boolean
): string {
  const matchers = buildSelectorMatchers(requirement, serviceLabel, includeCollectorJob, true);
  return `increase(${requirement.metricName}{${matchers}}[${collectionWindowSeconds}s])`;
}

function buildCountOverTimeUnionQuery(
  metricName: string,
  requirement: Pick<RequestMetricRequirement, "serviceName" | "route" | "method">,
  rangeWindow: string,
  includeRouteAndMethod: boolean
): string {
  const parts = PROMETHEUS_SERVICE_ALIASES.map((serviceLabel) => {
    const includeCollectorJob =
      serviceLabel === PROMETHEUS_SERVICE_LABEL || serviceLabel === PROMETHEUS_SERVICE_NAME_LABEL;
    const matchers = buildSelectorMatchers(requirement, serviceLabel, includeCollectorJob, includeRouteAndMethod);
    return `count_over_time(${metricName}{${matchers}}[${rangeWindow}])`;
  });
  return parts.join(" or ");
}

export function buildPrometheusRawMetricQuery(
  requirement: RequestMetricRequirement,
  collectionWindowSeconds: number
): string {
  if (!isValidPrometheusMetricName(requirement.metricName)) {
    throw new Error("Invalid Prometheus metric name.");
  }
  return buildCountOverTimeUnionQuery(requirement.metricName, requirement, `${collectionWindowSeconds}s`, true);
}

export function buildPrometheusServiceActivityQuery(
  serviceName: string,
  collectionWindowSeconds: number
): string {
  const requirementSlice = { serviceName, route: "" };
  return ACTIVITY_COUNTER_NAMES
    .map((metricName) => buildCountOverTimeUnionQuery(metricName, requirementSlice, `${collectionWindowSeconds}s`, false))
    .join(" or ");
}

export function buildPrometheusTargetStartTimeQuery(serviceName: string): string {
  const escaped = escapePrometheusLabelValue(serviceName);
  const clauses = PROMETHEUS_SERVICE_ALIASES.map((label) => {
    const jobClause =
      label === PROMETHEUS_SERVICE_LABEL || label === PROMETHEUS_SERVICE_NAME_LABEL
        ? `,job="${PROMETHEUS_SCRAPE_JOB}"`
        : "";
    return `(store_process_start_time_seconds{${label}="${escaped}"${jobClause}} or process_start_time_seconds{${label}="${escaped}"${jobClause}})`;
  });
  clauses.push(`store_process_start_time_seconds{job="${escaped}"}`, `process_start_time_seconds{job="${escaped}"}`);
  return `max(${clauses.join(" or ")})`;
}

export function buildPrometheusHistoricalMetricQuery(requirement: RequestMetricRequirement): string {
  if (!isValidPrometheusMetricName(requirement.metricName)) {
    throw new Error("Invalid Prometheus metric name.");
  }
  return buildCountOverTimeUnionQuery(requirement.metricName, requirement, HISTORICAL_LOOKBACK_WINDOW, true);
}

type EmptyDiagnosticResult =
  | {
      ok: true;
      seriesState: MetricSeriesDiagnosticState;
      rawSeriesCount?: number;
      diagnosticReason?: string;
    }
  | { ok: false; diagnosticCode?: string; diagnosticReason?: string };

async function inspectEmptyIncreaseDiagnostics(
  options: PrometheusEvidenceOptions,
  queryTime: Date,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  maxBytes: number
): Promise<EmptyDiagnosticResult> {
  const rawResult = await queryMetricVector(
    options,
    queryTime,
    buildPrometheusRawMetricQuery(options.requirement, options.collectionWindowSeconds),
    fetchImpl,
    signal,
    maxBytes
  );

  if (!rawResult.ok) {
    return { ok: false, diagnosticCode: rawResult.diagnosticCode, diagnosticReason: rawResult.diagnosticReason };
  }

  if (rawResult.result.length > 0) {
    return {
      ok: true,
      seriesState: "insufficient_samples",
      rawSeriesCount: rawResult.result.length,
      diagnosticReason:
        `Prometheus contains ${rawResult.result.length} matching raw series for ${options.requirement.metricName}, ` +
        `but fewer than 2 samples exist in the ${options.collectionWindowSeconds}s window to compute increase(). ` +
        "Wait for additional scrapes or generate activity and re-scan rather than creating an instrumentation remediation."
    };
  }

  const [activityResult, uptimeResult, historicalResult] = await Promise.all([
    queryMetricVector(
      options,
      queryTime,
      buildPrometheusServiceActivityQuery(options.requirement.serviceName, options.collectionWindowSeconds),
      fetchImpl,
      signal,
      maxBytes
    ),
    queryMetricVector(
      options,
      queryTime,
      buildPrometheusTargetStartTimeQuery(options.requirement.serviceName),
      fetchImpl,
      signal,
      maxBytes
    ),
    queryMetricVector(
      options,
      queryTime,
      buildPrometheusHistoricalMetricQuery(options.requirement),
      fetchImpl,
      signal,
      maxBytes
    )
  ]);

  if (!activityResult.ok || !uptimeResult.ok || !historicalResult.ok) {
    const failed = [!activityResult.ok ? activityResult : null, !uptimeResult.ok ? uptimeResult : null, !historicalResult.ok ? historicalResult : null].find(Boolean);
    return { ok: false, diagnosticCode: failed?.diagnosticCode, diagnosticReason: failed?.diagnosticReason };
  }

  const activitySeries = activityResult.result;
  const serviceTrafficObserved = activitySeries.length > 0;
  const routeTrafficObserved = activitySeries.some((item) => {
    if (!isObject(item) || !isObject(item.metric)) return false;
    if (item.metric[PROMETHEUS_ROUTE_LABEL] !== options.requirement.route) return false;
    if (options.requirement.method !== undefined && item.metric[PROMETHEUS_METHOD_LABEL] !== options.requirement.method) {
      return false;
    }
    // rawResult already confirmed 0 samples for options.requirement.metricName on this route/method,
    // so any activity series here comes from a sibling metric proving endpoint traffic without emission.
    return true;
  });

  const startTimestamp = extractScalarResult(uptimeResult.result);
  const queryTimeSeconds = queryTime.getTime() / 1000;
  const uptimeSeconds =
    startTimestamp !== undefined && startTimestamp <= queryTimeSeconds
      ? queryTimeSeconds - startTimestamp
      : undefined;
  const hasHistoricalSeries = historicalResult.result.length > 0;

  if (routeTrafficObserved) {
    return { ok: true, seriesState: "missing" };
  }

  if (uptimeSeconds !== undefined && uptimeSeconds < options.collectionWindowSeconds && !serviceTrafficObserved) {
    return {
      ok: true,
      seriesState: "warming_up",
      diagnosticReason:
        `Target '${options.requirement.serviceName}' started ${Math.round(uptimeSeconds)}s ago ` +
        `(< ${options.collectionWindowSeconds}s scan window) and has not yet processed request traffic. ` +
        "Generate application traffic and re-scan rather than creating an instrumentation remediation."
    };
  }

  if (hasHistoricalSeries && !serviceTrafficObserved) {
    return {
      ok: true,
      seriesState: "idle_after_restart",
      diagnosticReason:
        `Prometheus retains prior ${options.requirement.metricName} series over ${HISTORICAL_LOOKBACK_WINDOW}, ` +
        `and '${options.requirement.serviceName}' has recorded zero request traffic in the current ${options.collectionWindowSeconds}s window. ` +
        "Generate application traffic and re-scan rather than creating an instrumentation remediation."
    };
  }

  return { ok: true, seriesState: "missing" };
}

function extractScalarResult(result: unknown[]): number | undefined {
  for (const item of result) {
    if (!isObject(item) || !Array.isArray(item.value) || item.value.length < 2) continue;
    const numeric = Number(item.value[1]);
    if (Number.isFinite(numeric) && numeric >= 0) return numeric;
  }
  return undefined;
}

function validateOptions(options: PrometheusEvidenceOptions): string | undefined {
  if (!isObject(options)) {
    return "Options must be an object.";
  }

  if (!isHttpUrl(options.baseUrl)) {
    return "Prometheus baseUrl must be an HTTP(S) URL.";
  }

  if (!isValidPrometheusMetricName(options.requirement?.metricName)) {
    return "Requirement metricName must be a valid Prometheus metric name.";
  }

  if (!Number.isInteger(options.collectionWindowSeconds) || options.collectionWindowSeconds <= 0) {
    return "collectionWindowSeconds must be a positive integer.";
  }

  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs <= 0) {
    return "timeoutMs must be a positive integer.";
  }

  if (options.evaluatedAt !== undefined && validDateOrUndefined(options.evaluatedAt) === undefined) {
    return "evaluatedAt must be a valid Date.";
  }

  if (options.collectedAt !== undefined && validDateOrUndefined(options.collectedAt) === undefined) {
    return "collectedAt must be a valid Date.";
  }

  if (options.scrapeStepSeconds !== undefined &&
    (!Number.isInteger(options.scrapeStepSeconds) || options.scrapeStepSeconds <= 0)
  ) {
    return "scrapeStepSeconds must be a positive integer.";
  }

  return undefined;
}

function isValidPrometheusMetricName(value: unknown): value is string {
  return typeof value === "string" && PROMETHEUS_METRIC_NAME_PATTERN.test(value);
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);

    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

async function queryMetricVector(
  options: PrometheusEvidenceOptions,
  queryTime: Date,
  query: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  maxBytes: number
): Promise<{ ok: true; result: unknown[] } | { ok: false; diagnosticCode?: string; diagnosticReason?: string }> {
  const metricResult = await queryPrometheus(
    buildPrometheusQueryUrl(options, queryTime, query),
    fetchImpl,
    signal,
    maxBytes
  );

  if (!metricResult.ok) {
    return { ok: false, diagnosticCode: metricResult.diagnosticCode, diagnosticReason: metricResult.diagnosticReason };
  }

  const body = metricResult.body;

  if (body.status !== "success" || body.data?.resultType !== "vector" || !Array.isArray(body.data.result)) {
    return { ok: false };
  }

  return { ok: true, result: body.data.result };
}

function buildPrometheusQueryUrl(
  options: PrometheusEvidenceOptions,
  queryTime: Date,
  query: string
): URL {
  const url = buildPrometheusApiUrl(options.baseUrl, "/api/v1/query");
  url.searchParams.set("query", query);
  url.searchParams.set("time", String(queryTime.getTime() / 1000));

  return url;
}

function buildPrometheusCoverageUrl(options: PrometheusEvidenceOptions, queryTime: Date): URL {
  const url = buildPrometheusApiUrl(options.baseUrl, "/api/v1/query_range");
  const endSeconds = queryTime.getTime() / 1000;
  const startSeconds = endSeconds - options.collectionWindowSeconds;
  const upSelector = `up{job="${PROMETHEUS_SCRAPE_JOB}"}`;
  const query = `timestamp(${upSelector} == 1)`;

  url.searchParams.set("query", query);
  url.searchParams.set("start", String(startSeconds));
  url.searchParams.set("end", String(endSeconds));
  url.searchParams.set("step", `${options.scrapeStepSeconds ?? DEFAULT_SCRAPE_STEP_SECONDS}s`);

  return url;
}

function buildPrometheusApiUrl(baseUrl: string, apiPath: string): URL {
  const base = new URL(baseUrl);
  const basePath = base.pathname.endsWith("/") ? base.pathname.slice(0, -1) : base.pathname;
  const pathSuffix = apiPath.startsWith("/") ? apiPath : `/${apiPath}`;

  base.pathname = `${basePath}${pathSuffix}`;
  base.search = "";
  base.hash = "";

  return base;
}

async function collectScrapeCoverage(
  options: PrometheusEvidenceOptions,
  queryTime: Date,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  maxBytes: number
): Promise<CoverageResult> {
  // This is a bounded coverage check for the lab's configured Prometheus target.
  // timestamp(up == 1) exposes the underlying scrape sample timestamp at each
  // evaluation step. This avoids accepting Prometheus lookback-repeated samples
  // as fresh scrapes, but still does not prove perfect historical completeness
  // or that the demo service emitted every metric.
  const result = await queryPrometheus(buildPrometheusCoverageUrl(options, queryTime), fetchImpl, signal, maxBytes);

  if (!result.ok) {
    return { status: "unavailable", diagnosticCode: result.diagnosticCode, diagnosticReason: result.diagnosticReason };
  }

  const body = result.body;

  if (body.status !== "success" || body.data?.resultType !== "matrix" || !Array.isArray(body.data.result)) {
    return { status: "unavailable" };
  }

  if (body.data.result.length === 0) {
    return { status: "incomplete" };
  }

  const endSeconds = queryTime.getTime() / 1000;
  const startSeconds = endSeconds - options.collectionWindowSeconds;
  const stepSeconds = options.scrapeStepSeconds ?? DEFAULT_SCRAPE_STEP_SECONDS;

  for (const series of body.data.result) {
    if (!hasCompleteCoverageSeries(series, startSeconds, endSeconds, stepSeconds)) {
      return { status: "incomplete" };
    }
  }

  return { status: "complete" };
}

function hasCompleteCoverageSeries(series: unknown, startSeconds: number, endSeconds: number, stepSeconds: number): boolean {
  if (!isObject(series) || !isObject(series.metric) || !Array.isArray(series.values) || series.values.length === 0) {
    return false;
  }

  if (
    series.metric.job !== PROMETHEUS_SCRAPE_JOB ||
    !isNonEmptyString(series.metric.instance)
  ) {
    return false;
  }

  const samples = series.values.map(parseCoverageSample);

  if (samples.some((sample) => sample === undefined)) {
    return false;
  }

  const typedSamples = samples as Array<{ timestamp: number; value: number }>;

  if (!approximatelyEqual(typedSamples[0].timestamp, startSeconds) ||
    !approximatelyEqual(typedSamples[typedSamples.length - 1].timestamp, endSeconds)
  ) {
    return false;
  }

  for (let index = 0; index < typedSamples.length; index += 1) {
    const evaluationTimestamp = typedSamples[index].timestamp;
    const underlyingSampleTimestamp = typedSamples[index].value;

    if (
      underlyingSampleTimestamp > evaluationTimestamp ||
      underlyingSampleTimestamp < startSeconds ||
      evaluationTimestamp - underlyingSampleTimestamp > stepSeconds
    ) {
      return false;
    }

    if (index > 0 && !approximatelyEqual(typedSamples[index].timestamp - typedSamples[index - 1].timestamp, stepSeconds)) {
      return false;
    }
  }

  return true;
}

function parseCoverageSample(value: unknown): { timestamp: number; value: number } | undefined {
  if (!Array.isArray(value) || value.length < 2) {
    return undefined;
  }

  const timestamp = Number(value[0]);
  const sampleValue = Number(value[1]);

  if (!Number.isFinite(timestamp) || !Number.isFinite(sampleValue)) {
    return undefined;
  }

  return {
    timestamp,
    value: sampleValue
  };
}

function approximatelyEqual(left: number, right: number): boolean {
  return Math.abs(left - right) < 0.001;
}

async function queryPrometheus(
  url: URL,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  maxBytes: number
): Promise<PrometheusApiResult> {
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      signal,
      redirect: "manual"
    });

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        diagnosticCode: "REDIRECT_DISALLOWED",
        diagnosticReason: "Prometheus redirects are not followed."
      };
    }

    if (!response.ok) {
      return { ok: false };
    }

    const body = await readPrometheusJson(response, signal, maxBytes);
    if (!body.ok) {
      return { ok: false, diagnosticCode: body.diagnosticCode, diagnosticReason: body.diagnosticReason };
    }

    return { ok: true, body: body.data };
  } catch (err: unknown) {
    if (err instanceof TelemetryNetworkPolicyError) {
      return { ok: false, diagnosticCode: err.diagnosticCode, diagnosticReason: err.message };
    }
    if (err instanceof Error && (err.name === "AbortError" || err.message.includes("aborted"))) {
      return { ok: false, diagnosticCode: "PROBE_TIMEOUT", diagnosticReason: "Prometheus query timed out." };
    }
    return { ok: false };
  }
}

async function readPrometheusJson(
  response: Response,
  signal: AbortSignal,
  maxBytes: number
): Promise<{ ok: true; data: PrometheusQueryResponse } | { ok: false; diagnosticCode?: string; diagnosticReason?: string }> {
  const contentLength = response.headers?.get?.("content-length");
  if (contentLength) {
    const parsedLen = Number.parseInt(contentLength, 10);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, diagnosticCode: "RESPONSE_TOO_LARGE", diagnosticReason: `Prometheus response exceeded ${maxBytes} bytes.` };
    }
  }

  if (!response.body) {
    const text = await withAbort(response.text(), signal);
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      return { ok: false, diagnosticCode: "RESPONSE_TOO_LARGE", diagnosticReason: `Prometheus response exceeded ${maxBytes} bytes.` };
    }
    return { ok: true, data: JSON.parse(text) as PrometheusQueryResponse };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await withAbort(reader.read(), signal);
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel("Prometheus response exceeded size limit.").catch(() => undefined);
        return { ok: false, diagnosticCode: "RESPONSE_TOO_LARGE", diagnosticReason: `Prometheus response exceeded ${maxBytes} bytes.` };
      }
      chunks.push(value);
    }
    const bytes = Buffer.concat(chunks.map((c) => Buffer.from(c)), total);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { ok: true, data: JSON.parse(text) as PrometheusQueryResponse };
  } finally {
    try { reader.releaseLock(); } catch { /* stream closed */ }
  }
}

function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new Error("aborted"));
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("aborted"));

    signal.addEventListener("abort", onAbort, { once: true });
    promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function normalizePrometheusResult(result: unknown, requirement: RequestMetricRequirement): MetricSample | undefined {
  if (!isObject(result) || !isObject(result.metric) || !Array.isArray(result.value) || result.value.length < 2) {
    return undefined;
  }

  const metric = result.metric;
  const rawValue = result.value[1];

  if (!hasOnlySupportedPrometheusLabels(metric)) {
    return undefined;
  }

  // Prometheus aggregation drops the special __name__ label. The query's
  // selector still pins the requested metric; validate the label when present.
  if (metric.__name__ !== undefined && metric.__name__ !== requirement.metricName) {
    return undefined;
  }

  const serviceName = resolvePrometheusServiceLabel(metric);

  if (
    serviceName === undefined ||
    serviceName !== requirement.serviceName ||
    metric[PROMETHEUS_ROUTE_LABEL] !== requirement.route ||
    (requirement.method !== undefined && metric[PROMETHEUS_METHOD_LABEL] !== requirement.method) ||
    !isNonEmptyString(metric.job) ||
    !isNonEmptyString(metric.instance)
  ) {
    return undefined;
  }

  if (typeof rawValue !== "string") {
    return undefined;
  }

  const value = Number(rawValue);

  if (!Number.isFinite(value) || value < 0) {
    return undefined;
  }

  if (
    !isNonEmptyString(serviceName) ||
    !isNonEmptyString(metric[PROMETHEUS_ROUTE_LABEL]) ||
    !isNonEmptyString(metric[PROMETHEUS_METHOD_LABEL]) ||
    (PROMETHEUS_STATUS_LABEL in metric && !isNonEmptyString(metric[PROMETHEUS_STATUS_LABEL]))
  ) {
    return undefined;
  }

  return {
    metricName: requirement.metricName,
    labels: {
      serviceName,
      route: metric[PROMETHEUS_ROUTE_LABEL],
      method: metric[PROMETHEUS_METHOD_LABEL],
      statusCode: isNonEmptyString(metric[PROMETHEUS_STATUS_LABEL]) ? metric[PROMETHEUS_STATUS_LABEL] : undefined
    },
    value
  };
}

function resolvePrometheusServiceLabel(metric: Record<string, unknown>): string | undefined {
  let resolved: string | undefined;

  for (const label of PROMETHEUS_SERVICE_ALIASES) {
    if (!Object.prototype.hasOwnProperty.call(metric, label) || metric[label] === undefined) {
      continue;
    }

    const value = metric[label];
    if (!isNonEmptyString(value)) {
      return undefined;
    }

    // Reject conflicting service aliases rather than silently preferring one.
    if (resolved !== undefined && resolved !== value) {
      return undefined;
    }

    resolved = value;
  }

  return resolved;
}

function unavailableEvidence(
  collectedAt: string,
  diagnosticCode?: string,
  diagnosticReason?: string
): TelemetryEvidence {
  return {
    source: "prometheus",
    collectedAt,
    available: false,
    complete: false,
    samples: [],
    ...(diagnosticCode ? { diagnosticCode } : {}),
    ...(diagnosticReason ? { diagnosticReason } : {})
  };
}

function partialEvidence(collectedAt: string): TelemetryEvidence {
  return {
    source: "prometheus",
    collectedAt,
    available: true,
    complete: false,
    samples: []
  };
}

function collectedAtIso(queryTime: Date, acquisitionTime: Date = new Date()): string {
  // The evaluator freshness check uses collectedAt. Use the earlier of the
  // telemetry query/window end and actual acquisition time so an old requested
  // window cannot appear fresh merely because it was fetched later.
  return new Date(Math.min(queryTime.getTime(), acquisitionTime.getTime())).toISOString();
}

function validDateOrUndefined(value: unknown): Date | undefined {
  return value instanceof Date && Number.isFinite(value.getTime()) ? value : undefined;
}

function escapePrometheusLabelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, "\\\"");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function hasOnlySupportedPrometheusLabels(labels: Record<string, unknown>): boolean {
  return Object.keys(labels).every((label) => SUPPORTED_RESULT_LABELS.has(label));
}
