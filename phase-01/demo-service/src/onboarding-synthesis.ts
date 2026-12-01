import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseAllDocuments } from "yaml";
import {
  discoverArchitecture,
  type ArchitectureDiscoveryResult,
  type DiscoveredService
} from "./architecture-discovery";
import type {
  AlertSeverity,
  AlertSignal,
  ExpectedAlertRequirement,
  ExpectedHealthCheckRequirement,
  ExpectedLogRequirement,
  ExpectedMetricRequirement,
  ExpectedObservabilityModel,
  ExpectedRequirement,
  ExpectedTraceRequirement
} from "./expected-observability";
import {
  analyzeNodeExpressSource,
  type SourceLineEvidence,
  type SourceObservabilityAnalysis,
  type SourceSnapshotFile
} from "./source-observability-analysis";

export interface OnboardingDiscoveredFact {
  id: string;
  category: "service" | "route" | "metric" | "health" | "log" | "trace" | "alert" | "telemetry_target";
  serviceName?: string;
  summary: string;
  evidence: SourceLineEvidence[];
}

export interface OnboardingMetricConfig {
  serviceName: string;
  route: string;
  method: string;
  minimumCount: number;
  maxEvidenceAgeMs: number;
}

export interface OnboardingRecommendation {
  id: string;
  signal: ExpectedRequirement["signal"];
  serviceName: string;
  title: string;
  rationale: string;
  confidence: "high" | "medium" | "needs_input";
  selectedByDefault: boolean;
  requirement: ExpectedRequirement;
  metricConfig?: OnboardingMetricConfig;
  evidence: SourceLineEvidence[];
  humanInputsNeeded: string[];
}

export interface OnboardingHumanInput {
  key: string;
  label: string;
  reason: string;
  suggestedValue?: string;
  requiredBeforeScan: boolean;
}

export interface RepositoryOnboardingPlan {
  status: "success" | "partial" | "unsupported" | "invalid";
  sourceDigest: string;
  architecture: ArchitectureDiscoveryResult;
  sourceAnalysis: SourceObservabilityAnalysis;
  facts: OnboardingDiscoveredFact[];
  recommendations: OnboardingRecommendation[];
  suggestedTargetConfig: {
    prometheusBaseUrl?: string;
    healthBaseUrl?: string;
    traceBackendUrl?: string;
    logBackendUrl?: string;
    logServiceLabel?: string;
    alertBackendUrl?: string;
    metricConfigs: Record<string, OnboardingMetricConfig>;
  };
  humanInputs: OnboardingHumanInput[];
  diagnostics: string[];
}

const INFRA_IMAGES = /^(?:postgres|postgresql|redis|mongo|mongodb|mysql|mariadb|prom\/prometheus|prometheus|grafana\/loki|loki|grafana\/promtail|promtail|jaegertracing|jaeger|otel\/opentelemetry-collector|otel-collector|grafana\/grafana|grafana|nginx|traefik|caddy)(?:[:/@]|$)/i;
const INFRA_SERVICE_NAMES = new Set([
  "postgres", "postgresql", "db", "redis", "mongo", "mongodb", "mysql",
  "prometheus", "loki", "promtail", "jaeger", "otel-collector", "collector", "grafana"
]);

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function isSafePath(filePath: string): boolean {
  const parts = filePath.split("/");
  return filePath.length > 0 && parts.every((part) => part.length > 0 && part !== "." && part !== ".." && !part.startsWith(".env"));
}

function isManifestFile(file: SourceSnapshotFile): boolean {
  const p = normalizePath(file.path).toLowerCase();
  if (!p.endsWith(".yaml") && !p.endsWith(".yml")) return false;
  if (/(?:^|\/)(?:docker-)?compose[^/]*\.ya?ml$/.test(p)) return true;
  if (/(?:^|\/)(?:k8s|kubernetes|manifests|deploy)\//.test(p)) return true;
  return /^\s*services\s*:/m.test(file.content) || (/^\s*apiVersion\s*:/m.test(file.content) && /^\s*kind\s*:/m.test(file.content));
}

function isInfraService(service: DiscoveredService): boolean {
  if (service.image && INFRA_IMAGES.test(service.image.trim())) return true;
  return INFRA_SERVICE_NAMES.has(service.name.toLowerCase()) && !service.buildContext;
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "service";
}

function parseYamlDocs(content: string): unknown[] {
  const out: unknown[] = [];
  try {
    for (const doc of parseAllDocuments(content)) {
      if (doc.errors.length === 0) out.push(doc.toJS());
    }
  } catch {
    return [];
  }
  return out;
}

function lineOf(content: string, needle: string): number {
  const lines = content.split(/\r?\n/);
  const idx = lines.findIndex((line) => line.includes(needle));
  return idx >= 0 ? idx + 1 : 1;
}

function hostPortFromMapping(ports: string[]): string | undefined {
  for (const mapping of ports) {
    const clean = mapping.split("/")[0]?.trim() ?? "";
    const parts = clean.split(":");
    if (parts.length >= 2) {
      const hostPort = parts[parts.length - 2]?.trim();
      if (hostPort && /^\d+$/.test(hostPort)) return hostPort;
    } else if (/^\d+$/.test(clean)) {
      return clean;
    }
  }
  return undefined;
}

function parsePackageServiceName(files: readonly SourceSnapshotFile[]): string | undefined {
  const pkg = files.find((f) => f.path === "package.json" || f.path.endsWith("/package.json"));
  if (!pkg) return undefined;
  try {
    const parsed = JSON.parse(pkg.content) as { name?: unknown };
    return typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : undefined;
  } catch {
    return undefined;
  }
}

function inferGroupPrefix(service: DiscoveredService, allFiles: readonly SourceSnapshotFile[]): string | null {
  if (service.buildContext) {
    const cleaned = normalizePath(service.buildContext);
    if (cleaned === "." || cleaned === "") return "";
    if (allFiles.some((f) => normalizePath(f.path).startsWith(`${cleaned}/`))) return `${cleaned}/`;
  }
  const byName = `${service.name}/`;
  if (allFiles.some((f) => normalizePath(f.path).startsWith(byName))) return byName;
  return null;
}

async function discoverManifests(manifestFiles: readonly SourceSnapshotFile[]): Promise<ArchitectureDiscoveryResult> {
  if (manifestFiles.length === 0) {
    return {
      status: "unsupported",
      model: { schemaVersion: "cloudpilot.architecture.v1", services: [], resources: [] },
      diagnostics: []
    };
  }
  const tempRoot = await mkdtemp(path.join(tmpdir(), "cloudpilot-onboarding-"));
  try {
    const includePaths: string[] = [];
    for (const file of manifestFiles) {
      const rel = normalizePath(file.path);
      const target = path.join(tempRoot, ...rel.split("/"));
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, file.content, "utf8");
      includePaths.push(rel);
    }
    return await discoverArchitecture({ repositoryRoot: tempRoot, includePaths });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

interface PromClientMetricDecl {
  metricName: string;
  labels: string[];
  configGated: boolean;
  evidence: SourceLineEvidence;
}

function detectPromClientCounters(files: readonly SourceSnapshotFile[]): PromClientMetricDecl[] {
  const results: PromClientMetricDecl[] = [];
  const seen = new Set<string>();
  const counterRegex = /new\s+(?:[A-Za-z0-9_]+\.)?Counter\s*\(\s*\{([\s\S]{0,400}?)\}\s*\)/g;
  for (const file of files) {
    if (!/\.(?:ts|js|mjs|cjs)$/i.test(file.path)) continue;
    const isConfigGated = /loadMetricsConfig|metrics\.ya?ml|isMetricEnabled/i.test(file.content);
    let match: RegExpExecArray | null;
    counterRegex.lastIndex = 0;
    while ((match = counterRegex.exec(file.content)) !== null) {
      const block = match[1] ?? "";
      const nameMatch = /\bname\s*:\s*["'`]([a-zA-Z_:][a-zA-Z0-9_:]*)["'`]/.exec(block);
      if (!nameMatch) continue;
      const metricName = nameMatch[1];
      if (seen.has(metricName)) continue;
      seen.add(metricName);
      const labelMatch = /\blabelNames\s*:\s*\[([^\]]*)\]/.exec(block);
      const labels = labelMatch
        ? labelMatch[1].split(",").map((item) => item.trim().replace(/^["'`]|["'`]$/g, "")).filter(Boolean)
        : [];
      results.push({
        metricName,
        labels,
        configGated: isConfigGated,
        evidence: {
          path: file.path,
          line: lineOf(file.content, metricName),
          claim: `prom-client Counter "${metricName}" declared${isConfigGated ? " (configuration-gated)" : ""}`
        }
      });
    }
  }
  return results;
}

interface ConfigMetricDecl {
  id: string;
  metricName: string;
  route?: string;
  method?: string;
  serviceName?: string;
  labels?: string[];
  enabled?: boolean;
  evidence: SourceLineEvidence;
}

function detectConfigMetrics(files: readonly SourceSnapshotFile[]): ConfigMetricDecl[] {
  const out: ConfigMetricDecl[] = [];
  for (const file of files) {
    const lower = file.path.toLowerCase();
    if (!lower.endsWith("metrics.yaml") && !lower.endsWith("metrics.yml")) continue;
    for (const doc of parseYamlDocs(file.content)) {
      if (!doc || typeof doc !== "object" || Array.isArray(doc)) continue;
      const record = doc as Record<string, unknown>;
      const list = Array.isArray(record.metrics) ? record.metrics : [];
      for (const item of list) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const entry = item as Record<string, unknown>;
        const metricName = typeof entry.metricName === "string"
          ? entry.metricName
          : typeof entry.name === "string"
            ? entry.name
            : "";
        if (!metricName) continue;
        const id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : slug(metricName);
        out.push({
          id,
          metricName,
          route: typeof entry.route === "string" ? entry.route : undefined,
          method: typeof entry.method === "string" ? entry.method.toUpperCase() : undefined,
          serviceName: typeof entry.serviceName === "string"
            ? entry.serviceName
            : typeof entry.service === "string"
              ? entry.service
              : undefined,
          labels: Array.isArray(entry.labels)
            ? entry.labels.filter((l): l is string => typeof l === "string" && l.length > 0)
            : undefined,
          enabled: typeof entry.enabled === "boolean" ? entry.enabled : undefined,
          evidence: {
            path: file.path,
            line: lineOf(file.content, metricName),
            claim: `Metrics config entry for "${metricName}"${entry.enabled === false ? " (currently disabled)" : ""}`
          }
        });
      }
    }
  }
  return out;
}

interface DeclaredAlertRule {
  ruleName: string;
  condition: string;
  severity: AlertSeverity;
  associatedSignal: AlertSignal;
  enabled?: boolean;
  evidence: SourceLineEvidence;
}

function inferAssociatedSignal(condition: string): AlertSignal {
  if (/probe|up\b|health|ready/i.test(condition)) return "health";
  if (/trace|span/i.test(condition)) return "trace";
  if (/log/i.test(condition)) return "log";
  return "metric";
}

function detectAlertRules(files: readonly SourceSnapshotFile[]): DeclaredAlertRule[] {
  const out: DeclaredAlertRule[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    if (!/\.ya?ml$/i.test(file.path)) continue;
    for (const doc of parseYamlDocs(file.content)) {
      if (!doc || typeof doc !== "object" || Array.isArray(doc)) continue;
      const record = doc as Record<string, unknown>;
      const groups = Array.isArray(record.groups) ? record.groups : [];
      for (const group of groups) {
        if (!group || typeof group !== "object" || Array.isArray(group)) continue;
        const rules = Array.isArray((group as Record<string, unknown>).rules)
          ? ((group as Record<string, unknown>).rules as unknown[])
          : [];
        for (const rule of rules) {
          if (!rule || typeof rule !== "object" || Array.isArray(rule)) continue;
          const r = rule as Record<string, unknown>;
          const ruleName = typeof r.alert === "string" ? r.alert.trim() : "";
          const condition = typeof r.expr === "string" ? r.expr.trim() : "";
          if (!ruleName || !condition || seen.has(ruleName)) continue;
          seen.add(ruleName);
          const labels = r.labels && typeof r.labels === "object" && !Array.isArray(r.labels)
            ? (r.labels as Record<string, unknown>)
            : {};
          const rawSev = typeof labels.severity === "string" ? labels.severity.toLowerCase() : "warning";
          const severity: AlertSeverity = rawSev === "critical" ? "critical" : "warning";
          out.push({
            ruleName,
            condition,
            severity,
            associatedSignal: inferAssociatedSignal(condition),
            enabled: typeof r.enabled === "boolean" ? r.enabled : undefined,
            evidence: {
              path: file.path,
              line: lineOf(file.content, ruleName),
              claim: `Prometheus alert rule "${ruleName}" (${severity})`
            }
          });
        }
      }
      const flatAlerts = Array.isArray(record.alerts) ? record.alerts : [];
      for (const item of flatAlerts) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const a = item as Record<string, unknown>;
        const ruleName = typeof a.alert === "string"
          ? a.alert.trim()
          : typeof a.name === "string"
            ? a.name.trim()
            : "";
        const condition = typeof a.expr === "string"
          ? a.expr.trim()
          : typeof a.condition === "string"
            ? a.condition.trim()
            : "";
        if (!ruleName || !condition || seen.has(ruleName)) continue;
        seen.add(ruleName);
        const rawSev = typeof a.severity === "string" ? a.severity.toLowerCase() : "warning";
        const severity: AlertSeverity = rawSev === "critical" ? "critical" : "warning";
        out.push({
          ruleName,
          condition,
          severity,
          associatedSignal: inferAssociatedSignal(condition),
          enabled: typeof a.enabled === "boolean" ? a.enabled : undefined,
          evidence: {
            path: file.path,
            line: lineOf(file.content, ruleName),
            claim: `Alert rule "${ruleName}"${a.enabled === false ? " (currently disabled)" : ""}`
          }
        });
      }
    }
  }
  return out;
}

function detectLokiServiceLabel(files: readonly SourceSnapshotFile[]): { label: string; evidence: SourceLineEvidence } | null {
  for (const file of files) {
    if (!/\.(?:ts|js|mjs|cjs|ya?ml)$/i.test(file.path)) continue;
    if (/stream\s*:\s*\{[^}]*\bservice_name\b/.test(file.content)) {
      return {
        label: "service_name",
        evidence: {
          path: file.path,
          line: lineOf(file.content, "service_name"),
          claim: "Log emitter uses Loki stream label \"service_name\""
        }
      };
    }
    if (/stream\s*:\s*\{[^}]*\bservice\b/.test(file.content) || (/LOKI_PUSH_URL/.test(file.content) && /\bservice\s*:/.test(file.content))) {
      return {
        label: "service",
        evidence: {
          path: file.path,
          line: lineOf(file.content, "service"),
          claim: "Log emitter uses Loki stream label \"service\""
        }
      };
    }
  }
  return null;
}

function detectStructuredLogFields(files: readonly SourceSnapshotFile[]): { fields: string[]; evidence: SourceLineEvidence } | null {
  const candidates = ["level", "message", "service", "correlation_id", "trace_id", "span_id"];
  for (const file of files) {
    if (!/\.(?:ts|js|mjs|cjs)$/i.test(file.path)) continue;
    if (/JSON\.stringify\s*\(|pino\s*\(|winston\.createLogger/i.test(file.content)) {
      const found = candidates.filter((field) => new RegExp(`\\b${field}\\b`).test(file.content));
      if (found.length >= 2) {
        return {
          fields: ["level", "message", "correlation_id"].filter((f) => found.includes(f) || f === "correlation_id"),
          evidence: {
            path: file.path,
            line: lineOf(file.content, found[0] ?? "JSON.stringify"),
            claim: `Structured logging detected (${found.join(", ")})`
          }
        };
      }
    }
  }
  return null;
}

function detectConfiguredHealthEndpoints(files: readonly SourceSnapshotFile[]): Array<{ endpoint: string; enabled?: boolean; evidence: SourceLineEvidence }> {
  const endpoints: Array<{ endpoint: string; enabled?: boolean; evidence: SourceLineEvidence }> = [];
  for (const file of files) {
    if (!/health[-_]?checks?\.ya?ml$/i.test(file.path)) continue;
    for (const doc of parseYamlDocs(file.content)) {
      if (!doc || typeof doc !== "object" || Array.isArray(doc)) continue;
      const r = doc as Record<string, unknown>;
      for (const key of ["endpoints", "checks", "healthChecks"]) {
        const list = Array.isArray(r[key]) ? (r[key] as unknown[]) : [];
        for (const item of list) {
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const e = item as Record<string, unknown>;
          const endpoint = typeof e.path === "string"
            ? e.path
            : typeof e.endpoint === "string"
              ? e.endpoint
              : "";
          if (!endpoint.startsWith("/")) continue;
          endpoints.push({
            endpoint,
            enabled: typeof e.enabled === "boolean" ? e.enabled : undefined,
            evidence: {
              path: file.path,
              line: lineOf(file.content, endpoint),
              claim: `Configured health endpoint "${endpoint}"${e.enabled === false ? " (currently disabled)" : ""}`
            }
          });
        }
      }
      if (typeof r.ready === "object" && r.ready && !Array.isArray(r.ready)) {
        const readyObj = r.ready as Record<string, unknown>;
        endpoints.push({
          endpoint: typeof readyObj.path === "string" ? readyObj.path : "/ready",
          enabled: typeof readyObj.enabled === "boolean" ? readyObj.enabled : undefined,
          evidence: {
            path: file.path,
            line: lineOf(file.content, "ready"),
            claim: `Configured readiness probe${readyObj.enabled === false ? " (currently disabled)" : ""}`
          }
        });
      }
    }
  }
  return endpoints;
}

/**
 * Deterministic multi-service onboarding synthesizer built on top of architecture discovery
 * and source observability analysis. Produces facts, selectable recommendations across
 * all supported signals, target-config hints, and items needing human input.
 */
export async function synthesizeRepositoryOnboarding(files: readonly SourceSnapshotFile[]): Promise<RepositoryOnboardingPlan> {
  if (!Array.isArray(files) || files.length === 0) {
    return {
      status: "invalid",
      sourceDigest: analyzeNodeExpressSource([]).sourceDigest,
      architecture: { status: "invalid", model: { schemaVersion: "cloudpilot.architecture.v1", services: [], resources: [] }, diagnostics: [] },
      sourceAnalysis: analyzeNodeExpressSource([]),
      facts: [],
      recommendations: [],
      suggestedTargetConfig: { metricConfigs: {} },
      humanInputs: [],
      diagnostics: ["At least one repository file is required for onboarding discovery."]
    };
  }

  const normalizedFiles: SourceSnapshotFile[] = [];
  for (const file of files) {
    if (!file || typeof file.path !== "string" || typeof file.content !== "string") continue;
    const norm = normalizePath(file.path);
    if (!isSafePath(norm)) {
      const bad = analyzeNodeExpressSource([file]);
      return {
        status: "invalid",
        sourceDigest: bad.sourceDigest,
        architecture: { status: "invalid", model: { schemaVersion: "cloudpilot.architecture.v1", services: [], resources: [] }, diagnostics: [] },
        sourceAnalysis: bad,
        facts: [],
        recommendations: [],
        suggestedTargetConfig: { metricConfigs: {} },
        humanInputs: [],
        diagnostics: [`Rejected unsafe repository file path "${file.path}".`]
      };
    }
    normalizedFiles.push({ path: norm, content: file.content });
  }

  normalizedFiles.sort((a, b) => a.path.localeCompare(b.path));
  const manifestFiles = normalizedFiles.filter(isManifestFile);
  const architecture = await discoverManifests(manifestFiles);
  const rootSourceAnalysis = analyzeNodeExpressSource(normalizedFiles);

  const facts: OnboardingDiscoveredFact[] = [];
  const recommendations: OnboardingRecommendation[] = [];
  const humanInputs: OnboardingHumanInput[] = [];
  const suggestedMetricConfigs: Record<string, OnboardingMetricConfig> = {};
  const usedIds = new Set<string>();
  const allocId = (candidate: string): string => {
    const base = slug(candidate);
    if (!usedIds.has(base)) { usedIds.add(base); return base; }
    let n = 2;
    while (usedIds.has(`${base}-${n}`)) n += 1;
    const id = `${base}-${n}`;
    usedIds.add(id);
    return id;
  };

  const suggestedTargetConfig: RepositoryOnboardingPlan["suggestedTargetConfig"] = {
    metricConfigs: suggestedMetricConfigs
  };

  for (const svc of architecture.model.services) {
    const lower = svc.name.toLowerCase();
    const port = hostPortFromMapping(svc.ports);
    facts.push({
      id: `fact-svc-${slug(svc.name)}`,
      category: isInfraService(svc) ? "telemetry_target" : "service",
      serviceName: svc.name,
      summary: isInfraService(svc)
        ? `Telemetry/infrastructure component "${svc.name}" (${svc.image ?? svc.workloadType})${port ? ` on host port ${port}` : ""}`
        : `Application service "${svc.name}"${svc.ports.length ? ` (ports: ${svc.ports.join(", ")})` : ""}${svc.dependencies.length ? ` depends on ${svc.dependencies.join(", ")}` : ""}`,
      evidence: [{ path: svc.source.file, line: 1, claim: `Declared in ${svc.source.format} manifest` }]
    });
    if (lower.includes("prometheus") && port) suggestedTargetConfig.prometheusBaseUrl = `http://localhost:${port}`;
    else if (lower.includes("jaeger") && port) {
      const uiPort = svc.ports.map((p) => hostPortFromMapping([p])).find((p) => p === "16686") ?? port;
      suggestedTargetConfig.traceBackendUrl = `http://localhost:${uiPort}`;
    } else if (lower.includes("loki") && port) suggestedTargetConfig.logBackendUrl = `http://localhost:${port}`;
    else if (!isInfraService(svc) && lower.includes("gateway") && port) {
      suggestedTargetConfig.healthBaseUrl = `http://localhost:${port}`;
    }
  }

  const appServices = architecture.model.services.filter((s) => !isInfraService(s));
  const serviceGroups: Array<{ serviceName: string; prefix: string; files: SourceSnapshotFile[]; ports: string[] }> = [];

  for (const svc of appServices) {
    const prefix = inferGroupPrefix(svc, normalizedFiles);
    if (prefix === null) continue;
    const groupFiles = prefix === ""
      ? normalizedFiles
      : normalizedFiles.filter((f) => f.path.startsWith(prefix) || f.path.startsWith("config/observability/") || f.path.startsWith("prometheus/"));
    if (groupFiles.length > 0) {
      serviceGroups.push({ serviceName: svc.name, prefix, files: groupFiles, ports: svc.ports });
    }
  }

  if (serviceGroups.length === 0) {
    const pkgDirs = normalizedFiles
      .filter((f) => f.path === "package.json" || f.path.endsWith("/package.json"))
      .map((f) => f.path === "package.json" ? "" : f.path.slice(0, f.path.length - "package.json".length));
    const distinctDirs = Array.from(new Set(pkgDirs)).filter((dir) => !(dir !== "" && pkgDirs.includes("")));
    if (distinctDirs.length > 0) {
      for (const dir of distinctDirs) {
        const subset = dir === "" ? normalizedFiles : normalizedFiles.filter((f) => f.path.startsWith(dir) || f.path.startsWith("config/"));
        const svcName = parsePackageServiceName(subset) ?? (dir ? dir.replace(/\/$/, "") : rootSourceAnalysis.serviceName) ?? "application";
        serviceGroups.push({ serviceName: svcName, prefix: dir, files: subset, ports: [] });
      }
    } else {
      serviceGroups.push({
        serviceName: rootSourceAnalysis.serviceName ?? "application",
        prefix: "",
        files: normalizedFiles,
        ports: []
      });
    }
  }

  if (!suggestedTargetConfig.healthBaseUrl && serviceGroups.length === 1) {
    const port = hostPortFromMapping(serviceGroups[0].ports);
    if (port) suggestedTargetConfig.healthBaseUrl = `http://localhost:${port}`;
  }

  const lokiLabel = detectLokiServiceLabel(normalizedFiles);
  if (lokiLabel) {
    suggestedTargetConfig.logServiceLabel = lokiLabel.label;
    facts.push({
      id: "fact-loki-label",
      category: "log",
      summary: lokiLabel.evidence.claim,
      evidence: [lokiLabel.evidence]
    });
  } else {
    humanInputs.push({
      key: "logServiceLabel",
      label: "Loki service stream label",
      reason: "Could not automatically confirm whether logs use Loki label \"service\" or \"service_name\". Verify before scanning logs.",
      suggestedValue: "service_name",
      requiredBeforeScan: false
    });
  }

  const aggregatedRequirements: ExpectedRequirement[] = [];
  const aggregatedEvidence: Record<string, SourceLineEvidence[]> = {};

  for (const group of serviceGroups) {
    const svcFiles = group.prefix === ""
      ? group.files
      : group.files.filter((f) => f.path.startsWith(group.prefix));
    const analysis = analyzeNodeExpressSource(svcFiles.length > 0 ? svcFiles : group.files);
    const serviceName = group.serviceName;

    for (const req of analysis.expectedModel.requirements) {
      if (req.signal !== "metric") continue;
      const cfg = analysis.metricConfigs[req.id];
      const recId = allocId(`${serviceName}-${req.id}`);
      const metricReq: ExpectedMetricRequirement = { ...req, id: recId };
      const finalCfg: OnboardingMetricConfig | undefined = cfg ? { ...cfg, serviceName } : undefined;
      recommendations.push({
        id: recId,
        signal: "metric",
        serviceName,
        title: `${serviceName}: ${req.metricName}${finalCfg ? ` (${finalCfg.method} ${finalCfg.route})` : ""}`,
        rationale: "Detected OpenTelemetry HTTP metric instrumentation on discovered Express route.",
        confidence: "high",
        selectedByDefault: true,
        requirement: metricReq,
        metricConfig: finalCfg,
        evidence: analysis.evidenceByRequirement[req.id] ?? [],
        humanInputsNeeded: finalCfg ? [] : ["Specify route and minimumCount threshold before scan."]
      });
      aggregatedRequirements.push(metricReq);
      if (finalCfg) suggestedMetricConfigs[recId] = finalCfg;
      if (analysis.evidenceByRequirement[req.id]) aggregatedEvidence[recId] = analysis.evidenceByRequirement[req.id];
    }

    const codeCounters = detectPromClientCounters(svcFiles);
    const cfgMetrics = detectConfigMetrics(group.files);
    const nonHealthRoutes = analysis.routes.filter((r) => !/^\/(?:health|healthz|ready|readyz|metrics)$/i.test(r.path));
    const primaryRoute = nonHealthRoutes.find((r) => r.method === "POST") ?? nonHealthRoutes[0];

    for (const decl of codeCounters) {
      if (recommendations.some((r) => r.signal === "metric" && r.serviceName === serviceName && r.requirement.signal === "metric" && r.requirement.metricName === decl.metricName)) {
        continue;
      }
      const cfgMatch = cfgMetrics.find((m) => m.metricName === decl.metricName);
      const isHttpMetric = /http.*requests/i.test(decl.metricName);
      const matchedNonHealthRoute = isHttpMetric
        ? primaryRoute
        : nonHealthRoutes.find((r) => decl.metricName.includes("order") ? r.path.includes("order") : true);
      const inferredRoute = cfgMatch?.route ?? matchedNonHealthRoute?.path;
      const inferredMethod = cfgMatch?.method ?? matchedNonHealthRoute?.method ?? "GET";
      const recId = allocId(cfgMatch?.id ?? `${serviceName}-${decl.metricName}`);
      const dims = decl.labels.length > 0 ? decl.labels : (cfgMatch?.labels ?? ["service", "method", "route"]);
      const metricReq: ExpectedMetricRequirement = {
        id: recId,
        signal: "metric",
        metricName: decl.metricName,
        dimensions: dims
      };
      const hasRoute = typeof inferredRoute === "string" && inferredRoute.length > 0;
      const metricConfig: OnboardingMetricConfig | undefined = hasRoute ? {
        serviceName,
        route: inferredRoute,
        method: inferredMethod,
        minimumCount: 1,
        maxEvidenceAgeMs: 60_000
      } : undefined;
      facts.push({
        id: `fact-metric-${recId}`,
        category: "metric",
        serviceName,
        summary: decl.evidence.claim,
        evidence: [decl.evidence, ...(cfgMatch ? [cfgMatch.evidence] : [])]
      });
      recommendations.push({
        id: recId,
        signal: "metric",
        serviceName,
        title: `${serviceName}: ${decl.metricName}${metricConfig ? ` (${metricConfig.method} ${metricConfig.route})` : ""}`,
        rationale: decl.configGated
          ? `Detected configuration-gated metric "${decl.metricName}" in ${serviceName} source.`
          : `Detected prom-client counter "${decl.metricName}" in ${serviceName} source.`,
        confidence: hasRoute ? (decl.configGated ? "medium" : "high") : "needs_input",
        selectedByDefault: hasRoute,
        requirement: metricReq,
        metricConfig,
        evidence: [decl.evidence, ...(cfgMatch ? [cfgMatch.evidence] : [])],
        humanInputsNeeded: hasRoute
          ? ["Confirm minimum activity threshold (increase over 300s scan window)."]
          : ["Specify the target route and HTTP method for this metric."]
      });
      aggregatedRequirements.push(metricReq);
      if (metricConfig) suggestedMetricConfigs[recId] = metricConfig;
    }

    const healthReqs = analysis.expectedModel.requirements.filter((r): r is ExpectedHealthCheckRequirement => r.signal === "health");
    const cfgHealth = detectConfiguredHealthEndpoints(group.files);
    const chosenHealthEndpoint = healthReqs.find((r) => /ready/i.test(r.endpoint))?.endpoint
      ?? cfgHealth.find((h) => /ready/i.test(h.endpoint))?.endpoint
      ?? healthReqs[0]?.endpoint
      ?? cfgHealth[0]?.endpoint;
    if (chosenHealthEndpoint) {
      const recId = allocId(`${serviceName}-${chosenHealthEndpoint.replace(/\//g, "")}-health`);
      const healthReq: ExpectedHealthCheckRequirement = {
        id: recId,
        signal: "health",
        kind: "http",
        endpoint: chosenHealthEndpoint,
        serviceName
      };
      const ev = [
        ...healthReqs.flatMap((h) => analysis.evidenceByRequirement[h.id] ?? []),
        ...cfgHealth.map((h) => h.evidence)
      ];
      recommendations.push({
        id: recId,
        signal: "health",
        serviceName,
        title: `${serviceName}: HTTP health probe ${chosenHealthEndpoint}`,
        rationale: `Detected ${chosenHealthEndpoint} endpoint definition${cfgHealth.some((h) => h.enabled === false) ? " (configuration-gated)" : ""}.`,
        confidence: "high",
        selectedByDefault: true,
        requirement: healthReq,
        evidence: ev.slice(0, 4),
        humanInputsNeeded: []
      });
      aggregatedRequirements.push(healthReq);
    }

    const detectedLog = detectStructuredLogFields(svcFiles);
    if (detectedLog) {
      const recId = allocId(`${serviceName}-structured-logs`);
      const logReq: ExpectedLogRequirement = {
        id: recId,
        signal: "log",
        fields: detectedLog.fields,
        serviceName
      };
      facts.push({
        id: `fact-log-${recId}`,
        category: "log",
        serviceName,
        summary: `${serviceName}: ${detectedLog.evidence.claim}`,
        evidence: [detectedLog.evidence]
      });
      recommendations.push({
        id: recId,
        signal: "log",
        serviceName,
        title: `${serviceName}: Structured logs (${detectedLog.fields.join(", ")})`,
        rationale: `Detected JSON logging output for "${serviceName}". Verify required fields before scan.`,
        confidence: "high",
        selectedByDefault: true,
        requirement: logReq,
        evidence: [detectedLog.evidence],
        humanInputsNeeded: lokiLabel ? [] : ["Confirm Loki service stream label."]
      });
      aggregatedRequirements.push(logReq);
    }

    const traceReqSource = analysis.expectedModel.requirements.find((r): r is ExpectedTraceRequirement => r.signal === "trace");
    const hasOtelSetup = Boolean(traceReqSource) || svcFiles.some((f) => /NodeTracerProvider|OTEL_EXPORTER_OTLP|tracing\.ya?ml|W3CTraceContextPropagator/i.test(f.content));
    if (hasOtelSetup) {
      const recId = allocId(`${serviceName}-distributed-tracing`);
      const traceReq: ExpectedTraceRequirement = {
        id: recId,
        signal: "trace",
        serviceName
      };
      const traceEv = traceReqSource
        ? (analysis.evidenceByRequirement[traceReqSource.id] ?? [])
        : svcFiles
            .filter((f) => /NodeTracerProvider|OTEL_EXPORTER_OTLP|tracing\.ya?ml/i.test(f.content))
            .slice(0, 2)
            .map((f) => ({ path: f.path, line: lineOf(f.content, "tracing"), claim: `Tracing configuration/instrumentation in ${f.path}` }));
      recommendations.push({
        id: recId,
        signal: "trace",
        serviceName,
        title: `${serviceName}: Distributed tracing spans`,
        rationale: `Detected OpenTelemetry tracing wiring for "${serviceName}".`,
        confidence: "high",
        selectedByDefault: true,
        requirement: traceReq,
        evidence: traceEv,
        humanInputsNeeded: []
      });
      aggregatedRequirements.push(traceReq);
    }
  }

  const declaredAlerts = detectAlertRules(normalizedFiles);
  if (declaredAlerts.length > 0) {
    for (const alert of declaredAlerts) {
      const recId = allocId(alert.ruleName);
      const alertReq: ExpectedAlertRequirement = {
        id: recId,
        signal: "alert",
        associatedSignal: alert.associatedSignal,
        condition: alert.condition,
        severity: alert.severity
      };
      facts.push({
        id: `fact-alert-${recId}`,
        category: "alert",
        summary: alert.evidence.claim,
        evidence: [alert.evidence]
      });
      recommendations.push({
        id: recId,
        signal: "alert",
        serviceName: rootSourceAnalysis.serviceName ?? appServices[0]?.name ?? "prometheus",
        title: `Alert: ${alert.ruleName} (${alert.severity})`,
        rationale: `Declared Prometheus alert rule found in ${alert.evidence.path}.`,
        confidence: alert.enabled === false ? "medium" : "high",
        selectedByDefault: true,
        requirement: alertReq,
        evidence: [alert.evidence],
        humanInputsNeeded: []
      });
      aggregatedRequirements.push(alertReq);
    }
  } else if (serviceGroups.length > 0) {
    const primarySvc = serviceGroups[0].serviceName;
    const recId = allocId(`${slug(primarySvc)}-availability-alert`);
    const alertReq: ExpectedAlertRequirement = {
      id: recId,
      signal: "alert",
      associatedSignal: "health",
      condition: `up{job="${primarySvc}"} == 0`,
      severity: "warning"
    };
    recommendations.push({
      id: recId,
      signal: "alert",
      serviceName: primarySvc,
      title: `Alert draft: ${recId} (requires confirmation)`,
      rationale: "No Prometheus alert rule YAML was found in the repository; confirm the PromQL expression and severity before enabling.",
      confidence: "needs_input",
      selectedByDefault: false,
      requirement: alertReq,
      evidence: [],
      humanInputsNeeded: ["Confirm PromQL condition and severity before selecting."]
    });
    humanInputs.push({
      key: "alertRuleCondition",
      label: "Alert rule expression confirmation",
      reason: "No declared Prometheus alert rules were found; review optional alert draft before including it in the model.",
      suggestedValue: alertReq.condition,
      requiredBeforeScan: false
    });
  }

  if (!suggestedTargetConfig.prometheusBaseUrl || !suggestedTargetConfig.healthBaseUrl || !suggestedTargetConfig.traceBackendUrl || !suggestedTargetConfig.logBackendUrl) {
    humanInputs.push({
      key: "telemetryTargetUrls",
      label: "Telemetry & health base URLs",
      reason: "Verify Prometheus, health, Jaeger, Loki, and Alertmanager URLs match reachable local/deployment endpoints before starting a scan.",
      suggestedValue: suggestedTargetConfig.prometheusBaseUrl ?? suggestedTargetConfig.healthBaseUrl,
      requiredBeforeScan: true
    });
  }

  const candidateServiceId = architecture.model.services[0]?.name ?? rootSourceAnalysis.serviceName ?? serviceGroups[0]?.serviceName ?? "cloudpilot-service";
  const candidateModel: ExpectedObservabilityModel = {
    schemaVersion: "cloudpilot.expected-observability.v1",
    serviceId: candidateServiceId,
    requirements: aggregatedRequirements
  };

  const diagnostics = [...rootSourceAnalysis.diagnostics];
  for (const d of architecture.diagnostics) diagnostics.push(`${d.code}: ${d.message}`);

  const status: RepositoryOnboardingPlan["status"] = recommendations.length > 0
    ? (architecture.status === "partial" ? "partial" : "success")
    : (architecture.model.services.length > 0 ? "partial" : "unsupported");

  return {
    status,
    sourceDigest: rootSourceAnalysis.sourceDigest,
    architecture,
    sourceAnalysis: {
      ...rootSourceAnalysis,
      serviceName: candidateServiceId,
      expectedModel: candidateModel.requirements.length > 0 ? candidateModel : rootSourceAnalysis.expectedModel,
      metricConfigs: suggestedMetricConfigs,
      evidenceByRequirement: { ...rootSourceAnalysis.evidenceByRequirement, ...aggregatedEvidence }
    },
    facts,
    recommendations,
    suggestedTargetConfig,
    humanInputs,
    diagnostics
  };
}
