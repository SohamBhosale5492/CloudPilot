import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useApi } from "../api/ApiProvider";
import { getErrorMessage } from "../api/client";
import { ErrorState, Loading } from "../components/Feedback";
import { PageHeading } from "../layouts/AppShell";
import { WorkerStatusBanner } from "../components/WorkerStatusBanner";
import type { RemediationProposal } from "../types/api";
import { formatDate, formatJson } from "../utils/format";

const TERMINAL_PROPOSAL_STATUSES = new Set(["open", "merged", "closed", "failed", "cancelled"]);
const TERMINAL_EXECUTION_STATUSES = new Set([
  "completed",
  "failed",
  "manual_review_required",
  "reconciliation_in_progress",
  "reconciliation_resolved"
]);
const ACTIVE_PROPOSAL_STATUSES = new Set(["pending", "queued", "running", "executing"]);
const ACTIVE_EXECUTION_STATUSES = new Set(["queued", "execution_started", "commit_verified", "branch_verified"]);
const PROPOSAL_POLL_INTERVAL_MS = 3000;

export function shouldPollProposal(proposal: RemediationProposal | undefined): boolean {
  if (!proposal || proposal.approvalState !== "approved") return false;
  if (TERMINAL_PROPOSAL_STATUSES.has(proposal.status)) return false;
  if (proposal.execution?.pullRequestUrl) return false;
  if (proposal.execution?.status && TERMINAL_EXECUTION_STATUSES.has(proposal.execution.status)) return false;
  return (
    ACTIVE_PROPOSAL_STATUSES.has(proposal.status) ||
    Boolean(proposal.execution?.status && ACTIVE_EXECUTION_STATUSES.has(proposal.execution.status))
  );
}

export function RemediationProposalPage() {
  const { proposalId = "" } = useParams();
  const api = useApi();
  const navigate = useNavigate();
  const [state, setState] = useState<{ id: string; proposal?: RemediationProposal; error?: unknown } | null>(null);
  type ProposalAction = "prepare" | "approve" | "reject" | "recover" | "reconcile" | "replace" | "cancel" | "archive" | "restore";
  const [action, setAction] = useState<ProposalAction | null>(null);
  const actionInFlightRef = useRef(false);
  const pollInFlightRef = useRef(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [pullRequestMode, setPullRequestMode] = useState<"regular" | "draft">("regular");
  const [reviewed, setReviewed] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const current = state?.id === proposalId ? state : null;

  const reload = useCallback(async () => {
    try { setState({ id: proposalId, proposal: await api.getRemediationProposal(proposalId) }); }
    catch (error) { setState({ id: proposalId, error }); }
  }, [api, proposalId]);
  useEffect(() => {
    const controller = new AbortController();
    void api.getRemediationProposal(proposalId, { signal: controller.signal })
      .then((proposal) => { if (!controller.signal.aborted) setState({ id: proposalId, proposal }); })
      .catch((error: unknown) => { if (!controller.signal.aborted) setState({ id: proposalId, error }); });
    return () => controller.abort();
  }, [api, proposalId]);

  async function runAction(next: ProposalAction) {
    if (actionInFlightRef.current) return;
    actionInFlightRef.current = true;
    setAction(next); setMessage(null);
    try {
      if (next === "replace") {
        const result = await api.createReplacementRemediation(proposalId);
        navigate(`/proposals/${encodeURIComponent(result.proposal.id)}`);
        return;
      }
      if (next === "recover" || next === "reconcile") {
        if (!proposal?.execution?.id) throw new Error("Execution identifier unavailable.");
        if (next === "recover") await api.recoverExpiredExecution(proposal.execution.id);
        else await api.reconcileExecutionAsFailed(proposal.execution.id);
        setReviewed(false);
        setMessage(next === "recover" ? "Execution moved to manual review." : "Execution recorded as failed after review.");
      } else if (next === "prepare") {
        const result = await api.prepareRemediationArtifact(proposalId, pullRequestMode);
        setMessage(`Artifact ${result.replayed ? "already prepared" : "prepared"}: ${result.artifactHash}`);
      } else if (next === "cancel") {
        await api.cancelRemediationProposal(proposalId);
        setConfirmCancel(false);
        setMessage("Proposal cancelled before execution.");
      } else if (next === "archive") {
        await api.archiveRemediationProposal(proposalId);
        setMessage("Remediation record archived. Immutable artifact, approval, and audit history remain preserved.");
      } else if (next === "restore") {
        await api.restoreRemediationProposal(proposalId);
        setMessage("Remediation record restored to active list.");
      } else {
        const result = await api.decideRemediationProposal(proposalId, next);
        setMessage(`Proposal ${result.approvalState}. An enabled remediation worker may create a pull request automatically. Human review and manual merge remain required.`);
      }
      await reload();
    } catch (error) { setMessage(getErrorMessage(error)); }
    finally {
      actionInFlightRef.current = false;
      setAction(null);
    }
  }

  const proposal = current?.proposal;
  const isPolling = shouldPollProposal(proposal);

  useEffect(() => {
    if (!isPolling) return;
    let cancelled = false;
    let timerId: ReturnType<typeof setTimeout> | undefined;
    let activeController: AbortController | null = null;

    const scheduleNext = () => {
      if (cancelled) return;
      timerId = setTimeout(() => { void pollOnce(); }, PROPOSAL_POLL_INTERVAL_MS);
    };

    const pollOnce = async () => {
      if (cancelled) return;
      if (pollInFlightRef.current || actionInFlightRef.current) {
        scheduleNext();
        return;
      }
      pollInFlightRef.current = true;
      const controller = new AbortController();
      activeController = controller;
      try {
        const nextProposal = await api.getRemediationProposal(proposalId, { signal: controller.signal });
        if (!cancelled && !controller.signal.aborted) {
          setState({ id: proposalId, proposal: nextProposal });
        }
      } catch (error: unknown) {
        if (!cancelled && !controller.signal.aborted) {
          setMessage(getErrorMessage(error));
        }
      } finally {
        pollInFlightRef.current = false;
        if (activeController === controller) activeController = null;
        if (!cancelled) scheduleNext();
      }
    };

    scheduleNext();
    return () => {
      cancelled = true;
      if (timerId !== undefined) clearTimeout(timerId);
      activeController?.abort();
    };
  }, [api, proposalId, isPolling]);

  const plan = proposal?.plan && typeof proposal.plan === "object" ? proposal.plan as Record<string, unknown> : null;
  const replacementPlan = plan?.replacement && typeof plan.replacement === "object"
    ? plan.replacement as Record<string, unknown>
    : null;
  const isPrResumeRecovery = Boolean(replacementPlan?.resumePullRequest || proposal?.executionArtifact?.resumePullRequest);
  const canResumePrDelivery = Boolean(
    proposal?.execution?.status === "reconciliation_resolved" &&
    proposal.execution.reconciliationOutcome === "failed" &&
    proposal.execution.stage === "pull_request" &&
    proposal.execution.commitSha &&
    proposal.execution.branchName &&
    !proposal.execution.pullRequestNumber
  );
  return <>
    <PageHeading title="Remediation proposal" description="Review the persisted plan and exact artifact metadata. When execution is available, approval makes the artifact eligible for automatic pull request delivery (manual review and merge always required)." />
    <WorkerStatusBanner />
    {!current && <Loading label="Loading proposal" />}
    {current?.error && <ErrorState error={current.error} onRetry={() => void reload()} />}
    {proposal && <section className="card-surface detail-card" aria-label="Proposal details">
      <p><strong>Approval:</strong> {proposal.approvalState} · <strong>Lifecycle:</strong> {proposal.status} · <strong>PR delivery:</strong> {proposal.prDeliveryStatus ?? (proposal.status === "merged" ? "pr_merged" : proposal.status === "open" ? "pr_created" : proposal.status === "closed" ? "pr_closed" : "not_started")} · <strong>Finding resolution:</strong> {proposal.findingResolution?.status ?? "unverified"}{proposal.findingResolution?.latestOutcome ? ` (latest scan outcome: ${proposal.findingResolution.latestOutcome})` : " (awaiting subsequent scan)"}</p>
      <dl className="detail-grid">
        <dt>Proposal</dt><dd>{proposal.id}</dd><dt>Project</dt><dd><Link to={`/projects/${encodeURIComponent(proposal.projectId)}`}>{proposal.projectId}</Link></dd>
        <dt>Finding</dt><dd>{proposal.findingId}</dd><dt>Repository ID</dt><dd>{proposal.githubRepositoryId}</dd>
        <dt>Plan hash</dt><dd><code>{proposal.planHash}</code></dd><dt>Created</dt><dd>{formatDate(proposal.createdAt)}</dd>
        {proposal.approvedAt && <><dt>Approved</dt><dd>{formatDate(proposal.approvedAt)}</dd></>}
        {proposal.invalidatedAt && <><dt>Invalidated</dt><dd>{formatDate(proposal.invalidatedAt)}</dd></>}
        {proposal.archivedAt && <><dt>Archived</dt><dd>{formatDate(proposal.archivedAt)}</dd></>}
        {proposal.executionArtifact && <><dt>Artifact hash</dt><dd><code>{proposal.executionArtifact.artifactHash}</code></dd>
          <dt>Approved base</dt><dd>{proposal.executionArtifact.baseRef} @ <code>{proposal.executionArtifact.baseCommitSha}</code></dd>
          <dt>Artifact path</dt><dd><code>{proposal.executionArtifact.filePath}</code></dd>
          <dt>PR delivery mode</dt><dd>{proposal.executionArtifact.pullRequestMode === "draft" ? "Draft pull request" : "Regular pull request (ready for review)"}</dd></>}
        {isPrResumeRecovery && <><dt>Recovery scope</dt><dd>Pull request delivery only (reuses existing verified correction)</dd></>}
      </dl>
      {proposal.executionArtifact?.diffPreview && <div className="mt-3" aria-label="Verified artifact diff">
        <div className="d-flex justify-content-between align-items-center mb-1">
          <strong>Verified change diff ({proposal.executionArtifact.diffPreview.operation}: <code>{proposal.executionArtifact.diffPreview.filePath}</code>)</strong>
          <span className="small text-muted">+{proposal.executionArtifact.diffPreview.addedLines} / -{proposal.executionArtifact.diffPreview.removedLines} lines</span>
        </div>
        <pre className="evidence-json" style={{ whiteSpace: "pre-wrap" }}>{proposal.executionArtifact.diffPreview.unifiedDiff.split("\n").map((line, index) => {
          const color = line.startsWith("+") && !line.startsWith("+++")
            ? "#198754"
            : line.startsWith("-") && !line.startsWith("---")
              ? "#dc3545"
              : line.startsWith("@@")
                ? "#0d6efd"
                : undefined;
          return <span key={index} style={{ display: "block", ...(color ? { color } : {}) }}>{line}</span>;
        })}</pre>
      </div>}
      {plan && <details><summary>Review persisted plan</summary><pre className="evidence-json">{formatJson(plan)}</pre></details>}
      {proposal.execution && <div className="alert alert-secondary mt-3" role="status">
        <strong>Execution state:</strong> {proposal.execution.status} · stage {proposal.execution.stage ?? "—"} · attempt {proposal.execution.attemptNumber}{proposal.execution.status === "completed" ? " (PR delivered — finding resolution requires a subsequent passing scan)" : ""}
        {proposal.execution.commitSha && <div>Verified commit: <code>{proposal.execution.commitSha}</code></div>}
        {proposal.execution.branchName && <div>Branch: <code>{proposal.execution.branchName}</code></div>}
        {proposal.execution.pullRequestUrl && <div>Pull request: <a href={proposal.execution.pullRequestUrl} target="_blank" rel="noreferrer">#{proposal.execution.pullRequestNumber ?? "—"}</a></div>}
        {proposal.execution.failureCode && <div>Failure code: <code>{proposal.execution.failureCode}</code></div>}
      </div>}
      {proposal.execution?.id && proposal.permissions?.approve && <div className="mt-3">
        {proposal.execution.status === "execution_started" && <button className="btn btn-outline-warning" disabled={action !== null}
          onClick={() => void runAction("recover")}>Recover expired execution for review</button>}
        {proposal.execution.status === "manual_review_required" && <>
          <p>Review the remote repository and the execution journal before recording a decision. An uncertain remote request may have succeeded.</p>
          <label><input type="checkbox" checked={reviewed} onChange={(event) => setReviewed(event.target.checked)} /> I reviewed the remote outcome and understand that recording failure does not undo remote changes.</label>
          <div><button className="btn btn-outline-danger" disabled={!reviewed || action !== null}
            onClick={() => void runAction("reconcile")}>Record execution as failed</button></div>
        </>}
        {proposal.execution.status === "reconciliation_resolved" && proposal.execution.reconciliationOutcome === "failed" &&
          proposal.permissions.prepareArtifact && <>
            {canResumePrDelivery && <p className="mb-2">The existing correction was already committed and verified on its remediation branch. Resume pull request delivery to open a pull request using that verified change.</p>}
            <button className="btn btn-outline-primary" disabled={action !== null}
              onClick={() => void runAction("replace")}>{action === "replace" ? "Verifying repository…" : canResumePrDelivery ? "Resume pull request delivery" : "Create replacement remediation"}</button>
          </>}
      </div>}
      {proposal.approvalState === "pending" && isPrResumeRecovery && <div className="alert alert-info mt-3" role="status">
        <strong>Pull request recovery:</strong> This proposal reuses the existing verified correction without creating a new commit. Select regular or draft PR delivery, prepare the verified recovery artifact, then review and approve.
      </div>}
      {proposal.approvalState === "pending" && <div className="d-flex flex-wrap gap-2 align-items-end mt-3">
        {!proposal.executionArtifact && proposal.permissions?.prepareArtifact && <>
          <div>
            <label className="form-label small mb-1" htmlFor="pr-delivery-mode">PR delivery mode</label>
            <select id="pr-delivery-mode" className="form-select form-select-sm" value={pullRequestMode} disabled={action !== null}
              onChange={(event) => setPullRequestMode(event.target.value as "regular" | "draft")}>
              <option value="regular">Regular pull request</option>
              <option value="draft">Draft pull request</option>
            </select>
          </div>
          <button className="btn btn-outline-primary" type="button" disabled={action !== null}
            onClick={() => void runAction("prepare")}>{action === "prepare" ? (isPrResumeRecovery ? "Preparing recovery artifact…" : "Preparing…") : (isPrResumeRecovery ? "Prepare verified recovery artifact" : "Prepare verified artifact")}</button>
        </>}
        {proposal.executionArtifact && proposal.permissions?.approve && <button className="btn btn-primary" type="button" disabled={action !== null}
          onClick={() => void runAction("approve")}>{action === "approve" ? "Approving…" : "Approve proposal"}</button>}
        {proposal.permissions?.approve && <button className="btn btn-outline-danger" type="button" disabled={action !== null}
          onClick={() => void runAction("reject")}>{action === "reject" ? "Rejecting…" : "Reject proposal"}</button>}
      </div>}
      {isPolling && <div className="alert alert-info mt-3" role="status"><strong>Creating pull request...</strong> Checking status automatically every 3 seconds while the remediation worker processes the approved artifact (manual review and merge always required).</div>}
      {proposal.approvalState === "invalidated" && <div className="alert alert-warning mt-3" role="alert"><strong>Proposal invalidated.</strong> {proposal.invalidationReason ?? "This proposal is stale and can no longer be approved."}</div>}
      {(() => {
        const canCancel = Boolean(proposal.permissions?.cancel);
        const canArchive = Boolean(proposal.permissions?.archive);
        if (!canCancel && !canArchive) return null;
        return (
          <div className="d-flex flex-wrap gap-2 align-items-center mt-3">
            {canCancel && !proposal.archivedAt && (
              confirmCancel ? <>
                <span className="small text-muted">Cancel before worker claim?</span>
                <button className="btn btn-sm btn-danger" type="button" disabled={action !== null} onClick={() => void runAction("cancel")}>
                  {action === "cancel" ? "Cancelling…" : "Confirm cancel proposal"}
                </button>
                <button className="btn btn-sm btn-outline-secondary" type="button" disabled={action !== null} onClick={() => setConfirmCancel(false)}>
                  Keep proposal
                </button>
              </> : (
                <button className="btn btn-outline-secondary" type="button" disabled={action !== null} onClick={() => setConfirmCancel(true)}>
                  Cancel proposal
                </button>
              )
            )}
            {canArchive && !proposal.archivedAt && (
              <button className="btn btn-outline-secondary" type="button" disabled={action !== null} onClick={() => void runAction("archive")}>
                {action === "archive" ? "Archiving…" : "Archive remediation"}
              </button>
            )}
            {canArchive && Boolean(proposal.archivedAt) && (
              <button className="btn btn-outline-primary" type="button" disabled={action !== null} onClick={() => void runAction("restore")}>
                {action === "restore" ? "Restoring…" : "Restore remediation"}
              </button>
            )}
          </div>
        );
      })()}
      {message && <div className="alert alert-secondary mt-3" role="status">{message}</div>}
    </section>}
    <p className="back-link"><Link to="/findings">Back to findings</Link></p>
  </>;
}
