import { createHash } from "node:crypto";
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
import {
  classifyServiceDependencies,
  classifyServiceRole,
  detectRepositoryTechnologies,
  parseComposePortMapping,
  type ClassifiedDependency,
  type DetectedTechnologyProfile,
  type ParsedPortMapping,
  type ServiceRole
} from "./technology-detection";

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

export type SignalAssessmentStatus =
  | "source_detected"
  | "instrumentation_declared"
  | "collector_configured"
  | "not_detected"
  | "setup_recommended"
  | "needs_confirmation"
  | "unsupported";

export interface SignalAssessment {
  status: SignalAssessmentStatus;
  summary: string;
  prerequisites: string[];
  evidence: SourceLineEvidence[];
}

export interface DiscoveredEndpoint {
  method: string;
  path: string;
  kind: "health" | "readiness" | "liveness" | "metrics" | "api";
  evidence: SourceLineEvidence;
}

export interface EnrichedDiscoveredService {
  id: string;
  name: string;
  role: ServiceRole;
  workloadType: "compose-service" | "kubernetes-workload" | "source-service";
  deploymentType: string;
  image?: string;
  buildContext?: string;
  languages: string[];
  runtimes: string[];
  frameworks: string[];
  ports: string[];
  portBindings: ParsedPortMapping[];
  dependencies: ClassifiedDependency[];
  endpoints: DiscoveredEndpoint[];
  observabilityAssessment: Record<"health" | "metrics" | "logs" | "traces" | "alerts", SignalAssessment>;
  source: { file: string; format: string };
}

export interface OnboardingRecommendation {
  id: string;
  signal: ExpectedRequirement["signal"];
  serviceName: string;
  title: string;
  rationale: string;
  confidence: "high" | "medium" | "needs_input";
  selectedByDefault: boolean;
  instrumentationRequired?: boolean;
  prerequisites?: string[];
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
  engineVersion: "cloudpilot.discovery.v2";
  status: "success" | "partial" | "unsupported" | "invalid";
  sourceDigest: string;
  technologies: DetectedTechnologyProfile;
  services: EnrichedDiscoveredService[];
  architecture: ArchitectureDiscoveryResult;
  sourceAnalysis: SourceObservabilityAnalysis;
  facts: OnboardingDiscoveredFact[];
  recommendations: OnboardingRecommendation[];
  sourceEvidence: SourceLineEvidence[];
  suggestedTargetConfig: {
    prometheusBaseUrl?: string;
    healthBaseUrl?: string;
    serviceHealthUrls?: Record<string, string>;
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

function detectMetricCallSiteSelectors(
  files: readonly SourceSnapshotFile[],
  metricName: string
): { route?: string; method?: string } | null {
  const escapedMetric = metricName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const varBindRegex = new RegExp(
    `(?:const|let|var)\\s+([A-Za-z_$][A-Za-z0-9_$]*)\\s*=\\s*(?:new\\s+(?:[A-Za-z0-9_]+\\.)?Counter\\s*\\(\\s*\\{[^}]{0,400}?\\bname\\s*:\\s*["'\`]${escapedMetric}["'\`]|(?:[A-Za-z0-9_]+\\.)?getSingleMetric\\s*\\(\\s*["'\`]${escapedMetric}["'\`]\\s*\\))`,
    "g"
  );
  const assignBindRegex = new RegExp(
    `\\b([A-Za-z_$][A-Za-z0-9_$]*)\\s*=\\s*(?:existing[A-Za-z0-9_$]*|new\\s+(?:[A-Za-z0-9_]+\\.)?Counter\\s*\\(\\s*\\{[^}]{0,400}?\\bname\\s*:\\s*["'\`]${escapedMetric}["'\`])`,
    "g"
  );
  for (const file of files) {
    if (!/\.(?:ts|js|mjs|cjs)$/i.test(file.path)) continue;
    if (!file.content.includes(metricName)) continue;
    const varNames = new Set<string>();
    let match: RegExpExecArray | null;
    varBindRegex.lastIndex = 0;
    while ((match = varBindRegex.exec(file.content)) !== null) {
      if (match[1]) varNames.add(match[1]);
    }
    assignBindRegex.lastIndex = 0;
    while ((match = assignBindRegex.exec(file.content)) !== null) {
      if (match[1]) varNames.add(match[1]);
    }
    for (const varName of varNames) {
      const escapedVar = varName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const incRegex = new RegExp(`\\b${escapedVar}\\.(?:inc|observe)\\s*\\(\\s*\\{([\\s\\S]{0,300}?)\\}`, "g");
      let incMatch: RegExpExecArray | null;
      while ((incMatch = incRegex.exec(file.content)) !== null) {
        const body = incMatch[1] ?? "";
        const routeMatch = /\broute\s*:\s*["'`]([^"'`]+)["'`]/.exec(body);
        const methodMatch = /\bmethod\s*:\s*["'`](GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)["'`]/i.exec(body);
        if (routeMatch || methodMatch) {
          return {
            route: routeMatch?.[1],
            method: methodMatch?.[1]?.toUpperCase()
          };
        }
      }
    }
  }
  return null;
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
      engineVersion: "cloudpilot.discovery.v2",
      status: "invalid",
      sourceDigest: createHash("sha256").digest("hex"),
      technologies: detectRepositoryTechnologies([]),
      services: [],
      architecture: { status: "invalid", model: { schemaVersion: "cloudpilot.architecture.v1", services: [], resources: [] }, diagnostics: [] },
      sourceAnalysis: analyzeNodeExpressSource([]),
      facts: [],
      recommendations: [],
      sourceEvidence: [],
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
        engineVersion: "cloudpilot.discovery.v2",
        status: "invalid",
        sourceDigest: bad.sourceDigest,
        technologies: detectRepositoryTechnologies([]),
        services: [],
        architecture: { status: "invalid", model: { schemaVersion: "cloudpilot.architecture.v1", services: [], resources: [] }, diagnostics: [] },
        sourceAnalysis: bad,
        facts: [],
        recommendations: [],
        sourceEvidence: [],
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
  const technologies = detectRepositoryTechnologies(normalizedFiles);
  const sourceTestableFiles = normalizedFiles.filter((f) => /\.(?:js|cjs|mjs|ts|json|yaml|yml)$/i.test(f.path));
  const rootSourceAnalysis = analyzeNodeExpressSource(sourceTestableFiles);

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
    if (lower.includes("prometheus") && port) {
      suggestedTargetConfig.prometheusBaseUrl = `http://127.0.0.1:${port}`;
      if (!suggestedTargetConfig.alertBackendUrl) suggestedTargetConfig.alertBackendUrl = `http://127.0.0.1:${port}`;
    } else if (lower.includes("alertmanager") && port) {
      suggestedTargetConfig.alertBackendUrl = `http://127.0.0.1:${port}`;
    } else if (lower.includes("jaeger") && port) {
      const uiPort = svc.ports.map((p) => hostPortFromMapping([p])).find((p) => p === "16686") ?? port;
      suggestedTargetConfig.traceBackendUrl = `http://127.0.0.1:${uiPort}`;
    } else if (lower.includes("loki") && port) {
      suggestedTargetConfig.logBackendUrl = `http://127.0.0.1:${port}`;
    } else if (!isInfraService(svc) && port) {
      suggestedTargetConfig.serviceHealthUrls = {
        ...(suggestedTargetConfig.serviceHealthUrls ?? {}),
        [svc.name]: `http://127.0.0.1:${port}`
      };
      if (lower.includes("gateway")) {
        suggestedTargetConfig.healthBaseUrl = `http://127.0.0.1:${port}`;
      }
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
    } else if (
      rootSourceAnalysis.routes.length > 0
      || rootSourceAnalysis.expectedModel.requirements.length > 0
      || technologies.languages.length > 0
      || technologies.frameworks.length > 0
    ) {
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
    if (port) suggestedTargetConfig.healthBaseUrl = `http://127.0.0.1:${port}`;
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

  const enrichedServices: EnrichedDiscoveredService[] = [];

  for (const svc of architecture.model.services) {
    const role = classifyServiceRole(svc);
    const hasServiceGroup = role === "application" && serviceGroups.some((g) => g.serviceName === svc.name);
    if (role !== "application" || !hasServiceGroup) {
      enrichedServices.push({
        id: svc.id,
        name: svc.name,
        role,
        workloadType: svc.workloadType,
        deploymentType: svc.source.format === "docker-compose" ? "Docker Compose" : "Kubernetes",
        image: svc.image,
        buildContext: svc.buildContext,
        languages: [],
        runtimes: [],
        frameworks: [],
        ports: svc.ports,
        portBindings: svc.ports.map(parseComposePortMapping),
        dependencies: classifyServiceDependencies(svc, architecture.model.services),
        endpoints: [],
        observabilityAssessment: role !== "application"
          ? {
              health: { status: "unsupported", summary: `${role} component managed via container image; probe verification applies to application services.`, prerequisites: [], evidence: [] },
              metrics: { status: "unsupported", summary: `${role} infrastructure component; metric verification applies to application services.`, prerequisites: [], evidence: [] },
              logs: { status: "unsupported", summary: `${role} infrastructure component; log verification applies to application services.`, prerequisites: [], evidence: [] },
              traces: { status: "unsupported", summary: `${role} infrastructure component; trace verification applies to application services.`, prerequisites: [], evidence: [] },
              alerts: { status: "unsupported", summary: "Evaluated via service-level rules.", prerequisites: [], evidence: [] }
            }
          : {
              health: { status: "needs_confirmation", summary: "Declared in manifest without matching source files in snapshot.", prerequisites: ["Confirm health endpoint or source directory"], evidence: [] },
              metrics: { status: "needs_confirmation", summary: "Declared in manifest without matching source files in snapshot.", prerequisites: ["Confirm Prometheus metrics or instrumentation"], evidence: [] },
              logs: { status: "needs_confirmation", summary: "Declared in manifest without matching source files in snapshot.", prerequisites: ["Confirm structured logging / Loki label"], evidence: [] },
              traces: { status: "needs_confirmation", summary: "Declared in manifest without matching source files in snapshot.", prerequisites: ["Confirm OpenTelemetry / Jaeger setup"], evidence: [] },
              alerts: { status: "needs_confirmation", summary: "No Prometheus alert rule YAML detected.", prerequisites: ["Configure Prometheus alert rules"], evidence: [] }
            },
        source: { file: svc.source.file, format: svc.source.format }
      });
    }
  }

  for (const group of serviceGroups) {
    const svcFilesAll = group.prefix === ""
      ? group.files
      : group.files.filter((f) => f.path.startsWith(group.prefix));
    const svcSourceFiles = (svcFilesAll.length > 0 ? svcFilesAll : group.files)
      .filter((f) => /\.(?:js|cjs|mjs|ts|json|yaml|yml)$/i.test(f.path));
    const analysis = analyzeNodeExpressSource(svcSourceFiles);
    const groupTech = detectRepositoryTechnologies(svcFilesAll.length > 0 ? svcFilesAll : group.files);
    const serviceName = group.serviceName;
    const manifestSvc = appServices.find((s) => s.name === serviceName);
    const serviceMetricReqsCountBefore = recommendations.length;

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

    const codeCounters = detectPromClientCounters(svcSourceFiles);
    const cfgMetrics = detectConfigMetrics(group.files);
    const nonHealthRoutes = analysis.routes.filter((r) => !/^\/(?:health|healthz|ready|readyz|live|livez|metrics)$/i.test(r.path));
    const primaryRoute = nonHealthRoutes.find((r) => r.method === "POST") ?? nonHealthRoutes[0];

    for (const decl of codeCounters) {
      if (recommendations.some((r) => r.signal === "metric" && r.serviceName === serviceName && r.requirement.signal === "metric" && r.requirement.metricName === decl.metricName)) {
        continue;
      }
      const cfgMatch = cfgMetrics.find((m) =>
        m.metricName === decl.metricName &&
        (!m.serviceName || m.serviceName === serviceName)
      );
      const callSiteMatch = detectMetricCallSiteSelectors(svcSourceFiles, decl.metricName);
      const isHttpMetric = /http.*requests/i.test(decl.metricName);
      const writeMetricHint = /(?:placed|created|submitted|updated|deleted|completed|failed|processed|checkout|payment)/i.test(decl.metricName);
      const candidateNonHealth = isHttpMetric
        ? (primaryRoute ? [primaryRoute] : [])
        : nonHealthRoutes.filter((r) => (decl.metricName.includes("order") ? r.path.includes("order") : true));
      const matchedNonHealthRoute = isHttpMetric
        ? primaryRoute
        : (writeMetricHint
          ? candidateNonHealth.find((r) => r.method === "POST" || r.method === "PUT" || r.method === "PATCH") ?? candidateNonHealth[0]
          : candidateNonHealth[0]);
      const inferredRoute = cfgMatch?.route ?? callSiteMatch?.route ?? matchedNonHealthRoute?.path;
      const inferredMethod = cfgMatch?.method ?? callSiteMatch?.method ?? matchedNonHealthRoute?.method ?? "GET";
      const ambiguousFallback = !cfgMatch?.route && !callSiteMatch?.route && !isHttpMetric && candidateNonHealth.length > 1;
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
        confidence: !hasRoute || ambiguousFallback ? "needs_input" : (decl.configGated ? "medium" : "high"),
        selectedByDefault: hasRoute && !ambiguousFallback,
        requirement: metricReq,
        metricConfig,
        evidence: [decl.evidence, ...(cfgMatch ? [cfgMatch.evidence] : [])],
        humanInputsNeeded: !hasRoute
          ? ["Specify the target route and HTTP method for this metric."]
          : ambiguousFallback
            ? ["Confirm the target route and HTTP method (multiple matching routes were discovered)."]
            : ["Confirm minimum activity threshold (increase over 300s scan window)."]
      });
      aggregatedRequirements.push(metricReq);
      if (metricConfig) suggestedMetricConfigs[recId] = metricConfig;
    }

    const hasMetricRecs = recommendations.length > serviceMetricReqsCountBefore;
    if (!hasMetricRecs && (analysis.routes.length > 0 || groupTech.frameworks.includes("Express"))) {
      const nonRootRoutes = nonHealthRoutes.filter((r) => r.path !== "/");
      const candidateRoutes = nonRootRoutes.length > 0 ? nonRootRoutes : (nonHealthRoutes.length > 0 ? nonHealthRoutes : analysis.routes);
      const primaryGet = candidateRoutes.find((r) => r.method === "GET");
      const primaryWrite = candidateRoutes.find((r) => r.method === "POST" || r.method === "PUT" || r.method === "PATCH");
      const selectedRoutes = Array.from(
        new Map(
          [primaryGet, primaryWrite, candidateRoutes[0]]
            .filter((r): r is NonNullable<typeof r> => Boolean(r))
            .map((r) => [`${r.method} ${r.path}`, r])
        ).values()
      ).slice(0, 2);
      const targetRoute = primaryRoute ?? candidateRoutes[0];
      const routePath = targetRoute?.path ?? "/";
      const routeMethod = targetRoute?.method ?? "GET";
      const routeSummaryList = candidateRoutes.slice(0, 4).map((r) => `${r.method} ${r.path}`).join(", ");
      const routeEv = targetRoute ? [targetRoute.evidence] : [];

      for (const routeEntry of selectedRoutes.length > 0 ? selectedRoutes : [{ path: routePath, method: routeMethod, evidence: targetRoute?.evidence }]) {
        const routeSlug = `${routeEntry.method}-${routeEntry.path}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
        const countId = allocId(selectedRoutes.length > 1 ? `${serviceName}-http-requests-${routeSlug}` : `${serviceName}-http-requests-total`);
        const countReq: ExpectedMetricRequirement = { id: countId, signal: "metric", metricName: "http_requests_total", dimensions: ["service", "method", "route"] };
        const countCfg: OnboardingMetricConfig = { serviceName, route: routeEntry.path, method: routeEntry.method, minimumCount: 1, maxEvidenceAgeMs: 300_000 };
        recommendations.push({
          id: countId,
          signal: "metric",
          serviceName,
          title: `${serviceName}: HTTP request count (${routeEntry.method} ${routeEntry.path})`,
          rationale: `Recommended HTTP request volume counter (http_requests_total) for ${groupTech.frameworks[0] ?? "Express"} route ${routeEntry.method} ${routeEntry.path}${routeSummaryList ? ` (discovered routes: ${routeSummaryList})` : ""}. Requires instrumentation before runtime verification.`,
          confidence: "needs_input",
          selectedByDefault: false,
          instrumentationRequired: true,
          prerequisites: ["Install prom-client or @opentelemetry/sdk-metrics and expose /metrics", "Configure Prometheus scrape target"],
          requirement: countReq,
          metricConfig: countCfg,
          evidence: routeEntry.evidence ? [routeEntry.evidence] : routeEv,
          humanInputsNeeded: ["Instrument http_requests_total and confirm metric name/threshold before scanning."]
        });
        suggestedMetricConfigs[countId] = countCfg;

        const durId = allocId(selectedRoutes.length > 1 ? `${serviceName}-http-request-duration-${routeSlug}` : `${serviceName}-http-request-duration`);
        const durReq: ExpectedMetricRequirement = { id: durId, signal: "metric", metricName: "http_request_duration_seconds_count", dimensions: ["service", "method", "route"] };
        const durCfg: OnboardingMetricConfig = { serviceName, route: routeEntry.path, method: routeEntry.method, minimumCount: 1, maxEvidenceAgeMs: 300_000 };
        recommendations.push({
          id: durId,
          signal: "metric",
          serviceName,
          title: `${serviceName}: HTTP request latency (${routeEntry.method} ${routeEntry.path})`,
          rationale: `Recommended latency histogram (http_request_duration_seconds) to track p50/p95/p99 response times on ${routeEntry.method} ${routeEntry.path}.`,
          confidence: "needs_input",
          selectedByDefault: false,
          instrumentationRequired: true,
          prerequisites: ["Record request latency histogram in middleware", "Configure Prometheus scrape target"],
          requirement: durReq,
          metricConfig: durCfg,
          evidence: routeEntry.evidence ? [routeEntry.evidence] : routeEv,
          humanInputsNeeded: ["Instrument latency histogram and confirm exact metric name before scanning."]
        });
        suggestedMetricConfigs[durId] = durCfg;
      }

      const errId = allocId(`${serviceName}-http-error-counter`);
      const errReq: ExpectedMetricRequirement = { id: errId, signal: "metric", metricName: "http_server_errors_total", dimensions: ["service", "method", "route", "status_code"] };
      const errCfg: OnboardingMetricConfig = { serviceName, route: routePath, method: routeMethod, minimumCount: 1, maxEvidenceAgeMs: 300_000 };
      recommendations.push({
        id: errId,
        signal: "metric",
        serviceName,
        title: `${serviceName}: HTTP 5xx error counter (http_server_errors_total)`,
        rationale: "Recommended 5xx error counter metric (not an error-rate ratio by itself). To monitor an actual error rate, pair this counter or status_code-labeled http_requests_total with a Prometheus ratio alert such as rate(http_server_errors_total[5m]) / rate(http_requests_total[5m]) > 0.05.",
        confidence: "needs_input",
        selectedByDefault: false,
        instrumentationRequired: true,
        prerequisites: [
          "Track 5xx responses via a dedicated error counter or status_code label on http_requests_total",
          "Compute error rate in Prometheus using rate(errors[5m]) / rate(requests[5m]) rather than a raw counter threshold"
        ],
        requirement: errReq,
        metricConfig: errCfg,
        evidence: routeEv,
        humanInputsNeeded: ["Instrument 5xx error counter and configure a Prometheus error-rate alert expression before scanning."]
      });
      suggestedMetricConfigs[errId] = errCfg;
    }

    const healthReqs = analysis.expectedModel.requirements.filter((r): r is ExpectedHealthCheckRequirement => r.signal === "health");
    const cfgHealth = detectConfiguredHealthEndpoints(group.files);
    const seenHealthPaths = new Set<string>();
    const allHealthCandidates: Array<{ endpoint: string; evidence: SourceLineEvidence[]; configGated: boolean }> = [];
    for (const req of healthReqs) {
      if (seenHealthPaths.has(req.endpoint)) continue;
      seenHealthPaths.add(req.endpoint);
      allHealthCandidates.push({
        endpoint: req.endpoint,
        evidence: analysis.evidenceByRequirement[req.id] ?? [],
        configGated: false
      });
    }
    for (const cfgH of cfgHealth) {
      if (seenHealthPaths.has(cfgH.endpoint)) continue;
      seenHealthPaths.add(cfgH.endpoint);
      allHealthCandidates.push({
        endpoint: cfgH.endpoint,
        evidence: [cfgH.evidence],
        configGated: cfgH.enabled === false
      });
    }
    for (const hc of allHealthCandidates) {
      const recId = allocId(`${serviceName}-${hc.endpoint.replace(/\//g, "")}-health`);
      const healthReq: ExpectedHealthCheckRequirement = {
        id: recId,
        signal: "health",
        kind: "http",
        endpoint: hc.endpoint,
        serviceName
      };
      recommendations.push({
        id: recId,
        signal: "health",
        serviceName,
        title: `${serviceName}: HTTP health probe ${hc.endpoint}`,
        rationale: `Detected ${hc.endpoint} endpoint definition${hc.configGated ? " (configuration-gated)" : ""}.`,
        confidence: "high",
        selectedByDefault: true,
        requirement: healthReq,
        evidence: hc.evidence.slice(0, 4),
        humanInputsNeeded: []
      });
      aggregatedRequirements.push(healthReq);
    }

    const detectedLog = detectStructuredLogFields(svcSourceFiles);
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
    } else if (analysis.routes.length > 0 || groupTech.frameworks.includes("Express")) {
      const recId = allocId(`${serviceName}-structured-logs`);
      const logReq: ExpectedLogRequirement = {
        id: recId,
        signal: "log",
        fields: ["level", "message", "service", "correlation_id"],
        serviceName
      };
      recommendations.push({
        id: recId,
        signal: "log",
        serviceName,
        title: `${serviceName}: Structured JSON logging & correlation IDs`,
        rationale: "No structured JSON logger with correlation_id/trace_id fields was detected. Emitting structured logs enables automated Loki verification.",
        confidence: "needs_input",
        selectedByDefault: false,
        instrumentationRequired: true,
        prerequisites: ["Add structured JSON logger (e.g., pino or winston) with level, message, service, correlation_id", "Ship logs to Loki"],
        requirement: logReq,
        evidence: [],
        humanInputsNeeded: ["Add structured JSON logging and confirm Loki URL and stream label."]
      });
    }

    const traceReqSource = analysis.expectedModel.requirements.find((r): r is ExpectedTraceRequirement => r.signal === "trace");
    const hasOtelSetup = Boolean(traceReqSource) || svcSourceFiles.some((f) => /NodeTracerProvider|OTEL_EXPORTER_OTLP|tracing\.ya?ml|W3CTraceContextPropagator/i.test(f.content));
    if (hasOtelSetup) {
      const recId = allocId(`${serviceName}-distributed-tracing`);
      const traceReq: ExpectedTraceRequirement = {
        id: recId,
        signal: "trace",
        serviceName
      };
      const traceEv = traceReqSource
        ? (analysis.evidenceByRequirement[traceReqSource.id] ?? [])
        : svcSourceFiles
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
    } else if (analysis.routes.length > 0 || groupTech.frameworks.includes("Express")) {
      const recId = allocId(`${serviceName}-otel-tracing`);
      const traceReq: ExpectedTraceRequirement = {
        id: recId,
        signal: "trace",
        serviceName
      };
      recommendations.push({
        id: recId,
        signal: "trace",
        serviceName,
        title: `${serviceName}: OpenTelemetry distributed tracing`,
        rationale: "No OpenTelemetry tracer or span instrumentation was detected. Distributed tracing connects HTTP requests to downstream dependencies.",
        confidence: "needs_input",
        selectedByDefault: false,
        instrumentationRequired: true,
        prerequisites: ["Initialize @opentelemetry/sdk-node / NodeTracerProvider", "Export OTLP spans to Jaeger or OpenTelemetry Collector"],
        requirement: traceReq,
        evidence: [],
        humanInputsNeeded: ["Instrument OpenTelemetry tracing and confirm Jaeger backend URL."]
      });
    }

    const discoveredEndpoints: DiscoveredEndpoint[] = analysis.routes.map((r) => ({
      method: r.method,
      path: r.path,
      kind: /^\/(?:ready|readyz)$/i.test(r.path) ? "readiness"
        : /^\/(?:live|livez)$/i.test(r.path) ? "liveness"
          : /^\/(?:health|healthz)$/i.test(r.path) ? "health"
            : r.path === "/metrics" ? "metrics" : "api",
      evidence: r.evidence
    }));
    const hasAlertEvidence = normalizedFiles.some((f) => /alert:\s*[A-Za-z_]/m.test(f.content));
    const svcObsAssessment: EnrichedDiscoveredService["observabilityAssessment"] = {
      health: allHealthCandidates.length > 0
        ? { status: "source_detected", summary: `Detected HTTP probe endpoint(s): ${allHealthCandidates.map((h) => h.endpoint).join(", ")}.`, prerequisites: [], evidence: allHealthCandidates.flatMap((h) => h.evidence).slice(0, 4) }
        : { status: "setup_recommended", summary: "No HTTP /health or /ready endpoint detected.", prerequisites: ["Expose GET /health and/or GET /ready endpoint"], evidence: [] },
      metrics: hasMetricRecs
        ? { status: "instrumentation_declared", summary: "Detected metric instrumentation in source/config.", prerequisites: suggestedTargetConfig.prometheusBaseUrl ? [] : ["Configure Prometheus base URL"], evidence: [] }
        : { status: "setup_recommended", summary: "No Prometheus or OpenTelemetry metric instrumentation detected.", prerequisites: ["Install prom-client or @opentelemetry/sdk-metrics", "Configure Prometheus scrape target"], evidence: [] },
      logs: detectedLog
        ? { status: "instrumentation_declared", summary: `Detected structured logging (${detectedLog.fields.join(", ")}).`, prerequisites: lokiLabel ? [] : ["Confirm Loki stream label"], evidence: [detectedLog.evidence] }
        : { status: "setup_recommended", summary: "No structured JSON logger with correlation IDs detected.", prerequisites: ["Add structured JSON logger", "Ship logs to Loki"], evidence: [] },
      traces: hasOtelSetup
        ? { status: "instrumentation_declared", summary: "Detected OpenTelemetry tracing configuration.", prerequisites: suggestedTargetConfig.traceBackendUrl ? [] : ["Configure Jaeger backend URL"], evidence: [] }
        : { status: "setup_recommended", summary: "No OpenTelemetry trace instrumentation detected.", prerequisites: ["Initialize OpenTelemetry Node SDK", "Configure Jaeger/OTLP endpoint"], evidence: [] },
      alerts: hasAlertEvidence
        ? { status: "collector_configured", summary: "Prometheus alert rule YAML detected.", prerequisites: [], evidence: [] }
        : { status: "needs_confirmation", summary: "No Prometheus alert rule YAML detected; draft availability alert available for confirmation.", prerequisites: ["Configure Prometheus alert rules"], evidence: [] }
    };

    const effectiveLangs = groupTech.languages.length > 0 ? groupTech.languages : technologies.languages;
    const effectiveRuntimes = groupTech.runtimes.length > 0 ? groupTech.runtimes : technologies.runtimes;
    const effectiveFrameworks = groupTech.frameworks.length > 0 ? groupTech.frameworks : technologies.frameworks;
    const effectivePorts = manifestSvc?.ports ?? group.ports;

    enrichedServices.push({
      id: manifestSvc?.id ?? `source:service:${slug(serviceName)}`,
      name: serviceName,
      role: "application",
      workloadType: manifestSvc?.workloadType ?? "source-service",
      deploymentType: manifestSvc?.source.format === "docker-compose"
        ? "Docker Compose"
        : manifestSvc?.source.format === "kubernetes"
          ? "Kubernetes"
          : (technologies.deploymentTypes[0] ?? "Source application"),
      image: manifestSvc?.image,
      buildContext: manifestSvc?.buildContext,
      languages: effectiveLangs,
      runtimes: effectiveRuntimes,
      frameworks: effectiveFrameworks,
      ports: effectivePorts,
      portBindings: effectivePorts.map(parseComposePortMapping),
      dependencies: manifestSvc ? classifyServiceDependencies(manifestSvc, architecture.model.services) : [],
      endpoints: discoveredEndpoints,
      observabilityAssessment: svcObsAssessment,
      source: manifestSvc ? { file: manifestSvc.source.file, format: manifestSvc.source.format } : { file: groupTech.manifests[0] ?? "package.json", format: "source" }
    });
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

  const selectedHealthRec =
    recommendations.find((rec) => rec.selectedByDefault && rec.requirement.signal === "health" && rec.requirement.endpoint === "/ready") ??
    recommendations.find((rec) => rec.selectedByDefault && rec.requirement.signal === "health") ??
    recommendations.find((rec) => rec.requirement.signal === "health" && rec.requirement.endpoint === "/ready") ??
    recommendations.find((rec) => rec.requirement.signal === "health");
  if (selectedHealthRec && suggestedTargetConfig.serviceHealthUrls?.[selectedHealthRec.serviceName]) {
    suggestedTargetConfig.healthBaseUrl = suggestedTargetConfig.serviceHealthUrls[selectedHealthRec.serviceName];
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

  const diagnostics = [...rootSourceAnalysis.diagnostics, ...technologies.unsupportedEcosystemNotes];
  for (const d of architecture.diagnostics) diagnostics.push(`${d.code}: ${d.message}`);
  if (enrichedServices.length === 0 && recommendations.length === 0) {
    diagnostics.push("No supported application services or architecture manifests were discovered in this repository.");
  }

  const allEvidence: SourceLineEvidence[] = [];
  const seenEv = new Set<string>();
  for (const ev of [
    ...technologies.evidence,
    ...facts.flatMap((f) => f.evidence),
    ...recommendations.flatMap((r) => r.evidence)
  ]) {
    const key = `${ev.path}:${ev.line}:${ev.claim}`;
    if (!seenEv.has(key)) {
      seenEv.add(key);
      allEvidence.push(ev);
    }
  }

  const status: RepositoryOnboardingPlan["status"] = recommendations.length > 0
    ? (architecture.status === "partial" ? "partial" : "success")
    : (enrichedServices.length > 0 || architecture.model.services.length > 0 ? "partial" : "unsupported");

  let snapshotDigest = rootSourceAnalysis.sourceDigest;
  if (!/^[0-9a-f]{64}$/i.test(snapshotDigest)) {
    const hash = createHash("sha256");
    for (const file of normalizedFiles) {
      hash.update(file.path, "utf8");
      hash.update("\0", "utf8");
      hash.update(file.content, "utf8");
      hash.update("\0", "utf8");
    }
    snapshotDigest = hash.digest("hex");
  } else {
    snapshotDigest = snapshotDigest.toLowerCase();
  }

  return {
    engineVersion: "cloudpilot.discovery.v2",
    status,
    sourceDigest: snapshotDigest,
    technologies,
    services: enrichedServices,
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
    sourceEvidence: allEvidence.slice(0, 60),
    suggestedTargetConfig,
    humanInputs,
    diagnostics
  };
}
