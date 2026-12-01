import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { GitHubInstallationCallbackPage } from "./GitHubInstallationCallbackPage";
import { ProjectsPage } from "./ProjectsPage";

const { api, authState } = vi.hoisted(() => ({
  api: {
    listOrganizations: vi.fn(),
    createOrganization: vi.fn(),
    listProjects: vi.fn(),
    createProject: vi.fn(),
    startGitHubInstallation: vi.fn(),
    completeGitHubInstallation: vi.fn(),
    listOrganizationInstallations: vi.fn(),
    listInstallationRepositories: vi.fn(),
    listInstallationRepositoryBranches: vi.fn(),
    importGitHubRepository: vi.fn()
  },
  authState: {
    account: { name: "Alice Dev", username: "alice" },
    roles: ["admin"] as string[],
    capabilities: ["project:create", "organization:integrations:manage"],
    loading: false
  }
}));

vi.mock("../api/ApiProvider", () => ({ useApi: () => api }));
vi.mock("../auth/AuthProvider", () => ({ useAuth: () => authState }));

describe("Phase D Self-Service GitHub Repository Onboarding Frontend Flows", () => {
  afterEach(() => {
    cleanup();
    window.sessionStorage.clear();
  });

  beforeEach(() => {
    api.listOrganizations.mockReset().mockResolvedValue({
      items: [{ id: "11111111-1111-4111-8111-111111111111", displayName: "Alice Workspace", role: "owner" }],
      hasMore: false
    });
    api.listProjects.mockReset().mockResolvedValue({ items: [], hasMore: false });
    api.createOrganization.mockReset();
    api.createProject.mockReset();
    api.startGitHubInstallation.mockReset().mockResolvedValue({
      intentId: "intent-1",
      state: "s".repeat(43),
      installationUrl: `https://github.com/apps/cloudpilot-secure-observability/installations/new?state=${"s".repeat(43)}`,
      expiresAt: "2030-01-01T00:00:00Z"
    });
    api.completeGitHubInstallation.mockReset();
    api.listOrganizationInstallations.mockReset().mockResolvedValue({
      installations: [{ id: "inst-1", accountLogin: "alice", accountType: "User", status: "active" }]
    });
    api.listInstallationRepositories.mockReset().mockResolvedValue({
      repositories: [
        { id: "101", owner: "alice", name: "payments-api", fullName: "alice/payments-api", private: true, defaultBranch: "main", archived: false, disabled: false },
        { id: "102", owner: "alice", name: "empty-repo", fullName: "alice/empty-repo", private: false, defaultBranch: "main", archived: false, disabled: false }
      ],
      page: 1,
      hasNextPage: false
    });
    api.listInstallationRepositoryBranches.mockReset().mockImplementation(async (_orgId, _instId, repoId) => {
      if (repoId === "102") {
        return { repositoryId: "102", fullName: "alice/empty-repo", defaultBranch: null, emptyRepository: true, branches: [], page: 1, hasNextPage: false };
      }
      return {
        repositoryId: "101",
        fullName: "alice/payments-api",
        defaultBranch: "main",
        emptyRepository: false,
        branches: [
          { name: "main", protected: true, isDefault: true, commitSha: "a".repeat(40) },
          { name: "feature/obs", protected: false, isDefault: false, commitSha: "b".repeat(40) }
        ],
        page: 1,
        hasNextPage: false
      };
    });
    api.importGitHubRepository.mockReset().mockResolvedValue({
      project: { id: "proj-imported-1", tenantId: "gh:t", organizationId: "11111111-1111-4111-8111-111111111111", name: "payments-api", repositoryUrl: "https://github.com/alice/payments-api", expectedModel: null, targetConfig: null, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" },
      binding: { id: "bind-1", installationRecordId: "inst-1", repositoryId: "101", owner: "alice", name: "payments-api", selectedBranch: "feature/obs", defaultBranch: "main", status: "active" }
    });
  });

  it("guides user through installation status states, repository search, branch selection, non-default remediation notice, and import navigation", async () => {
    render(
      <MemoryRouter initialEntries={["/projects"]}>
        <Routes>
          <Route path="/projects" element={<ProjectsPage />} />
          <Route path="/projects/:projectId" element={<div>Imported Project Destination</div>} />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => expect(api.listOrganizations).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Import GitHub repository" }));

    expect(await screen.findByText("alice/payments-api")).toBeInTheDocument();

    // Filter repositories via search input
    fireEvent.change(screen.getByLabelText("Search repositories"), { target: { value: "payments" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(api.listInstallationRepositories).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      "inst-1",
      1,
      { q: "payments" }
    ));

    // Selecting payments-api loads branches, defaults to main, auto-suggests project name
    fireEvent.click(screen.getByLabelText(/alice\/payments-api/));
    const branchSelect = await screen.findByLabelText("Branch");
    await waitFor(() => expect(branchSelect).toHaveValue("main"));
    expect(screen.getByLabelText("Project name")).toHaveValue("payments-api");

    // Switching to non-default branch displays remediation default-branch notice
    fireEvent.change(branchSelect, { target: { value: "feature/obs" } });
    expect(await screen.findByText(/Automated pull-request remediation currently supports default-branch/i)).toBeInTheDocument();

    // Submitting imports atomically and navigates to /projects/proj-imported-1
    fireEvent.click(screen.getByRole("button", { name: "Import project" }));
    await waitFor(() => expect(api.importGitHubRepository).toHaveBeenCalledWith({
      organizationId: "11111111-1111-4111-8111-111111111111",
      installationRecordId: "inst-1",
      repositoryId: "101",
      branch: "feature/obs",
      name: "payments-api"
    }));
    expect(await screen.findByText("Imported Project Destination")).toBeInTheDocument();
  });

  it("handles empty repository, suspended/revoked installations, pending org approval, and duplicate 409 conflicts", async () => {
    api.listOrganizationInstallations.mockResolvedValueOnce({
      installations: [{ id: "inst-susp", accountLogin: "acme-org", accountType: "Organization", status: "suspended" }],
      pendingApprovalRequests: [{ id: "pend-1", requestedAt: "2026-12-01T10:00:00Z", expiresAt: "2026-12-01T10:10:00Z" }]
    });

    render(<MemoryRouter initialEntries={["/projects?import=github"]}><ProjectsPage /></MemoryRouter>);
    expect(await screen.findByText(/Waiting for GitHub organization administrator approval/i)).toBeInTheDocument();
    expect(screen.getByText(/GitHub App installation suspended/i)).toBeInTheDocument();

    // Switch mock to active and test empty repo + duplicate 409 conflict linking
    api.listOrganizationInstallations.mockResolvedValue({
      installations: [{ id: "inst-1", accountLogin: "alice", accountType: "User", status: "active" }]
    });
    fireEvent.click(screen.getByRole("button", { name: "Refresh connections" }));
    expect(await screen.findByText("alice/empty-repo")).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText(/alice\/empty-repo/));
    expect(await screen.findByText(/has no commits or branches yet/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Import project" })).toBeDisabled();

    api.importGitHubRepository.mockRejectedValueOnce(new ApiError(
      "Repository 'alice/payments-api' is already imported into project 'Existing Store'.",
      409,
      { code: "repository_already_imported", existingProjectId: "proj-existing-9", existingProjectName: "Existing Store" }
    ));
    fireEvent.click(screen.getByLabelText(/alice\/payments-api/));
    await waitFor(() => expect(screen.getByLabelText("Branch")).toHaveValue("main"));
    fireEvent.click(screen.getByRole("button", { name: "Import project" }));
    expect(await screen.findByText(/already imported into project/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open Existing Store/i })).toHaveAttribute("href", "/projects/proj-existing-9");
  });

  it("GitHubInstallationCallbackPage handles setup_action=request without installation_id and optional OAuth code on install", async () => {
    const state = "a".repeat(43);
    window.history.replaceState({}, "", `/github/installations/callback?state=${state}&setup_action=request`);
    api.completeGitHubInstallation.mockResolvedValueOnce({
      organizationId: "11111111-1111-4111-8111-111111111111",
      status: "awaiting_github_approval",
      requestedAt: "2026-12-01T10:00:00Z"
    });

    render(<MemoryRouter><GitHubInstallationCallbackPage /></MemoryRouter>);
    await waitFor(() => expect(api.completeGitHubInstallation).toHaveBeenCalledWith({
      state,
      setupAction: "request"
    }));
    expect(await screen.findByText(/approval has been requested from your GitHub organization administrator/i)).toBeInTheDocument();
    cleanup();

    window.history.replaceState({}, "", `/github/installations/callback?installation_id=4242&state=${state}&setup_action=install&code=gh_app_code_1`);
    api.completeGitHubInstallation.mockResolvedValueOnce({
      installationRecordId: "inst-rec",
      organizationId: "11111111-1111-4111-8111-111111111111",
      githubInstallationId: "4242",
      accountLogin: "acme-org",
      accountType: "Organization",
      status: "connected",
      alreadyConnected: false
    });
    render(<MemoryRouter><GitHubInstallationCallbackPage /></MemoryRouter>);
    await waitFor(() => expect(api.completeGitHubInstallation).toHaveBeenLastCalledWith({
      installationId: "4242",
      state,
      setupAction: "install",
      code: "gh_app_code_1"
    }));
  });
});
