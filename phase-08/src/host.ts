import { PrismaClient } from "@prisma/client";
import { isIP } from "node:net";
import { randomUUID } from "node:crypto";
import { assertExecutionArtifactImmutabilityTrigger, type ExecutionArtifactTriggerCatalogRow } from "./db/execution-artifact-integrity.js";
import { CloudPilotApiServer } from "../../phase-06/src/api/server.js";
import type { AuthenticatedRouteExtension, PublicRouteExtension } from "../../phase-06/src/api/server.js";
import { JwtVerifierConfig } from "../../phase-06/src/auth/jwt-verifier.js";
import { BoundedScanRunner } from "../../phase-06/src/jobs/scan-runner.js";
import { resolveTelemetryNetworkPolicyFromEnv } from "../../phase-01/demo-service/src/telemetry-network-policy.js";
import {
  resolveAuthConfigurationFromEnvironment,
  type AuthProviderEnvironment,
  type ResolvedAuthConfiguration
} from "./auth/auth-providers.js";
import { GITHUB_OAUTH_ISSUER } from "./auth/github-oauth-client.js";
import { DatabaseSessionService } from "./auth/session-service.js";
import { GitHubAccountProvisioningService } from "./identity/github-provisioning-service.js";
import { PublicAuthApiRoutes } from "./api/auth-routes.js";
import { RemediationProposalApiRoutes } from "./api/remediation-proposal-api.js";
import { RemediationReconciliationApiRoutes } from "./api/remediation-reconciliation-api.js";
import { PrismaResourceLifecycleService, ResourceLifecycleApiRoutes } from "./api/resource-lifecycle-api.js";
import { PrismaRemediationProposalRepository } from "./api/remediation-proposal-repo.js";
import { IdentityOrganizationApiRoutes } from "./api/identity-organization-api.js";
import { OrganizationAuthorizationApiRoutes } from "./api/organization-authorization-api.js";
import { ArchitectureApiRoutes, PrismaArchitectureProjectStore } from "./api/architecture-api.js";
import { PublicConnectorApiRoutes, RuntimeSetupApiRoutes } from "./api/runtime-setup-api.js";
import { PrismaConnectorTelemetryBridge, RuntimeConnectorService } from "./runtime/connector-service.js";
import { PrismaIdentityResolver } from "./identity/identity-resolver.js";
import { PrismaOrganizationService } from "./organizations/organization-service.js";
import { PrismaOrganizationAuthorizationService } from "./organizations/authorization-service.js";
import { PrismaProjectAdoptionService } from "./organizations/project-adoption-service.js";
import { PrismaWorkspaceAuthorizationService } from "./organizations/workspace-authorization.js";
import { RemediationJobRepository } from "./jobs/remediation-repo.js";
import { PrismaRemediationExecutionLifecycle } from "./jobs/remediation-execution-lifecycle.js";
import { GitHubRepositoryApiRoutes, PrismaGitHubRepositoryStore } from "./api/github-repository-api.js";
import { GitHubConnectIntentApiRoutes } from "./api/github-connect-intent-api.js";
import { GitHubInstallationCallbackApiRoutes } from "./api/github-installation-callback-api.js";
import {
  DEFAULT_GITHUB_CONNECT_INTENT_TTL_SECONDS,
  GitHubConnectIntentService,
  isValidGitHubAppSlug,
  MAX_GITHUB_CONNECT_INTENT_TTL_SECONDS,
  MIN_GITHUB_CONNECT_INTENT_TTL_SECONDS,
  PrismaGitHubConnectIntentStore
} from "./github/connect-intent.js";
import { EnvironmentGitHubAppCredentialProvider, type GitHubAppCredentialProvider } from "./github/credential-provider.js";
import { GitHubAppTokenService } from "./github/app-token-service.js";
import { GitHubExecutionCapabilityService } from "./github/github-execution-capability.js";
import { ContentsReadInstallationTokenService } from "./github/contents-read-token-service.js";
import { GitHubAppProjectOnboardingReader } from "./github/repository-onboarding-reader.js";
import { GitHubTrustedRepositorySnapshotReader } from "./github/trusted-repository-snapshot-reader.js";
import { RemediationExecutionArtifactPreparationService } from "./remediation/execution-artifact-preparation.js";
import { TrustedClaimExecutionContextService } from "./remediation/trusted-claim-execution-context.js";
import { RemediationExecutionPersistenceService } from "./remediation/remediation-execution-persistence.js";
import { PrismaRemediationExecutionAuthorizationRepository, RemediationExecutionAuthorizationService } from "./remediation/execution-authorization.js";
import { ArtifactOnlyGitHubWriter } from "./remediation/artifact-only-github-writer.js";
import { ArtifactOnlyGitHubDraftPrPublisher } from "./remediation/artifact-only-github-draft-pr-publisher.js";
import { ArtifactOnlyExecutionOrchestrator } from "./remediation/artifact-only-execution-orchestrator.js";
import { ArtifactOnlyExecutionRecoveryService } from "./remediation/artifact-only-execution-recovery.js";
import { ArtifactOnlyRemediationWorker } from "./jobs/artifact-only-remediation-worker.js";
import { WorkerStatusApiRoutes } from "./api/worker-status-api.js";
import { GitHubAppInstallationVerifier } from "./github/installation-verifier.js";
import { GitHubInstallationCallbackService, PrismaGitHubInstallationCallbackStore } from "./github/installation-callback.js";
import { GitHubAppUserOAuthClient, readGitHubAppOAuthConfigFromEnv } from "./github/app-user-oauth.js";
import { PrismaGitHubInstallationLifecycleStore } from "./github/installation-lifecycle.js";
import { GitHubWebhookApiRoutes } from "./api/github-webhook-api.js";
import { WorkspaceGitHubImportService } from "./organizations/workspace-github-import-service.js";
import { WorkspaceGitHubImportApi } from "./api/workspace-github-import-api.js";
import { GitHubInstallationRepositoryClient, MetadataInstallationTokenService, PrismaInstallationDiscoveryAuthorization } from "./github/repository-discovery.js";
import { GitHubInstallationRepositoriesApi } from "./api/github-installation-repositories-api.js";
import { ProjectGitHubBindingApi } from "./api/project-github-binding-api.js";
import { ProjectGitHubBindingService } from "./organizations/project-github-binding-service.js";
import {
  PrismaGitHubRepositoryBindingResolver,
  PrismaTrustedOrganizationGitHubAuthorizationService,
  type TrustedOrganizationGitHubAuthorizationService
} from "./github/organization-authorization-contract.js";

export interface HostEnvironment extends AuthProviderEnvironment {
  DATABASE_URL?: string;
  GITHUB_TOKEN?: string;
  GITHUB_API_BASE_URL?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_SLUG?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_APP_WEBHOOK_SECRET?: string;
  GITHUB_APP_CLIENT_ID?: string;
  GITHUB_APP_CLIENT_SECRET?: string;
  GITHUB_APP_OAUTH_REDIRECT_URI?: string;
  CLOUDPILOT_GITHUB_CONNECT_INTENT_TTL_SECONDS?: string;
  CLOUDPILOT_ENABLE_REMEDIATION_WORKER?: string;
  CLOUDPILOT_WORKER_STOP_FILE?: string;
  CLOUDPILOT_WORKER_PAUSE_FILE?: string;
  CLOUDPILOT_IDENTITY_PROVISIONING_ENABLED?: string;
  CLOUDPILOT_ORGANIZATION_CREATION_ENABLED?: string;
  CLOUDPILOT_MAX_ORGANIZATIONS_PER_USER?: string;
  CLOUDPILOT_TELEMETRY_NETWORK_MODE?: string;
  CLOUDPILOT_TELEMETRY_ALLOWED_LOCAL_TARGETS?: string;
  CLOUDPILOT_TELEMETRY_ALLOWED_PRIVATE_TARGETS?: string;
  CLOUDPILOT_TELEMETRY_ALLOWED_PUBLIC_PORTS?: string;
  PORT?: string;
  HOST?: string;
  NODE_ENV?: string;
}

export interface HostDatabaseLifecycle {
  connect(): Promise<void>;
  verify(): Promise<void>;
  disconnect(): Promise<void>;
}

export interface HostApiLifecycle {
  start(port: number, host?: string): Promise<number>;
  stop(): Promise<void>;
}

export class CloudPilotApplicationHost {
  private startTask: Promise<number> | null = null;
  private stopTask: Promise<void> | null = null;
  private cleanupTask: Promise<void> | null = null;

  constructor(
    private readonly database: HostDatabaseLifecycle,
    private readonly api: HostApiLifecycle,
    readonly port: number,
    readonly remediationWorkerEnabled: boolean,
    readonly bindAddress = "127.0.0.1",
    readonly githubAppCredentialProvider: GitHubAppCredentialProvider = new EnvironmentGitHubAppCredentialProvider(),
    readonly githubAppTokenService: GitHubAppTokenService = new GitHubAppTokenService(githubAppCredentialProvider),
    readonly githubOrganizationAuthorizationService: TrustedOrganizationGitHubAuthorizationService | null = null,
    readonly remediationArtifactPreparationService: RemediationExecutionArtifactPreparationService | null = null,
    readonly remediationExecutionAuthorizationService: RemediationExecutionAuthorizationService | null = null,
    readonly githubExecutionCapabilityService: GitHubExecutionCapabilityService | null = null,
    readonly trustedClaimExecutionContextService: TrustedClaimExecutionContextService | null = null,
    readonly remediationExecutionPersistenceService: RemediationExecutionPersistenceService | null = null,
    readonly artifactOnlyExecutionOrchestrator: ArtifactOnlyExecutionOrchestrator | null = null,
    readonly artifactOnlyExecutionRecoveryService: ArtifactOnlyExecutionRecoveryService | null = null,
    readonly artifactOnlyRemediationWorker: ArtifactOnlyRemediationWorker | null = null
  ) {}

  start(): Promise<number> {
    if (this.stopTask) return Promise.reject(new Error("CloudPilot host has already been stopped."));
    if (this.startTask) return this.startTask;
    if (this.remediationWorkerEnabled) return Promise.reject(new Error("Start the enabled remediation worker with the dedicated worker entry point."));
    this.startTask = this.startInternal(false);
    return this.startTask;
  }

  startWorkerOnly(): Promise<number> {
    if (this.stopTask) return Promise.reject(new Error("CloudPilot host has already been stopped."));
    if (this.startTask) return this.startTask;
    if (!this.remediationWorkerEnabled) return Promise.reject(new Error("Remediation worker requires explicit deployment enablement."));
    this.startTask = this.startInternal(true);
    return this.startTask;
  }

  stop(): Promise<void> {
    if (this.stopTask) return this.stopTask;
    this.stopTask = (async () => {
      if (this.startTask) {
        try { await this.startTask; } catch { /* startup already performed cleanup */ }
      }
      await this.cleanup();
    })();
    return this.stopTask;
  }

  private async startInternal(workerOnly: boolean): Promise<number> {
    try {
      await this.database.connect();
      await this.database.verify();
      if (workerOnly) {
        if (!this.artifactOnlyRemediationWorker) throw new Error("Approved-artifact worker composition is unavailable.");
        await this.githubAppCredentialProvider.getAppAuthenticationCredentials();
      }
      if (workerOnly) {
        this.artifactOnlyRemediationWorker!.start(`cloudpilot:${randomUUID()}`);
        return 0;
      }
      return await this.api.start(this.port, this.bindAddress);
    } catch (cause) {
      try {
        await this.cleanup();
      } catch (cleanupError) {
        throw new AggregateError([cause, cleanupError], "CloudPilot startup failed and cleanup was incomplete.");
      }
      throw new Error("CloudPilot host startup failed; verify database connectivity, schema, and runtime configuration.", { cause });
    }
  }

  private cleanup(): Promise<void> {
    if (this.cleanupTask) return this.cleanupTask;
    this.cleanupTask = (async () => {
      let firstError: unknown;
      try { await this.artifactOnlyRemediationWorker?.stop?.(); } catch (error) { firstError = error; }
      try { await this.api.stop(); } catch (error) { firstError ??= error; }
      try { await this.database.disconnect(); } catch (error) { firstError ??= error; }
      if (firstError) throw firstError;
    })();
    return this.cleanupTask;
  }
}

function requiredDatabaseUrl(value: string | undefined): string {
  if (!value || value !== value.trim()) throw new Error("DATABASE_URL is required and must be a PostgreSQL URL.");
  try {
    const url = new URL(value);
    if (!(url.protocol === "postgres:" || url.protocol === "postgresql:") || !url.hostname || !url.pathname.slice(1)) {
      throw new Error();
    }
    return value;
  } catch {
    throw new Error("DATABASE_URL is required and must be a PostgreSQL URL.");
  }
}

function requiredPort(value: string | undefined): number {
  if (value === undefined || value === "") return 3000;
  if (!/^(?:0|[1-9]\d*)$/.test(value)) throw new Error("PORT must be an integer from 0 through 65535.");
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port > 65535) throw new Error("PORT must be an integer from 0 through 65535.");
  return port;
}

function requiredBindAddress(value: string | undefined): string {
  const address = value ?? "127.0.0.1";
  if (isIP(address) === 0) throw new Error("HOST must be an IPv4 or IPv6 address.");
  return address;
}

function optionalBoolean(value: string | undefined, name: string, defaultValue: boolean): boolean {
  if (value === undefined) return defaultValue;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${name} must be 'true' or 'false'.`);
}

function organizationLimit(value: string | undefined): number {
  if (value === undefined) return 5;
  if (!/^(?:[1-9]\d*)$/.test(value)) throw new Error("CLOUDPILOT_MAX_ORGANIZATIONS_PER_USER must be an integer from 1 through 100.");
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit > 100) {
    throw new Error("CLOUDPILOT_MAX_ORGANIZATIONS_PER_USER must be an integer from 1 through 100.");
  }
  return limit;
}

function githubAppSlug(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (!isValidGitHubAppSlug(value)) throw new Error("GITHUB_APP_SLUG must be a lowercase GitHub App slug (letters, numbers, and internal hyphens only).");
  return value;
}

function githubConnectIntentLifetimeSeconds(value: string | undefined): number {
  if (value === undefined) return DEFAULT_GITHUB_CONNECT_INTENT_TTL_SECONDS;
  if (!/^[1-9]\d*$/.test(value)) {
    throw new Error(`CLOUDPILOT_GITHUB_CONNECT_INTENT_TTL_SECONDS must be an integer from ${MIN_GITHUB_CONNECT_INTENT_TTL_SECONDS} through ${MAX_GITHUB_CONNECT_INTENT_TTL_SECONDS}.`);
  }
  const seconds = Number(value);
  if (!Number.isSafeInteger(seconds) || seconds < MIN_GITHUB_CONNECT_INTENT_TTL_SECONDS || seconds > MAX_GITHUB_CONNECT_INTENT_TTL_SECONDS) {
    throw new Error(`CLOUDPILOT_GITHUB_CONNECT_INTENT_TTL_SECONDS must be an integer from ${MIN_GITHUB_CONNECT_INTENT_TTL_SECONDS} through ${MAX_GITHUB_CONNECT_INTENT_TTL_SECONDS}.`);
  }
  return seconds;
}

function isResolvedAuthConfiguration(
  value: JwtVerifierConfig | ResolvedAuthConfiguration
): value is ResolvedAuthConfiguration {
  return "acceptedIssuers" in value && "session" in value;
}

function validateJwtConfig(config: JwtVerifierConfig): void {
  if (!config || typeof config.expectedIssuer !== "string" || !config.expectedIssuer.trim() ||
      typeof config.expectedAudience !== "string" || !config.expectedAudience.trim()) {
    throw new Error("A configured JWT issuer and audience are required.");
  }
  if ("publicKeyOrSecret" in config && typeof config.publicKeyOrSecret === "string" && !config.publicKeyOrSecret.trim()) {
    throw new Error("A JWT verification key is required.");
  }
}

/**
 * Composition example for the current infrastructure-only repository. No module
 * starts itself: callers must explicitly call host.start() and host.stop().
 */
export function createCloudPilotHostFromEnvironment(
  authInput: JwtVerifierConfig | ResolvedAuthConfiguration,
  env: HostEnvironment = process.env as HostEnvironment
): CloudPilotApplicationHost {
  let resolvedAuth: ResolvedAuthConfiguration;
  if (isResolvedAuthConfiguration(authInput)) {
    if (authInput.jwtConfig) validateJwtConfig(authInput.jwtConfig);
    if (!authInput.jwtConfig && !authInput.githubOAuth) {
      throw new Error("At least one authentication provider (Microsoft Entra OIDC or GitHub OAuth) must be configured.");
    }
    resolvedAuth = authInput;
  } else {
    validateJwtConfig(authInput);
    const hasCustomGitHub = Boolean(env.GITHUB_OAUTH_CLIENT_ID || env.GITHUB_OAUTH_CLIENT_SECRET || env.GITHUB_OAUTH_CALLBACK_URL);
    if (hasCustomGitHub) {
      const envAuth = resolveAuthConfigurationFromEnvironment(env);
      resolvedAuth = {
        ...envAuth,
        jwtConfig: authInput,
        acceptedIssuers: new Set([authInput.expectedIssuer, ...(envAuth.githubOAuth ? [GITHUB_OAUTH_ISSUER] : [])]),
        primaryIssuer: authInput.expectedIssuer
      };
    } else {
      const isProduction = env.NODE_ENV?.trim().toLowerCase() === "production";
      resolvedAuth = {
        jwtConfig: authInput,
        githubSelfServiceProvisioningEnabled: false,
        acceptedIssuers: new Set([authInput.expectedIssuer]),
        primaryIssuer: authInput.expectedIssuer,
        session: {
          ttlSeconds: 8 * 60 * 60,
          cookieSecure: isProduction,
          allowedOrigins: isProduction ? [] : ["http://localhost:5173", "http://127.0.0.1:5173"],
          frontendBaseUrl: isProduction ? "" : "http://localhost:5173"
        }
      };
    }
  }

  const databaseUrl = requiredDatabaseUrl(env.DATABASE_URL);
  const rawWorkerFlag = env.CLOUDPILOT_ENABLE_REMEDIATION_WORKER;
  if (rawWorkerFlag !== undefined && rawWorkerFlag !== "true" && rawWorkerFlag !== "false") {
    throw new Error("CLOUDPILOT_ENABLE_REMEDIATION_WORKER must be 'true' or 'false'.");
  }
  const workerEnabled = rawWorkerFlag === "true";
  const allowIdentityProvisioning = optionalBoolean(
    env.CLOUDPILOT_IDENTITY_PROVISIONING_ENABLED,
    "CLOUDPILOT_IDENTITY_PROVISIONING_ENABLED",
    false
  );
  const organizationCreationEnabled = optionalBoolean(
    env.CLOUDPILOT_ORGANIZATION_CREATION_ENABLED,
    "CLOUDPILOT_ORGANIZATION_CREATION_ENABLED",
    env.NODE_ENV === "development"
  );
  const perUserOrganizationLimit = organizationLimit(env.CLOUDPILOT_MAX_ORGANIZATIONS_PER_USER);
  const configuredGitHubAppSlug = githubAppSlug(env.GITHUB_APP_SLUG);
  const connectIntentLifetimeSeconds = githubConnectIntentLifetimeSeconds(env.CLOUDPILOT_GITHUB_CONNECT_INTENT_TTL_SECONDS);
  const port = requiredPort(env.PORT);
  const bindAddress = requiredBindAddress(env.HOST);
  const telemetryNetworkPolicy = resolveTelemetryNetworkPolicyFromEnv(env);
  const expectedIssuer = resolvedAuth.primaryIssuer;
  const acceptedIssuers = resolvedAuth.acceptedIssuers;

  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  const publicRouteExtensions: PublicRouteExtension[] = [];
  const routeExtensions: AuthenticatedRouteExtension[] = [];
  const sessionService = new DatabaseSessionService(prisma, resolvedAuth.session);
  const githubProvisioningService = new GitHubAccountProvisioningService(prisma);
  publicRouteExtensions.push(new PublicAuthApiRoutes({
    prisma,
    authConfig: resolvedAuth,
    sessionService,
    provisioningService: githubProvisioningService
  }));

  routeExtensions.push(new WorkerStatusApiRoutes());
  const identityResolver = new PrismaIdentityResolver(prisma);
  const organizationAuthorization = new PrismaOrganizationAuthorizationService(prisma);
  const workspaceAuthorization = new PrismaWorkspaceAuthorizationService(prisma, identityResolver, {
    expectedIssuer,
    acceptedIssuers,
    allowFirstUseProvisioning: allowIdentityProvisioning
  });
  const githubAppCredentialProvider = new EnvironmentGitHubAppCredentialProvider(env);
  const githubAppTokenService = new GitHubAppTokenService(githubAppCredentialProvider);
  const githubAppOAuthConfig = readGitHubAppOAuthConfigFromEnv(env);
  const githubAppUserOAuthClient = githubAppOAuthConfig ? new GitHubAppUserOAuthClient(githubAppOAuthConfig) : undefined;
  const discoveryTokens = new MetadataInstallationTokenService(githubAppCredentialProvider);
  const contentsReadTokens = new ContentsReadInstallationTokenService(githubAppCredentialProvider);
  const installationVerifier = new GitHubAppInstallationVerifier(githubAppCredentialProvider);
  const installationLifecycle = new PrismaGitHubInstallationLifecycleStore(prisma, [
    githubAppTokenService,
    discoveryTokens,
    contentsReadTokens
  ]);
  publicRouteExtensions.push(new GitHubWebhookApiRoutes(githubAppCredentialProvider, installationLifecycle));
  const runtimeConnectors = new RuntimeConnectorService(prisma);
  publicRouteExtensions.push(new PublicConnectorApiRoutes(runtimeConnectors));
  routeExtensions.push(new RuntimeSetupApiRoutes(prisma, runtimeConnectors, workspaceAuthorization, telemetryNetworkPolicy));
  routeExtensions.push(new IdentityOrganizationApiRoutes(
    identityResolver,
    new PrismaOrganizationService(prisma),
    {
      expectedIssuer,
      acceptedIssuers,
      allowFirstUseProvisioning: allowIdentityProvisioning,
      organizationCreationEnabled,
      perUserOrganizationLimit
    }
  ));
  routeExtensions.push(new OrganizationAuthorizationApiRoutes(
    identityResolver,
    organizationAuthorization,
    new PrismaProjectAdoptionService(prisma),
    { expectedIssuer, acceptedIssuers, allowFirstUseProvisioning: allowIdentityProvisioning }
  ));
  routeExtensions.push(new GitHubConnectIntentApiRoutes(
    identityResolver,
    organizationAuthorization,
    new GitHubConnectIntentService(new PrismaGitHubConnectIntentStore(prisma), {
      appSlug: configuredGitHubAppSlug,
      lifetimeSeconds: connectIntentLifetimeSeconds
    }),
    { expectedIssuer, acceptedIssuers, allowFirstUseProvisioning: allowIdentityProvisioning }
  ));
  const callbackService = new GitHubInstallationCallbackService(
    new PrismaGitHubInstallationCallbackStore(prisma, organizationAuthorization),
    organizationAuthorization,
    installationVerifier,
    undefined,
    githubAppUserOAuthClient,
    installationLifecycle
  );
  routeExtensions.push(new GitHubInstallationCallbackApiRoutes(identityResolver, callbackService, {
    expectedIssuer,
    acceptedIssuers,
    allowFirstUseProvisioning: allowIdentityProvisioning
  }));
  const discoveryClient = new GitHubInstallationRepositoryClient(discoveryTokens, undefined, undefined, contentsReadTokens);
  routeExtensions.push(new GitHubInstallationRepositoriesApi(
    identityResolver,
    new PrismaInstallationDiscoveryAuthorization(prisma),
    discoveryClient,
    {
      expectedIssuer,
      acceptedIssuers,
      allowFirstUseProvisioning: allowIdentityProvisioning,
      verifier: installationVerifier,
      lifecycle: installationLifecycle
    }
  ));
  routeExtensions.push(new ProjectGitHubBindingApi(
    identityResolver,
    new ProjectGitHubBindingService(prisma, discoveryClient),
    { expectedIssuer, acceptedIssuers, allowFirstUseProvisioning: allowIdentityProvisioning }
  ));
  routeExtensions.push(new WorkspaceGitHubImportApi(
    identityResolver,
    new WorkspaceGitHubImportService(prisma, discoveryClient, installationVerifier, installationLifecycle),
    { expectedIssuer, acceptedIssuers, allowFirstUseProvisioning: allowIdentityProvisioning }
  ));
  const onboardingReader = new GitHubAppProjectOnboardingReader(prisma, contentsReadTokens, identityResolver, expectedIssuer, undefined, undefined, acceptedIssuers);
  routeExtensions.push(new ResourceLifecycleApiRoutes(
    new PrismaResourceLifecycleService(prisma, identityResolver, expectedIssuer, acceptedIssuers)
  ));
  routeExtensions.push(new ArchitectureApiRoutes(
    new PrismaArchitectureProjectStore(prisma),
    undefined,
    undefined,
    onboardingReader,
    workspaceAuthorization,
    telemetryNetworkPolicy
  ));
  // Repository metadata routes are available independently of worker execution.
  routeExtensions.push(new GitHubRepositoryApiRoutes(new PrismaGitHubRepositoryStore(prisma), workspaceAuthorization));
  // Human proposal review remains available with execution disabled; only the
  // explicit host worker flag activates the approved-artifact execution path.
  const trustedSnapshotReader = new GitHubTrustedRepositorySnapshotReader(
    prisma,
    contentsReadTokens
  );
  const proposalRepository = new PrismaRemediationProposalRepository(prisma, trustedSnapshotReader);
  const artifactPreparationService = new RemediationExecutionArtifactPreparationService(
    proposalRepository, identityResolver, expectedIssuer, acceptedIssuers
  );
  const executionAuthorizationService = new RemediationExecutionAuthorizationService(
    identityResolver, new PrismaRemediationExecutionAuthorizationRepository(prisma), trustedSnapshotReader,
    expectedIssuer, undefined, acceptedIssuers
  );
  const trustedClaimExecutionContextService = new TrustedClaimExecutionContextService(prisma);
  const githubExecutionCapabilityService = new GitHubExecutionCapabilityService(
    trustedClaimExecutionContextService,
    githubAppTokenService
  );
  const remediationExecutionPersistenceService = new RemediationExecutionPersistenceService(prisma);
  const artifactWriter = new ArtifactOnlyGitHubWriter(githubExecutionCapabilityService);
  const draftPrPublisher = new ArtifactOnlyGitHubDraftPrPublisher(githubExecutionCapabilityService);
  const artifactExecutionOrchestrator = new ArtifactOnlyExecutionOrchestrator(
    trustedClaimExecutionContextService,
    githubExecutionCapabilityService,
    artifactWriter,
    draftPrPublisher,
    remediationExecutionPersistenceService
  );
  const artifactExecutionRecoveryService = new ArtifactOnlyExecutionRecoveryService(
    remediationExecutionPersistenceService,
    trustedClaimExecutionContextService,
    githubExecutionCapabilityService,
    artifactWriter,
    draftPrPublisher
  );
  const executionLifecycle = new PrismaRemediationExecutionLifecycle(
    trustedClaimExecutionContextService, remediationExecutionPersistenceService
  );
  const remediationJobRepository = new RemediationJobRepository(prisma, executionLifecycle);
  const artifactRemediationWorker = new ArtifactOnlyRemediationWorker(
    remediationJobRepository,
    artifactExecutionOrchestrator,
    {
      autoStart: false,
      onError: (stage) => process.stderr.write(`CloudPilot artifact worker ${stage} operation failed; durable lease fencing remains active.\n`)
    }
  );

  routeExtensions.push(new RemediationProposalApiRoutes(
    identityResolver,
    proposalRepository,
    { expectedIssuer, acceptedIssuers },
    artifactPreparationService
  ));
  routeExtensions.push(new RemediationReconciliationApiRoutes(
    identityResolver,
    remediationExecutionPersistenceService,
    prisma,
    { expectedIssuer, acceptedIssuers }
  ));
  const api = new CloudPilotApiServer({
    prisma,
    ...(resolvedAuth.jwtConfig ? { jwtConfig: resolvedAuth.jwtConfig } : {}),
    ...(resolvedAuth.githubOAuth ? { sessionAuthenticator: sessionService } : {}),
    allowedOrigins: resolvedAuth.session.allowedOrigins,
    scanRunner: new BoundedScanRunner(prisma, {
      autoStart: false,
      telemetryNetworkPolicy,
      connectorBridge: new PrismaConnectorTelemetryBridge(prisma, runtimeConnectors)
    }),
    telemetryNetworkPolicy,
    publicRouteExtensions,
    routeExtensions,
    workspaceAuthorizer: workspaceAuthorization,
    requireWorkspaceAuthorizer: true
  });
  const database: HostDatabaseLifecycle = {
    connect: () => prisma.$connect(),
    verify: async () => {
      const requiredTables = [
        "tenants", "users", "projects", "scans", "findings", "audit_events",
        "identity_users", "external_identities", "organizations", "organization_members", "organization_audit_events",
        "github_connect_intents", "organization_github_installations", "remediations",
        "remediation_executions", "remediation_execution_events"
      ];
      for (const table of requiredTables) {
        const found = await prisma.$queryRaw<Array<{ table_name: string | null }>>`
          SELECT to_regclass(${`public.${table}`})::text AS table_name
        `;
        if (!found[0]?.table_name) throw new Error("Required CloudPilot database schema is missing.");
      }
      const approvalColumns = await prisma.$queryRaw<Array<{ column_name: string }>>`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'remediations'
          AND column_name IN (
            'requested_by_identity_user_id', 'repository_binding_id', 'github_repository_id', 'plan_hash', 'plan_snapshot',
            'execution_artifact', 'execution_artifact_hash', 'approved_artifact_hash',
            'approval_state', 'approved_by_identity_user_id', 'approved_at', 'rejected_by_identity_user_id', 'rejected_at',
            'invalidated_by_identity_user_id', 'invalidated_at'
          )
      `;
      if (approvalColumns.length !== 15) throw new Error("Required remediation proposal schema is missing.");
      const artifactTrigger = await prisma.$queryRaw<ExecutionArtifactTriggerCatalogRow[]>`
        SELECT trg.tgname AS trigger_name, trg.tgenabled AS enabled, trg.tgtype AS trigger_type,
          trg.tgisinternal AS is_internal, tbl_ns.nspname AS table_schema, tbl.relname AS table_name,
          fn_ns.nspname AS function_schema, proc.proname AS function_name,
          lang.lanname AS function_language, proc.prosecdef AS security_definer,
          pg_get_expr(trg.tgqual, trg.tgrelid) AS trigger_when,
          (trg.tgconstraint <> 0) AS is_constraint_trigger,
          pg_get_triggerdef(trg.oid, true) AS trigger_definition,
          pg_get_functiondef(proc.oid) AS function_definition
        FROM pg_catalog.pg_trigger AS trg
        JOIN pg_catalog.pg_class AS tbl ON tbl.oid = trg.tgrelid
        JOIN pg_catalog.pg_namespace AS tbl_ns ON tbl_ns.oid = tbl.relnamespace
        LEFT JOIN pg_catalog.pg_proc AS proc ON proc.oid = trg.tgfoid
        LEFT JOIN pg_catalog.pg_namespace AS fn_ns ON fn_ns.oid = proc.pronamespace
        LEFT JOIN pg_catalog.pg_language AS lang ON lang.oid = proc.prolang
        WHERE trg.tgname = 'trg_remediations_execution_artifact_immutable'
      `;
      assertExecutionArtifactImmutabilityTrigger(artifactTrigger);
      const requiredLockHelpers = [
        "cloudpilot_lock_active_organization", "cloudpilot_lock_active_member",
        "cloudpilot_lock_active_actor_for_update", "cloudpilot_lock_scoped_finding",
        "cloudpilot_lock_active_binding_installation",
        "cloudpilot_github_record_webhook_delivery",
        "cloudpilot_github_finalize_webhook_delivery",
        "cloudpilot_github_sync_installation_status",
        "cloudpilot_github_revoke_installation_repositories"
      ];
      const lockHelpers = await prisma.$queryRaw<Array<{ function_name: string; security_definer: boolean;
        configuration: string[] | null; owner_name: string; executable: boolean }>>`
        SELECT proc.proname AS function_name, proc.prosecdef AS security_definer,
          proc.proconfig AS configuration, owner.rolname AS owner_name,
          has_function_privilege(current_user, proc.oid, 'EXECUTE') AS executable
        FROM pg_catalog.pg_proc AS proc
        JOIN pg_catalog.pg_namespace AS ns ON ns.oid = proc.pronamespace
        JOIN pg_catalog.pg_roles AS owner ON owner.oid = proc.proowner
        WHERE ns.nspname = 'public' AND proc.proname = ANY(${requiredLockHelpers}::text[])
      `;
      if (lockHelpers.length !== requiredLockHelpers.length || requiredLockHelpers.some((name) => {
        const helper = lockHelpers.find((candidate) => candidate.function_name === name);
        return !helper || !helper.security_definer || helper.owner_name !== "cloudpilot_migrator" || !helper.executable ||
          !helper.configuration?.includes("search_path=pg_catalog");
      })) throw new Error("Required PostgreSQL runtime lock helpers are missing or incorrectly configured.");
      if (workerEnabled) {
        const leaseColumns = await prisma.$queryRaw<Array<{ column_name: string }>>`
          SELECT column_name FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'remediations'
            AND column_name IN ('worker_id', 'lease_token', 'claimed_at', 'heartbeat_at', 'lease_expires_at', 'next_attempt_at')
        `;
        if (leaseColumns.length !== 6) throw new Error("Required remediation worker lease schema is missing.");
      }
    },
    disconnect: () => prisma.$disconnect()
  };
  return new CloudPilotApplicationHost(
    database, api, port, workerEnabled, bindAddress, githubAppCredentialProvider, githubAppTokenService,
    new PrismaTrustedOrganizationGitHubAuthorizationService(prisma, new PrismaGitHubRepositoryBindingResolver()),
    artifactPreparationService,
    executionAuthorizationService,
    githubExecutionCapabilityService,
    trustedClaimExecutionContextService,
    remediationExecutionPersistenceService,
    artifactExecutionOrchestrator,
    artifactExecutionRecoveryService,
    artifactRemediationWorker
  );
}
