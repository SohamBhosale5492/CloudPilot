import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { useApi } from "../api/ApiProvider";
import { ApiError, getErrorMessage } from "../api/client";
import { redirectToGitHubInstallation, storeGitHubInstallationReturn } from "../github/installation-flow";
import type {
  GitHubInstallationRepository,
  GitHubInstallationSummary,
  GitHubPendingApprovalRequest,
  GitHubRepositoryBranch,
  Project
} from "../types/api";

export interface OrganizationOption {
  id: string;
  displayName: string;
  role: string;
}

interface GitHubRepositoryImportPanelProps {
  organizations: OrganizationOption[];
  selectedOrganizationId: string;
  onSelectOrganization: (organizationId: string) => void;
  onCreateOrganization: (displayName: string) => Promise<void>;
  creatingOrganization: boolean;
  orgsLoading: boolean;
  orgsError: string | null;
  initialInstallationError?: string | null;
  initialApprovalPending?: boolean;
  onClose: () => void;
  onImported: (project: Project) => void;
}

interface DuplicateConflictInfo {
  message: string;
  existingProjectId?: string;
  existingProjectName?: string;
}

function readConflictInfo(error: unknown): DuplicateConflictInfo | null {
  if (!(error instanceof ApiError) || error.status !== 409 || !error.body || typeof error.body !== "object") {
    return null;
  }
  const body = error.body as Record<string, unknown>;
  if (body.code !== "repository_already_imported") return null;
  return {
    message: error.message,
    ...(typeof body.existingProjectId === "string" ? { existingProjectId: body.existingProjectId } : {}),
    ...(typeof body.existingProjectName === "string" ? { existingProjectName: body.existingProjectName } : {})
  };
}

export function GitHubRepositoryImportPanel({
  organizations,
  selectedOrganizationId,
  onSelectOrganization,
  onCreateOrganization,
  creatingOrganization,
  orgsLoading,
  orgsError,
  initialInstallationError,
  initialApprovalPending,
  onClose,
  onImported
}: GitHubRepositoryImportPanelProps) {
  const api = useApi();
  const [newOrgName, setNewOrgName] = useState("");

  const [installations, setInstallations] = useState<GitHubInstallationSummary[]>([]);
  const [pendingApprovals, setPendingApprovals] = useState<GitHubPendingApprovalRequest[]>([]);
  const [selectedInstallationId, setSelectedInstallationId] = useState("");
  const [installationsLoading, setInstallationsLoading] = useState(false);
  const [installationsError, setInstallationsError] = useState<string | null>(initialInstallationError ?? null);
  const [connectingGitHub, setConnectingGitHub] = useState(false);

  const [repositories, setRepositories] = useState<GitHubInstallationRepository[]>([]);
  const [repoSearchInput, setRepoSearchInput] = useState("");
  const [appliedSearchQuery, setAppliedSearchQuery] = useState("");
  const [repoPage, setRepoPage] = useState(1);
  const [repoHasNextPage, setRepoHasNextPage] = useState(false);
  const [reposLoading, setReposLoading] = useState(false);
  const [reposError, setReposError] = useState<string | null>(null);
  const [selectedRepositoryId, setSelectedRepositoryId] = useState("");

  const [branches, setBranches] = useState<GitHubRepositoryBranch[]>([]);
  const [branchDefault, setBranchDefault] = useState<string | null>(null);
  const [emptyRepository, setEmptyRepository] = useState(false);
  const [branchesLoading, setBranchesLoading] = useState(false);
  const [branchesError, setBranchesError] = useState<string | null>(null);
  const [selectedBranch, setSelectedBranch] = useState("");

  const [projectName, setProjectName] = useState("");
  const projectNameEditedRef = useRef(false);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [duplicateConflict, setDuplicateConflict] = useState<DuplicateConflictInfo | null>(null);

  const selectedInstallation = installations.find((item) => item.id === selectedInstallationId) ?? null;
  const selectedRepository = repositories.find((item) => item.id === selectedRepositoryId) ?? null;

  const loadInstallations = useCallback(async () => {
    if (!selectedOrganizationId) {
      setInstallations([]);
      setPendingApprovals([]);
      setSelectedInstallationId("");
      return;
    }
    setInstallationsLoading(true);
    setInstallationsError(null);
    try {
      const result = await api.listOrganizationInstallations(selectedOrganizationId);
      const list = Array.isArray(result?.installations) ? result.installations : [];
      const pending = Array.isArray(result?.pendingApprovalRequests) ? result.pendingApprovalRequests : [];
      setInstallations(list);
      setPendingApprovals(pending);
      setSelectedInstallationId((current) => {
        if (current && list.some((item) => item.id === current)) return current;
        const firstActive = list.find((item) => item.status === "active");
        return firstActive?.id ?? list[0]?.id ?? "";
      });
    } catch (error) {
      setInstallations([]);
      setInstallationsError(getErrorMessage(error));
    } finally {
      setInstallationsLoading(false);
    }
  }, [api, selectedOrganizationId]);

  useEffect(() => {
    void loadInstallations();
  }, [loadInstallations]);

  const loadRepositories = useCallback(async (pageToLoad: number, queryText: string) => {
    if (!selectedOrganizationId || !selectedInstallationId || selectedInstallation?.status !== "active") {
      setRepositories([]);
      setRepoHasNextPage(false);
      return;
    }
    setReposLoading(true);
    setReposError(null);
    try {
      const result = await api.listInstallationRepositories(selectedOrganizationId, selectedInstallationId, pageToLoad, {
        ...(queryText.trim() ? { q: queryText.trim() } : {})
      });
      const list = Array.isArray(result?.repositories) ? result.repositories : [];
      setRepositories(list);
      setRepoPage(result.page);
      setRepoHasNextPage(Boolean(result.hasNextPage));
      setSelectedRepositoryId((current) => (current && list.some((r) => r.id === current) ? current : ""));
    } catch (error) {
      setRepositories([]);
      setReposError(getErrorMessage(error));
      if (error instanceof ApiError && error.status === 409) {
        void loadInstallations();
      }
    } finally {
      setReposLoading(false);
    }
  }, [api, selectedOrganizationId, selectedInstallationId, selectedInstallation?.status, loadInstallations]);

  useEffect(() => {
    setSelectedRepositoryId("");
    setBranches([]);
    setSelectedBranch("");
    setBranchesError(null);
    void loadRepositories(repoPage, appliedSearchQuery);
  }, [loadRepositories, repoPage, appliedSearchQuery]);

  const loadBranches = useCallback(async () => {
    if (!selectedOrganizationId || !selectedInstallationId || !selectedRepositoryId || selectedInstallation?.status !== "active") {
      setBranches([]);
      setBranchDefault(null);
      setEmptyRepository(false);
      setSelectedBranch("");
      return;
    }
    setBranchesLoading(true);
    setBranchesError(null);
    try {
      const result = await api.listInstallationRepositoryBranches(
        selectedOrganizationId,
        selectedInstallationId,
        selectedRepositoryId
      );
      const list = Array.isArray(result?.branches) ? result.branches : [];
      setBranches(list);
      setBranchDefault(result.defaultBranch ?? null);
      setEmptyRepository(Boolean(result.emptyRepository));
      const defaultEntry = list.find((b) => b.isDefault) ?? list.find((b) => b.name === result.defaultBranch) ?? list[0];
      setSelectedBranch(defaultEntry?.name ?? "");
    } catch (error) {
      setBranches([]);
      setSelectedBranch("");
      setBranchesError(getErrorMessage(error));
    } finally {
      setBranchesLoading(false);
    }
  }, [api, selectedOrganizationId, selectedInstallationId, selectedRepositoryId, selectedInstallation?.status]);

  useEffect(() => {
    void loadBranches();
  }, [loadBranches]);

  function selectRepository(repo: GitHubInstallationRepository) {
    setSelectedRepositoryId(repo.id);
    setImportError(null);
    setDuplicateConflict(null);
    if (!projectNameEditedRef.current || !projectName.trim()) {
      projectNameEditedRef.current = false;
      const suggested = repo.name || repo.fullName.split("/")[1] || repo.fullName;
      setProjectName(suggested.slice(0, 100));
    }
  }

  async function startGitHubConnect() {
    if (!selectedOrganizationId || connectingGitHub) return;
    setConnectingGitHub(true);
    setInstallationsError(null);
    try {
      const intent = await api.startGitHubInstallation(selectedOrganizationId);
      storeGitHubInstallationReturn({
        projectPath: "/projects",
        organizationId: selectedOrganizationId,
        mode: "import"
      });
      redirectToGitHubInstallation(intent.installationUrl, intent.state);
    } catch (error) {
      setInstallationsError(getErrorMessage(error));
      setConnectingGitHub(false);
    }
  }

  async function handleImport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (importing || !selectedOrganizationId || !selectedInstallationId || !selectedRepositoryId || !selectedBranch) {
      return;
    }
    const trimmedName = projectName.trim();
    if (!trimmedName) {
      setImportError("Enter a CloudPilot project name.");
      return;
    }
    setImporting(true);
    setImportError(null);
    setDuplicateConflict(null);
    try {
      const result = await api.importGitHubRepository({
        organizationId: selectedOrganizationId,
        installationRecordId: selectedInstallationId,
        repositoryId: selectedRepositoryId,
        branch: selectedBranch,
        name: trimmedName
      });
      onImported(result.project);
    } catch (error) {
      const conflict = readConflictInfo(error);
      if (conflict) {
        setDuplicateConflict(conflict);
      } else {
        setImportError(getErrorMessage(error));
      }
    } finally {
      setImporting(false);
    }
  }

  const waitingForOrgApproval = initialApprovalPending || pendingApprovals.length > 0;
  const installationSuspended = selectedInstallation?.status === "suspended";
  const installationRevoked = selectedInstallation?.status === "revoked" || selectedInstallation?.status === "disconnected";
  const nonDefaultBranchSelected = Boolean(selectedBranch && branchDefault && selectedBranch !== branchDefault);

  return (
    <section className="surface-panel project-import-panel mb-3" aria-label="Import GitHub repository">
      <div className="d-flex justify-content-between align-items-start gap-2 mb-3">
        <div>
          <h2>Import GitHub repository</h2>
          <p className="text-muted mb-0">
            Connect GitHub, pick an authorized public or private repository, choose its branch, and create an isolated CloudPilot project.
          </p>
        </div>
        <button className="btn btn-sm btn-outline-secondary" type="button" onClick={onClose}>
          Close
        </button>
      </div>

      {orgsError && <div className="alert alert-warning" role="alert">{orgsError}</div>}

      {!orgsLoading && organizations.length === 0 ? (
        <div className="alert alert-info mb-3">
          <p className="mb-2">Create a workspace organization first to import a GitHub repository.</p>
          <div className="input-group">
            <label className="visually-hidden" htmlFor="import-new-organization-name">New organization name</label>
            <input
              id="import-new-organization-name"
              className="form-control"
              placeholder="Organization display name"
              value={newOrgName}
              maxLength={100}
              onChange={(event) => setNewOrgName(event.target.value)}
            />
            <button
              className="btn btn-outline-primary"
              type="button"
              disabled={creatingOrganization || !newOrgName.trim()}
              onClick={() => void onCreateOrganization(newOrgName).then(() => setNewOrgName(""))}
            >
              {creatingOrganization ? "Creating organization…" : "Create organization"}
            </button>
          </div>
        </div>
      ) : (
        <div className="mb-3">
          <label className="form-label" htmlFor="import-organization">Workspace organization</label>
          <select
            id="import-organization"
            className="form-select"
            value={selectedOrganizationId}
            onChange={(event) => {
              onSelectOrganization(event.target.value);
              setRepoPage(1);
              setRepoSearchInput("");
              setAppliedSearchQuery("");
            }}
            disabled={orgsLoading}
          >
            {organizations.map((org) => (
              <option key={org.id} value={org.id}>
                {org.displayName} ({org.role})
              </option>
            ))}
          </select>
        </div>
      )}

      {selectedOrganizationId && (
        <>
          <div className="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3">
            <div>
              <h3 className="h6 mb-1">1. GitHub App connection</h3>
              <p className="small text-muted mb-0">
                Authorize CloudPilot on the personal or organization GitHub account holding your repository.
              </p>
            </div>
            <div className="d-flex flex-wrap gap-2">
              <button
                className="btn btn-outline-secondary btn-sm"
                type="button"
                disabled={installationsLoading}
                onClick={() => void loadInstallations()}
              >
                {installationsLoading ? "Refreshing…" : "Refresh connections"}
              </button>
              <button
                className="btn btn-outline-primary btn-sm"
                type="button"
                disabled={connectingGitHub}
                onClick={() => void startGitHubConnect()}
              >
                {connectingGitHub ? "Redirecting to GitHub…" : installations.some((i) => i.status === "active") ? "Manage / add GitHub connection" : "Connect GitHub"}
              </button>
            </div>
          </div>

          {installationsError && (
            <div className="alert alert-danger" role="alert">
              {installationsError}
            </div>
          )}

          {waitingForOrgApproval && (
            <div className="alert alert-info" role="status">
              <strong>Waiting for GitHub organization administrator approval.</strong> GitHub notified your organization administrators to approve CloudPilot access. Once approved, click <strong>Refresh connections</strong> above.
            </div>
          )}

          {!installationsLoading && installations.length === 0 && !waitingForOrgApproval && (
            <div className="alert alert-info" role="status">
              No GitHub App installation is connected to this workspace yet. Click <strong>Connect GitHub</strong> above to select which repositories CloudPilot may access.
            </div>
          )}

          {installations.length > 0 && (
            <div className="mb-3">
              <label className="form-label" htmlFor="import-installation">GitHub account / installation</label>
              <select
                id="import-installation"
                className="form-select"
                value={selectedInstallationId}
                onChange={(event) => {
                  setSelectedInstallationId(event.target.value);
                  setRepoPage(1);
                  setRepoSearchInput("");
                  setAppliedSearchQuery("");
                }}
              >
                {installations.map((inst) => (
                  <option key={inst.id} value={inst.id}>
                    {inst.accountLogin} ({inst.accountType}) — {inst.status}
                  </option>
                ))}
              </select>
            </div>
          )}

          {installationSuspended && (
            <div className="alert alert-warning" role="alert">
              <strong>GitHub App installation suspended.</strong> Unsuspend the installation for <code>{selectedInstallation?.accountLogin}</code> in GitHub settings, then click <strong>Refresh connections</strong>.
            </div>
          )}

          {installationRevoked && (
            <div className="alert alert-warning" role="alert">
              <strong>GitHub installation access was revoked or disconnected.</strong> Click <strong>Connect GitHub</strong> above to re-authorize repositories for this workspace.
            </div>
          )}

          {selectedInstallation?.status === "active" && (
            <div className="mb-3">
              <div className="d-flex flex-wrap align-items-end justify-content-between gap-2 mb-2">
                <div>
                  <h3 className="h6 mb-1">2. Select authorized repository</h3>
                </div>
                <div className="d-flex gap-2">
                  <div className="input-group input-group-sm">
                    <label className="visually-hidden" htmlFor="import-repo-search">Search repositories</label>
                    <input
                      id="import-repo-search"
                      className="form-control"
                      type="search"
                      placeholder="Filter by owner/name"
                      value={repoSearchInput}
                      maxLength={100}
                      onChange={(event) => {
                        setRepoSearchInput(event.target.value);
                        if (!event.target.value.trim()) {
                          setRepoPage(1);
                          setAppliedSearchQuery("");
                        }
                      }}
                    />
                    <button
                      className="btn btn-outline-secondary"
                      type="button"
                      disabled={reposLoading}
                      onClick={() => {
                        setRepoPage(1);
                        setAppliedSearchQuery(repoSearchInput.trim());
                      }}
                    >
                      Search
                    </button>
                  </div>
                  <button
                    className="btn btn-sm btn-outline-secondary"
                    type="button"
                    disabled={reposLoading}
                    onClick={() => void loadRepositories(repoPage, appliedSearchQuery)}
                  >
                    {reposLoading ? "Refreshing…" : "Refresh repositories"}
                  </button>
                </div>
              </div>

              {reposError && (
                <div className="alert alert-danger" role="alert">
                  {reposError}
                </div>
              )}

              {reposLoading ? (
                <p className="text-muted small">Loading authorized repositories…</p>
              ) : repositories.length === 0 ? (
                <div className="alert alert-info" role="status">
                  {appliedSearchQuery
                    ? `No authorized repositories match "${appliedSearchQuery}". Clear the filter or update repository permissions on GitHub.`
                    : "No repositories are currently granted to this GitHub installation. Click Manage / add GitHub connection above to authorize repositories."}
                </div>
              ) : (
                <>
                  <div className="list-group mb-2" role="radiogroup" aria-label="Authorized GitHub repositories">
                    {repositories.map((repo) => {
                      const checked = selectedRepositoryId === repo.id;
                      return (
                        <label
                          key={repo.id}
                          className={`list-group-item list-group-item-action d-flex align-items-center justify-content-between gap-2 ${checked ? "active" : ""}`}
                        >
                          <div className="d-flex align-items-center gap-2">
                            <input
                              type="radio"
                              name="import-repository"
                              checked={checked}
                              disabled={repo.disabled}
                              onChange={() => selectRepository(repo)}
                            />
                            <span>
                              <strong>{repo.fullName}</strong>
                              {repo.defaultBranch && (
                                <span className={`small ms-2 ${checked ? "text-light" : "text-muted"}`}>
                                  default: <code>{repo.defaultBranch}</code>
                                </span>
                              )}
                            </span>
                          </div>
                          <div className="d-flex gap-1">
                            <span className={`badge ${checked ? "bg-light text-dark" : "bg-secondary"}`}>
                              {repo.private ? "Private" : "Public"}
                            </span>
                            {repo.archived && <span className="badge bg-warning text-dark">Archived</span>}
                            {repo.disabled && <span className="badge bg-danger">Disabled</span>}
                          </div>
                        </label>
                      );
                    })}
                  </div>
                  {(repoPage > 1 || repoHasNextPage) && (
                    <div className="d-flex gap-2">
                      <button
                        className="btn btn-sm btn-outline-secondary"
                        type="button"
                        disabled={repoPage <= 1 || reposLoading}
                        onClick={() => setRepoPage((p) => Math.max(1, p - 1))}
                      >
                        Previous page
                      </button>
                      <button
                        className="btn btn-sm btn-outline-secondary"
                        type="button"
                        disabled={!repoHasNextPage || reposLoading}
                        onClick={() => setRepoPage((p) => p + 1)}
                      >
                        Next page
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {selectedRepository && (
            <form onSubmit={(event) => void handleImport(event)} className="border-top pt-3 mt-3">
              <h3 className="h6 mb-2">3. Choose branch &amp; project name</h3>
              <div className="row g-3">
                <div className="col-md-6">
                  <div className="d-flex justify-content-between align-items-center">
                    <label className="form-label" htmlFor="import-branch">Branch</label>
                    <button
                      type="button"
                      className="btn btn-link btn-sm p-0"
                      disabled={branchesLoading}
                      onClick={() => void loadBranches()}
                    >
                      Refresh branches
                    </button>
                  </div>
                  <select
                    id="import-branch"
                    className="form-select"
                    value={selectedBranch}
                    disabled={branchesLoading || emptyRepository || branches.length === 0}
                    onChange={(event) => setSelectedBranch(event.target.value)}
                    required
                  >
                    {branches.length === 0 ? (
                      <option value="">{branchesLoading ? "Loading branches…" : "No branches available"}</option>
                    ) : (
                      branches.map((branch) => (
                        <option key={branch.name} value={branch.name}>
                          {branch.name}{branch.isDefault ? " (default)" : ""}{branch.protected ? " [protected]" : ""}
                        </option>
                      ))
                    )}
                  </select>
                </div>

                <div className="col-md-6">
                  <label className="form-label" htmlFor="import-project-name">Project name</label>
                  <input
                    id="import-project-name"
                    className="form-control"
                    maxLength={100}
                    required
                    value={projectName}
                    onChange={(event) => {
                      projectNameEditedRef.current = true;
                      setProjectName(event.target.value);
                    }}
                  />
                </div>
              </div>

              {branchesError && (
                <div className="alert alert-danger mt-2 mb-0" role="alert">
                  {branchesError}
                </div>
              )}

              {emptyRepository && (
                <div className="alert alert-warning mt-2 mb-0" role="alert">
                  Repository <code>{selectedRepository.fullName}</code> has no commits or branches yet. Push an initial commit on GitHub and click <strong>Refresh branches</strong>.
                </div>
              )}

              {nonDefaultBranchSelected && (
                <div className="alert alert-info mt-2 mb-0" role="status">
                  Repository discovery will inspect branch <code>{selectedBranch}</code>. Automated pull-request remediation currently supports default-branch (<code>{branchDefault}</code>) bindings only.
                </div>
              )}

              {duplicateConflict && (
                <div className="alert alert-warning mt-2 mb-0" role="alert">
                  <p className="mb-1">{duplicateConflict.message}</p>
                  {duplicateConflict.existingProjectId && (
                    <Link className="btn btn-sm btn-outline-primary" to={`/projects/${encodeURIComponent(duplicateConflict.existingProjectId)}`}>
                      Open {duplicateConflict.existingProjectName || "existing project"}
                    </Link>
                  )}
                </div>
              )}

              {importError && (
                <div className="alert alert-danger mt-2 mb-0" role="alert">
                  {importError}
                </div>
              )}

              <p className="small text-muted mt-2 mb-2">
                Creates an unconfigured project without demo telemetry defaults. Configure observability requirements on the project page before starting scans.
              </p>

              <div className="d-flex gap-2">
                <button
                  className="btn btn-primary"
                  type="submit"
                  disabled={importing || branchesLoading || emptyRepository || !selectedBranch || !projectName.trim()}
                >
                  {importing ? "Importing project…" : "Import project"}
                </button>
                <button className="btn btn-outline-secondary" type="button" disabled={importing} onClick={onClose}>
                  Cancel
                </button>
              </div>
            </form>
          )}
        </>
      )}
    </section>
  );
}
