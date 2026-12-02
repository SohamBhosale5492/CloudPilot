export type DeploymentEnvironment =
  | "local_computer"
  | "docker"
  | "kubernetes"
  | "aws"
  | "gcp"
  | "azure"
  | "other_cloud"
  | "private_vm"
  | "not_deployed";

export type RuntimeConnectionMode = "direct" | "connector";
export type MonitoringSetupStatus = "has_monitoring" | "needs_monitoring";

export type ConnectionTestStatus =
  | "not_configured"
  | "connection_successful"
  | "authentication_required"
  | "unreachable"
  | "network_policy_blocked"
  | "unexpected_response"
  | "connected_no_recent_telemetry"
  | "runtime_verified";

export interface TargetConnectionTestResult {
  targetKey: string;
  signal: "health" | "metric" | "log" | "trace" | "alert";
  url?: string;
  status: ConnectionTestStatus;
  httpStatus?: number;
  message: string;
  checkedAt: string;
}

export interface ProjectRuntimeSetup {
  deploymentEnvironment: DeploymentEnvironment;
  connectionMode: RuntimeConnectionMode;
  monitoringStatus: MonitoringSetupStatus;
  lastConnectionTests: Record<string, TargetConnectionTestResult>;
  updatedAt: string | null;
}

export interface RuntimeConnectorSummary {
  id: string;
  projectId: string;
  name: string;
  environment: string;
  status: "pending_enrollment" | "active" | "revoked";
  online: boolean;
  credentialPrefix: string | null;
  approvedTargets: string[];
  lastSeenAt: string | null;
  connectorVersion: string | null;
  enrollmentExpiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface RuntimeSetupResponse {
  setup: ProjectRuntimeSetup;
  connectors: RuntimeConnectorSummary[];
}

export interface GeneratedArtifactFile {
  path: string;
  language: "yaml" | "env" | "markdown";
  description: string;
  content: string;
}

export interface MonitoringArtifactBundle {
  projectName: string;
  portConflicts: string[];
  files: GeneratedArtifactFile[];
  validatedYamlCount: number;
}
