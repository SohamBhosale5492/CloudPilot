import axios, { AxiosError, type AxiosAdapter, type AxiosInstance, type AxiosRequestConfig } from "axios";
import type {
  AuditEvent,
  ExpectedObservabilityModel,
  Finding,
  GitHubInstallationRepository,
  GitHubInstallationSummary,
  GitHubPendingApprovalRequest,
  GitHubRepositoryBranch,
  HealthResponse,
  Page,
  Project,
  ProjectDeletionSummary,
  ProjectTargetConfig,
  Remediation,
  RemediationProposal,
  Scan,
  WorkerOperationalStatus
} from "../types/api";
import type { ArchitectureDiscoveryResult, GitHubOnboardingDiscoveryResult, SourceObservabilityAnalysis } from "../types/architecture";

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly body?: unknown) {
    super(message);
    this.name = "ApiError";
  }
}

function readBrowserCookie(name: string): string | null {
  if (typeof document === "undefined" || !document.cookie) return null;
  for (const part of document.cookie.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) {
      const value = part.slice(eq + 1).trim();
      try { return decodeURIComponent(value); }
      catch { return value; }
    }
  }
  return null;
}

export interface AuthProviderDiscoveryResponse {
  providers: {
    github: { enabled: boolean };
    microsoft: {
      enabled: boolean;
      tenantId?: string;
      clientId?: string;
      apiClientId?: string;
    };
  };
  provisioning: {
    githubSelfServiceEnabled: boolean;
  };
}

export interface AuthSessionResponse {
  authenticated: boolean;
  authProvider: "github" | "entra" | "jwt" | null;
  user: {
    id: string;
    subject: string;
    displayName: string | null;
    email: string | null;
    status: string;
    createdAt: string;
  } | null;
  organizations: Array<{
    id: string;
    displayName: string;
    status?: string;
    role: string;
    createdAt?: string;
  }>;
  capabilities: string[];
}

export function createApiClient(
  baseURL: string,
  getAccessToken: () => Promise<string | null>,
  adapter?: AxiosAdapter
): AxiosInstance {
  const client = axios.create({
    baseURL,
    timeout: 15_000,
    withCredentials: true,
    ...(adapter ? { adapter } : {})
  });
  client.interceptors.request.use(async (request) => {
    const token = await getAccessToken();
    if (token) {
      request.headers.set("Authorization", `Bearer ${token}`);
    }
    const method = (request.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
      const csrf = readBrowserCookie("cloudpilot_csrf");
      if (csrf) {
        request.headers.set("X-CloudPilot-CSRF", csrf);
      }
    }
    return request;
  });
  client.interceptors.response.use(
    (response) => response,
    (error: unknown) => {
      if (axios.isAxiosError(error)) {
        if (error.response?.status === 401 && typeof window !== "undefined") {
          window.dispatchEvent(new Event("cloudpilot:unauthorized"));
        }
        const data: unknown = error.response?.data;
        const message = readErrorMessage(data) ?? (error.response?.status === 403
          ? "Your role does not allow this action."
          : error.message || "The request failed.");
        return Promise.reject(new ApiError(message, error.response?.status ?? 0, data));
      }
      return Promise.reject(error);
    }
  );
  return client;
}

function readErrorMessage(data: unknown): string | null {
  if (!data || typeof data !== "object" || !("error" in data)) return null;
  return typeof data.error === "string" ? data.error : null;
}

export interface PageQuery {
  cursor?: string;
  includeArchived?: boolean;
  signal?: AbortSignal;
}

export class CloudPilotApi {
  constructor(private readonly client: AxiosInstance) {}

  async getAuthProviders(signal?: AbortSignal): Promise<AuthProviderDiscoveryResponse> {
    return (await this.client.get<AuthProviderDiscoveryResponse>("/api/v1/auth/providers", { signal })).data;
  }

  async getAuthSession(signal?: AbortSignal): Promise<AuthSessionResponse> {
    return (await this.client.get<AuthSessionResponse>("/api/v1/auth/session", { signal })).data;
  }

  async logout(): Promise<{ ok: boolean }> {
    return (await this.client.post<{ ok: boolean }>("/api/v1/auth/logout", {})).data;
  }

  async getWorkerStatus(signal?: AbortSignal): Promise<WorkerOperationalStatus> {
    return (await this.client.get<WorkerOperationalStatus>("/api/v1/worker/status", { signal })).data;
  }

  async liveness(signal?: AbortSignal): Promise<HealthResponse> {
    return (await this.client.get<HealthResponse>("/health/liveness", { signal })).data;
  }
  async readiness(signal?: AbortSignal): Promise<HealthResponse> {
    return (await this.client.get<HealthResponse>("/health/readiness", { signal })).data;
  }
  async listProjects(query: PageQuery & { organizationId?: string } = {}): Promise<Page<Project>> {
    const params: Record<string, string> = {};
    if (query.cursor) params.cursor = query.cursor;
    if (query.includeArchived) params.includeArchived = "true";
    if (query.organizationId) params.organizationId = query.organizationId;
    return (await this.client.get<Page<Project>>("/api/v1/projects", { params, signal: query.signal })).data;
  }
  async createProject(input: {
    organizationId: string;
    name: string;
    repositoryUrl?: string;
    expectedModel?: ExpectedObservabilityModel;
    targetConfig?: ProjectTargetConfig;
  }): Promise<Project> {
    const { organizationId, ...body } = input;
    return (await this.client.post<{ project: Project }>(
      `/api/v1/organizations/${encodeURIComponent(organizationId)}/projects`,
      body
    )).data.project;
  }
  async getProject(projectId: string, config?: AxiosRequestConfig): Promise<Project> {
    return (await this.client.get<{ project: Project }>(`/api/v1/projects/${encodeURIComponent(projectId)}`, config)).data.project;
  }
  async updateProject(projectId: string, input: { name?: string; repositoryUrl?: string | null }): Promise<Project> {
    return (await this.client.patch<{ project: Project }>(`/api/v1/projects/${encodeURIComponent(projectId)}`, input)).data.project;
  }
  async archiveProject(projectId: string): Promise<{ project: Project; replayed: boolean }> {
    return (await this.client.post<{ project: Project; replayed: boolean }>(`/api/v1/projects/${encodeURIComponent(projectId)}/archive`, {})).data;
  }
  async restoreProject(projectId: string): Promise<{ project: Project; replayed: boolean }> {
    return (await this.client.post<{ project: Project; replayed: boolean }>(`/api/v1/projects/${encodeURIComponent(projectId)}/restore`, {})).data;
  }
  async getProjectDeletionSummary(projectId: string): Promise<ProjectDeletionSummary> {
    return (await this.client.get<{ summary: ProjectDeletionSummary }>(`/api/v1/projects/${encodeURIComponent(projectId)}/deletion-summary`)).data.summary;
  }
  async deleteProject(projectId: string, confirmProjectName?: string): Promise<void> {
    await this.client.delete(
      `/api/v1/projects/${encodeURIComponent(projectId)}`,
      confirmProjectName !== undefined ? { data: { confirmProjectName } } : undefined
    );
  }
  async discoverProjectArchitecture(projectId: string, files: Array<{ path: string; content: string }>): Promise<ArchitectureDiscoveryResult> {
    return (await this.client.post<ArchitectureDiscoveryResult>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/architecture-discovery`, { files }
    )).data;
  }
  async getLatestProjectDiscovery(projectId: string, options?: { checkFreshness?: boolean }): Promise<import("../types/architecture").PersistedDiscoveryResponse> {
    const qs = options?.checkFreshness ? "?checkFreshness=true" : "";
    return (await this.client.get<import("../types/architecture").PersistedDiscoveryResponse>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/github-onboarding/discovery${qs}`,
      options?.checkFreshness ? { timeout: 25_000 } : undefined
    )).data;
  }
  async discoverProjectFromGitHub(projectId: string): Promise<GitHubOnboardingDiscoveryResult> {
    return (await this.client.post<GitHubOnboardingDiscoveryResult>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/github-onboarding/discover`, {},
      { timeout: 45_000 }
    )).data;
  }
  async analyzeProjectSource(projectId: string, files: Array<{ path: string; content: string }>): Promise<SourceObservabilityAnalysis> {
    return (await this.client.post<SourceObservabilityAnalysis>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/source-observability-analysis`, { files }
    )).data;
  }
  async applyProjectSourceAnalysis(projectId: string, files: Array<{ path: string; content: string }>, expectedCurrentModel: unknown): Promise<SourceObservabilityAnalysis> {
    return (await this.client.post<SourceObservabilityAnalysis>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/source-observability-analysis/apply`, { files, expectedCurrentModel }
    )).data;
  }
  async saveProjectExpectedModel(projectId: string, expectedModel: ExpectedObservabilityModel): Promise<void> {
    await this.client.put(`/api/v1/projects/${encodeURIComponent(projectId)}/expected-model`, { expectedModel });
  }
  async mergeProjectExpectedModel(projectId: string, expectedCurrentModel: unknown, expectedModel: ExpectedObservabilityModel): Promise<void> {
    await this.client.post(`/api/v1/projects/${encodeURIComponent(projectId)}/expected-model/merge`, { expectedCurrentModel, expectedModel });
  }
  async saveProjectTargetConfig(projectId: string, targetConfig: ProjectTargetConfig): Promise<void> {
    await this.client.put(`/api/v1/projects/${encodeURIComponent(projectId)}/target-config`, { targetConfig });
  }
  async getProjectRuntimeSetup(projectId: string): Promise<import("../types/runtime").RuntimeSetupResponse> {
    return (await this.client.get<import("../types/runtime").RuntimeSetupResponse>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/runtime-setup`
    )).data;
  }
  async saveProjectRuntimeSetup(
    projectId: string,
    input: {
      deploymentEnvironment: import("../types/runtime").DeploymentEnvironment;
      connectionMode: import("../types/runtime").RuntimeConnectionMode;
      monitoringStatus: import("../types/runtime").MonitoringSetupStatus;
    }
  ): Promise<{ setup: import("../types/runtime").ProjectRuntimeSetup }> {
    return (await this.client.put<{ setup: import("../types/runtime").ProjectRuntimeSetup }>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/runtime-setup`,
      input
    )).data;
  }
  async testProjectRuntimeConnections(
    projectId: string,
    overrides?: Partial<ProjectTargetConfig>
  ): Promise<{ results: Record<string, import("../types/runtime").TargetConnectionTestResult> }> {
    return (await this.client.post<{ results: Record<string, import("../types/runtime").TargetConnectionTestResult> }>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/runtime-setup/test-connection`,
      overrides ?? {}
    )).data;
  }
  async generateProjectMonitoringArtifacts(projectId: string): Promise<import("../types/runtime").MonitoringArtifactBundle> {
    return (await this.client.post<import("../types/runtime").MonitoringArtifactBundle>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/runtime-setup/artifacts`,
      {}
    )).data;
  }
  async enrollProjectConnector(
    projectId: string,
    input: { name: string; environment: import("../types/runtime").DeploymentEnvironment; approvedTargets: string[] }
  ): Promise<{ connector: import("../types/runtime").RuntimeConnectorSummary; enrollmentToken: string; expiresAt: string }> {
    return (await this.client.post(
      `/api/v1/projects/${encodeURIComponent(projectId)}/connectors/enroll`,
      input
    )).data;
  }
  async rotateProjectConnector(
    projectId: string,
    connectorId: string
  ): Promise<{ connector: import("../types/runtime").RuntimeConnectorSummary; connectorToken: string }> {
    return (await this.client.post(
      `/api/v1/projects/${encodeURIComponent(projectId)}/connectors/${encodeURIComponent(connectorId)}/rotate`,
      {}
    )).data;
  }
  async revokeProjectConnector(
    projectId: string,
    connectorId: string
  ): Promise<{ connector: import("../types/runtime").RuntimeConnectorSummary }> {
    return (await this.client.post(
      `/api/v1/projects/${encodeURIComponent(projectId)}/connectors/${encodeURIComponent(connectorId)}/revoke`,
      {}
    )).data;
  }
  async configureGitHubRepository(projectId: string, repositoryUrl: string): Promise<{ projectId: string; configured: true; changed: boolean; repository: { owner: string; name: string; url: string; verified: false } }> {
    return (await this.client.put(`/api/v1/projects/${encodeURIComponent(projectId)}/github-repository`, { repositoryUrl })).data;
  }
  async disconnectGitHubRepository(projectId: string): Promise<{ projectId: string; configured: false; changed: boolean; repository: null }> {
    return (await this.client.delete(`/api/v1/projects/${encodeURIComponent(projectId)}/github-repository`)).data;
  }
  async completeGitHubInstallation(input: {
    installationId?: string;
    state: string;
    setupAction: "install" | "update" | "request";
    code?: string;
  }): Promise<
    | {
        installationRecordId: string;
        organizationId: string;
        githubInstallationId: string;
        accountLogin: string;
        accountType: "User" | "Organization";
        status: "connected";
        alreadyConnected: boolean;
      }
    | {
        organizationId: string;
        status: "awaiting_github_approval";
        requestedAt: string;
      }
  > {
    return (await this.client.post("/api/v1/github/installations/callback", input)).data;
  }
  async listScans(projectId: string, query: PageQuery = {}): Promise<Page<Scan>> {
    return (await this.client.get<Page<Scan>>(`/api/v1/projects/${encodeURIComponent(projectId)}/scans`, {
      params: query.cursor ? { cursor: query.cursor } : {}, signal: query.signal
    })).data;
  }
  async startScan(projectId: string): Promise<{ scanId: string; status: string; projectId: string; createdAt: string }> {
    return (await this.client.post(`/api/v1/projects/${encodeURIComponent(projectId)}/scans`, {})).data;
  }
  async getScan(projectId: string, scanId: string, config?: AxiosRequestConfig): Promise<Scan> {
    return (await this.client.get<{ scan: Scan }>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/scans/${encodeURIComponent(scanId)}`, config
    )).data.scan;
  }
  async deleteScan(projectId: string, scanId: string): Promise<{ success: boolean; deletedScanId: string }> {
    return (await this.client.delete<{ success: boolean; deletedScanId: string }>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/scans/${encodeURIComponent(scanId)}`
    )).data;
  }
  async listFindings(projectId: string, scanId: string, query: PageQuery = {}): Promise<Page<Finding>> {
    return (await this.client.get<Page<Finding>>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/scans/${encodeURIComponent(scanId)}/findings`,
      { params: query.cursor ? { cursor: query.cursor } : {}, signal: query.signal }
    )).data;
  }
  async listAuditEvents(query: PageQuery = {}): Promise<Page<AuditEvent>> {
    return (await this.client.get<Page<AuditEvent>>("/api/v1/audit-events", {
      params: query.cursor ? { cursor: query.cursor } : {}, signal: query.signal
    })).data;
  }
  async listRemediations(projectId: string, query: PageQuery = {}): Promise<Page<Remediation>> {
    return (await this.client.get<Page<Remediation>>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/remediations`,
      { params: query.cursor ? { cursor: query.cursor } : {}, signal: query.signal }
    )).data;
  }
  async createRemediation(projectId: string, findingId: string): Promise<{ remediationId: string; statusUrl: string; status: string }> {
    return (await this.client.post(`/api/v1/projects/${encodeURIComponent(projectId)}/remediations`, { findingId })).data;
  }
  async getRemediation(remediationId: string, config?: AxiosRequestConfig): Promise<Remediation> {
    return (await this.client.get<{ remediation: Remediation }>(
      `/api/v1/remediations/${encodeURIComponent(remediationId)}`, config
    )).data.remediation;
  }
  async retriggerRemediation(remediationId: string): Promise<{ remediationId: string; statusUrl: string; status: string }> {
    return (await this.client.post(`/api/v1/remediations/${encodeURIComponent(remediationId)}/retrigger`)).data;
  }
  async listRemediationProposals(projectId: string, query: PageQuery = {}): Promise<Page<RemediationProposal>> {
    const params: Record<string, string> = {};
    if (query.cursor) params.cursor = query.cursor;
    if (query.includeArchived) params.includeArchived = "true";
    return (await this.client.get<Page<RemediationProposal>>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/remediation-proposals`,
      { params, signal: query.signal }
    )).data;
  }
  async createRemediationProposal(projectId: string, findingId: string): Promise<{ proposal: RemediationProposal; replayed: boolean }> {
    return (await this.client.post<{ proposal: RemediationProposal; replayed: boolean }>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/remediation-proposals`, { findingId }
    )).data;
  }
  async getRemediationProposal(proposalId: string, config?: AxiosRequestConfig): Promise<RemediationProposal> {
    return (await this.client.get<{ proposal: RemediationProposal }>(
      `/api/v1/remediation-proposals/${encodeURIComponent(proposalId)}`, config
    )).data.proposal;
  }
  async prepareRemediationArtifact(proposalId: string, pullRequestMode?: "regular" | "draft"): Promise<{ artifactHash: string; replayed: boolean }> {
    return (await this.client.post<{ artifactHash: string; replayed: boolean }>(
      `/api/v1/remediation-proposals/${encodeURIComponent(proposalId)}/prepare-artifact`,
      pullRequestMode ? { pullRequestMode } : {},
      { timeout: 60_000 }
    )).data;
  }
  async recoverExpiredExecution(executionId: string): Promise<void> {
    await this.client.post(`/api/v1/remediation-executions/${encodeURIComponent(executionId)}/reconciliation/recover-expired`, {});
  }
  async createReplacementRemediation(proposalId: string): Promise<{ proposal: RemediationProposal; replayed: boolean }> {
    return (await this.client.post(
      `/api/v1/remediation-proposals/${encodeURIComponent(proposalId)}/replacement`,
      {},
      { timeout: 60_000 }
    )).data;
  }
  async reconcileExecutionAsFailed(executionId: string): Promise<void> {
    const base = `/api/v1/remediation-executions/${encodeURIComponent(executionId)}/reconciliation`;
    const claim = await this.client.post<{ lease: { leaseToken: string } }>(`${base}/claim`, {});
    await this.client.post(`${base}/resolve`, { leaseToken: claim.data.lease.leaseToken, outcome: "failed", code: "ambiguous_remote_operation" });
  }
  async decideRemediationProposal(proposalId: string, decision: "approve" | "reject"): Promise<{
    remediationId: string; approvalState: string; status: string;
  }> {
    return (await this.client.post(
      `/api/v1/remediation-proposals/${encodeURIComponent(proposalId)}/${decision}`,
      undefined,
      { timeout: 60_000 }
    )).data;
  }
  async cancelRemediationProposal(proposalId: string): Promise<{
    remediationId: string; approvalState: string; status: string;
  }> {
    return (await this.client.post(`/api/v1/remediation-proposals/${encodeURIComponent(proposalId)}/cancel`, {})).data;
  }
  async archiveRemediationProposal(proposalId: string): Promise<{
    remediationId: string; archivedAt: string | null; replayed: boolean;
  }> {
    return (await this.client.post(`/api/v1/remediation-proposals/${encodeURIComponent(proposalId)}/archive`, {})).data;
  }
  async restoreRemediationProposal(proposalId: string): Promise<{
    remediationId: string; archivedAt: string | null; replayed: boolean;
  }> {
    return (await this.client.post(`/api/v1/remediation-proposals/${encodeURIComponent(proposalId)}/restore`, {})).data;
  }
  async listOrganizations(): Promise<{ items: Array<{ id: string; displayName: string; role: string }>; hasMore: boolean }> {
    return (await this.client.get("/api/v1/organizations")).data;
  }
  async createOrganization(displayName: string, idempotencyKey: string): Promise<{
    organization: { id: string; displayName: string; status: string; createdAt: string };
    membership: { role: string; status: string };
  }> {
    return (await this.client.post("/api/v1/organizations", { displayName }, {
      headers: { "Idempotency-Key": idempotencyKey }
    })).data;
  }
  async requestProjectAdoption(organizationId: string, projectId: string, idempotencyKey: string): Promise<{
    adoption: { id: string; status: string; projectId: string };
    replayed: boolean;
  }> {
    return (await this.client.post(
      `/api/v1/organizations/${encodeURIComponent(organizationId)}/project-adoptions`,
      { projectId },
      { headers: { "Idempotency-Key": idempotencyKey } }
    )).data;
  }
  async decideProjectAdoption(
    organizationId: string,
    adoptionId: string,
    projectId: string,
    decision: "approve" | "reject"
  ): Promise<{ adoption: { id: string; status: "approved" | "rejected" } }> {
    return (await this.client.post(
      `/api/v1/organizations/${encodeURIComponent(organizationId)}/project-adoptions/${encodeURIComponent(adoptionId)}/${decision}`,
      { projectId }
    )).data;
  }
  async startGitHubInstallation(organizationId: string): Promise<{
    intentId: string;
    state: string;
    installationUrl: string;
    expiresAt: string;
  }> {
    return (await this.client.post(
      `/api/v1/organizations/${encodeURIComponent(organizationId)}/github/installations/start`, {}
    )).data;
  }
  async listOrganizationInstallations(organizationId: string): Promise<{
    installations: GitHubInstallationSummary[];
    pendingApprovalRequests?: GitHubPendingApprovalRequest[];
  }> {
    return (await this.client.get(`/api/v1/organizations/${encodeURIComponent(organizationId)}/github/installations`)).data;
  }
  async listInstallationRepositories(
    organizationId: string,
    installationRecordId: string,
    page = 1,
    options: { q?: string; perPage?: number } = {}
  ): Promise<{
    repositories: GitHubInstallationRepository[];
    page: number;
    hasNextPage: boolean;
    totalMatches?: number;
  }> {
    const params: Record<string, string | number> = {
      page,
      perPage: options.perPage ?? 100
    };
    if (options.q && options.q.trim()) params.q = options.q.trim();
    return (await this.client.get(
      `/api/v1/organizations/${encodeURIComponent(organizationId)}/github/installations/${encodeURIComponent(installationRecordId)}/repositories`,
      { params }
    )).data;
  }
  async listInstallationRepositoryBranches(
    organizationId: string,
    installationRecordId: string,
    repositoryId: string,
    page = 1
  ): Promise<{
    repositoryId: string;
    fullName: string;
    defaultBranch: string | null;
    emptyRepository: boolean;
    branches: GitHubRepositoryBranch[];
    page: number;
    hasNextPage: boolean;
  }> {
    return (await this.client.get(
      `/api/v1/organizations/${encodeURIComponent(organizationId)}/github/installations/${encodeURIComponent(installationRecordId)}/repositories/${encodeURIComponent(repositoryId)}/branches`,
      { params: { page, perPage: 100 } }
    )).data;
  }
  async importGitHubRepository(input: {
    organizationId: string;
    installationRecordId: string;
    repositoryId: string;
    name: string;
    branch?: string;
  }): Promise<{
    project: Project;
    binding: {
      id: string;
      installationRecordId: string;
      repositoryId: string;
      owner: string;
      name: string;
      selectedBranch: string;
      defaultBranch: string;
      status: "active";
    };
  }> {
    const { organizationId, installationRecordId, repositoryId, name, branch } = input;
    return (await this.client.post(
      `/api/v1/organizations/${encodeURIComponent(organizationId)}/github/imports`,
      {
        installationRecordId,
        repositoryId,
        name,
        ...(branch ? { branch } : {})
      }
    )).data;
  }
  async getOrganizationProjectBinding(organizationId: string, projectId: string): Promise<{
    binding: null | {
      id: string;
      installationRecordId: string;
      repositoryId: string;
      owner: string;
      name: string;
      selectedBranch?: string | null;
      defaultBranch?: string | null;
      status: string;
    };
  }> {
    return (await this.client.get(`/api/v1/organizations/${encodeURIComponent(organizationId)}/projects/${encodeURIComponent(projectId)}/github-repository`)).data;
  }
  async bindOrganizationProjectRepository(
    organizationId: string,
    projectId: string,
    installationRecordId: string,
    repositoryId: string,
    branch?: string
  ): Promise<unknown> {
    return (await this.client.put(
      `/api/v1/organizations/${encodeURIComponent(organizationId)}/projects/${encodeURIComponent(projectId)}/github-repository`,
      branch ? { installationRecordId, repositoryId, branch } : { installationRecordId, repositoryId }
    )).data;
  }
  async updateOrganizationProjectRepositoryBranch(
    organizationId: string,
    projectId: string,
    branch: string
  ): Promise<{
    binding: {
      id: string;
      installationRecordId: string;
      repositoryId: string;
      owner: string;
      name: string;
      selectedBranch: string | null;
      defaultBranch: string | null;
      status: string;
    };
    changed: boolean;
  }> {
    return (await this.client.patch(
      `/api/v1/organizations/${encodeURIComponent(organizationId)}/projects/${encodeURIComponent(projectId)}/github-repository`,
      { branch }
    )).data;
  }
  async disconnectOrganizationProjectRepository(organizationId: string, projectId: string): Promise<unknown> {
    return (await this.client.delete(`/api/v1/organizations/${encodeURIComponent(organizationId)}/projects/${encodeURIComponent(projectId)}/github-repository`)).data;
  }
}

export function getErrorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof AxiosError) return error.message;
  return error instanceof Error ? error.message : "The request failed. Please try again.";
}
