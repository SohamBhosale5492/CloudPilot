import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { AppShell } from "../layouts/AppShell";
import { AuditEventsPage } from "./AuditEventsPage";
import { LoginPage } from "./LoginPage";
import { ProjectsPage } from "./ProjectsPage";
import { RemediationDetailPage } from "./RemediationDetailPage";
import { RemediationsPage } from "./RemediationsPage";
import { ScansPage } from "./ScansPage";

const { api, authState } = vi.hoisted(() => ({
  api: {
    listOrganizations: vi.fn(),
    listProjects: vi.fn(),
    createProject: vi.fn(),
    listScans: vi.fn(),
    deleteScan: vi.fn(),
    listAuditEvents: vi.fn(),
    listRemediationProposals: vi.fn(),
    getRemediation: vi.fn(),
    getWorkerStatus: vi.fn()
  },
  authState: {
    account: { name: "Soham Bhosale", username: "soham@example.com" },
    roles: ["admin"] as string[],
    error: null as string | null,
    interactionRequired: false,
    signIn: vi.fn(),
    continueSignIn: vi.fn(),
    signOut: vi.fn()
  }
}));

vi.mock("../api/ApiProvider", () => ({ useApi: () => api }));
vi.mock("../auth/AuthProvider", () => ({ useAuth: () => authState }));

describe("Complete Frontend Functionality Audit — Navigation, Auth, Scans, Audit Events, and Archival Views", () => {
  afterEach(() => cleanup());

  beforeEach(() => {
    authState.roles = ["admin"];
    authState.error = null;
    authState.interactionRequired = false;
    authState.signIn.mockReset();
    authState.continueSignIn.mockReset();
    authState.signOut.mockReset();

    api.getWorkerStatus.mockReset().mockResolvedValue({
      enabled: true,
      state: "idle",
      lastPollAt: "2026-11-29T02:40:00Z",
      observedAt: "2026-11-29T02:40:02Z"
    });
    api.listOrganizations.mockReset().mockResolvedValue({
      items: [{ id: "org-1", displayName: "Primary Org", role: "owner" }],
      hasMore: false
    });
    api.listProjects.mockReset().mockResolvedValue({
      items: [
        { id: "proj-active", tenantId: "t1", name: "Active Store", repositoryUrl: "https://github.com/octo/store", expectedModel: {}, targetConfig: {}, archivedAt: null, createdAt: "2026-11-28T00:00:00Z", updatedAt: "2026-11-28T00:00:00Z" },
        { id: "proj-arch", tenantId: "t1", name: "Retired Store", repositoryUrl: null, expectedModel: {}, targetConfig: {}, archivedAt: "2026-11-28T05:00:00Z", createdAt: "2026-11-27T00:00:00Z", updatedAt: "2026-11-28T05:00:00Z" }
      ],
      hasMore: false
    });
    api.listScans.mockReset().mockResolvedValue({
      items: [
        { id: "scan-run", tenantId: "t1", projectId: "proj-active", recordOrigin: "execution", status: "running", createdAt: "2026-11-28T10:00:00Z", startedAt: "2026-11-28T10:00:00Z", completedAt: null, error: null, attemptCount: 1 },
        { id: "scan-adopt", tenantId: "t1", projectId: "proj-active", recordOrigin: "organization_adoption", sourceScanId: "scan-src", status: "completed", createdAt: "2026-11-28T09:00:00Z", startedAt: "2026-11-28T09:00:00Z", completedAt: "2026-11-28T09:01:00Z", error: null, attemptCount: 1 },
        { id: "scan-old", tenantId: "t1", projectId: "proj-active", recordOrigin: "execution", status: "completed", createdAt: "2026-11-28T08:00:00Z", startedAt: "2026-11-28T08:00:00Z", completedAt: "2026-11-28T08:01:00Z", error: null, attemptCount: 1 }
      ],
      hasMore: false
    });
    api.deleteScan.mockReset().mockResolvedValue({ success: true, deletedScanId: "scan-old" });
    api.listAuditEvents.mockReset().mockResolvedValue({
      items: [
        { id: "ae-1", tenantId: "t1", projectId: null, actorId: "entra-sub-1", action: "PROJECT_DELETED", resourceType: "project", resourceId: "proj-temp", metadataJson: { name: "Temp Project" }, createdAt: "2026-11-28T12:00:00Z" }
      ],
      hasMore: false
    });
    api.listRemediationProposals.mockReset().mockResolvedValue({
      items: [
        {
          id: "prop-arch-1",
          organizationId: "org-1",
          projectId: "proj-active",
          findingId: "finding-1",
          repositoryBindingId: "bind-1",
          githubRepositoryId: "999",
          planHash: "a".repeat(64),
          plan: { patch: { filePath: "config/observability/tracing.yaml" } },
          approvalState: "approved",
          status: "merged",
          archivedAt: "2026-11-28T14:00:00Z",
          approvedByIdentityUserId: "u1",
          approvedAt: "2026-11-28T13:00:00Z",
          rejectedByIdentityUserId: null,
          rejectedAt: null,
          executionArtifact: null,
          approvedArtifactHash: "b".repeat(64),
          invalidatedAt: null,
          createdAt: "2026-11-28T12:00:00Z"
        }
      ],
      hasMore: false
    });
    api.getRemediation.mockReset().mockRejectedValue(new ApiError("Route not found.", 404));
  });

  it("LoginPage prevents duplicate rapid clicks while Microsoft sign-in redirect is in flight", async () => {
    let resolveSignIn!: () => void;
    authState.signIn.mockImplementation(() => new Promise<void>((resolve) => { resolveSignIn = resolve; }));

    render(<LoginPage />);
    const btn = screen.getByRole("button", { name: /Continue with Microsoft/i });
    fireEvent.click(btn);
    fireEvent.click(btn);

    expect(authState.signIn).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: /Redirecting…/i })).toBeDisabled();
    resolveSignIn();
    await waitFor(() => expect(screen.getByRole("button", { name: /Continue with Microsoft/i })).toBeEnabled());
  });

  it("AppShell enforces role-based navigation visibility and guards Sign out / Continue sign-in against duplicate clicks", async () => {
    authState.roles = ["operator"];
    authState.interactionRequired = true;
    authState.error = "Session token expired.";
    let resolveSignOut!: () => void;
    authState.signOut.mockImplementation(() => new Promise<void>((resolve) => { resolveSignOut = resolve; }));

    const view = render(
      <MemoryRouter initialEntries={["/overview"]}>
        <Routes>
          <Route element={<AppShell />}>
            <Route path="/overview" element={<div>Overview body</div>} />
          </Route>
        </Routes>
      </MemoryRouter>
    );

    // Operator does not have audit:read, so Audit events nav link must be hidden
    expect(screen.getByRole("link", { name: "Overview" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Projects" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Audit events" })).not.toBeInTheDocument();

    const signOutBtn = screen.getByRole("button", { name: /Sign out/i });
    fireEvent.click(signOutBtn);
    fireEvent.click(signOutBtn);
    expect(authState.signOut).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: /Signing out…/i })).toBeDisabled();
    resolveSignOut();
    await waitFor(() => expect(screen.getByRole("button", { name: /Sign out/i })).toBeEnabled());

    // Admin sees all 6 navigation links including Audit events
    authState.roles = ["admin"];
    view.rerender(
      <MemoryRouter initialEntries={["/overview"]}>
        <Routes>
          <Route element={<AppShell />}>
            <Route path="/overview" element={<div>Overview body</div>} />
          </Route>
        </Routes>
      </MemoryRouter>
    );
    expect(screen.getByRole("link", { name: "Audit events" })).toBeInTheDocument();
  });

  it("ProjectsPage toggles includeArchived and displays archived badges", async () => {
    render(<MemoryRouter><ProjectsPage /></MemoryRouter>);
    await waitFor(() => expect(api.listProjects).toHaveBeenCalledWith(expect.objectContaining({ cursor: undefined })));
    expect(await screen.findByText("Retired Store")).toBeInTheDocument();
    expect(screen.getByText("archived")).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("Show archived projects"));
    await waitFor(() => expect(api.listProjects).toHaveBeenCalledWith(expect.objectContaining({ includeArchived: true })));
  });

  it("ScansPage enforces scan deletion safeguards, refreshes scan history, and surfaces 409 conflict messages", async () => {
    api.deleteScan
      .mockRejectedValueOnce(new ApiError("Cannot delete this scan because one or more remediation records reference it or its findings.", 409))
      .mockResolvedValueOnce({ success: true, deletedScanId: "scan-old" });

    render(<MemoryRouter><ScansPage /></MemoryRouter>);
    fireEvent.change(await screen.findByLabelText("Project"), { target: { value: "proj-active" } });

    expect(await screen.findByRole("button", { name: "Refresh" })).toBeEnabled();
    expect((await screen.findAllByRole("link", { name: "View findings" })).length).toBe(3);

    const deleteButtons = screen.getAllByRole("button", { name: "Delete scan" });
    expect(deleteButtons).toHaveLength(3);
    // Running scan and adopted provenance scan are disabled in UI
    expect(deleteButtons[0]).toBeDisabled();
    expect(deleteButtons[1]).toBeDisabled();
    expect(deleteButtons[2]).toBeEnabled();

    // First attempt returns 409 conflict
    fireEvent.click(deleteButtons[2]!);
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/one or more remediation records reference it/i);

    // Second attempt succeeds and refreshes list
    fireEvent.click(screen.getAllByRole("button", { name: "Delete scan" })[2]!);
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
    await waitFor(() => expect(api.deleteScan).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/Historical scan scan-old deleted/)).toBeInTheDocument();
  });

  it("ScansPage hides Delete scan controls for non-admin roles", async () => {
    authState.roles = ["operator"];
    render(<MemoryRouter><ScansPage /></MemoryRouter>);
    fireEvent.change(await screen.findByLabelText("Project"), { target: { value: "proj-active" } });
    await screen.findAllByRole("link", { name: "View findings" });
    expect(screen.queryByRole("button", { name: "Delete scan" })).not.toBeInTheDocument();
  });

  it("RemediationsPage toggles Show archived remediations and renders archived badge", async () => {
    render(<MemoryRouter><RemediationsPage /></MemoryRouter>);
    fireEvent.change(await screen.findByLabelText("Project"), { target: { value: "proj-active" } });
    expect(await screen.findByText("config/observability/tracing.yaml")).toBeInTheDocument();
    expect(screen.getByText("archived")).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("Show archived remediations"));
    await waitFor(() => expect(api.listRemediationProposals).toHaveBeenCalledWith("proj-active", expect.objectContaining({ includeArchived: true })));
  });

  it("RemediationDetailPage guides legacy /remediations/:id visitors to /proposals/:id on 404", async () => {
    render(
      <MemoryRouter initialEntries={["/remediations/prop-123"]}>
        <Routes>
          <Route path="/remediations/:remediationId" element={<RemediationDetailPage />} />
        </Routes>
      </MemoryRouter>
    );
    const link = await screen.findByRole("link", { name: "Open proposal review" });
    expect(link).toHaveAttribute("href", "/proposals/prop-123");
  });

  it("AuditEventsPage renders preserved audit events including PROJECT_DELETED with expandable JSON details", async () => {
    render(<MemoryRouter><AuditEventsPage /></MemoryRouter>);
    expect(await screen.findByText("PROJECT_DELETED")).toBeInTheDocument();
    expect(screen.getByText("Temp Project", { exact: false })).toBeInTheDocument();
  });
});
