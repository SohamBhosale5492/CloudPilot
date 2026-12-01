import type { DiscoveredService } from "./architecture-discovery";
import type { SourceLineEvidence, SourceSnapshotFile } from "./source-observability-analysis";

export interface ParsedPortMapping {
  raw: string;
  hostIp?: string;
  publishedPort?: number;
  targetPort?: number;
  protocol: "tcp" | "udp";
}

export type ServiceRole = "application" | "database" | "cache" | "broker" | "monitoring" | "infrastructure";

export interface DetectedTechnologyProfile {
  languages: string[];
  runtimes: string[];
  frameworks: string[];
  packageManagers: string[];
  deploymentTypes: string[];
  entryPoints: string[];
  manifests: string[];
  fullSourceAnalysisSupported: boolean;
  unsupportedEcosystemNotes: string[];
  evidence: SourceLineEvidence[];
}

export interface ClassifiedDependency {
  target: string;
  relationship: "startup_dependency" | "data_store" | "cache_store" | "message_broker";
  evidence?: SourceLineEvidence;
}

const DATABASE_IMAGE_RE = /^(?:postgres|postgresql|mysql|mariadb|mongo|mongodb|cockroachdb|clickhouse|sqlite)(?:[:/@]|$)/i;
const CACHE_IMAGE_RE = /^(?:redis|valkey|memcached)(?:[:/@]|$)/i;
const BROKER_IMAGE_RE = /^(?:rabbitmq|bitnami\/kafka|confluentinc\/cp-kafka|apache\/kafka|nats|eclipse-mosquitto)(?:[:/@]|$)/i;
const MONITORING_IMAGE_RE = /^(?:prom\/prometheus|prometheus|grafana\/loki|loki|grafana\/promtail|promtail|jaegertracing|jaeger|otel\/opentelemetry-collector|otel-collector|grafana\/grafana|grafana|prom\/blackbox-exporter|prom\/alertmanager)(?:[:/@]|$)/i;
const INFRA_IMAGE_RE = /^(?:nginx|traefik|caddy|envoyproxy\/envoy|haproxy)(?:[:/@]|$)/i;

function lineOf(content: string, needle: string | RegExp): number {
  const lines = content.split(/\r?\n/);
  const idx = typeof needle === "string"
    ? lines.findIndex((line) => line.includes(needle))
    : lines.findIndex((line) => needle.test(line));
  return idx >= 0 ? idx + 1 : 1;
}

function parsePortNumber(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^\d{1,5}$/.test(trimmed)) return undefined;
  const n = Number.parseInt(trimmed, 10);
  return n >= 1 && n <= 65535 ? n : undefined;
}

/**
 * Parses Docker Compose short-form (`8080`, `8080:80`, `127.0.0.1:8080:8080/tcp`, `[::1]:8080:80`)
 * and pre-formatted long-form port strings into structured host/container port bindings.
 */
export function parseComposePortMapping(rawInput: string): ParsedPortMapping {
  const raw = rawInput.trim();
  let main = raw;
  let protocol: "tcp" | "udp" = "tcp";
  const slashIdx = raw.lastIndexOf("/");
  if (slashIdx > 0) {
    const protoCandidate = raw.slice(slashIdx + 1).trim().toLowerCase();
    if (protoCandidate === "udp" || protoCandidate === "tcp") {
      protocol = protoCandidate;
      main = raw.slice(0, slashIdx).trim();
    }
  }

  // Handle IPv6 bracketed prefix: [::1]:8080:80
  if (main.startsWith("[")) {
    const closeBracket = main.indexOf("]");
    if (closeBracket > 0 && main[closeBracket + 1] === ":") {
      const hostIp = main.slice(1, closeBracket);
      const rest = main.slice(closeBracket + 2).split(":");
      if (rest.length === 2) {
        return {
          raw,
          hostIp,
          publishedPort: parsePortNumber(rest[0]),
          targetPort: parsePortNumber(rest[1]),
          protocol
        };
      }
    }
  }

  const parts = main.split(":");
  if (parts.length === 3) {
    return {
      raw,
      hostIp: parts[0].trim() || undefined,
      publishedPort: parsePortNumber(parts[1]),
      targetPort: parsePortNumber(parts[2]),
      protocol
    };
  }
  if (parts.length === 2) {
    return {
      raw,
      publishedPort: parsePortNumber(parts[0]),
      targetPort: parsePortNumber(parts[1]),
      protocol
    };
  }
  const single = parsePortNumber(main);
  if (single !== undefined) {
    return { raw, targetPort: single, protocol };
  }
  return { raw, protocol };
}

export function formatPortMapping(mapping: ParsedPortMapping): string {
  if (mapping.publishedPort !== undefined && mapping.targetPort !== undefined) {
    const hostPrefix = mapping.hostIp ? `${mapping.hostIp}:` : "";
    const protoSuffix = mapping.protocol === "udp" ? "/udp" : "";
    return `${hostPrefix}${mapping.publishedPort}:${mapping.targetPort}${protoSuffix}`;
  }
  if (mapping.targetPort !== undefined) {
    return `${mapping.targetPort}${mapping.protocol === "udp" ? "/udp" : ""}`;
  }
  return mapping.raw;
}

export function classifyServiceRole(service: DiscoveredService): ServiceRole {
  const image = service.image?.trim() ?? "";
  const name = service.name.toLowerCase();
  if (/(?:^|[-_])(?:init|migrate|migrations|setup|bootstrap|seed)(?:$|[-_])/i.test(name)) {
    return "infrastructure";
  }
  if (DATABASE_IMAGE_RE.test(image) || (!service.buildContext && /^(?:postgres|postgresql|mysql|mariadb|mongo|mongodb|db)$/.test(name))) {
    return "database";
  }
  if (CACHE_IMAGE_RE.test(image) || (!service.buildContext && /^(?:redis|valkey|memcached|cache)$/.test(name))) {
    return "cache";
  }
  if (BROKER_IMAGE_RE.test(image) || (!service.buildContext && /^(?:rabbitmq|kafka|nats|broker|mq)$/.test(name))) {
    return "broker";
  }
  if (MONITORING_IMAGE_RE.test(image) || (!service.buildContext && /^(?:prometheus|loki|promtail|jaeger|otel-collector|collector|grafana|blackbox-exporter|alertmanager)$/.test(name))) {
    return "monitoring";
  }
  if (INFRA_IMAGE_RE.test(image)) {
    return "infrastructure";
  }
  return "application";
}

export function detectRepositoryTechnologies(files: readonly SourceSnapshotFile[]): DetectedTechnologyProfile {
  const languages = new Set<string>();
  const runtimes = new Set<string>();
  const frameworks = new Set<string>();
  const packageManagers = new Set<string>();
  const deploymentTypes = new Set<string>();
  const entryPoints = new Set<string>();
  const manifests = new Set<string>();
  const unsupportedEcosystemNotes = new Set<string>();
  const evidence: SourceLineEvidence[] = [];

  for (const file of files) {
    const p = file.path.replace(/\\/g, "/");
    const lower = p.toLowerCase();
    const base = lower.split("/").pop() ?? lower;

    if (/(?:^|\/)(?:docker-)?compose[^/]*\.ya?ml$/.test(lower)) {
      deploymentTypes.add("Docker Compose");
      manifests.add(p);
      evidence.push({ path: p, line: lineOf(file.content, /services\s*:/), claim: `Docker Compose deployment manifest (${p})` });
    } else if (/^\s*apiVersion\s*:/m.test(file.content) && /^\s*kind\s*:/m.test(file.content) && /\.ya?ml$/i.test(lower)) {
      deploymentTypes.add("Kubernetes");
      manifests.add(p);
      evidence.push({ path: p, line: lineOf(file.content, /kind\s*:/), claim: `Kubernetes manifest (${p})` });
    }

    if (base === "dockerfile" || base.startsWith("dockerfile.")) {
      deploymentTypes.add("Docker");
      manifests.add(p);
      const fromLine = lineOf(file.content, /^\s*FROM\s+/im);
      evidence.push({ path: p, line: fromLine, claim: `Container build definition (${p})` });
      if (/^\s*FROM\s+node(?::|@|\s|$)/im.test(file.content)) {
        runtimes.add("Node.js");
      } else if (/^\s*FROM\s+python(?::|@|\s|$)/im.test(file.content)) {
        runtimes.add("Python");
        languages.add("Python");
      } else if (/^\s*FROM\s+golang(?::|@|\s|$)/im.test(file.content)) {
        runtimes.add("Go");
        languages.add("Go");
      } else if (/^\s*FROM\s+(?:eclipse-temurin|openjdk|amazoncorretto|maven|gradle)/im.test(file.content)) {
        runtimes.add("JVM");
        languages.add("Java");
      }
      const cmdMatch = /^\s*(?:CMD|ENTRYPOINT)\s+\[?\s*["']?node["']?\s*,?\s*["']([^"'\]]+)["']/im.exec(file.content);
      if (cmdMatch?.[1]) entryPoints.add(cmdMatch[1]);
    }

    if (base === "package-lock.json") { packageManagers.add("npm"); manifests.add(p); }
    if (base === "yarn.lock") { packageManagers.add("yarn"); manifests.add(p); }
    if (base === "pnpm-lock.yaml") { packageManagers.add("pnpm"); manifests.add(p); }

    if (base === "tsconfig.json") {
      languages.add("TypeScript");
      manifests.add(p);
      evidence.push({ path: p, line: 1, claim: `TypeScript configuration (${p})` });
    }

    if (base === "package.json") {
      manifests.add(p);
      runtimes.add("Node.js");
      try {
        const pkg = JSON.parse(file.content) as {
          main?: unknown;
          scripts?: Record<string, unknown>;
          dependencies?: Record<string, unknown>;
          devDependencies?: Record<string, unknown>;
        };
        const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
        if (typeof pkg.main === "string" && pkg.main.trim()) {
          entryPoints.add(pkg.main.trim());
        }
        if (pkg.scripts && typeof pkg.scripts.start === "string") {
          const nodeEntry = /\bnode\s+([^\s;&|]+)/.exec(pkg.scripts.start);
          if (nodeEntry?.[1]) entryPoints.add(nodeEntry[1]);
        }
        if (typeof deps.express === "string") {
          frameworks.add("Express");
          evidence.push({ path: p, line: lineOf(file.content, '"express"'), claim: `Express dependency declared in ${p}` });
        }
        if (typeof deps.typescript === "string" || typeof deps["ts-node"] === "string" || typeof deps.tsx === "string") {
          languages.add("TypeScript");
        }
      } catch {
        // Invalid package.json is ignored without fabricating technology claims.
      }
    }

    if (/\.(?:ts|tsx)$/i.test(lower) && !lower.endsWith(".d.ts")) {
      languages.add("TypeScript");
      runtimes.add("Node.js");
    } else if (/\.(?:js|mjs|cjs)$/i.test(lower)) {
      languages.add("JavaScript");
      runtimes.add("Node.js");
      if (/require\s*\(\s*["']express["']\s*\)|from\s+["']express["']/.test(file.content)) {
        frameworks.add("Express");
        evidence.push({ path: p, line: lineOf(file.content, /express/), claim: `Express imported in ${p}` });
      }
      if (/^(?:src\/)?(?:server|app|index|main)\.(?:js|mjs|cjs)$/.test(lower)) {
        entryPoints.add(p);
      }
    }

    // Limited deterministic manifest-level detection for non-Node ecosystems (no deep source parsing claimed)
    if (base === "requirements.txt" || base === "pyproject.toml") {
      languages.add("Python");
      runtimes.add("Python");
      manifests.add(p);
      if (/fastapi/i.test(file.content)) frameworks.add("FastAPI");
      if (/flask/i.test(file.content)) frameworks.add("Flask");
      if (/django/i.test(file.content)) frameworks.add("Django");
      unsupportedEcosystemNotes.add(`Python manifest (${p}) detected; deep route/instrumentation parsing is limited to Node.js/Express in Phase E.`);
    }
    if (base === "go.mod") {
      languages.add("Go");
      runtimes.add("Go");
      manifests.add(p);
      unsupportedEcosystemNotes.add(`Go module (${p}) detected; deep route/instrumentation parsing is limited to Node.js/Express in Phase E.`);
    }
    if (base === "pom.xml" || base === "build.gradle" || base === "build.gradle.kts") {
      languages.add("Java");
      runtimes.add("JVM");
      manifests.add(p);
      if (/spring-boot/i.test(file.content)) frameworks.add("Spring Boot");
      unsupportedEcosystemNotes.add(`JVM manifest (${p}) detected; deep route/instrumentation parsing is limited to Node.js/Express in Phase E.`);
    }
  }

  if (runtimes.has("Node.js") && packageManagers.size === 0 && manifests.has("package.json")) {
    packageManagers.add("npm (assumed from package.json)");
  }

  return {
    languages: [...languages].sort(),
    runtimes: [...runtimes].sort(),
    frameworks: [...frameworks].sort(),
    packageManagers: [...packageManagers].sort(),
    deploymentTypes: [...deploymentTypes].sort(),
    entryPoints: [...entryPoints].sort(),
    manifests: [...manifests].sort(),
    fullSourceAnalysisSupported: frameworks.has("Express") || languages.has("JavaScript") || languages.has("TypeScript"),
    unsupportedEcosystemNotes: [...unsupportedEcosystemNotes].sort(),
    evidence: evidence.slice(0, 12)
  };
}

export function classifyServiceDependencies(
  service: DiscoveredService,
  allServices: readonly DiscoveredService[]
): ClassifiedDependency[] {
  const byName = new Map(allServices.map((s) => [s.name, s]));
  return service.dependencies.map((dep) => {
    const targetSvc = byName.get(dep);
    const role = targetSvc ? classifyServiceRole(targetSvc) : "infrastructure";
    const relationship: ClassifiedDependency["relationship"] =
      role === "database" ? "data_store"
        : role === "cache" ? "cache_store"
          : role === "broker" ? "message_broker"
            : "startup_dependency";
    return {
      target: dep,
      relationship,
      evidence: {
        path: service.source.file,
        line: 1,
        claim: `Declared dependency on "${dep}" (${relationship.replace(/_/g, " ")}) in ${service.source.file}`
      }
    };
  });
}
