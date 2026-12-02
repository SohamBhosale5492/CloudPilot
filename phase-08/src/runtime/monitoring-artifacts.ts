import { parseAllDocuments } from "yaml";
import type { EnrichedDiscoveredService } from "../../../phase-01/demo-service/src/onboarding-synthesis.js";

export interface GeneratedArtifactFile {
  path: string;
  language: "yaml" | "env" | "markdown";
  description: string;
  content: string;
}

export interface MonitoringArtifactBundle {
  projectName: string;
  portConflicts: string[];
  files: GeneratedArtifactFile[];
  validatedYamlCount: number;
}

function sanitizeIdentifier(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "app-service";
}

function validateYamlContent(filePath: string, content: string): void {
  const docs = parseAllDocuments(content);
  for (const doc of docs) {
    if (doc.errors && doc.errors.length > 0) {
      throw new Error(`Generated YAML validation failed for ${filePath}: ${doc.errors[0]!.message}`);
    }
  }
}

export function generateMonitoringArtifacts(input: {
  projectName: string;
  services: readonly EnrichedDiscoveredService[];
  prometheusPort?: number;
  jaegerUiPort?: number;
  lokiPort?: number;
  otelGrpcPort?: number;
  otelHttpPort?: number;
  blackboxPort?: number;
}): MonitoringArtifactBundle {
  const appServices = input.services.filter((s) => s.role === "application");
  const effectiveApps = appServices.length > 0
    ? appServices
    : [{
        id: "app",
        name: sanitizeIdentifier(input.projectName),
        role: "application" as const,
        workloadType: "source-service" as const,
        deploymentType: "Docker Compose",
        languages: ["JavaScript"],
        runtimes: ["Node.js"],
        frameworks: ["Express"],
        ports: ["8080:8080"],
        portBindings: [{ raw: "8080:8080", publishedPort: 8080, targetPort: 8080, protocol: "tcp" as const }],
        dependencies: [],
        endpoints: [],
        observabilityAssessment: {} as EnrichedDiscoveredService["observabilityAssessment"],
        source: { file: "package.json", format: "source" }
      }];

  const promPort = input.prometheusPort ?? 9090;
  const jaegerPort = input.jaegerUiPort ?? 16686;
  const lokiPort = input.lokiPort ?? 3100;
  const otelGrpc = input.otelGrpcPort ?? 4317;
  const otelHttp = input.otelHttpPort ?? 4318;
  const blackboxPort = input.blackboxPort ?? 9115;

  const usedAppPorts = new Set<number>();
  for (const svc of input.services) {
    for (const pb of svc.portBindings) {
      if (pb.publishedPort) usedAppPorts.add(pb.publishedPort);
    }
  }
  const portConflicts: string[] = [];
  for (const [label, port] of [
    ["Prometheus", promPort],
    ["Jaeger UI", jaegerPort],
    ["Loki", lokiPort],
    ["OTel gRPC", otelGrpc],
    ["OTel HTTP", otelHttp],
    ["Blackbox Exporter", blackboxPort]
  ] as const) {
    if (usedAppPorts.has(port)) {
      portConflicts.push(`Port ${port} (${label}) overlaps with a discovered repository service port.`);
    }
  }

  const scrapeJobs = effectiveApps.map((svc) => {
    const jobName = sanitizeIdentifier(svc.name);
    const port = svc.portBindings[0]?.publishedPort ?? svc.portBindings[0]?.targetPort ?? 8080;
    return [
      `  - job_name: "${jobName}"`,
      `    metrics_path: /metrics`,
      `    static_configs:`,
      `      - targets: ["host.docker.internal:${port}"]`,
      `        labels:`,
      `          service: "${jobName}"`
    ].join("\n");
  }).join("\n");

  const blackboxTargets = effectiveApps.flatMap((svc) => {
    const port = svc.portBindings[0]?.publishedPort ?? svc.portBindings[0]?.targetPort ?? 8080;
    const healthPaths = svc.endpoints
      .filter((e) => e.kind === "health" || e.kind === "readiness" || e.kind === "liveness")
      .map((e) => e.path);
    const paths = healthPaths.length > 0 ? healthPaths : ["/health"];
    return paths.map((p) => `        - http://host.docker.internal:${port}${p}`);
  });

  const prometheusYml = [
    `global:`,
    `  scrape_interval: 15s`,
    `  evaluation_interval: 15s`,
    ``,
    `rule_files:`,
    `  - /etc/prometheus/prometheus-alerts.yml`,
    ``,
    `scrape_configs:`,
    scrapeJobs,
    `  - job_name: "blackbox-http"`,
    `    metrics_path: /probe`,
    `    params:`,
    `      module: [http_2xx]`,
    `    static_configs:`,
    `      - targets:`,
    ...blackboxTargets,
    `    relabel_configs:`,
    `      - source_labels: [__address__]`,
    `        target_label: __param_target`,
    `      - source_labels: [__param_target]`,
    `        target_label: instance`,
    `      - target_label: __address__`,
    `        replacement: blackbox-exporter:9115`,
    ``
  ].join("\n");

  const alertGroups = effectiveApps.map((svc) => {
    const jobName = sanitizeIdentifier(svc.name);
    return [
      `  - name: ${jobName}-observability`,
      `    rules:`,
      `      - alert: ${jobName.replace(/-/g, "_")}_high_5xx_rate`,
      `        expr: rate(http_requests_total{service="${jobName}",status_code=~"5.."}[5m]) / clamp_min(rate(http_requests_total{service="${jobName}"}[5m]), 1) > 0.05`,
      `        for: 1m`,
      `        labels:`,
      `          severity: critical`,
      `        annotations:`,
      `          summary: "High 5xx error rate on ${jobName}"`
    ].join("\n");
  }).join("\n");

  const alertsYml = [
    `groups:`,
    alertGroups,
    ``
  ].join("\n");

  const otelConfigYml = [
    `receivers:`,
    `  otlp:`,
    `    protocols:`,
    `      grpc:`,
    `        endpoint: 0.0.0.0:4317`,
    `      http:`,
    `        endpoint: 0.0.0.0:4318`,
    ``,
    `exporters:`,
    `  otlp/jaeger:`,
    `    endpoint: jaeger:4317`,
    `    tls:`,
    `      insecure: true`,
    ``,
    `service:`,
    `  pipelines:`,
    `    traces:`,
    `      receivers: [otlp]`,
    `      exporters: [otlp/jaeger]`,
    ``
  ].join("\n");

  const lokiConfigYml = [
    `auth_enabled: false`,
    `server:`,
    `  http_listen_port: 3100`,
    `common:`,
    `  path_prefix: /loki`,
    `  storage:`,
    `    filesystem:`,
    `      chunks_directory: /loki/chunks`,
    `      rules_directory: /loki/rules`,
    `  replication_factor: 1`,
    `  ring:`,
    `    kvstore:`,
    `      store: inmemory`,
    `schema_config:`,
    `  configs:`,
    `    - from: 2024-01-01`,
    `      store: tsdb`,
    `      object_store: filesystem`,
    `      schema: v13`,
    `      index:`,
    `        prefix: index_`,
    `        period: 24h`,
    ``
  ].join("\n");

  const composeYml = [
    `services:`,
    `  prometheus:`,
    `    image: prom/prometheus:v2.54.1`,
    `    ports:`,
    `      - "127.0.0.1:${promPort}:9090"`,
    `    volumes:`,
    `      - ./prometheus.yml:/etc/prometheus/prometheus.yml:ro`,
    `      - ./prometheus-alerts.yml:/etc/prometheus/prometheus-alerts.yml:ro`,
    `    extra_hosts:`,
    `      - "host.docker.internal:host-gateway"`,
    ``,
    `  blackbox-exporter:`,
    `    image: prom/blackbox-exporter:v0.25.0`,
    `    ports:`,
    `      - "127.0.0.1:${blackboxPort}:9115"`,
    `    extra_hosts:`,
    `      - "host.docker.internal:host-gateway"`,
    ``,
    `  loki:`,
    `    image: grafana/loki:3.1.1`,
    `    ports:`,
    `      - "127.0.0.1:${lokiPort}:3100"`,
    `    volumes:`,
    `      - ./loki-config.yaml:/etc/loki/local-config.yaml:ro`,
    `    command: -config.file=/etc/loki/local-config.yaml`,
    ``,
    `  jaeger:`,
    `    image: jaegertracing/all-in-one:1.60.0`,
    `    ports:`,
    `      - "127.0.0.1:${jaegerPort}:16686"`,
    `    environment:`,
    `      COLLECTOR_OTLP_ENABLED: "true"`,
    ``,
    `  otel-collector:`,
    `    image: otel/opentelemetry-collector-contrib:0.108.0`,
    `    ports:`,
    `      - "127.0.0.1:${otelGrpc}:4317"`,
    `      - "127.0.0.1:${otelHttp}:4318"`,
    `    volumes:`,
    `      - ./otel-collector-config.yaml:/etc/otelcol-contrib/config.yaml:ro`,
    `    depends_on:`,
    `      - jaeger`,
    ``
  ].join("\n");

  const envExample = [
    `# Observability environment variables (never store secrets here)`,
    `OTEL_SERVICE_NAME=${sanitizeIdentifier(effectiveApps[0]!.name)}`,
    `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:${otelHttp}`,
    `LOKI_PUSH_URL=http://127.0.0.1:${lokiPort}/loki/api/v1/push`,
    `LOG_SERVICE_LABEL=service`,
    ``
  ].join("\n");

  const guideMd = [
    `# CloudPilot Observability Setup Guide — ${input.projectName}`,
    ``,
    `## 1. Start the Observability Stack`,
    `Place the generated files in a separate \`observability/\` directory (do not overwrite existing application files) and run:`,
    `\`\`\`bash`,
    `docker compose -f docker-compose.observability.yml up -d`,
    `\`\`\``,
    ``,
    `## 2. Node.js / Express Instrumentation Prerequisites`,
    `- **Metrics:** Install \`prom-client\` and expose \`GET /metrics\` with \`http_requests_total{service,method,route,status_code}\` and \`http_request_duration_seconds\`.`,
    `- **Logs:** Emit structured JSON logs containing \`level\`, \`message\`, \`service\`, and \`correlation_id\`, and ship logs to Loki.`,
    `- **Traces:** Initialize \`@opentelemetry/sdk-node\` exporting OTLP/HTTP to \`http://127.0.0.1:${otelHttp}/v1/traces\`.`,
    ``,
    `## 3. Verify Before Scanning`,
    `- Prometheus: \`http://127.0.0.1:${promPort}/api/v1/targets\``,
    `- Loki: \`http://127.0.0.1:${lokiPort}/ready\``,
    `- Jaeger: \`http://127.0.0.1:${jaegerPort}/api/services\``,
    ``
  ].join("\n");

  const files: GeneratedArtifactFile[] = [
    { path: "docker-compose.observability.yml", language: "yaml", description: "Standalone observability stack (Prometheus, Blackbox, Loki, Jaeger, OTel Collector)", content: composeYml },
    { path: "prometheus.yml", language: "yaml", description: "Prometheus scrape configuration for discovered services", content: prometheusYml },
    { path: "prometheus-alerts.yml", language: "yaml", description: "Evidence-backed 5xx error-rate alert rules", content: alertsYml },
    { path: "otel-collector-config.yaml", language: "yaml", description: "OpenTelemetry Collector OTLP pipeline to Jaeger", content: otelConfigYml },
    { path: "loki-config.yaml", language: "yaml", description: "Loki log aggregation configuration", content: lokiConfigYml },
    { path: ".env.observability.example", language: "env", description: "Sample environment variables (no secrets)", content: envExample },
    { path: "INSTRUMENTATION_GUIDE.md", language: "markdown", description: "Step-by-step instrumentation and verification instructions", content: guideMd }
  ];

  let validatedYamlCount = 0;
  for (const file of files) {
    if (file.language === "yaml") {
      validateYamlContent(file.path, file.content);
      validatedYamlCount += 1;
    }
  }

  return {
    projectName: input.projectName,
    portConflicts,
    files,
    validatedYamlCount
  };
}
