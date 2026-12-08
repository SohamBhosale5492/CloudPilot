import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectDetailPage } from "./ProjectDetailPage";

const { api } = vi.hoisted(() => ({
  api: {
    getProject: vi.fn(),
    updateProject: vi.fn(),
    archiveProject: vi.fn(),
    restoreProject: vi.fn(),
    deleteProject: vi.fn(),
    getProjectDeletionSummary: vi.fn(),
    listScans: vi.fn(),
    startScan: vi.fn(),
    deleteScan: vi.fn()
  }
}));

vi.mock("../api/ApiProvider", () => ({ useApi: () => api }));
vi.mock("../auth/AuthProvider", () => ({ useAuth: () => ({ roles: ["admin"] }) }));
vi.mock("../components/OrganizationGitHubBindingPanel", () => ({
  OrganizationGitHubBindingPanel: ({ readOnly }: { readOnly?: boolean }) => <div data-testid="org-binding-panel">{readOnly ? "readonly" : "editable"}</div>
}));
vi.mock("../components/GitHubRepositoryPanel", () => ({ GitHubRepositoryPanel: () => <div /> }));
vi.mock("../components/ArchitectureDiscoveryPanel", () => ({ ArchitectureDiscoveryPanel: () => <div /> }));
vi.mock("../components/RequirementEditor", () => ({ RequirementEditor: () => <div /> }));
vi.mock("../components/SourceObservabilityPanel", () => ({ SourceObservabilityPanel: () => <div /> }));
vi.mock("../components/TelemetryTargetConfigPanel", () => ({ TelemetryTargetConfigPanel: () => <div /> }));

const baseProject = {
  id: "proj-1",
  tenantId: "tenant-1",
  organizationId: "org-1",
  name: "Lifecycle Demo",
  repositoryUrl: "https://github.com/octo/demo",
  expectedModel: {
    schemaVersion: "cloudpilot.expected-observability.v1",
    serviceId: "demo-service",
    requirements: [{ id: "req-1", signal: "metric", metricName: "demo_requests_total", dimensions: [] }]
  },
  targetConfig: null,
  archivedAt: null,
  createdAt: "2026-11-28T00:00:00Z",
  updatedAt: "2026-11-28T00:00:00Z"
};

describe("ProjectDetailPage resource lifecycle controls", () => {
  afterEach(() => cleanup());

  beforeEach(() => {
    api.getProject.mockReset().mockResolvedValue(baseProject);
    api.updateProject.mockReset().mockResolvedValue({ ...baseProject, name: "Renamed Project", repositoryUrl: null });
    api.archiveProject.mockReset().mockResolvedValue({ project: { ...baseProject, archivedAt: "2026-11-28T12:00:00Z" }, replayed: false });
    api.restoreProject.mockReset().mockResolvedValue({ project: { ...baseProject, archivedAt: null }, replayed: false });
    api.deleteProject.mockReset().mockResolvedValue(undefined);
    api.getProjectDeletionSummary.mockReset().mockResolvedValue({
      projectId: "proj-1",
      projectName: "Lifecycle Demo",
      canDelete: true,
      blockedReason: null,
      blockedCode: null,
      counts: {
        scans: 2, findings: 7, remediations: 1, remediationExecutions: 0,
        repositoryBindings: 1, discoverySnapshots: 1, runtimeSetups: 1, runtimeConnectors: 0, adoptions: 1
      }
    });
    api.listScans.mockReset().mockResolvedValue({
      items: [
        { id: "scan-running", tenantId: "tenant-1", projectId: "proj-1", status: "running", createdAt: "2026-11-28T01:00:00Z", startedAt: "2026-11-28T01:00:00Z", completedAt: null, error: null, attemptCount: 1 },
        { id: "scan-done", tenantId: "tenant-1", projectId: "proj-1", status: "completed", createdAt: "2026-11-28T00:30:00Z", startedAt: "2026-11-28T00:30:00Z", completedAt: "2026-11-28T00:31:00Z", error: null, attemptCount: 1 }
      ],
      hasMore: false
    });
    api.deleteScan.mockReset().mockResolvedValue({ success: true, deletedScanId: "scan-done" });
  });

  function renderPage() {
    return render(
      <MemoryRouter initialEntries={["/projects/proj-1"]}>
        <Routes>
          <Route path="/projects/:projectId" element={<ProjectDetailPage />} />
          <Route path="/projects" element={<div>Projects list destination</div>} />
        </Routes>
      </MemoryRouter>
    );
  }

  it("edits project name and clears optional repository URL with feedback", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Edit project" }));
    fireEvent.change(screen.getByLabelText("Project name"), { target: { value: "  Renamed Project  " } });
    fireEvent.change(screen.getByLabelText(/Repository URL/), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(api.updateProject).toHaveBeenCalledWith("proj-1", { name: "Renamed Project", repositoryUrl: null }));
    expect(await screen.findByRole("heading", { level: 1, name: "Renamed Project" })).toBeInTheDocument();
    expect(screen.getByText("Project details updated.")).toBeInTheDocument();
  });

  it("archives and restores a project, toggling read-only mode", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Archive project" }));
    await waitFor(() => expect(api.archiveProject).toHaveBeenCalledWith("proj-1"));

    expect(await screen.findByText(/This project is read-only/i)).toBeInTheDocument();
    expect(screen.getByTestId("org-binding-panel")).toHaveTextContent("readonly");
    expect(screen.queryByRole("button", { name: "Start scan" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Restore project" }));
    await waitFor(() => expect(api.restoreProject).toHaveBeenCalledWith("proj-1"));
    expect(await screen.findByText("Project restored to active status.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start scan" })).toBeEnabled();
  });

  it("shows impact dialog with summary, requires exact project name, and keeps the page intact when deletion is blocked", async () => {
    api.deleteProject.mockRejectedValueOnce(new Error("This project has immutable remediation execution audit history that must be retained. Archive the project instead."));
    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: "Delete project" }));
    expect(screen.getByRole("dialog", { name: "Confirm permanent project deletion" })).toBeInTheDocument();
    expect(await screen.findByText(/Scans: 2 · Findings: 7/)).toBeInTheDocument();

    const confirmBtn = screen.getByRole("button", { name: "Confirm permanent delete" });
    expect(confirmBtn).toBeDisabled();

    fireEvent.change(screen.getByLabelText(/Type.*Lifecycle Demo/), { target: { value: "Wrong Name" } });
    expect(confirmBtn).toBeDisabled();

    fireEvent.change(screen.getByLabelText(/Type.*Lifecycle Demo/), { target: { value: "Lifecycle Demo" } });
    expect(confirmBtn).toBeEnabled();

    fireEvent.click(confirmBtn);
    await waitFor(() => expect(api.deleteProject).toHaveBeenCalledWith("proj-1", "Lifecycle Demo"));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Archive the project instead/i);
    expect(screen.getByRole("heading", { level: 1, name: "Lifecycle Demo" })).toBeInTheDocument();
  });

  it("disables deletion for active scans and deletes eligible historical scans after confirmation", async () => {
    renderPage();
    const deleteButtons = await screen.findAllByRole("button", { name: "Delete scan" });
    expect(deleteButtons).toHaveLength(2);
    expect(deleteButtons[0]).toBeDisabled();
    expect(deleteButtons[1]).toBeEnabled();

    fireEvent.click(deleteButtons[1]!);
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
    await waitFor(() => expect(api.deleteScan).toHaveBeenCalledWith("proj-1", "scan-done"));
    expect(await screen.findByText(/Historical scan scan-done deleted/)).toBeInTheDocument();
  });

  it("blocks starting scans with clear guidance when a project has no configured observability requirements", async () => {
    api.getProject.mockResolvedValueOnce({ ...baseProject, expectedModel: null });
    renderPage();

    const startButton = await screen.findByRole("button", { name: "Start scan" });
    expect(startButton).toBeDisabled();
    expect(screen.getByText(/Observability setup required before scanning/i)).toBeInTheDocument();
    expect(api.startScan).not.toHaveBeenCalled();
  });

  it("blocks starting scans when expectedModel has an empty requirements array", async () => {
    api.getProject.mockResolvedValueOnce({
      ...baseProject,
      expectedModel: { schemaVersion: "cloudpilot.expected-observability.v1", serviceId: "demo-service", requirements: [] }
    });
    renderPage();

    const startButton = await screen.findByRole("button", { name: "Start scan" });
    expect(startButton).toBeDisabled();
    expect(screen.getByText(/Observability setup required before scanning/i)).toBeInTheDocument();
    expect(api.startScan).not.toHaveBeenCalled();
  });
});
