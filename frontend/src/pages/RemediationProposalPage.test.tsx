import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemediationProposalPage } from "./RemediationProposalPage";

const { api } = vi.hoisted(() => ({ api: {
  getRemediationProposal: vi.fn(), prepareRemediationArtifact: vi.fn(), decideRemediationProposal: vi.fn(),
  cancelRemediationProposal: vi.fn(), archiveRemediationProposal: vi.fn(), restoreRemediationProposal: vi.fn(),
  recoverExpiredExecution: vi.fn(), reconcileExecutionAsFailed: vi.fn(), createReplacementRemediation: vi.fn(),
  getWorkerStatus: vi.fn()
} }));
vi.mock("../api/ApiProvider", () => ({ useApi: () => api }));

const pending = (artifact: boolean) => ({
  id: "proposal-1", organizationId: "org-1", projectId: "project-1", findingId: "finding-1",
  repositoryBindingId: "binding-1", githubRepositoryId: "42", planHash: "a".repeat(64),
  plan: { patch: { filePath: "config/observability/metrics.yaml" } }, approvalState: "pending",
  status: "pending_approval", approvedByIdentityUserId: null, approvedAt: null, rejectedByIdentityUserId: null,
  rejectedAt: null, executionArtifact: artifact ? { artifactHash: "b".repeat(64), filePath: "config/observability/metrics.yaml",
    baseRef: "main", baseCommitSha: "c".repeat(40) } : null,
  approvedArtifactHash: null, invalidatedAt: null, createdAt: "2026-01-01T00:00:00Z",
  permissions: { prepareArtifact: true, approve: true }
});

describe("RemediationProposalPage", () => {
  afterEach(cleanup);
  beforeEach(() => {
    api.getWorkerStatus.mockResolvedValue({ enabled: false, state: "disabled", lastPollAt: null, observedAt: null });
    api.getRemediationProposal.mockReset().mockResolvedValue(pending(false));
    api.prepareRemediationArtifact.mockReset().mockResolvedValue({ artifactHash: "b".repeat(64), replayed: false });
    api.decideRemediationProposal.mockReset().mockResolvedValue({ remediationId: "proposal-1", approvalState: "approved", status: "pending_approval" });
  });

  it("requires a review acknowledgement before recording failure", async () => {
    api.reconcileExecutionAsFailed.mockReset().mockResolvedValue(undefined);
    api.getRemediationProposal.mockResolvedValue({ ...pending(true), approvalState: "approved", execution: {
      id: "execution-1", status: "manual_review_required", stage: "tree", attemptNumber: 1
    } });
    render(<MemoryRouter initialEntries={["/proposals/proposal-1"]}><Routes>
      <Route path="/proposals/:proposalId" element={<RemediationProposalPage />} />
    </Routes></MemoryRouter>);
    const button = await screen.findByRole("button", { name: "Record execution as failed" });
    expect(button).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(button);
    await waitFor(() => expect(api.reconcileExecutionAsFailed).toHaveBeenCalledWith("execution-1"));
  });

  it("opens the new proposal after repository verification and requires fresh artifact preparation", async () => {
    api.getRemediationProposal.mockResolvedValueOnce({ ...pending(true), approvalState: "approved", status: "failed", execution: {
      id: "execution-1", status: "reconciliation_resolved", reconciliationOutcome: "failed", stage: "tree", attemptNumber: 1
    } }).mockResolvedValue({ ...pending(false), id: "replacement-1" });
    api.createReplacementRemediation.mockResolvedValue({ proposal: { id: "replacement-1" }, replayed: false });
    render(<MemoryRouter initialEntries={["/proposals/proposal-1"]}><Routes>
      <Route path="/proposals/:proposalId" element={<RemediationProposalPage />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole("button", { name: "Create replacement remediation" }));
    expect(await screen.findByRole("button", { name: "Prepare verified artifact" })).toBeEnabled();
    expect(api.createReplacementRemediation).toHaveBeenCalledWith("proposal-1");
    expect(api.getRemediationProposal).toHaveBeenCalledWith("replacement-1", expect.anything());
    expect(screen.queryByRole("button", { name: "Approve proposal" })).not.toBeInTheDocument();
  });

  it("displays invalidated status and reason and omits approval buttons for stale proposals", async () => {
    api.getRemediationProposal.mockResolvedValue({
      ...pending(false),
      approvalState: "invalidated",
      invalidatedAt: "2026-01-02T00:00:00Z",
      invalidationReason: "The original finding was resolved in a newer completed scan."
    });
    render(<MemoryRouter initialEntries={["/proposals/proposal-1"]}><Routes>
      <Route path="/proposals/:proposalId" element={<RemediationProposalPage />} />
    </Routes></MemoryRouter>);

    expect(await screen.findByText(/Proposal invalidated\./)).toBeInTheDocument();
    expect(screen.getByText(/The original finding was resolved in a newer completed scan\./)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve proposal" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reject proposal" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Prepare verified artifact" })).not.toBeInTheDocument();
  });

  it("renders verified artifact diff preview before approval", async () => {
    api.getRemediationProposal.mockResolvedValue({
      ...pending(true),
      executionArtifact: {
        artifactHash: "b".repeat(64),
        filePath: "config/observability/metrics.yaml",
        baseRef: "main",
        baseCommitSha: "c".repeat(40),
        operation: "update",
        diffPreview: {
          format: "unified",
          filePath: "config/observability/metrics.yaml",
          operation: "update",
          addedLines: 2,
          removedLines: 1,
          unifiedDiff: "--- a/config/observability/metrics.yaml\n+++ b/config/observability/metrics.yaml\n@@ -1,2 +1,3 @@\n metrics:\n-  old: false\n+  old: true\n+  new: true",
          truncated: false
        }
      }
    });
    render(<MemoryRouter initialEntries={["/proposals/proposal-1"]}><Routes>
      <Route path="/proposals/:proposalId" element={<RemediationProposalPage />} />
    </Routes></MemoryRouter>);

    expect(await screen.findByLabelText("Verified artifact diff")).toBeInTheDocument();
    expect(screen.getByText(/\+2 \/ -1 lines/)).toBeInTheDocument();
    expect(screen.getByText(/\+\s+new: true/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve proposal" })).toBeEnabled();
  });

  it("prepares and displays the persisted artifact before explicit approval", async () => {
    api.getRemediationProposal.mockResolvedValueOnce(pending(false)).mockResolvedValueOnce(pending(true)).mockResolvedValueOnce({
      ...pending(true), approvalState: "approved", approvedArtifactHash: "b".repeat(64)
    });
    render(<MemoryRouter initialEntries={["/proposals/proposal-1"]}><Routes>
      <Route path="/proposals/:proposalId" element={<RemediationProposalPage />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole("button", { name: "Prepare verified artifact" }));
    expect(api.prepareRemediationArtifact).toHaveBeenCalledWith("proposal-1", "regular");
    await screen.findByText(/Artifact prepared:/);
    expect(await screen.findByText(/baseRef|Approved base/)).toBeInTheDocument();
    expect(screen.getByText("Regular pull request (ready for review)")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Approve proposal" }));
    await waitFor(() => expect(api.decideRemediationProposal).toHaveBeenCalledWith("proposal-1", "approve"));
    expect((await screen.findAllByText(/enabled remediation worker may create a pull request automatically/)).length).toBeGreaterThan(0);
  });

  it("allows opting into draft PR delivery mode during artifact preparation", async () => {
    api.getRemediationProposal.mockResolvedValueOnce(pending(false)).mockResolvedValueOnce({
      ...pending(true),
      executionArtifact: { artifactHash: "b".repeat(64), filePath: "config/observability/metrics.yaml", baseRef: "main", baseCommitSha: "c".repeat(40), pullRequestMode: "draft" }
    });
    render(<MemoryRouter initialEntries={["/proposals/proposal-1"]}><Routes>
      <Route path="/proposals/:proposalId" element={<RemediationProposalPage />} />
    </Routes></MemoryRouter>);
    fireEvent.change(await screen.findByLabelText("PR delivery mode"), { target: { value: "draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Prepare verified artifact" }));
    await waitFor(() => expect(api.prepareRemediationArtifact).toHaveBeenCalledWith("proposal-1", "draft"));
    expect(await screen.findByText("Draft pull request")).toBeInTheDocument();
  });

  it("cancels an eligible unclaimed proposal after confirmation and archives/restores terminal remediations", async () => {
    api.cancelRemediationProposal.mockReset().mockResolvedValue({ remediationId: "proposal-1", approvalState: "invalidated", status: "cancelled" });
    api.archiveRemediationProposal.mockReset().mockResolvedValue({ remediationId: "proposal-1", archivedAt: "2026-11-28T12:00:00Z", replayed: false });
    api.restoreRemediationProposal.mockReset().mockResolvedValue({ remediationId: "proposal-1", archivedAt: null, replayed: false });

    api.getRemediationProposal
      .mockResolvedValueOnce({ ...pending(true), approvalState: "approved", status: "pending", approvedArtifactHash: "b".repeat(64), permissions: { prepareArtifact: true, approve: true, cancel: true, archive: false } })
      .mockResolvedValueOnce({ ...pending(true), approvalState: "invalidated", status: "cancelled", invalidationReason: "This proposal was cancelled before execution.", permissions: { prepareArtifact: true, approve: true, cancel: false, archive: true } })
      .mockResolvedValueOnce({ ...pending(true), approvalState: "invalidated", status: "cancelled", archivedAt: "2026-11-28T12:00:00Z", invalidationReason: "This proposal was cancelled before execution.", permissions: { prepareArtifact: true, approve: true, cancel: false, archive: true } })
      .mockResolvedValueOnce({ ...pending(true), approvalState: "invalidated", status: "cancelled", archivedAt: null, invalidationReason: "This proposal was cancelled before execution.", permissions: { prepareArtifact: true, approve: true, cancel: false, archive: true } });

    render(<MemoryRouter initialEntries={["/proposals/proposal-1"]}><Routes>
      <Route path="/proposals/:proposalId" element={<RemediationProposalPage />} />
    </Routes></MemoryRouter>);

    fireEvent.click(await screen.findByRole("button", { name: "Cancel proposal" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm cancel proposal" }));
    await waitFor(() => expect(api.cancelRemediationProposal).toHaveBeenCalledWith("proposal-1"));
    expect(await screen.findByText("Proposal cancelled before execution.")).toBeInTheDocument();

    fireEvent.click(await screen.findByRole("button", { name: "Archive remediation" }));
    await waitFor(() => expect(api.archiveRemediationProposal).toHaveBeenCalledWith("proposal-1"));

    fireEvent.click(await screen.findByRole("button", { name: "Restore remediation" }));
    await waitFor(() => expect(api.restoreRemediationProposal).toHaveBeenCalledWith("proposal-1"));
  });

  it("guides customer through PR-resume recovery from failed pull_request execution to recovery artifact preparation", async () => {
    api.createReplacementRemediation.mockResolvedValue({ proposal: { id: "recovery-1" }, replayed: false });
    api.getRemediationProposal
      .mockResolvedValueOnce({
        ...pending(true),
        approvalState: "approved",
        status: "failed",
        execution: {
          id: "exec-1",
          status: "reconciliation_resolved",
          reconciliationOutcome: "failed",
          stage: "pull_request",
          attemptNumber: 1,
          commitSha: "81cc55b66ea4ed56275d4a9c9b4ee11318dbf1d7",
          branchName: "cloudpilot/remediation/f6f26697f0d73b7b7c9659a3d4419eeca6fff807",
          pullRequestNumber: null,
          pullRequestUrl: null,
          failureCode: "ambiguous_remote_operation",
          updatedAt: "2026-12-07T00:00:00Z"
        }
      })
      .mockResolvedValueOnce({
        ...pending(false),
        id: "recovery-1",
        plan: { replacement: { proposalId: "proposal-1", resumePullRequest: { branchName: "cloudpilot/remediation/f6f26697f0d73b7b7c9659a3d4419eeca6fff807", commitSha: "81cc55b66ea4ed56275d4a9c9b4ee11318dbf1d7" } } }
      });

    render(<MemoryRouter initialEntries={["/proposals/proposal-1"]}><Routes>
      <Route path="/proposals/:proposalId" element={<RemediationProposalPage />} />
      <Route path="/proposals/recovery-1" element={<RemediationProposalPage />} />
    </Routes></MemoryRouter>);

    fireEvent.click(await screen.findByRole("button", { name: "Resume pull request delivery" }));
    await waitFor(() => expect(api.createReplacementRemediation).toHaveBeenCalledWith("proposal-1"));
    expect(await screen.findByText(/Pull request recovery:/)).toBeInTheDocument();
    expect(screen.getByText(/reuses the existing verified correction without creating a new commit/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Prepare verified recovery artifact" })).toBeInTheDocument();
    expect(screen.getByLabelText("PR delivery mode")).toHaveValue("regular");
  });
});
