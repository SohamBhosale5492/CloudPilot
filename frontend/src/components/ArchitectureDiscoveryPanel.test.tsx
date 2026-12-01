import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArchitectureDiscoveryPanel } from "./ArchitectureDiscoveryPanel";

const { api } = vi.hoisted(() => ({ api: { discoverProjectArchitecture: vi.fn(), discoverProjectFromGitHub: vi.fn(), saveProjectExpectedModel: vi.fn(), mergeProjectExpectedModel: vi.fn(), saveProjectTargetConfig: vi.fn() } }));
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
    const editor = screen.getByLabelText("Review and edit expected model JSON");
    expect(JSON.parse((editor as HTMLTextAreaElement).value).requirements).toEqual([]);
    expect(screen.getByRole("button", { name: "Save reviewed expected model" })).toBeDisabled();

    fireEvent.change(editor, { target: { value: JSON.stringify({
      schemaVersion: "cloudpilot.expected-observability.v1", serviceId: "compose:api",
      requirements: [{ id: "requests", signal: "metric", metricName: "http_requests_total", dimensions: ["route"] }]
    }) } });
    fireEvent.click(screen.getByRole("button", { name: "Save reviewed expected model" }));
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
    const draft = JSON.parse((screen.getByLabelText("Review and edit expected model JSON") as HTMLTextAreaElement).value);
    expect(draft.requirements[0]).toEqual(existing.requirements[0]);
    expect(draft.requirements[1].metricName).toBe("http_requests_total");
    expect(api.saveProjectExpectedModel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Save reviewed expected model" }));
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
    expect(screen.getByRole("heading", { name: "Discovered facts" })).toBeInTheDocument();
    expect(screen.getByText(/api: store_orders_placed_total/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Inputs needing human confirmation" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Review and edit expected model JSON")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Confirm selected requirements" }));
    await waitFor(() => expect(api.saveProjectExpectedModel).toHaveBeenCalledWith("p1", {
      schemaVersion: "cloudpilot.expected-observability.v1",
      serviceId: "api",
      requirements: [{ id: "api-orders-metric", signal: "metric", metricName: "store_orders_placed_total", dimensions: ["service"] }]
    }));
    expect(api.saveProjectTargetConfig).toHaveBeenCalledWith("p1", expect.objectContaining({
      prometheusBaseUrl: "http://localhost:9090",
      logServiceLabel: "service"
    }));
    expect(onSaved).toHaveBeenCalledTimes(1);
  });
});
