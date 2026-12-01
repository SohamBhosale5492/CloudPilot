import { type JwtVerifierConfig } from "../../phase-06/src/auth/jwt-verifier.js";
import {
  resolveAuthConfigurationFromEnvironment,
  resolveEntraJwtConfigIfConfigured,
  type ResolvedAuthConfiguration
} from "./auth/auth-providers.js";
import { createCloudPilotHostFromEnvironment, type CloudPilotApplicationHost, type HostEnvironment } from "./host.js";

export interface ProductionEnvironment extends HostEnvironment {
  OIDC_ISSUER?: string;
  OIDC_AUDIENCE?: string;
  OIDC_TENANT_ID?: string;
  OIDC_ALLOWED_CLIENT_IDS?: string;
  OIDC_JWKS_URI?: string;
}

export function createProductionJwtConfig(env: ProductionEnvironment): JwtVerifierConfig {
  const entra = resolveEntraJwtConfigIfConfigured(env);
  if (!entra) {
    throw new Error("OIDC_ISSUER, OIDC_AUDIENCE, OIDC_TENANT_ID, and OIDC_ALLOWED_CLIENT_IDS are required.");
  }
  return entra.jwtConfig;
}

export function createProductionAuthConfig(env: ProductionEnvironment): ResolvedAuthConfiguration {
  return resolveAuthConfigurationFromEnvironment(env);
}

export interface SignalSource {
  once(signal: NodeJS.Signals, listener: () => void): unknown;
  removeListener(signal: NodeJS.Signals, listener: () => void): unknown;
}

/** Installs one shared, idempotent shutdown path for SIGINT and SIGTERM. */
export function installGracefulShutdown(
  host: Pick<CloudPilotApplicationHost, "stop">,
  signals: SignalSource = process,
  onFailure: (error: unknown) => void = () => { process.exitCode = 1; }
): () => void {
  let stopping: Promise<void> | null = null;
  const shutdown = (): void => {
    if (!stopping) {
      stopping = host.stop().catch((error: unknown) => {
        onFailure(error);
      });
    }
    void stopping;
  };
  signals.once("SIGINT", shutdown);
  signals.once("SIGTERM", shutdown);
  return () => {
    signals.removeListener("SIGINT", shutdown);
    signals.removeListener("SIGTERM", shutdown);
  };
}

export async function main(env: ProductionEnvironment = process.env as ProductionEnvironment): Promise<void> {
  const host = createCloudPilotHostFromEnvironment(createProductionAuthConfig(env), env);
  installGracefulShutdown(host, process, () => {
    process.stderr.write("CloudPilot shutdown encountered an error.\n");
    process.exitCode = 1;
  });
  try {
    await host.start();
  } catch (error) {
    const diagnosticMessage = (message: string): string => message
      .replace(/\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?):\/\/[^\s"'<>]+/gi, "[redacted connection URL]")
      .replace(/\b(DATABASE_URL|MIGRATION_DATABASE_URL|GITHUB_APP_PRIVATE_KEY)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]")
      .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, "[redacted private key]");
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`CloudPilot startup failed: ${diagnosticMessage(message)}\n`);
    if (error instanceof Error && error.cause instanceof Error) {
      process.stderr.write(`CloudPilot startup cause: ${diagnosticMessage(error.cause.message)}\n`);
    }
    process.exitCode = 1;
    return;
  }
}

if (require.main === module) {
  void main().catch(() => {
    process.stderr.write("CloudPilot configuration is invalid or startup failed.\n");
    process.exitCode = 1;
  });
}
