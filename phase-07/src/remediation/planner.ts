/**
 * RemediationPlanner — generates minimal, allowlisted patches from gap findings.
 *
 * Design constraints (D-002, D-003):
 *  - Deterministic: same finding always produces the same patch.
 *  - Minimal: only the narrowest safe change for the identified gap.
 *  - Allowlisted: only known signal types and rule IDs produce patches.
 *    Unknown signals return null (no patch generated).
 *  - No arbitrary command execution or file system access.
 *  - Path traversal prevention on any path embedded in patch output.
 *
 * A patch is a structured description of what file to change and how.
 * The planner does NOT apply the patch; GitHubConnector does.
 */

export type PatchSignal = "metric" | "health" | "log" | "trace" | "alert";

export interface FindingSummary {
  requirementId: string;
  ruleId: string;
  ruleVersion: string;
  signal: PatchSignal | string;
  outcome: string;
  expected: string;
  observed: string;
  reason: string;
  evidenceJson?: unknown;
}

export interface MetricSelectorLabels {
  service: string;
  route: string;
  method?: string;
}

export interface ResolvedMetricTarget {
  metricName: string;
  labels?: MetricSelectorLabels;
}

export interface RemediationPatch {
  /** Versioned deterministic planner identity used by persisted execution artifacts. */
  plannerVersion: "phase07-planner-v1";
  /** Repository-relative file path to modify. */
  filePath: string;
  /** Canonical initial file content used only when the trusted snapshot says the file is absent. */
  initialFileContent: string;
  /** Human-readable title for the PR. */
  prTitle: string;
  /** Markdown body explaining the gap and the change. */
  prBody: string;
  /** Commit message for the file update. */
  commitMessage: string;
  /** Summary stored in the DB patch_summary column. */
  summary: string;
  /**
   * A pure transformer: given the current file content,
   * returns the patched file content.
   * Idempotent: applying twice produces the same output.
   */
  applyPatch(currentContent: string): string;
}

import YAML from "yaml";

export class UnsupportedFindingError extends Error {
  constructor(public readonly ruleId: string, public readonly signal: string) {
    super(`No remediation patch available for rule '${ruleId}' (signal: ${signal}).`);
    this.name = "UnsupportedFindingError";
  }
}

export class MalformedYamlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MalformedYamlError";
  }
}

export class UnsupportedYamlStructureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedYamlStructureError";
  }
}

// ── Path safety ──────────────────────────────────────────────────────────────

const SAFE_PATH_RE = /^[a-zA-Z0-9_.\/\-]+$/;

function assertSafePatchPath(path: string): void {
  if (!path || path.length > 256 || !SAFE_PATH_RE.test(path)) {
    throw new Error(`Unsafe patch file path: '${path}'.`);
  }
  if (path.includes("..") || path.startsWith("/")) {
    throw new Error(`Patch path must not traverse directories or be absolute: '${path}'.`);
  }
}

// ── Patch helpers ─────────────────────────────────────────────────────────────

/**
 * Structural YAML manipulation using AST: inserts or appends an item to the
 * specified sequence (`topKey`) within a mapping or top-level sequence.
 *
 * Preserves unrelated configuration, comments, and structure.
 * Idempotent: does not insert duplicates if `itemKey: itemValue` (and any `extraFields`) is already present.
 * Fails safely on malformed YAML or unsupported document structures.
 * Validates the output YAML before returning.
 */
export function patchObservabilityYaml(
  content: string,
  topKey: string,
  itemKey: string,
  itemValue: string,
  comment?: string,
  extraFields?: Record<string, unknown>,
  dedupeKeys?: readonly string[]
): string {
  const trimmed = content.trim();
  const doc = trimmed.length === 0 ? new YAML.Document({}) : YAML.parseDocument(content);

  if (doc.errors.length > 0) {
    throw new MalformedYamlError(`Malformed YAML document: ${doc.errors[0].message}`);
  }

  if (!doc.contents) {
    doc.contents = doc.createNode({});
  }

  let seq: YAML.YAMLSeq | undefined;

  if (YAML.isSeq(doc.contents)) {
    seq = doc.contents as YAML.YAMLSeq;
  } else if (YAML.isMap(doc.contents)) {
    const map = doc.contents as YAML.YAMLMap;
    const existing = map.get(topKey, true);

    if (existing === undefined || existing === null) {
      seq = doc.createNode([]) as YAML.YAMLSeq;
      map.set(topKey, seq);
    } else if (YAML.isSeq(existing)) {
      seq = existing as YAML.YAMLSeq;
    } else {
      throw new UnsupportedYamlStructureError(
        `Unsupported YAML structure: property '${topKey}' must be a sequence, found ${typeof existing}.`
      );
    }
  } else {
    throw new UnsupportedYamlStructureError(
      "Unsupported YAML structure: document root must be a mapping or sequence."
    );
  }

  const normalizedExtraEntries = extraFields
    ? Object.entries(extraFields).filter(([, value]) => value !== undefined)
    : [];

  const targetPayload: Record<string, unknown> = { [itemKey]: itemValue };
  for (const [key, value] of normalizedExtraEntries) {
    targetPayload[key] = value;
  }

  // Check for duplicate requirement
  for (const item of seq.items) {
    const json = item && typeof (item as any).toJSON === "function" ? (item as any).toJSON() : item;
    if (!json || typeof json !== "object") continue;
    const record = json as Record<string, unknown>;
    if (dedupeKeys && dedupeKeys.length > 0) {
      const keyMatches = dedupeKeys.every(
        (key) => JSON.stringify(record[key] ?? null) === JSON.stringify(targetPayload[key] ?? null)
      );
      if (keyMatches) {
        return content;
      }
    } else if (record[itemKey] === itemValue) {
      const extraMatches = normalizedExtraEntries.every(
        ([key, value]) => JSON.stringify(record[key] ?? null) === JSON.stringify(value ?? null)
      );
      if (extraMatches) {
        return content;
      }
    }
  }

  if (seq.flow) {
    seq.flow = false;
  }

  const itemPayload: Record<string, unknown> = { [itemKey]: itemValue };
  for (const [key, value] of normalizedExtraEntries) {
    itemPayload[key] = value;
  }

  const newItemNode = doc.createNode(itemPayload);
  if (comment) {
    newItemNode.comment = ` ${comment}`;
  }
  seq.items.push(newItemNode);

  const result = doc.toString();

  try {
    YAML.parse(result);
  } catch (err) {
    throw new MalformedYamlError(
      `Generated YAML failed validation: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  return result;
}

// ── Metric evidence & expected specification parsing ─────────────────────────

const PROMETHEUS_METRIC_NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const SAFE_SERVICE_NAME_RE = /^[a-zA-Z0-9._\-]+$/;
const SAFE_ROUTE_RE = /^\/[a-zA-Z0-9._\-\/:{}]*$/;
const ALLOWED_HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const SERVICE_LABEL_ALIASES = ["service", "serviceName", "service_name", "exported_job"] as const;
const SERVICE_LABEL_ALIAS_SET = new Set<string>(SERVICE_LABEL_ALIASES);
const STRUCTURED_METRIC_RULE_IDS = new Set([
  "CP-RULE-OBS-GAP-METRIC-PRESENT",
  "CP-RULE-OBS-REQ-REQUEST-METRIC-PRESENT"
]);

function isValidMetricName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 200 && PROMETHEUS_METRIC_NAME_RE.test(value);
}

function isValidServiceName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && SAFE_SERVICE_NAME_RE.test(value);
}

function isValidRoute(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 256 &&
    SAFE_ROUTE_RE.test(value) &&
    !value.includes("..") &&
    !value.includes("//")
  );
}

function isValidHttpMethod(value: unknown): value is string {
  return typeof value === "string" && ALLOWED_HTTP_METHODS.has(value);
}

function requiresHttpMethodSelector(finding: FindingSummary, metricName: string): boolean {
  return (
    finding.ruleId === "CP-RULE-OBS-REQ-REQUEST-METRIC-PRESENT" ||
    /request|http/i.test(finding.requirementId) ||
    /request|http/i.test(metricName)
  );
}

function parseExpectedMetricTarget(finding: FindingSummary): ResolvedMetricTarget | null {
  const expected = typeof finding.expected === "string" ? finding.expected.trim() : "";
  if (!expected) {
    return null;
  }

  if (expected.startsWith("Valid request metric requirement")) {
    throw new UnsupportedFindingError(finding.ruleId, finding.signal);
  }

  const structuredAttempt =
    expected.includes(" for ") ||
    /\b(?:service|serviceName|service_name|exported_job|route|method)=/.test(expected);

  const match = /^([^\s]+)\s+for\s+(.+?)\s+with\s+value\s*>=\s*([0-9]+(?:\.[0-9]+)?)\s*$/.exec(expected);
  if (!match) {
    if (structuredAttempt) {
      throw new UnsupportedFindingError(finding.ruleId, finding.signal);
    }
    return null;
  }

  const [, rawMetricName, rawSelectors, rawMin] = match;
  const minimumCount = Number(rawMin);
  if (!isValidMetricName(rawMetricName) || !Number.isFinite(minimumCount) || minimumCount < 0) {
    throw new UnsupportedFindingError(finding.ruleId, finding.signal);
  }

  const selectorParts = rawSelectors.split(",").map((part) => part.trim());
  if (selectorParts.length === 0 || selectorParts.some((part) => part.length === 0)) {
    throw new UnsupportedFindingError(finding.ruleId, finding.signal);
  }

  const seenKeys = new Set<string>();
  let service: string | undefined;
  let route: string | undefined;
  let method: string | undefined;

  for (const part of selectorParts) {
    const kv = /^([a-zA-Z_][a-zA-Z0-9_]*)=([^\s,=]+)$/.exec(part);
    if (!kv) {
      throw new UnsupportedFindingError(finding.ruleId, finding.signal);
    }
    const [, key, value] = kv;
    if (seenKeys.has(key)) {
      throw new UnsupportedFindingError(finding.ruleId, finding.signal);
    }
    seenKeys.add(key);

    if (SERVICE_LABEL_ALIAS_SET.has(key)) {
      if (!isValidServiceName(value)) {
        throw new UnsupportedFindingError(finding.ruleId, finding.signal);
      }
      if (service !== undefined && service !== value) {
        throw new UnsupportedFindingError(finding.ruleId, finding.signal);
      }
      service = value;
    } else if (key === "route") {
      if (!isValidRoute(value)) {
        throw new UnsupportedFindingError(finding.ruleId, finding.signal);
      }
      route = value;
    } else if (key === "method") {
      if (!isValidHttpMethod(value)) {
        throw new UnsupportedFindingError(finding.ruleId, finding.signal);
      }
      method = value;
    } else {
      throw new UnsupportedFindingError(finding.ruleId, finding.signal);
    }
  }

  if (!service || !route) {
    throw new UnsupportedFindingError(finding.ruleId, finding.signal);
  }

  const labels: MetricSelectorLabels = {
    service,
    route,
    ...(method ? { method } : {})
  };

  return { metricName: rawMetricName, labels };
}

interface ParsedEvidenceCandidate {
  hasExplicitEvidence: boolean;
  hasSamplesArray: boolean;
  sampleCount: number;
  metricName?: string;
  service?: string;
  route?: string;
  method?: string;
}

function parseEvidenceMetricCandidate(finding: FindingSummary): ParsedEvidenceCandidate {
  const raw = finding.evidenceJson;
  if (raw === undefined || raw === null) {
    return { hasExplicitEvidence: false, hasSamplesArray: false, sampleCount: 0 };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new UnsupportedFindingError(finding.ruleId, finding.signal);
  }
  const root = raw as Record<string, unknown>;
  if (Object.keys(root).length === 0) {
    return { hasExplicitEvidence: false, hasSamplesArray: false, sampleCount: 0 };
  }

  const metricNames = new Set<string>();
  const services = new Set<string>();
  const routes = new Set<string>();
  const methods = new Set<string>();

  const addMetricName = (val: unknown) => {
    if (val === undefined || val === null) return;
    if (!isValidMetricName(val)) {
      throw new UnsupportedFindingError(finding.ruleId, finding.signal);
    }
    metricNames.add(val);
  };
  const addRoute = (val: unknown) => {
    if (val === undefined || val === null) return;
    if (!isValidRoute(val)) {
      throw new UnsupportedFindingError(finding.ruleId, finding.signal);
    }
    routes.add(val);
  };
  const addMethod = (val: unknown) => {
    if (val === undefined || val === null) return;
    if (!isValidHttpMethod(val)) {
      throw new UnsupportedFindingError(finding.ruleId, finding.signal);
    }
    methods.add(val);
  };
  const collectServiceAliases = (obj: Record<string, unknown>) => {
    for (const key of SERVICE_LABEL_ALIASES) {
      if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === undefined) {
        continue;
      }
      if (!isValidServiceName(obj[key])) {
        throw new UnsupportedFindingError(finding.ruleId, finding.signal);
      }
      services.add(obj[key]);
    }
  };

  const inspectDirectObject = (obj: Record<string, unknown>) => {
    addMetricName(obj.metricName ?? obj.expectedMetric);
    collectServiceAliases(obj);
    addRoute(obj.route);
    addMethod(obj.method);

    for (const labelKey of ["labels", "requiredLabels"] as const) {
      const labelsVal = obj[labelKey];
      if (labelsVal !== undefined && labelsVal !== null) {
        if (typeof labelsVal !== "object" || Array.isArray(labelsVal)) {
          throw new UnsupportedFindingError(finding.ruleId, finding.signal);
        }
        const labelsObj = labelsVal as Record<string, unknown>;
        collectServiceAliases(labelsObj);
        addRoute(labelsObj.route);
        addMethod(labelsObj.method);
      }
    }
  };

  inspectDirectObject(root);
  if (root.requirement && typeof root.requirement === "object" && !Array.isArray(root.requirement)) {
    inspectDirectObject(root.requirement as Record<string, unknown>);
  }

  const evidenceObj = root.evidence && typeof root.evidence === "object" && !Array.isArray(root.evidence)
    ? (root.evidence as Record<string, unknown>)
    : null;
  const dataObj = evidenceObj?.data && typeof evidenceObj.data === "object" && !Array.isArray(evidenceObj.data)
    ? (evidenceObj.data as Record<string, unknown>)
    : root.data && typeof root.data === "object" && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : null;

  const rawSamples = dataObj?.samples !== undefined ? dataObj.samples : root.samples;
  let hasSamplesArray = false;
  let sampleCount = 0;

  if (rawSamples !== undefined) {
    if (!Array.isArray(rawSamples)) {
      throw new UnsupportedFindingError(finding.ruleId, finding.signal);
    }
    hasSamplesArray = true;
    sampleCount = rawSamples.length;
    for (const sample of rawSamples) {
      if (!sample || typeof sample !== "object" || Array.isArray(sample)) {
        throw new UnsupportedFindingError(finding.ruleId, finding.signal);
      }
      const sampleRecord = sample as Record<string, unknown>;
      const sampleLabels = sampleRecord.labels;
      if (sampleLabels !== undefined && sampleLabels !== null && (typeof sampleLabels !== "object" || Array.isArray(sampleLabels))) {
        throw new UnsupportedFindingError(finding.ruleId, finding.signal);
      }
      const labelsRecord = (sampleLabels as Record<string, unknown> | undefined) ?? {};
      const sampleMetricName = sampleRecord.metricName ?? labelsRecord.__name__;
      if (sampleMetricName === undefined || sampleMetricName === null) {
        throw new UnsupportedFindingError(finding.ruleId, finding.signal);
      }
      addMetricName(sampleMetricName);
      collectServiceAliases(labelsRecord);
      addRoute(labelsRecord.route);
      addMethod(labelsRecord.method);
    }
  }

  if (metricNames.size > 1 || services.size > 1 || routes.size > 1 || methods.size > 1) {
    throw new UnsupportedFindingError(finding.ruleId, finding.signal);
  }

  const hasStructuredMetricEvidence =
    hasSamplesArray ||
    metricNames.size > 0 ||
    services.size > 0 ||
    routes.size > 0 ||
    methods.size > 0 ||
    root.evidence !== undefined ||
    root.data !== undefined ||
    root.samples !== undefined ||
    root.labels !== undefined ||
    root.requiredLabels !== undefined ||
    root.requirement !== undefined;

  return {
    hasExplicitEvidence: hasStructuredMetricEvidence,
    hasSamplesArray,
    sampleCount,
    metricName: [...metricNames][0],
    service: [...services][0],
    route: [...routes][0],
    method: [...methods][0]
  };
}

export function resolveMetricTarget(finding: FindingSummary): ResolvedMetricTarget {
  const fromExpected = parseExpectedMetricTarget(finding);
  const fromEvidence = parseEvidenceMetricCandidate(finding);

  if (fromExpected) {
    if (fromEvidence.metricName && fromEvidence.metricName !== fromExpected.metricName) {
      throw new UnsupportedFindingError(finding.ruleId, finding.signal);
    }
    if (fromEvidence.service && fromEvidence.service !== fromExpected.labels?.service) {
      throw new UnsupportedFindingError(finding.ruleId, finding.signal);
    }
    if (fromEvidence.route && fromEvidence.route !== fromExpected.labels?.route) {
      throw new UnsupportedFindingError(finding.ruleId, finding.signal);
    }
    if (fromEvidence.method && fromExpected.labels?.method && fromEvidence.method !== fromExpected.labels.method) {
      throw new UnsupportedFindingError(finding.ruleId, finding.signal);
    }

    const method = fromExpected.labels?.method ?? fromEvidence.method;
    if (requiresHttpMethodSelector(finding, fromExpected.metricName) && !method) {
      throw new UnsupportedFindingError(finding.ruleId, finding.signal);
    }

    const labels: MetricSelectorLabels = {
      service: fromExpected.labels!.service,
      route: fromExpected.labels!.route,
      ...(method ? { method } : {})
    };
    return {
      metricName: fromExpected.metricName,
      labels
    };
  }

  if (fromEvidence.hasExplicitEvidence) {
    if (!fromEvidence.metricName || !fromEvidence.service || !fromEvidence.route) {
      throw new UnsupportedFindingError(finding.ruleId, finding.signal);
    }
    if (requiresHttpMethodSelector(finding, fromEvidence.metricName) && !fromEvidence.method) {
      throw new UnsupportedFindingError(finding.ruleId, finding.signal);
    }
    return {
      metricName: fromEvidence.metricName,
      labels: {
        service: fromEvidence.service,
        route: fromEvidence.route,
        ...(fromEvidence.method ? { method: fromEvidence.method } : {})
      }
    };
  }

  if (STRUCTURED_METRIC_RULE_IDS.has(finding.ruleId) || !finding.expected || !finding.expected.trim()) {
    throw new UnsupportedFindingError(finding.ruleId, finding.signal);
  }

  const fallbackName = finding.requirementId.replace(/[^a-zA-Z0-9_]/g, "_").toLowerCase();
  if (!isValidMetricName(fallbackName)) {
    throw new UnsupportedFindingError(finding.ruleId, finding.signal);
  }
  return { metricName: fallbackName };
}

function formatMetricSelectors(labels: MetricSelectorLabels): string {
  const parts = [`service=${labels.service}`, `route=${labels.route}`];
  if (labels.method) {
    parts.push(`method=${labels.method}`);
  }
  return parts.join(", ");
}

// ── Allowlisted patch generators ─────────────────────────────────────────────

function buildMetricPatch(finding: FindingSummary): RemediationPatch {
  const filePath = "config/observability/metrics.yaml";
  assertSafePatchPath(filePath);

  const target = resolveMetricTarget(finding);
  const { metricName, labels } = target;
  const selectorSummary = labels ? ` (${formatMetricSelectors(labels)})` : "";

  return {
    plannerVersion: "phase07-planner-v1",
    filePath,
    initialFileContent: [
      "# CloudPilot Observability — Metrics Configuration",
      "# cloudpilot:metrics",
      "metrics: []",
      ""
    ].join("\n"),
    prTitle: `fix(observability): add missing metric '${metricName}'`,
    prBody: [
      `## CloudPilot Remediation`,
      ``,
      `**Finding:** \`${finding.requirementId}\` (rule \`${finding.ruleId}\` v${finding.ruleVersion})`,
      `**Signal:** metric`,
      `**Gap:** ${finding.reason}`,
      ``,
      `### Expected`,
      `\`\`\``,
      finding.expected,
      `\`\`\``,
      ``,
      `### Observed`,
      `\`\`\``,
      finding.observed,
      `\`\`\``,
      ``,
      `### Change`,
      `This PR adds the missing metric configuration entry.`,
      `Review and adjust scrape intervals or label selectors as required for your environment.`,
      ``,
      `---`,
      `*Generated deterministically by CloudPilot Gap Engine. Do not merge without human review.*`
    ].join("\n"),
    commitMessage: `fix(metrics): add ${metricName} — ${finding.requirementId}`,
    summary: `Add metric '${metricName}'${selectorSummary} to metrics.yaml`,
    applyPatch(content: string): string {
      return patchObservabilityYaml(
        content,
        "metrics",
        "name",
        metricName,
        `cloudpilot:remediated:${finding.ruleId}`,
        labels ? { service: labels.service, route: labels.route, ...(labels.method ? { method: labels.method } : {}), labels } : undefined
      );
    }
  };
}

const DEFAULT_HEALTH_CHECK_INTERVAL_SECONDS = 30;

interface ResolvedHealthTarget {
  service: string;
  endpoint?: string;
  intervalSeconds?: number;
}

function resolveHealthCheckTarget(finding: FindingSummary): ResolvedHealthTarget {
  const services = new Set<string>();
  const endpoints = new Set<string>();
  const intervals = new Set<number>();

  const inspectRecord = (obj: unknown) => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
    const record = obj as Record<string, unknown>;
    for (const key of SERVICE_LABEL_ALIASES) {
      if (!Object.prototype.hasOwnProperty.call(record, key) || record[key] === undefined || record[key] === null) continue;
      if (!isValidServiceName(record[key])) {
        throw new UnsupportedFindingError(finding.ruleId, finding.signal);
      }
      services.add(record[key]);
    }
    if (record.endpoint !== undefined && record.endpoint !== null) {
      if (!isValidRoute(record.endpoint)) {
        throw new UnsupportedFindingError(finding.ruleId, finding.signal);
      }
      endpoints.add(record.endpoint);
    }
    const rawInterval = record.interval_seconds !== undefined ? record.interval_seconds : record.intervalSeconds;
    if (rawInterval !== undefined && rawInterval !== null) {
      if (typeof rawInterval !== "number" || !Number.isSafeInteger(rawInterval) || rawInterval < 1 || rawInterval > 86_400) {
        throw new UnsupportedFindingError(finding.ruleId, finding.signal);
      }
      intervals.add(rawInterval);
    }
  };

  if (finding.evidenceJson !== undefined && finding.evidenceJson !== null) {
    if (typeof finding.evidenceJson !== "object" || Array.isArray(finding.evidenceJson)) {
      throw new UnsupportedFindingError(finding.ruleId, finding.signal);
    }
    const root = finding.evidenceJson as Record<string, unknown>;
    inspectRecord(root);
    inspectRecord(root.requirement);
    if (root.evidence && typeof root.evidence === "object" && !Array.isArray(root.evidence)) {
      const ev = root.evidence as Record<string, unknown>;
      inspectRecord(ev);
      inspectRecord(ev.data);
    }
    inspectRecord(root.data);
  }

  if (services.size > 1 || endpoints.size > 1 || intervals.size > 1) {
    throw new UnsupportedFindingError(finding.ruleId, finding.signal);
  }

  let endpoint = [...endpoints][0];
  if (!endpoint) {
    const expectedMatch = finding.expected.match(/HTTP\s+health\s+endpoint\s+(\/[a-zA-Z0-9._\-\/:{}]*)/i);
    if (expectedMatch && expectedMatch[1] && isValidRoute(expectedMatch[1])) {
      endpoint = expectedMatch[1];
    }
  }

  const service = [...services][0] ?? finding.requirementId.replace(/[^a-zA-Z0-9_\-]/g, "-").toLowerCase();
  const intervalSeconds = endpoint ? ([...intervals][0] ?? DEFAULT_HEALTH_CHECK_INTERVAL_SECONDS) : undefined;

  return {
    service,
    ...(endpoint ? { endpoint } : {}),
    ...(intervalSeconds !== undefined ? { intervalSeconds } : {})
  };
}

function buildHealthPatch(finding: FindingSummary): RemediationPatch {
  const filePath = "config/observability/health-checks.yaml";
  assertSafePatchPath(filePath);

  const target = resolveHealthCheckTarget(finding);
  const svcName = target.service;
  const endpointSuffix = target.endpoint ? ` '${target.endpoint}'` : "";
  const extraFields = target.endpoint
    ? { endpoint: target.endpoint, interval_seconds: target.intervalSeconds ?? DEFAULT_HEALTH_CHECK_INTERVAL_SECONDS }
    : undefined;
  const dedupeKeys = target.endpoint ? (["service", "endpoint"] as const) : (["service"] as const);

  return {
    plannerVersion: "phase07-planner-v1",
    filePath,
    initialFileContent: [
      "# CloudPilot Observability — Health Checks",
      "# cloudpilot:health-checks",
      "health_checks: []",
      ""
    ].join("\n"),
    prTitle: `fix(observability): add missing health check${endpointSuffix} for '${svcName}'`,
    prBody: [
      `## CloudPilot Remediation`,
      ``,
      `**Finding:** \`${finding.requirementId}\` (rule \`${finding.ruleId}\` v${finding.ruleVersion})`,
      `**Signal:** health`,
      `**Gap:** ${finding.reason}`,
      ``,
      `### Expected`,
      `\`\`\``,
      finding.expected,
      `\`\`\``,
      ``,
      `### Observed`,
      `\`\`\``,
      finding.observed,
      `\`\`\``,
      ``,
      `### Change`,
      `This PR registers the missing health-check endpoint in the CloudPilot observability configuration.`,
      `Verify the endpoint URL and probe intervals before merging.`,
      ``,
      `---`,
      `*Generated deterministically by CloudPilot Gap Engine. Do not merge without human review.*`
    ].join("\n"),
    commitMessage: `fix(health): add${target.endpoint ? ` ${target.endpoint}` : ""} health check for ${svcName} — ${finding.requirementId}`,
    summary: `Add${endpointSuffix} health check for '${svcName}'`,
    applyPatch(content: string): string {
      return patchObservabilityYaml(
        content,
        "health_checks",
        "service",
        svcName,
        `cloudpilot:remediated:${finding.ruleId}`,
        extraFields,
        dedupeKeys
      );
    }
  };
}

export interface PrometheusAlertRuleInput {
  alert: string;
  expr: string;
  forDuration?: string;
  severity: "warning" | "critical";
  requirementId: string;
  summary: string;
}

const PROMETHEUS_GROUP_NAME = "cloudpilot_alerts";

function isSafePromqlExpr(expr: unknown): expr is string {
  return typeof expr === "string" && expr.trim().length > 0 && expr.length <= 512 && !/[\r\n\0]/.test(expr);
}

/**
 * Validates that a YAML string conforms to Prometheus rule_files structure:
 * { groups: [ { name: string, rules: [ { alert: string, expr: string, ... } ] } ] }.
 */
export function validatePrometheusAlertRulesYaml(content: string): void {
  const trimmed = content.trim();
  if (!trimmed) {
    throw new UnsupportedYamlStructureError("Prometheus alert rules YAML cannot be empty.");
  }
  const doc = YAML.parseDocument(content);
  if (doc.errors.length > 0) {
    throw new MalformedYamlError(`Malformed YAML document: ${doc.errors[0].message}`);
  }
  const parsed = doc.toJSON();
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new UnsupportedYamlStructureError("Prometheus alert rules root must be a mapping.");
  }
  const groups = (parsed as { groups?: unknown }).groups;
  if (!Array.isArray(groups)) {
    throw new UnsupportedYamlStructureError("Prometheus alert rules must contain a 'groups' sequence.");
  }
  for (const group of groups) {
    if (!group || typeof group !== "object" || Array.isArray(group)) {
      throw new UnsupportedYamlStructureError("Each Prometheus rule group must be a mapping.");
    }
    const g = group as { name?: unknown; rules?: unknown };
    if (typeof g.name !== "string" || !g.name.trim()) {
      throw new UnsupportedYamlStructureError("Each Prometheus rule group must have a non-empty 'name'.");
    }
    if (!Array.isArray(g.rules)) {
      throw new UnsupportedYamlStructureError(`Prometheus rule group '${g.name}' must have a 'rules' sequence.`);
    }
    for (const rule of g.rules) {
      if (!rule || typeof rule !== "object" || Array.isArray(rule)) {
        throw new UnsupportedYamlStructureError(`Each rule in group '${g.name}' must be a mapping.`);
      }
      const r = rule as { alert?: unknown; expr?: unknown };
      if (!isValidMetricName(r.alert)) {
        throw new UnsupportedYamlStructureError(`Invalid Prometheus alert name '${String(r.alert)}' in group '${g.name}'.`);
      }
      if (!isSafePromqlExpr(r.expr)) {
        throw new UnsupportedYamlStructureError(`Alert '${r.alert}' in group '${g.name}' must have a valid non-empty 'expr'.`);
      }
    }
  }
}

/**
 * Idempotently patches a Prometheus rule_files YAML document with an alerting rule
 * inside the `cloudpilot_alerts` group, preserving unrelated groups and comments.
 */
export function patchPrometheusAlertRulesYaml(
  content: string,
  rule: PrometheusAlertRuleInput,
  comment?: string
): string {
  if (!isValidMetricName(rule.alert)) {
    throw new UnsupportedFindingError("alert-rule", `invalid alert name '${rule.alert}'`);
  }
  if (!isSafePromqlExpr(rule.expr)) {
    throw new UnsupportedFindingError("alert-rule", "invalid PromQL expr");
  }

  const trimmed = content.trim();
  const doc = trimmed.length === 0 ? new YAML.Document({ groups: [] }) : YAML.parseDocument(content);

  if (doc.errors.length > 0) {
    throw new MalformedYamlError(`Malformed YAML document: ${doc.errors[0].message}`);
  }
  if (!doc.contents) {
    doc.contents = doc.createNode({ groups: [] });
  }
  if (!YAML.isMap(doc.contents)) {
    throw new UnsupportedYamlStructureError("Prometheus alert rules root must be a YAML mapping.");
  }

  const rootMap = doc.contents as YAML.YAMLMap;
  let groupsNode: unknown = rootMap.get("groups", true);
  if (groupsNode === undefined || groupsNode === null) {
    groupsNode = doc.createNode([]);
    rootMap.set("groups", groupsNode);
  }
  if (!YAML.isSeq(groupsNode)) {
    throw new UnsupportedYamlStructureError("Property 'groups' must be a sequence.");
  }

  const groupsSeq = groupsNode as YAML.YAMLSeq;
  if (groupsSeq.flow) {
    groupsSeq.flow = false;
  }

  // Validate any pre-existing groups/rules before modifying
  if (trimmed.length > 0 && rootMap.has("groups")) {
    validatePrometheusAlertRulesYaml(content);
  }

  let targetGroupMap: YAML.YAMLMap | null = null;
  for (const item of groupsSeq.items) {
    const json = item && typeof (item as any).toJSON === "function" ? (item as any).toJSON() : item;
    if (json && typeof json === "object" && (json as { name?: unknown }).name === PROMETHEUS_GROUP_NAME && YAML.isMap(item)) {
      targetGroupMap = item as YAML.YAMLMap;
      break;
    }
  }

  if (!targetGroupMap) {
    targetGroupMap = doc.createNode({ name: PROMETHEUS_GROUP_NAME, rules: [] }) as YAML.YAMLMap;
    groupsSeq.items.push(targetGroupMap);
  }

  let rulesNode: unknown = targetGroupMap.get("rules", true);
  if (rulesNode === undefined || rulesNode === null) {
    rulesNode = doc.createNode([]);
    targetGroupMap.set("rules", rulesNode);
  }
  if (!YAML.isSeq(rulesNode)) {
    throw new UnsupportedYamlStructureError("Group 'rules' must be a sequence.");
  }
  const rulesSeq = rulesNode as YAML.YAMLSeq;
  if (rulesSeq.flow) {
    rulesSeq.flow = false;
  }

  for (const existingRule of rulesSeq.items) {
    const json = existingRule && typeof (existingRule as any).toJSON === "function" ? (existingRule as any).toJSON() : existingRule;
    if (json && typeof json === "object" && (json as { alert?: unknown }).alert === rule.alert) {
      return content;
    }
  }

  const ruleNode = doc.createNode({
    alert: rule.alert,
    expr: rule.expr,
    for: rule.forDuration ?? "1m",
    labels: {
      severity: rule.severity,
      requirement_id: rule.requirementId
    },
    annotations: {
      summary: rule.summary
    }
  });
  if (comment) {
    ruleNode.comment = ` ${comment}`;
  }
  rulesSeq.items.push(ruleNode);

  const result = doc.toString();
  validatePrometheusAlertRulesYaml(result);
  return result;
}

function resolveAlertRuleSpec(finding: FindingSummary): PrometheusAlertRuleInput {
  let alertName = finding.requirementId.replace(/[^a-zA-Z0-9_:]/g, "_").toLowerCase();
  if (!/^[a-zA-Z_:]/.test(alertName)) {
    alertName = `_${alertName}`;
  }
  if (!isValidMetricName(alertName)) {
    throw new UnsupportedFindingError(finding.ruleId, finding.signal);
  }

  const ev = finding.evidenceJson && typeof finding.evidenceJson === "object" && !Array.isArray(finding.evidenceJson)
    ? (finding.evidenceJson as Record<string, unknown>)
    : null;

  let expr = "up == 0";
  if (ev && isSafePromqlExpr(ev.expr)) {
    expr = ev.expr.trim();
  } else if (ev && isValidMetricName(ev.metricName)) {
    expr = `absent(${ev.metricName}) == 1`;
  }

  const severity: "warning" | "critical" =
    ev?.severity === "critical" || /\bcritical\b/i.test(finding.expected)
      ? "critical"
      : "warning";

  return {
    alert: alertName,
    expr,
    forDuration: "1m",
    severity,
    requirementId: finding.requirementId,
    summary: `CloudPilot alert rule for ${finding.requirementId}`
  };
}

function buildAlertPatch(finding: FindingSummary): RemediationPatch {
  const filePath = "config/observability/alert-rules.yaml";
  assertSafePatchPath(filePath);

  const ruleSpec = resolveAlertRuleSpec(finding);

  return {
    plannerVersion: "phase07-planner-v1",
    filePath,
    initialFileContent: [
      "# CloudPilot Observability — Alert Rules",
      "# cloudpilot:alerts",
      "groups: []",
      ""
    ].join("\n"),
    prTitle: `fix(observability): add missing alert rule '${ruleSpec.alert}'`,
    prBody: [
      `## CloudPilot Remediation`,
      ``,
      `**Finding:** \`${finding.requirementId}\` (rule \`${finding.ruleId}\` v${finding.ruleVersion})`,
      `**Signal:** alert`,
      `**Gap:** ${finding.reason}`,
      ``,
      `### Expected`,
      `\`\`\``,
      finding.expected,
      `\`\`\``,
      ``,
      `### Observed`,
      `\`\`\``,
      finding.observed,
      `\`\`\``,
      ``,
      `### Change`,
      `Adds Prometheus alerting rule \`${ruleSpec.alert}\` (\`expr: ${ruleSpec.expr}\`, \`severity: ${ruleSpec.severity}\`) to \`groups[].rules\`.`,
      ``,
      `---`,
      `*Generated deterministically by CloudPilot Gap Engine. Do not merge without human review.*`
    ].join("\n"),
    commitMessage: `fix(alerts): add alert rule ${ruleSpec.alert} — ${finding.requirementId}`,
    summary: `Add Prometheus alert rule '${ruleSpec.alert}'`,
    applyPatch(content: string): string {
      return patchPrometheusAlertRulesYaml(
        content,
        ruleSpec,
        `cloudpilot:remediated:${finding.ruleId}`
      );
    }
  };
}

export function validateTracingConfigYaml(content: string): void {
  const doc = YAML.parseDocument(content, { strict: true });
  if (doc.errors.length > 0) {
    throw new MalformedYamlError(`Malformed YAML document: ${doc.errors[0].message}`);
  }
  const parsed = doc.toJSON() as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new UnsupportedYamlStructureError("Tracing config root must be a YAML mapping.");
  }
  const tracing = (parsed as { tracing?: unknown }).tracing;
  if (!tracing || typeof tracing !== "object" || Array.isArray(tracing)) {
    throw new UnsupportedYamlStructureError("Property 'tracing' must be a YAML mapping.");
  }
  const record = tracing as Record<string, unknown>;
  if (typeof record.enabled !== "boolean") {
    throw new UnsupportedYamlStructureError("Property 'tracing.enabled' must be a boolean.");
  }
  if (record.propagators !== undefined && !Array.isArray(record.propagators)) {
    throw new UnsupportedYamlStructureError("Property 'tracing.propagators' must be a sequence.");
  }
}

export function patchTracingYaml(
  content: string,
  serviceName: string
): string {
  const trimmed = content.trim();
  const doc = trimmed.length === 0
    ? new YAML.Document({ tracing: { enabled: true, service_name: serviceName, propagators: ["tracecontext", "baggage"], sample_ratio: 1.0 } })
    : YAML.parseDocument(content, { strict: true });

  if (doc.errors.length > 0) {
    throw new MalformedYamlError(`Malformed YAML document: ${doc.errors[0].message}`);
  }
  if (!doc.contents) {
    doc.contents = doc.createNode({
      tracing: {
        enabled: true,
        service_name: serviceName,
        propagators: ["tracecontext", "baggage"],
        sample_ratio: 1.0
      }
    });
  }
  if (!YAML.isMap(doc.contents)) {
    throw new UnsupportedYamlStructureError("Tracing config root must be a YAML mapping.");
  }

  const rootMap = doc.contents as YAML.YAMLMap;
  let tracingNode: unknown = rootMap.get("tracing", true);
  if (tracingNode === undefined || tracingNode === null) {
    tracingNode = doc.createNode({});
    rootMap.set("tracing", tracingNode);
  }
  if (!YAML.isMap(tracingNode)) {
    throw new UnsupportedYamlStructureError("Property 'tracing' must be a YAML mapping.");
  }

  const tracingMap = tracingNode as YAML.YAMLMap;
  const currentEnabled = tracingMap.get("enabled");
  const currentPropNode = tracingMap.get("propagators");
  const currentProps = currentPropNode && typeof (currentPropNode as any).toJSON === "function"
    ? (currentPropNode as any).toJSON()
    : currentPropNode;

  const hasTraceContext = Array.isArray(currentProps) && currentProps.includes("tracecontext");
  const hasBaggage = Array.isArray(currentProps) && currentProps.includes("baggage");
  const servicesNode = rootMap.get("services", true);
  if (servicesNode !== undefined && !YAML.isMap(servicesNode)) {
    throw new UnsupportedYamlStructureError("Property 'services' must be a YAML mapping.");
  }
  const serviceNode = YAML.isMap(servicesNode) ? servicesNode.get(serviceName, true) : undefined;
  if (serviceNode !== undefined && !YAML.isMap(serviceNode)) {
    throw new UnsupportedYamlStructureError("Tracing service configuration must be a YAML mapping.");
  }
  const serviceDisabled = YAML.isMap(serviceNode) && serviceNode.get("enabled") === false;
  if (currentEnabled === true && hasTraceContext && hasBaggage && !serviceDisabled && trimmed.length > 0) {
    return content;
  }

  if (serviceDisabled && YAML.isMap(serviceNode)) serviceNode.set("enabled", true);

  tracingMap.set("enabled", true);
  if (!tracingMap.has("service_name")) {
    tracingMap.set("service_name", serviceName);
  }
  tracingMap.set("propagators", doc.createNode(["tracecontext", "baggage"]));
  if (!tracingMap.has("sample_ratio")) {
    tracingMap.set("sample_ratio", 1.0);
  }

  const output = doc.toString({ indent: 2 });
  validateTracingConfigYaml(output);
  return output;
}

function resolveTraceServiceName(finding: FindingSummary): string {
  const match = finding.expected.match(/service\s+['"]?([a-zA-Z0-9_.\-]+)['"]?/i);
  if (match && match[1]) {
    return match[1];
  }
  return "demo-service";
}

function buildTracePatch(finding: FindingSummary): RemediationPatch {
  const filePath = "config/observability/tracing.yaml";
  assertSafePatchPath(filePath);
  const serviceName = resolveTraceServiceName(finding);

  return {
    plannerVersion: "phase07-planner-v1",
    filePath,
    initialFileContent: [
      "# CloudPilot Observability — Distributed Tracing",
      "# cloudpilot:tracing",
      "tracing:",
      "  enabled: false",
      `  service_name: ${serviceName}`,
      "  propagators: []",
      ""
    ].join("\n"),
    prTitle: `fix(observability): enable OpenTelemetry tracing & W3C propagation for '${serviceName}'`,
    prBody: [
      `## CloudPilot Remediation`,
      ``,
      `**Finding:** \`${finding.requirementId}\` (rule \`${finding.ruleId}\` v${finding.ruleVersion})`,
      `**Signal:** trace`,
      `**Gap:** ${finding.reason}`,
      ``,
      `### Expected`,
      `\`\`\``,
      finding.expected,
      `\`\`\``,
      ``,
      `### Observed`,
      `\`\`\``,
      finding.observed,
      `\`\`\``,
      ``,
      `### Change`,
      `Enables OpenTelemetry SDK tracing (\`tracing.enabled: true\`) and W3C \`tracecontext\` / \`baggage\` propagation for \`${serviceName}\` in \`config/observability/tracing.yaml\`.`,
      ``,
      `---`,
      `*Generated deterministically by CloudPilot Gap Engine. Do not merge without human review.*`
    ].join("\n"),
    commitMessage: `fix(tracing): enable OTel tracing and propagation for ${serviceName} — ${finding.requirementId}`,
    summary: `Enable OpenTelemetry tracing and W3C propagation for '${serviceName}'`,
    applyPatch(content: string): string {
      return patchTracingYaml(content, serviceName);
    }
  };
}

function isValidLogFieldName(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(value);
}

function isValidLogServiceLabel(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(value);
}

export interface ResolvedLogTarget {
  service: string;
  requiredFields: string[];
  serviceLabel?: string;
}

export function validateLoggingConfigYaml(content: string): void {
  const doc = YAML.parseDocument(content, { strict: true });
  if (doc.errors.length > 0) {
    throw new MalformedYamlError(`Malformed YAML document: ${doc.errors[0].message}`);
  }
  const parsed = doc.toJSON() as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new UnsupportedYamlStructureError("Logging config root must be a YAML mapping.");
  }
  const root = parsed as Record<string, unknown>;
  const logging = root.logging;
  if (!logging || typeof logging !== "object" || Array.isArray(logging)) {
    throw new UnsupportedYamlStructureError("Property 'logging' must be a YAML mapping.");
  }
  const loggingRecord = logging as Record<string, unknown>;
  if (loggingRecord.format !== "json") {
    throw new UnsupportedYamlStructureError("Property 'logging.format' must be 'json'.");
  }
  if (loggingRecord.service_label !== undefined && !isValidLogServiceLabel(loggingRecord.service_label)) {
    throw new UnsupportedYamlStructureError("Property 'logging.service_label' must be a valid label name.");
  }
  if (loggingRecord.required_fields !== undefined) {
    if (!Array.isArray(loggingRecord.required_fields) || !loggingRecord.required_fields.every(isValidLogFieldName)) {
      throw new UnsupportedYamlStructureError("Property 'logging.required_fields' must be a sequence of valid field names.");
    }
  }
  const services = root.services;
  if (!services || typeof services !== "object" || Array.isArray(services)) {
    throw new UnsupportedYamlStructureError("Property 'services' must be a YAML mapping.");
  }
  for (const [svc, svcConfig] of Object.entries(services as Record<string, unknown>)) {
    if (!isValidServiceName(svc)) {
      throw new UnsupportedYamlStructureError(`Invalid service name '${svc}' in logging.yaml.`);
    }
    if (!svcConfig || typeof svcConfig !== "object" || Array.isArray(svcConfig)) {
      throw new UnsupportedYamlStructureError(`Logging configuration for service '${svc}' must be a YAML mapping.`);
    }
    const cfg = svcConfig as Record<string, unknown>;
    if (cfg.enabled !== undefined && typeof cfg.enabled !== "boolean") {
      throw new UnsupportedYamlStructureError(`Property 'services.${svc}.enabled' must be a boolean.`);
    }
    if (cfg.structured_json !== undefined && typeof cfg.structured_json !== "boolean") {
      throw new UnsupportedYamlStructureError(`Property 'services.${svc}.structured_json' must be a boolean.`);
    }
    if (cfg.required_fields !== undefined) {
      if (!Array.isArray(cfg.required_fields) || !cfg.required_fields.every(isValidLogFieldName)) {
        throw new UnsupportedYamlStructureError(`Property 'services.${svc}.required_fields' must be a sequence of valid field names.`);
      }
    }
  }
}

export function patchLoggingYaml(
  content: string,
  serviceName: string,
  requiredFields: readonly string[],
  serviceLabel?: string
): string {
  if (!isValidServiceName(serviceName)) {
    throw new UnsupportedYamlStructureError(`Invalid logging service name '${serviceName}'.`);
  }
  const normalizedFields: string[] = [];
  for (const field of requiredFields) {
    if (!isValidLogFieldName(field)) {
      throw new UnsupportedYamlStructureError(`Invalid structured log field '${String(field)}'.`);
    }
    if (!normalizedFields.includes(field)) {
      normalizedFields.push(field);
    }
  }
  if (normalizedFields.length === 0 || normalizedFields.length > 20) {
    throw new UnsupportedYamlStructureError("Logging patch requires between 1 and 20 valid required_fields.");
  }
  if (serviceLabel !== undefined && !isValidLogServiceLabel(serviceLabel)) {
    throw new UnsupportedYamlStructureError(`Invalid logging service_label '${serviceLabel}'.`);
  }

  const trimmed = content.trim();
  const doc = trimmed.length === 0
    ? new YAML.Document({
        logging: {
          format: "json",
          ...(serviceLabel ? { service_label: serviceLabel } : { service_label: "service_name" }),
          required_fields: ["timestamp", "level", "service", "message"]
        },
        services: {
          [serviceName]: {
            enabled: true,
            structured_json: true,
            required_fields: normalizedFields
          }
        }
      })
    : YAML.parseDocument(content, { strict: true });

  if (doc.errors.length > 0) {
    throw new MalformedYamlError(`Malformed YAML document: ${doc.errors[0].message}`);
  }
  if (!doc.contents) {
    doc.contents = doc.createNode({
      logging: {
        format: "json",
        ...(serviceLabel ? { service_label: serviceLabel } : { service_label: "service_name" }),
        required_fields: ["timestamp", "level", "service", "message"]
      },
      services: {
        [serviceName]: {
          enabled: true,
          structured_json: true,
          required_fields: normalizedFields
        }
      }
    });
  }
  if (!YAML.isMap(doc.contents)) {
    throw new UnsupportedYamlStructureError("Logging config root must be a YAML mapping.");
  }

  const rootMap = doc.contents as YAML.YAMLMap;
  let loggingNode: unknown = rootMap.get("logging", true);
  if (loggingNode === undefined || loggingNode === null) {
    loggingNode = doc.createNode({ format: "json" });
    rootMap.set("logging", loggingNode);
  }
  if (!YAML.isMap(loggingNode)) {
    throw new UnsupportedYamlStructureError("Property 'logging' must be a YAML mapping.");
  }
  const loggingMap = loggingNode as YAML.YAMLMap;

  let servicesNode: unknown = rootMap.get("services", true);
  if (servicesNode === undefined || servicesNode === null) {
    servicesNode = doc.createNode({});
    rootMap.set("services", servicesNode);
  }
  if (!YAML.isMap(servicesNode)) {
    throw new UnsupportedYamlStructureError("Property 'services' must be a YAML mapping.");
  }
  const servicesMap = servicesNode as YAML.YAMLMap;

  let serviceNode: unknown = servicesMap.get(serviceName, true);
  if (serviceNode === undefined || serviceNode === null) {
    serviceNode = doc.createNode({
      enabled: true,
      structured_json: true,
      required_fields: []
    });
    servicesMap.set(serviceName, serviceNode);
  }
  if (!YAML.isMap(serviceNode)) {
    throw new UnsupportedYamlStructureError(`Logging configuration for service '${serviceName}' must be a YAML mapping.`);
  }
  const serviceMap = serviceNode as YAML.YAMLMap;

  const existingFieldsNode = serviceMap.get("required_fields", true);
  if (existingFieldsNode !== undefined && existingFieldsNode !== null && !YAML.isSeq(existingFieldsNode)) {
    throw new UnsupportedYamlStructureError(`Property 'services.${serviceName}.required_fields' must be a sequence.`);
  }
  const existingFieldsRaw = existingFieldsNode && YAML.isSeq(existingFieldsNode)
    ? (existingFieldsNode.toJSON() as unknown[])
    : [];
  if (!existingFieldsRaw.every(isValidLogFieldName)) {
    throw new UnsupportedYamlStructureError(`Property 'services.${serviceName}.required_fields' must contain only valid field names.`);
  }
  const existingFields = existingFieldsRaw as string[];
  const missingFields = normalizedFields.filter((f) => !existingFields.includes(f));

  const formatOk = loggingMap.get("format") === "json";
  const enabledOk = serviceMap.get("enabled") === true;
  const jsonOk = serviceMap.get("structured_json") === true;

  if (trimmed.length > 0 && formatOk && enabledOk && jsonOk && missingFields.length === 0 && existingFieldsNode !== undefined) {
    validateLoggingConfigYaml(content);
    return content;
  }

  loggingMap.set("format", "json");
  if (!loggingMap.has("service_label") && serviceLabel) {
    loggingMap.set("service_label", serviceLabel);
  }

  serviceMap.set("enabled", true);
  serviceMap.set("structured_json", true);
  const mergedFields = [...existingFields, ...missingFields];
  serviceMap.set("required_fields", doc.createNode(mergedFields));

  const output = doc.toString({ indent: 2 });
  validateLoggingConfigYaml(output);
  return output;
}

export function resolveLogTarget(finding: FindingSummary): ResolvedLogTarget {
  const services = new Set<string>();
  const fields: string[] = [];
  const serviceLabels = new Set<string>();

  const addField = (value: unknown) => {
    if (!isValidLogFieldName(value)) {
      throw new UnsupportedFindingError(finding.ruleId, finding.signal);
    }
    if (!fields.includes(value)) {
      fields.push(value);
    }
  };

  const inspectRecord = (obj: unknown) => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
    const record = obj as Record<string, unknown>;
    for (const key of SERVICE_LABEL_ALIASES) {
      if (!Object.prototype.hasOwnProperty.call(record, key) || record[key] === undefined || record[key] === null) continue;
      if (!isValidServiceName(record[key])) {
        throw new UnsupportedFindingError(finding.ruleId, finding.signal);
      }
      services.add(record[key]);
    }
    if (record.logServiceLabel !== undefined && record.logServiceLabel !== null) {
      if (!isValidLogServiceLabel(record.logServiceLabel)) {
        throw new UnsupportedFindingError(finding.ruleId, finding.signal);
      }
      serviceLabels.add(record.logServiceLabel);
    }
    if (record.serviceLabel !== undefined && record.serviceLabel !== null) {
      if (!isValidLogServiceLabel(record.serviceLabel)) {
        throw new UnsupportedFindingError(finding.ruleId, finding.signal);
      }
      serviceLabels.add(record.serviceLabel);
    }
    if (record.fields !== undefined && record.fields !== null) {
      if (!Array.isArray(record.fields)) {
        throw new UnsupportedFindingError(finding.ruleId, finding.signal);
      }
      for (const item of record.fields) addField(item);
    }
    if (record.missingFields !== undefined && record.missingFields !== null) {
      if (!Array.isArray(record.missingFields)) {
        throw new UnsupportedFindingError(finding.ruleId, finding.signal);
      }
      for (const item of record.missingFields) addField(item);
    }
  };

  if (finding.evidenceJson !== undefined && finding.evidenceJson !== null) {
    if (typeof finding.evidenceJson !== "object" || Array.isArray(finding.evidenceJson)) {
      throw new UnsupportedFindingError(finding.ruleId, finding.signal);
    }
    const root = finding.evidenceJson as Record<string, unknown>;
    inspectRecord(root);
    inspectRecord(root.requirement);
    if (root.evidence && typeof root.evidence === "object" && !Array.isArray(root.evidence)) {
      const ev = root.evidence as Record<string, unknown>;
      inspectRecord(ev);
      inspectRecord(ev.data);
    }
    inspectRecord(root.data);
  }

  if (services.size !== 1 || serviceLabels.size > 1) {
    throw new UnsupportedFindingError(finding.ruleId, finding.signal);
  }

  if (fields.length === 0 && typeof finding.expected === "string") {
    const match = finding.expected.match(/required\s+fields:\s*([a-zA-Z0-9_,\s]+?)\.?$/i);
    if (match && match[1]) {
      const parsedFields = match[1].split(",").map((part) => part.trim()).filter(Boolean);
      for (const item of parsedFields) addField(item);
    }
  }

  if (fields.length === 0 || fields.length > 20) {
    throw new UnsupportedFindingError(finding.ruleId, finding.signal);
  }

  return {
    service: [...services][0]!,
    requiredFields: fields,
    ...(serviceLabels.size === 1 ? { serviceLabel: [...serviceLabels][0]! } : {})
  };
}

function buildLogPatch(finding: FindingSummary): RemediationPatch {
  const filePath = "config/observability/logging.yaml";
  assertSafePatchPath(filePath);
  const target = resolveLogTarget(finding);
  const fieldsSummary = target.requiredFields.join(", ");
  const initialLabel = target.serviceLabel ?? "service_name";

  return {
    plannerVersion: "phase07-planner-v1",
    filePath,
    initialFileContent: [
      "# CloudPilot Observability — Structured Logging",
      "# cloudpilot:logging",
      "logging:",
      "  format: json",
      `  service_label: ${initialLabel}`,
      "  required_fields:",
      "    - timestamp",
      "    - level",
      "    - service",
      "    - message",
      "services: {}",
      ""
    ].join("\n"),
    prTitle: `fix(observability): configure structured JSON logging fields for '${target.service}'`,
    prBody: [
      `## CloudPilot Remediation`,
      ``,
      `**Finding:** \`${finding.requirementId}\` (rule \`${finding.ruleId}\` v${finding.ruleVersion})`,
      `**Signal:** log`,
      `**Gap:** ${finding.reason}`,
      ``,
      `### Expected`,
      `\`\`\``,
      finding.expected,
      `\`\`\``,
      ``,
      `### Observed`,
      `\`\`\``,
      finding.observed,
      `\`\`\``,
      ``,
      `### Change`,
      `Updates configuration-gated structured JSON logging for \`${target.service}\` in \`config/observability/logging.yaml\` to ensure required fields (${fieldsSummary}) are declared.`,
      ``,
      `> Note: CloudPilot only remediates supported configuration-gated structured logging declarations in \`config/observability/logging.yaml\` and does not perform arbitrary application logging code edits.`,
      ``,
      `---`,
      `*Generated deterministically by CloudPilot Gap Engine. Do not merge without human review.*`
    ].join("\n"),
    commitMessage: `fix(logging): declare structured log fields for ${target.service} — ${finding.requirementId}`,
    summary: `Configure structured JSON logging fields (${fieldsSummary}) for '${target.service}' in logging.yaml`,
    applyPatch(content: string): string {
      return patchLoggingYaml(content, target.service, target.requiredFields, target.serviceLabel);
    }
  };
}

// ── Signal dispatch ───────────────────────────────────────────────────────────

const SIGNAL_BUILDERS: Record<string, (f: FindingSummary) => RemediationPatch> = {
  metric: buildMetricPatch,
  health: buildHealthPatch,
  alert:  buildAlertPatch,
  trace:  buildTracePatch,
  log:    buildLogPatch
};

/**
 * Returns a deterministic patch for the given gap finding, or throws
 * UnsupportedFindingError if the signal/rule is not in the allowlist.
 *
 * Only `gap` outcome findings are patchable; pass/unknown/inconclusive findings
 * should be filtered by the caller before invoking this function.
 */
export function planRemediation(finding: FindingSummary): RemediationPatch {
  if (finding.outcome !== "gap") {
    throw new UnsupportedFindingError(finding.ruleId, finding.signal);
  }

  const builder = SIGNAL_BUILDERS[finding.signal];
  if (!builder) {
    throw new UnsupportedFindingError(finding.ruleId, finding.signal);
  }

  return builder(finding);
}

/**
 * Returns true if the given signal is supported for remediation.
 */
export function isRemediationSupported(signal: string, outcome: string): boolean {
  return outcome === "gap" && signal in SIGNAL_BUILDERS;
}

/**
 * Builds a stable idempotency key for a finding → patch combination.
 * Same finding + ruleId + ruleVersion always maps to the same key.
 */
export function buildIdempotencyKey(
  tenantId: string,
  findingId: string,
  ruleId: string,
  ruleVersion: string
): string {
  return `${tenantId}:${findingId}:${ruleId}:${ruleVersion}`;
}
