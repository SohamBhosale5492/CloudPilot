import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RuntimeSetupWizardPanel } from "./RuntimeSetupWizardPanel";

const api = {
  getProjectRuntimeSetup: vi.fn(),
  saveProjectRuntimeSetup: vi.fn(),
  saveProjectTargetConfig: vi.fn(),
  testProjectRuntimeConnections: vi.fn(),
  generateProjectMonitoringArtifacts: vi.fn(),
  enrollProjectConnector: vi.fn(),
  rotateProjectConnector: vi.fn(),
  revokeProjectConnector: vi.fn(),
  getLatestProjectDiscovery: vi.fn()
};

vi.mock("../api/ApiProvider", () => ({ useApi: () => api }));

describe("RuntimeSetupWizardPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getProjectRuntimeSetup.mockResolvedValue({
      setup: {
        deploymentEnvironment: "local_computer",
        connectionMode: "direct",
        monitoringStatus: "needs_monitoring",
        lastConnectionTests: {},
        updatedAt: null
      },
      connectors: []
    });
    api.getLatestProjectDiscovery.mockResolvedValue({
      discoveredAt: null,
      freshness: { state: "not_analyzed", reason: "none" },
      snapshot: null
    });
  });

  it("tests direct connections, displays distinct status badges, and generates monitoring artifacts", async () => {
    api.saveProjectTargetConfig.mockResolvedValue(undefined);
    api.testProjectRuntimeConnections.mockResolvedValue({
      results: {
        health: { targetKey: "health", signal: "health", url: "http://127.0.0.1:8080", status: "connection_successful", message: "Connected", checkedAt: "2026-12-01T20:00:00Z" },
        prometheus: { targetKey: "prometheus", signal: "metric", url: "http://127.0.0.1:9090", status: "connected_no_recent_telemetry", message: "No series", checkedAt: "2026-12-01T20:00:00Z" }
      }
    });
    api.generateProjectMonitoringArtifacts.mockResolvedValue({
      projectName: "onboarding-test",
      portConflicts: [],
      validatedYamlCount: 5,
      files: [
        { path: "docker-compose.observability.yml", language: "yaml", description: "Compose stack", content: "services:\n  prometheus:\n    image: prom/prometheus:v2.54.1\n" }
      ]
    });

    render(<RuntimeSetupWizardPanel projectId="p1" existingTargetConfig={{}} existingExpectedModel={null} canUpdate onSaved={() => undefined} />);

    fireEvent.change(screen.getByLabelText("Health base URL"), { target: { value: "http://127.0.0.1:8080" } });
    fireEvent.click(screen.getByRole("button", { name: "Save targets & test connections" }));

    expect(await screen.findByText("Connection successful")).toBeInTheDocument();
    expect(screen.getByText("Connected · no recent telemetry")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Generate monitoring bundle" }));
    expect(await screen.findByText(/docker-compose\.observability\.yml/)).toBeInTheDocument();
  });

  it("enrolls a private connector, displays the enrollment token once, and supports revocation", async () => {
    api.enrollProjectConnector.mockResolvedValue({
      connector: {
        id: "conn-1",
        projectId: "p1",
        name: "local-runtime-connector",
        environment: "local_computer",
        status: "pending_enrollment",
        online: false,
        credentialPrefix: null,
        approvedTargets: ["http://127.0.0.1:8080"],
        lastSeenAt: null,
        connectorVersion: null,
        enrollmentExpiresAt: "2026-12-01T21:00:00Z",
        revokedAt: null,
        createdAt: "2026-12-01T20:45:00Z"
      },
      enrollmentToken: "cp_enroll_secret_once",
      expiresAt: "2026-12-01T21:00:00Z"
    });
    api.revokeProjectConnector.mockResolvedValue({
      connector: {
        id: "conn-1",
        projectId: "p1",
        name: "local-runtime-connector",
        environment: "local_computer",
        status: "revoked",
        online: false,
        credentialPrefix: null,
        approvedTargets: ["http://127.0.0.1:8080"],
        lastSeenAt: null,
        connectorVersion: null,
        enrollmentExpiresAt: null,
        revokedAt: "2026-12-01T20:46:00Z",
        createdAt: "2026-12-01T20:45:00Z"
      }
    });

    render(<RuntimeSetupWizardPanel projectId="p1" existingTargetConfig={{}} existingExpectedModel={null} canUpdate onSaved={() => undefined} />);

    fireEvent.change(screen.getByLabelText("Step B — Connection method"), { target: { value: "connector" } });
    fireEvent.click(screen.getByRole("button", { name: "Enroll private connector" }));

    expect(await screen.findByText("cp_enroll_secret_once")).toBeInTheDocument();
    expect(screen.getByText("Pending enrollment")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(screen.getByText("Revoked")).toBeInTheDocument());
  });
});
