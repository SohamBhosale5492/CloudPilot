import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectsPage } from "./ProjectsPage";

const { api } = vi.hoisted(() => ({
  api: {
    listOrganizations: vi.fn(),
    createOrganization: vi.fn(),
    listProjects: vi.fn(),
    createProject: vi.fn()
  }
}));

vi.mock("../api/ApiProvider", () => ({ useApi: () => api }));
vi.mock("../auth/AuthProvider", () => ({ useAuth: () => ({ roles: ["admin"] }) }));

describe("ProjectsPage scan configuration workflow", () => {
  afterEach(() => cleanup());

  beforeEach(() => {
    api.listOrganizations.mockReset().mockResolvedValue({
      items: [
        { id: "org-1", displayName: "Primary Engineering", role: "owner" },
        { id: "org-2", displayName: "Secondary Team", role: "admin" }
      ],
      hasMore: false
    });
    api.createOrganization.mockReset().mockResolvedValue({
      organization: { id: "org-new", displayName: "Fresh Org", status: "active", createdAt: "2026-11-29T00:00:00Z" },
      membership: { role: "owner", status: "active" }
    });
    api.listProjects.mockReset().mockResolvedValue({ items: [], hasMore: false });
    api.createProject.mockReset().mockResolvedValue({ id: "project-1" });
  });

  it("defaults to empty configuration and creates an unconfigured organization-scoped project without demo defaults", async () => {
    render(<MemoryRouter><ProjectsPage /></MemoryRouter>);
    await waitFor(() => expect(api.listOrganizations).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "New project" }));
    expect(screen.getByLabelText(/Expected observability model/i)).toHaveValue("");
    expect(screen.getByLabelText(/Telemetry target configuration/i)).toHaveValue("");

    fireEvent.change(screen.getByLabelText("Organization"), { target: { value: "org-2" } });
    fireEvent.change(screen.getByLabelText("Project name"), { target: { value: "Alumni Backend" } });
    fireEvent.change(screen.getByLabelText(/Repository URL/), { target: { value: "https://github.com/example/alumni-backend" } });
    fireEvent.click(screen.getByRole("button", { name: "Create project" }));

    await waitFor(() => expect(api.createProject).toHaveBeenCalledTimes(1));
    expect(api.createProject).toHaveBeenCalledWith({
      organizationId: "org-2",
      name: "Alumni Backend",
      repositoryUrl: "https://github.com/example/alumni-backend"
    });
  });

  it("loads the Phase 01 demo template only when explicitly requested by the user", async () => {
    render(<MemoryRouter><ProjectsPage /></MemoryRouter>);
    await waitFor(() => expect(api.listOrganizations).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "New project" }));
    fireEvent.click(screen.getByRole("button", { name: "Load Phase 01 demo template" }));

    fireEvent.change(screen.getByLabelText("Project name"), { target: { value: "College demo" } });
    fireEvent.change(screen.getByLabelText(/Repository URL/), { target: { value: "https://github.com/example/observability-demo" } });
    fireEvent.click(screen.getByRole("button", { name: "Create project" }));

    await waitFor(() => expect(api.createProject).toHaveBeenCalledTimes(1));
    expect(api.createProject).toHaveBeenCalledWith({
      organizationId: "org-1",
      name: "College demo",
      repositoryUrl: "https://github.com/example/observability-demo",
      expectedModel: {
        schemaVersion: "cloudpilot.expected-observability.v1",
        serviceId: "demo-service",
        requirements: [{
          id: "demo-request-metric", signal: "metric", metricName: "demo_http_server_requests_total",
          dimensions: ["method", "route", "status_code"]
        }]
      },
      targetConfig: {
        prometheusBaseUrl: "http://127.0.0.1:9090",
        metricConfigs: {
          "demo-request-metric": {
            serviceName: "demo-service", route: "/api/demo", method: "GET", minimumCount: 1, maxEvidenceAgeMs: 60000
          }
        }
      }
    });

    await waitFor(() => expect(screen.queryByText("Register a project")).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "New project" }));
    expect(screen.getByLabelText("Project name")).toHaveValue("");
    expect(screen.getByLabelText(/Expected observability model/i)).toHaveValue("");
    expect(screen.getByLabelText(/Telemetry target configuration/i)).toHaveValue("");
  });

  it("guides a new user with no organizations to create an organization inline before creating a project", async () => {
    api.listOrganizations.mockResolvedValueOnce({ items: [], hasMore: false });
    render(<MemoryRouter><ProjectsPage /></MemoryRouter>);
    await waitFor(() => expect(api.listOrganizations).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "New project" }));
    expect(screen.getByText(/do not belong to any workspace organization yet/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create project" })).toBeDisabled();

    fireEvent.change(screen.getByLabelText("New organization name"), { target: { value: "Fresh Org" } });
    fireEvent.click(screen.getByRole("button", { name: "Create organization" }));

    await waitFor(() => expect(api.createOrganization).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('Organization "Fresh Org" created.')).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create project" })).toBeEnabled();
  });

  it("preserves entered project fields and configuration when creation fails", async () => {
    api.createProject.mockRejectedValueOnce(new Error("Project API unavailable"));
    render(<MemoryRouter><ProjectsPage /></MemoryRouter>);
    await waitFor(() => expect(api.listOrganizations).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "New project" }));
    fireEvent.change(screen.getByLabelText("Project name"), { target: { value: "Keep this project" } });
    fireEvent.change(screen.getByLabelText(/Repository URL/), { target: { value: "https://github.com/example/keep-this" } });
    const expectedModel = '{"schemaVersion":"cloudpilot.expected-observability.v1","serviceId":"custom-service","requirements":[{"id":"request-count","signal":"metric","metricName":"requests_total","dimensions":["route"]}]}';
    const targetConfig = '{"prometheusBaseUrl":"http://127.0.0.1:9091","metricConfigs":{}}';
    fireEvent.change(screen.getByLabelText(/Expected observability model/i), { target: { value: expectedModel } });
    fireEvent.change(screen.getByLabelText(/Telemetry target configuration/i), { target: { value: targetConfig } });
    fireEvent.click(screen.getByRole("button", { name: "Create project" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Project API unavailable");
    expect(screen.getByLabelText("Project name")).toHaveValue("Keep this project");
    expect(screen.getByLabelText(/Repository URL/)).toHaveValue("https://github.com/example/keep-this");
    expect(screen.getByLabelText(/Expected observability model/i)).toHaveValue(expectedModel);
    expect(screen.getByLabelText(/Telemetry target configuration/i)).toHaveValue(targetConfig);
  });

  it("blocks malformed optional JSON configuration instead of creating an invalid project", async () => {
    render(<MemoryRouter><ProjectsPage /></MemoryRouter>);
    await waitFor(() => expect(api.listOrganizations).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "New project" }));
    fireEvent.change(screen.getByLabelText("Project name"), { target: { value: "Invalid config" } });
    fireEvent.change(screen.getByLabelText(/Expected observability model/i), { target: { value: "{" } });
    fireEvent.click(screen.getByRole("button", { name: "Create project" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Expected observability model must be valid JSON.");
    expect(api.createProject).not.toHaveBeenCalled();
  });
});
