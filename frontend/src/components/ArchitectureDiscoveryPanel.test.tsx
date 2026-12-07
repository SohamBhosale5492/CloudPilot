import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArchitectureDiscoveryPanel } from "./ArchitectureDiscoveryPanel";

const { api } = vi.hoisted(() => ({ api: { getLatestProjectDiscovery: vi.fn(), discoverProjectArchitecture: vi.fn(), discoverProjectFromGitHub: vi.fn(), saveProjectExpectedModel: vi.fn(), mergeProjectExpectedModel: vi.fn(), saveProjectTargetConfig: vi.fn() } }));
vi.mock("../api/ApiProvider", () => ({ useApi: () => api }));

const found = {
  status: "success" as const,
  model: {
    schemaVersion: "cloudpilot.architecture.v1" as const,
    services: [{ id: "compose:api", name: "api", workloadType: "compose-service" as const, image: "api:1", ports: ["8080:8080"], dependencies: [], source: { file: "compose.yaml", format: "docker-compose" as const } }],
    resources: []
  },
  diagnostics: []
};

function manifestFile(name: string, text: string): File {
  const file = new File([text], name, { type: "text/yaml" });
  Object.defineProperty(file, "text", { value: async () => text });
  return file;
}

describe("ArchitectureDiscoveryPanel", () => {
  afterEach(cleanup);
  beforeEach(() => {
    api.getLatestProjectDiscovery.mockReset().mockResolvedValue({
      snapshot: null,
      discoveredAt: null,
      freshness: { state: "not_analyzed", reason: "No repository discovery yet." }
    });
    api.discoverProjectArchitecture.mockResolvedValue(found);
    api.discoverProjectFromGitHub.mockReset();
    api.saveProjectExpectedModel.mockResolvedValue(undefined);
    api.mergeProjectExpectedModel.mockResolvedValue(undefined);
    api.saveProjectTargetConfig.mockResolvedValue(undefined);
    vi.spyOn(window, "confirm").mockReturnValue(true);
  });

  it("shows detected evidence, keeps existing configuration untouched, and saves only after explicit requirements are added", async () => {
    const existing = { schemaVersion: "cloudpilot.expected-observability.v1", serviceId: "legacy", requirements: [{ id: "old" }] };
    const onSaved = vi.fn();
    render(<ArchitectureDiscoveryPanel projectId="p1" existingExpectedModel={existing} canUpdate onSaved={onSaved} />);
    expect(screen.getByText(/already has an expected model/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("YAML manifest files"), {
      target: { files: [manifestFile("compose.yaml", "services: {}") ] }
    });
    expect(await screen.findByRole("heading", { name: "Detected services" })).toBeInTheDocument();
    expect(screen.getAllByText("api", { exact: true })).toHaveLength(1);
    expect(screen.getByText(/does not prove a service is running or monitored/)).toBeInTheDocument();
    expect(api.saveProjectExpectedModel).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Start with empty model draft (destructive reset)" }));
    const editor = screen.getByLabelText("Expected model draft (explicit confirmation required)");
    expect(JSON.parse((editor as HTMLTextAreaElement).value).requirements).toEqual([]);
    expect(screen.getByRole("button", { name: "Confirm and save expected model" })).toBeDisabled();

    fireEvent.change(editor, { target: { value: JSON.stringify({
      schemaVersion: "cloudpilot.expected-observability.v1", serviceId: "compose:api",
      requirements: [{ id: "requests", signal: "metric", metricName: "http_requests_total", dimensions: ["route"] }]
    }) } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm and save expected model" }));
    await waitFor(() => expect(api.saveProjectExpectedModel).toHaveBeenCalledTimes(1));
    expect(api.saveProjectExpectedModel).toHaveBeenCalledWith("p1", expect.objectContaining({ serviceId: "compose:api" }));
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(existing.serviceId).toBe("legacy");
  });

  it("shows assumptions, requires exact metric input, and preserves the saved model until explicit save", async () => {
    const existing = { schemaVersion: "cloudpilot.expected-observability.v1", serviceId: "old", requirements: [{ id: "keep", signal: "trace", serviceName: "api" }] };
    render(<ArchitectureDiscoveryPanel projectId="p1" existingExpectedModel={existing} canUpdate onSaved={() => undefined} />);
    fireEvent.change(screen.getByLabelText("YAML manifest files"), { target: { files: [manifestFile("compose.yaml", "services: {}") ] } });
    await screen.findByText("Request rate");
    expect(screen.getByText(/Low confidence/)).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Request rate"));
    expect(screen.getByLabelText("Metric name from service configuration")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Metric name from service configuration"), { target: { value: "http_requests_total" } });
    fireEvent.click(screen.getByRole("button", { name: "Add selected recommendations to model draft" }));
    const draft = JSON.parse((screen.getByLabelText("Expected model draft (explicit confirmation required)") as HTMLTextAreaElement).value);
    expect(draft.requirements[0]).toEqual(existing.requirements[0]);
    expect(draft.requirements[1].metricName).toBe("http_requests_total");
    expect(api.saveProjectExpectedModel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm and save expected model" }));
    await waitFor(() => expect(api.mergeProjectExpectedModel).toHaveBeenCalledWith("p1", existing, expect.objectContaining({ requirements: expect.arrayContaining(existing.requirements) })));
    expect(existing.serviceId).toBe("old");
  });

  it("reports unsupported discovery without fabricating services", async () => {
    api.discoverProjectArchitecture.mockResolvedValue({
      status: "unsupported", model: { schemaVersion: "cloudpilot.architecture.v1", services: [], resources: [] },
      diagnostics: [{ code: "UNSUPPORTED_FORMAT", severity: "warning", message: "No supported YAML files." }]
    });
    render(<ArchitectureDiscoveryPanel projectId="p1" existingExpectedModel={null} canUpdate onSaved={() => undefined} />);
    fireEvent.change(screen.getByLabelText("YAML manifest files"), {
      target: { files: [manifestFile("other.yml", "x") ] }
    });
    expect(await screen.findByText("unsupported", { exact: false })).toBeInTheDocument();
    expect(screen.getByText("No supported services were discovered.")).toBeInTheDocument();
    expect(api.saveProjectExpectedModel).not.toHaveBeenCalled();
  });

  it("discovers connected GitHub repo facts and recommendations and confirms without editing JSON", async () => {
    api.discoverProjectFromGitHub.mockResolvedValue({
      status: "success",
      sourceDigest: "sha-1",
      repository: { owner: "octo", name: "demo", defaultBranch: "main", commitSha: "1234567abcdef", githubRepositoryId: "99" },
      architecture: found,
      sourceAnalysis: {
        status: "success", sourceDigest: "sha-1", serviceName: "api", routes: [],
        expectedModel: { schemaVersion: "cloudpilot.expected-observability.v1", serviceId: "api", requirements: [] },
        metricConfigs: {}, evidenceByRequirement: {}, findings: [], diagnostics: []
      },
      facts: [{ id: "f1", category: "log", summary: "Log emitter uses Loki stream label \"service\"", evidence: [{ path: "logger.ts", line: 4, claim: "stream label" }] }],
      recommendations: [
        {
          id: "api-orders-metric",
          signal: "metric",
          serviceName: "api",
          title: "api: store_orders_placed_total (POST /orders)",
          rationale: "Detected configuration-gated metric",
          confidence: "medium",
          selectedByDefault: true,
          requirement: { id: "api-orders-metric", signal: "metric", metricName: "store_orders_placed_total", dimensions: ["service"] },
          metricConfig: { serviceName: "api", route: "/orders", method: "POST", minimumCount: 1, maxEvidenceAgeMs: 60_000 },
          evidence: [{ path: "src/metrics.ts", line: 10, claim: "Counter declared" }],
          humanInputsNeeded: ["Confirm minimum activity threshold"]
        },
        {
          id: "api-alert-draft",
          signal: "alert",
          serviceName: "api",
          title: "Alert draft: api_down (requires confirmation)",
          rationale: "No alert YAML found",
          confidence: "needs_input",
          selectedByDefault: false,
          requirement: { id: "api-alert-draft", signal: "alert", associatedSignal: "health", condition: "up == 0", severity: "warning" },
          evidence: [],
          humanInputsNeeded: ["Confirm condition"]
        }
      ],
      suggestedTargetConfig: {
        prometheusBaseUrl: "http://localhost:9090",
        logServiceLabel: "service",
        metricConfigs: { "api-orders-metric": { serviceName: "api", route: "/orders", method: "POST", minimumCount: 1, maxEvidenceAgeMs: 60_000 } }
      },
      humanInputs: [{ key: "telemetryTargetUrls", label: "Telemetry URLs", reason: "Verify URLs", requiredBeforeScan: true }],
      diagnostics: []
    });

    const onSaved = vi.fn();
    render(<ArchitectureDiscoveryPanel projectId="p1" existingExpectedModel={null} existingTargetConfig={{}} canUpdate onSaved={onSaved} />);
    fireEvent.click(screen.getByRole("button", { name: "Discover from connected GitHub repository" }));

    expect(await screen.findByText(/octo\/demo/)).toBeInTheDocument();
    expect(screen.getByText(/Source evidence & diagnostics/)).toBeInTheDocument();
    expect(screen.getByText(/api: store_orders_placed_total/)).toBeInTheDocument();
    expect(screen.getByText(/Advanced telemetry & target settings/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Expected model draft (explicit confirmation required)")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Confirm selected requirements" }));
    await waitFor(() => expect(api.saveProjectExpectedModel).toHaveBeenCalledWith("p1", {
      schemaVersion: "cloudpilot.expected-observability.v1",
      serviceId: "api",
      requirements: [{ id: "api-orders-metric", signal: "metric", metricName: "store_orders_placed_total", dimensions: ["service"] }]
    }));
    expect(api.saveProjectTargetConfig).toHaveBeenCalledWith("p1", expect.objectContaining({
      prometheusBaseUrl: "http://127.0.0.1:9090",
      logServiceLabel: "service"
    }));
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("restores persisted discovery snapshot on mount with architecture diagram, service cards, ports, and freshness", async () => {
    api.getLatestProjectDiscovery.mockResolvedValue({
      discoveredAt: "2026-12-01T19:00:00Z",
      freshness: { state: "up_to_date", reason: "Analyzed main at 9230f16.", latestCommitSha: "9230f16000000000000000000000000000000000" },
      snapshot: {
        engineVersion: "cloudpilot.discovery.v2",
        status: "success",
        sourceDigest: "a".repeat(64),
        discoveredAt: "2026-12-01T19:00:00Z",
        freshness: { state: "up_to_date", reason: "Analyzed main at 9230f16." },
        repository: {
          owner: "Bhosalesoham675",
          name: "cloudpilot-onboarding-test",
          private: true,
          branch: "main",
          defaultBranch: "main",
          commitSha: "9230f16000000000000000000000000000000000",
          githubRepositoryId: "1479593594"
        },
        technologies: {
          languages: ["JavaScript"],
          runtimes: ["Node.js"],
          frameworks: ["Express"],
          packageManagers: ["npm"],
          deploymentTypes: ["Docker Compose"],
          entryPoints: ["server.js"],
          manifests: ["docker-compose.yml", "package.json"],
          fullSourceAnalysisSupported: true,
          unsupportedEcosystemNotes: [],
          evidence: []
        },
        services: [{
          id: "compose:service:product-service",
          name: "product-service",
          role: "application",
          workloadType: "compose-service",
          deploymentType: "Docker Compose",
          languages: ["JavaScript"],
          runtimes: ["Node.js"],
          frameworks: ["Express"],
          ports: ["127.0.0.1:8080:8080"],
          portBindings: [{ raw: "127.0.0.1:8080:8080", hostIp: "127.0.0.1", publishedPort: 8080, targetPort: 8080, protocol: "tcp" }],
          dependencies: [],
          endpoints: [
            { method: "GET", path: "/health", kind: "health", evidence: { path: "server.js", line: 10, claim: "Express GET route" } },
            { method: "GET", path: "/ready", kind: "readiness", evidence: { path: "server.js", line: 14, claim: "Express GET route" } }
          ],
          observabilityAssessment: {
            health: { status: "source_detected", summary: "Detected /health and /ready.", prerequisites: [], evidence: [] },
            metrics: { status: "setup_recommended", summary: "No metric instrumentation.", prerequisites: ["Install prom-client"], evidence: [] },
            logs: { status: "setup_recommended", summary: "No structured logging.", prerequisites: ["Add pino"], evidence: [] },
            traces: { status: "setup_recommended", summary: "No OTel tracing.", prerequisites: ["Add OTel SDK"], evidence: [] },
            alerts: { status: "needs_confirmation", summary: "No alert rules.", prerequisites: [], evidence: [] }
          },
          source: { file: "docker-compose.yml", format: "docker-compose" }
        }],
        architecture: found,
        sourceAnalysis: {
          status: "partial", sourceDigest: "a".repeat(64), serviceName: "product-service", routes: [],
          expectedModel: { schemaVersion: "cloudpilot.expected-observability.v1", serviceId: "product-service", requirements: [] },
          metricConfigs: {}, evidenceByRequirement: {}, findings: [], diagnostics: []
        },
        facts: [{ id: "f-xss", category: "service", summary: "<script>alert(1)</script> product-service", evidence: [] }],
        recommendations: [{
          id: "rec-metrics",
          signal: "metric",
          serviceName: "product-service",
          title: "product-service: HTTP request count (http_requests_total)",
          rationale: "Setup required before scan.",
          confidence: "needs_input",
          selectedByDefault: false,
          instrumentationRequired: true,
          prerequisites: ["Install prom-client"],
          requirement: { id: "rec-metrics", signal: "metric", metricName: "http_requests_total", dimensions: ["service", "method", "route"] },
          evidence: [],
          humanInputsNeeded: ["Instrument metric"]
        }],
        sourceEvidence: [],
        suggestedTargetConfig: { metricConfigs: {} },
        humanInputs: [],
        diagnostics: []
      }
    });

    const { container } = render(<ArchitectureDiscoveryPanel projectId="p1" existingExpectedModel={null} canUpdate onSaved={() => undefined} />);

    expect(await screen.findByText(/Bhosalesoham675\/cloudpilot-onboarding-test/)).toBeInTheDocument();
    expect(screen.getByText("Up to date")).toBeInTheDocument();
    expect(screen.getByText("Private")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Architecture diagram" })).toBeInTheDocument();
    expect(screen.getAllByText(/127\.0\.0\.1:8080 → 8080\/tcp/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Setup required")).toBeInTheDocument();
    expect(screen.getAllByText("JavaScript").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("Express").length).toBeGreaterThanOrEqual(1);
    // Untrusted source text is rendered safely as text, never injected as executable script elements
    expect(container.querySelector("script")).toBeNull();
  });

  it("expands >8 service endpoints and defaults semantic duplicates to unchecked while preserving existing requirements", async () => {
    const elevenEndpoints: Array<{ method: string; path: string; kind: "health" | "readiness" | "liveness" | "metrics" | "api"; evidence: { path: string; line: number; claim: string } }> = Array.from({ length: 10 }, (_, idx) => ({
      method: "GET",
      path: `/api/route-${idx + 1}`,
      kind: "api" as const,
      evidence: { path: "api-gateway/server.js", line: idx + 1, claim: "route" }
    }));
    elevenEndpoints.push({
      method: "GET",
      path: "/ready",
      kind: "readiness" as const,
      evidence: { path: "api-gateway/server.js", line: 20, claim: "readiness" }
    });

    api.getLatestProjectDiscovery.mockResolvedValue({
      discoveredAt: "2026-12-01T19:00:00Z",
      freshness: { state: "up_to_date", reason: "Analyzed main" },
      snapshot: {
        engineVersion: "cloudpilot.discovery.v2",
        status: "success",
        sourceDigest: "d".repeat(64),
        repository: { owner: "SohamBhosale5492", name: "cloudpilot-demo-store", private: false, branch: "main", defaultBranch: "main", commitSha: "a".repeat(40), githubRepositoryId: "1" },
        technologies: { languages: ["JavaScript"], runtimes: ["Node.js"], frameworks: ["Express"], packageManagers: ["npm"], deploymentTypes: ["Docker Compose"], entryPoints: [], manifests: ["docker-compose.yml"], fullSourceAnalysisSupported: true, unsupportedEcosystemNotes: [], evidence: [] },
        services: [{
          id: "compose:docker-compose.yml:api-gateway",
          name: "api-gateway",
          role: "application",
          workloadType: "compose-service",
          deploymentType: "Docker Compose",
          languages: ["JavaScript"],
          runtimes: ["Node.js"],
          frameworks: ["Express"],
          ports: ["127.0.0.1:4000:4000"],
          portBindings: [{ raw: "127.0.0.1:4000:4000", hostIp: "127.0.0.1", publishedPort: 4000, targetPort: 4000, protocol: "tcp" }],
          dependencies: [],
          endpoints: elevenEndpoints,
          observabilityAssessment: {
            health: { status: "source_detected", summary: "ok", prerequisites: [], evidence: [] },
            metrics: { status: "instrumentation_declared", summary: "ok", prerequisites: [], evidence: [] },
            logs: { status: "instrumentation_declared", summary: "ok", prerequisites: [], evidence: [] },
            traces: { status: "instrumentation_declared", summary: "ok", prerequisites: [], evidence: [] },
            alerts: { status: "needs_confirmation", summary: "none", prerequisites: [], evidence: [] }
          },
          source: { file: "docker-compose.yml", format: "docker-compose" }
        }],
        architecture: { status: "success", model: { schemaVersion: "cloudpilot.architecture.v1", services: [], resources: [] }, diagnostics: [] },
        sourceAnalysis: { status: "complete", serviceName: "api-gateway", sourceDigest: "d".repeat(64), routes: [], expectedModel: { schemaVersion: "cloudpilot.expected-observability.v1", serviceId: "api-gateway", requirements: [] }, metricConfigs: {}, evidenceByRequirement: {}, findings: [], diagnostics: [] },
        facts: [],
        recommendations: [{
          id: "rec-gw-req",
          signal: "metric",
          serviceName: "api-gateway",
          title: "api-gateway: store_http_requests_total (GET /api/products)",
          rationale: "Detected metric.",
          confidence: "high",
          selectedByDefault: true,
          requirement: { id: "store-http-requests-total", signal: "metric", metricName: "store_http_requests_total", dimensions: ["service", "method", "route", "status_code"] },
          metricConfig: { serviceName: "api-gateway", route: "/api/products", method: "GET", minimumCount: 1, maxEvidenceAgeMs: 60000 },
          evidence: [],
          humanInputsNeeded: []
        }, {
          id: "rec-order-req",
          signal: "metric",
          serviceName: "order-service",
          title: "order-service: store_http_requests_total (POST /orders)",
          rationale: "Distinct service and route.",
          confidence: "high",
          selectedByDefault: true,
          requirement: { id: "store-http-requests-total-order", signal: "metric", metricName: "store_http_requests_total", dimensions: ["service", "method", "route", "status_code"] },
          metricConfig: { serviceName: "order-service", route: "/orders", method: "POST", minimumCount: 1, maxEvidenceAgeMs: 60000 },
          evidence: [],
          humanInputsNeeded: []
        }],
        sourceEvidence: [],
        suggestedTargetConfig: { metricConfigs: {} },
        humanInputs: [],
        diagnostics: []
      }
    });

    const existingExpectedModel = {
      schemaVersion: "cloudpilot.expected-observability.v1",
      serviceId: "cloudpilot-demo-store",
      requirements: [{ id: "gateway-request-metric", signal: "metric", metricName: "store_http_requests_total", dimensions: ["service", "method", "route", "status_code"] }]
    };
    const existingTarget = {
      metricConfigs: {
        "gateway-request-metric": { serviceName: "api-gateway", route: "/api/products", method: "GET", minimumCount: 1, maxEvidenceAgeMs: 60000 }
      }
    };

    render(<ArchitectureDiscoveryPanel projectId="p1" existingExpectedModel={existingExpectedModel} existingTargetConfig={existingTarget} canUpdate onSaved={() => undefined} />);

    expect(await screen.findByText(/Show all 11 endpoints/)).toBeInTheDocument();
    expect(screen.queryByText("GET /ready")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show all 11 endpoints" }));
    expect(screen.getByText("GET /ready")).toBeInTheDocument();

    expect(screen.getAllByText("Already covered (gateway-request-metric)")).toHaveLength(1);
    const checkboxes = screen.getAllByRole("checkbox");
    expect(checkboxes[0]).not.toBeChecked();
    expect(checkboxes[1]).toBeChecked();
  });

  it("renders a clean empty-state card without an error alert for unsupported README-only repositories", async () => {
    api.getLatestProjectDiscovery.mockResolvedValue({
      discoveredAt: "2026-12-01T19:30:00Z",
      freshness: { state: "up_to_date", reason: "Analyzed main" },
      snapshot: {
        engineVersion: "cloudpilot.discovery.v2",
        status: "unsupported",
        sourceDigest: "c".repeat(64),
        repository: { owner: "cloudpilot-testing-org", name: "organization-test-app", private: true, branch: "main", defaultBranch: "main", commitSha: "b".repeat(40), githubRepositoryId: "1479740664" },
        technologies: { languages: [], runtimes: [], frameworks: [], packageManagers: [], deploymentTypes: [], entryPoints: [], manifests: [], fullSourceAnalysisSupported: false, unsupportedEcosystemNotes: [], evidence: [] },
        services: [],
        architecture: { status: "empty", model: { schemaVersion: "cloudpilot.architecture.v1", services: [], resources: [] }, diagnostics: [] },
        sourceAnalysis: { status: "unsupported", sourceDigest: "c".repeat(64), routes: [], expectedModel: { schemaVersion: "cloudpilot.expected-observability.v1", serviceId: "cloudpilot-service", requirements: [] }, metricConfigs: {}, evidenceByRequirement: {}, findings: [], diagnostics: [] },
        facts: [],
        recommendations: [],
        sourceEvidence: [],
        suggestedTargetConfig: { metricConfigs: {} },
        humanInputs: [],
        diagnostics: ["No supported application services or architecture manifests were discovered in this repository."]
      }
    });

    render(<ArchitectureDiscoveryPanel projectId="p1" existingExpectedModel={null} canUpdate onSaved={() => undefined} />);

    expect(await screen.findByText("Repository analyzed — no supported application services detected.")).toBeInTheDocument();
    expect(screen.getAllByText(/cloudpilot-testing-org\/organization-test-app/).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("reconciles missing metric evaluation configs for existing saved requirements without duplicating requirements and preserves metricConfigs when suggested URLs fail policy", async () => {
    const existingModel = {
      schemaVersion: "cloudpilot.expected-observability.v1",
      serviceId: "api-gateway",
      requirements: [
        { id: "order-service-store-orders-placed-total", signal: "metric", metricName: "store_orders_placed_total", dimensions: ["service", "route", "method", "status"] }
      ]
    };
    const existingTarget = {
      prometheusBaseUrl: "http://127.0.0.1:9090/"
    };
    api.getLatestProjectDiscovery.mockResolvedValue({
      discoveredAt: "2026-12-06T17:00:00Z",
      freshness: { state: "up_to_date", reason: "Up to date" },
      snapshot: {
        engineVersion: "cloudpilot.discovery.v2",
        status: "success",
        sourceDigest: "d".repeat(64),
        repository: { owner: "Bhosalesoham675", name: "cloudpilot-demo-store-practice", private: true, branch: "main", defaultBranch: "main", commitSha: "f".repeat(40), githubRepositoryId: "1" },
        technologies: { languages: ["TypeScript"], runtimes: ["Node.js"], frameworks: ["Express"], packageManagers: ["npm"], deploymentTypes: ["Docker Compose"], entryPoints: [], manifests: [], fullSourceAnalysisSupported: true, unsupportedEcosystemNotes: [], evidence: [] },
        services: [],
        architecture: { status: "success", model: { schemaVersion: "cloudpilot.architecture.v1", services: [{ id: "compose:order-service", name: "order-service", workloadType: "compose-service", ports: [], dependencies: [], source: { file: "docker-compose.yml", format: "docker-compose" } }], resources: [] }, diagnostics: [] },
        sourceAnalysis: { status: "success", sourceDigest: "d".repeat(64), serviceName: "order-service", routes: [], expectedModel: { schemaVersion: "cloudpilot.expected-observability.v1", serviceId: "order-service", requirements: [] }, metricConfigs: {}, evidenceByRequirement: {}, findings: [], diagnostics: [] },
        facts: [],
        recommendations: [
          {
            id: "order-service-store-orders-placed-total",
            signal: "metric",
            serviceName: "order-service",
            title: "order-service: store_orders_placed_total (POST /orders)",
            rationale: "Detected counter",
            confidence: "medium",
            selectedByDefault: true,
            requirement: { id: "order-service-store-orders-placed-total", signal: "metric", metricName: "store_orders_placed_total", dimensions: ["service", "route", "method", "status"] },
            metricConfig: { serviceName: "order-service", route: "/orders", method: "POST", minimumCount: 1, maxEvidenceAgeMs: 60000 },
            evidence: [],
            humanInputsNeeded: []
          }
        ],
        sourceEvidence: [],
        suggestedTargetConfig: { prometheusBaseUrl: "http://localhost:9090", metricConfigs: {} },
        humanInputs: [],
        diagnostics: []
      }
    });

    const onSaved = vi.fn();
    render(<ArchitectureDiscoveryPanel projectId="p1" existingExpectedModel={existingModel} existingTargetConfig={existingTarget} canUpdate onSaved={onSaved} />);

    expect(await screen.findByText(/Missing evaluation config \(order-service-store-orders-placed-total\)/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Max evidence age (ms)"), { target: { value: "300000" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm selected requirements" }));

    await waitFor(() => expect(api.saveProjectTargetConfig).toHaveBeenCalledWith("p1", expect.objectContaining({
      prometheusBaseUrl: "http://127.0.0.1:9090/",
      metricConfigs: {
        "order-service-store-orders-placed-total": {
          serviceName: "order-service",
          route: "/orders",
          method: "POST",
          minimumCount: 1,
          maxEvidenceAgeMs: 300000
        }
      }
    })));
    expect(api.mergeProjectExpectedModel).not.toHaveBeenCalled();
    expect(api.saveProjectExpectedModel).not.toHaveBeenCalled();
    expect(onSaved).toHaveBeenCalledTimes(1);
  });
});
