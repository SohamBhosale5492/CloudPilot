export interface Page<T> {
  items: T[];
  nextCursor?: string;
  hasMore: boolean;
}

export interface WorkerOperationalStatus {
  enabled: boolean;
  state: "idle" | "polling" | "executing" | "error" | "draining" | "disabled" | "stopped" | "unavailable";
  lastPollAt: string | null;
  observedAt: string | null;
}

export interface Project {
  id: string;
  tenantId: string;
  organizationId?: string | null;
  name: string;
  repositoryUrl: string | null;
  expectedModel: unknown;
  targetConfig: unknown;
  archivedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ExpectedObservabilityModel {
  schemaVersion: "cloudpilot.expected-observability.v1";
  serviceId: string;
  requirements: Array<{
    id: string;
    signal: "metric" | "log" | "trace" | "health" | "alert";
    [key: string]: unknown;
  }>;
}

export interface ProjectTargetConfig {
  prometheusBaseUrl?: string;
  healthBaseUrl?: string;
  serviceHealthUrls?: Record<string, string>;
  traceBackendUrl?: string;
  logBackendUrl?: string;
  logServiceLabel?: string;
  alertBackendUrl?: string;
  metricConfigs?: Record<string, {
    serviceName: string;
    route: string;
    method?: string;
    minimumCount: number;
    maxEvidenceAgeMs: number;
  }>;
}

export type ScanStatus = "pending" | "running" | "completed" | "failed";
export interface ProjectDeletionSummary {
  projectId: string;
  projectName: string;
  canDelete: boolean;
  blockedReason: string | null;
  blockedCode: string | null;
  counts: {
    scans: number;
    findings: number;
    remediations: number;
    remediationExecutions: number;
    repositoryBindings: number;
    discoverySnapshots: number;
    runtimeSetups: number;
    runtimeConnectors: number;
    adoptions: number;
  };
}

export interface Scan {
  id: string;
  tenantId: string;
  projectId: string;
  recordOrigin?: "execution" | "organization_adoption" | null;
  sourceScanId?: string | null;
  status: ScanStatus;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  error: string | null;
  attemptCount: number;
}

export type FindingOutcome = "pass" | "gap" | "unknown" | "inconclusive";
export type FindingSignal = "metric" | "health" | "log" | "trace" | "alert";
export interface Finding {
  id: string;
  tenantId: string;
  projectId: string;
  scanId: string;
  requirementId: string;
  ruleId: string;
  ruleVersion: string;
  signal: FindingSignal;
  outcome: FindingOutcome;
  expected: string;
  observed: string;
  reason: string;
  evidenceJson: unknown;
  createdAt: string;
}

export interface AuditEvent {
  id: string;
  tenantId: string;
  projectId: string | null;
  actorId: string;
  action: string;
  resourceType: string;
  resourceId: string;
  metadataJson: unknown;
  createdAt: string;
}

export type RemediationStatus = "pending" | "running" | "open" | "merged" | "closed" | "failed";
export interface Remediation {
  id: string;
  projectId: string;
  scanId: string;
  findingId: string;
  status: RemediationStatus;
  branchName: string | null;
  prNumber: number | null;
  prUrl: string | null;
  patchSummary: string | null;
  errorMessage: string | null;
  retriesLeft: number;
  nextAttemptAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ProposalApprovalState = "pending" | "approved" | "rejected" | "invalidated";
export interface RemediationProposal {
  id: string;
  organizationId: string;
  projectId: string;
  findingId: string;
  repositoryBindingId: string;
  githubRepositoryId: string;
  planHash: string;
  plan: unknown;
  approvalState: ProposalApprovalState;
  status: string;
  prDeliveryStatus?: string;
  findingResolution?: {
    status: "resolved" | "unresolved" | "unverified";
    resolvedScanId: string | null;
    latestScanId: string | null;
    latestOutcome: string | null;
    verifiedAt: string | null;
  };
  approvedByIdentityUserId: string | null;
  approvedAt: string | null;
  rejectedByIdentityUserId: string | null;
  rejectedAt: string | null;
  executionArtifact: { artifactHash: string; filePath: string; baseRef: string; baseCommitSha: string; operation?: "create" | "update"; pullRequestMode?: "regular" | "draft"; resumePullRequest?: { branchName: string; commitSha: string }; diffPreview?: { format: "unified"; filePath: string; operation: "create" | "update"; addedLines: number; removedLines: number; unifiedDiff: string; truncated: boolean } } | null;
  approvedArtifactHash: string | null;
  invalidatedAt: string | null;
  invalidationReason?: string | null;
  archivedAt?: string | null;
  createdAt: string;
  permissions?: { prepareArtifact: boolean; approve: boolean; cancel?: boolean; archive?: boolean };
  execution?: null | {
    id: string;
    reconciliationOutcome?: string | null;
    status: string;
  prDeliveryStatus?: string;
  findingResolution?: {
    status: "resolved" | "unresolved" | "unverified";
    resolvedScanId: string | null;
    latestScanId: string | null;
    latestOutcome: string | null;
    verifiedAt: string | null;
  }; stage: string | null; attemptNumber: number; commitSha: string | null; branchName: string | null;
    pullRequestNumber: number | null; pullRequestUrl: string | null; failureCode: string | null; updatedAt: string;
  };
}

export interface GitHubInstallationSummary {
  id: string;
  accountLogin: string;
  accountType: string;
  status: "active" | "suspended" | "revoked" | "disconnected" | string;
  connectedAt?: string;
  disconnectedAt?: string;
}

export interface GitHubPendingApprovalRequest {
  id: string;
  requestedAt: string;
  expiresAt: string;
}

export interface GitHubInstallationRepository {
  id: string;
  owner?: string;
  name?: string;
  fullName: string;
  private: boolean;
  defaultBranch?: string | null;
  archived: boolean;
  disabled: boolean;
}

export interface GitHubRepositoryBranch {
  name: string;
  protected: boolean;
  isDefault: boolean;
  commitSha: string | null;
}

export interface HealthResponse {
  status: "ok" | "ready" | "unready";
}
