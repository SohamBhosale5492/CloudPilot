import { useCallback, useState } from "react";
import { Link } from "react-router-dom";
import { useApi } from "../api/ApiProvider";
import { getErrorMessage } from "../api/client";
import { useAuth } from "../auth/AuthProvider";
import { hasPermission } from "../auth/permissions";
import { CursorPager } from "../components/CursorPager";
import { EmptyState, ErrorState, Loading } from "../components/Feedback";
import { ProjectPicker } from "../components/ProjectPicker";
import { StatusBadge } from "../components/StatusBadge";
import { useCursorPage } from "../hooks/useCursorPage";
import { DataTable, PageHeading } from "../layouts/AppShell";
import type { Scan } from "../types/api";
import { formatDate } from "../utils/format";

export function ScansPage() {
  const api = useApi();
  const { roles, capabilities } = useAuth();
  const canDeleteScan = hasPermission(roles, "project:delete", capabilities);
  const [projectId, setProjectId] = useState("");
  const [confirmDeleteScanId, setConfirmDeleteScanId] = useState<string | null>(null);
  const [deletingScanId, setDeletingScanId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const load = useCallback((cursor: string | undefined, signal: AbortSignal) => api.listScans(projectId, { cursor, signal }), [api, projectId]);
  const page = useCursorPage(projectId, load);

  async function handleDeleteScan(scan: Scan) {
    if (!projectId || deletingScanId) return;
    setDeletingScanId(scan.id);
    setActionError(null);
    setActionNotice(null);
    try {
      await api.deleteScan(projectId, scan.id);
      setConfirmDeleteScanId(null);
      setActionNotice(`Historical scan ${scan.id} deleted.`);
      page.refresh();
    } catch (error) {
      setActionError(getErrorMessage(error));
      setConfirmDeleteScanId(null);
    } finally {
      setDeletingScanId(null);
    }
  }

  return <>
    <PageHeading
      title="Scans"
      description="Browse and manage scan history within a selected project."
      actions={projectId ? (
        <button className="btn btn-outline-secondary" type="button" disabled={page.loading} onClick={() => page.refresh()}>
          {page.loading ? "Refreshing…" : "Refresh"}
        </button>
      ) : undefined}
    />
    <div className="filter-row">
      <ProjectPicker value={projectId} includeArchived onChange={(id) => { setProjectId(id); setConfirmDeleteScanId(null); setActionError(null); setActionNotice(null); }} />
    </div>
    {actionError && <div className="alert alert-danger" role="alert">{actionError}</div>}
    {actionNotice && <div className="alert alert-success" role="status">{actionNotice}</div>}
    {!projectId ? <EmptyState title="Select a project" detail="Scans are only exposed through a project-scoped endpoint." /> : <>
      {page.error && <ErrorState error={page.error} onRetry={page.refresh} />}
      {page.loading && !page.page ? <Loading label="Loading scans" /> : page.page?.items.length === 0 ?
        <EmptyState title="No scans on this page" detail={page.canGoBack ? "This cursor page returned no scans." : "This project has no scans yet."} /> :
        page.page && <DataTable><thead><tr><th>Status</th><th>Created</th><th>Completed</th><th>Attempts</th><th>Actions</th></tr></thead><tbody>
          {page.page.items.map((scan) => {
            const isActive = scan.status === "pending" || scan.status === "running";
            const isAdopted = scan.recordOrigin === "organization_adoption";
            return <tr key={scan.id}>
              <td>
                <StatusBadge status={scan.status} />
                {isAdopted && <div className="small text-muted mt-1">Organization-adopted provenance record</div>}
                {scan.error && <div className="small text-danger mt-1">{scan.error}</div>}
              </td>
              <td>{formatDate(scan.createdAt)}</td>
              <td>{formatDate(scan.completedAt)}</td>
              <td>{scan.attemptCount}</td>
              <td>
                <div className="d-flex flex-wrap gap-2 align-items-center">
                  <Link className="btn btn-sm btn-outline-secondary" to={`/projects/${encodeURIComponent(projectId)}/scans/${encodeURIComponent(scan.id)}`}>View findings</Link>
                  {canDeleteScan && (
                    confirmDeleteScanId === scan.id ? <>
                      <button className="btn btn-sm btn-danger" type="button" disabled={deletingScanId !== null} onClick={() => void handleDeleteScan(scan)}>
                        {deletingScanId === scan.id ? "Deleting…" : "Confirm delete"}
                      </button>
                      <button className="btn btn-sm btn-outline-secondary" type="button" disabled={deletingScanId !== null} onClick={() => setConfirmDeleteScanId(null)}>
                        Cancel
                      </button>
                    </> : (
                      <button
                        className="btn btn-sm btn-outline-danger"
                        type="button"
                        disabled={isActive || isAdopted || deletingScanId !== null}
                        title={isActive ? "Active scans cannot be deleted." : isAdopted ? "Adopted provenance records cannot be deleted." : "Delete historical scan"}
                        onClick={() => { setActionError(null); setConfirmDeleteScanId(scan.id); }}
                      >
                        Delete scan
                      </button>
                    )
                  )}
                </div>
              </td>
            </tr>;
          })}
        </tbody></DataTable>}
      {page.page && <CursorPager hasMore={page.page.hasMore} canGoBack={page.canGoBack} loading={page.loading} onPrevious={page.previous} onNext={page.next} />}
    </>}
  </>;
}
