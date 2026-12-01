import { createCloudPilotHostFromEnvironment, type CloudPilotApplicationHost } from "./host.js";
import { createProductionAuthConfig, installGracefulShutdown, type ProductionEnvironment } from "./main.js";
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { publishWorkerHeartbeat, workerStateDirectory } from "./jobs/worker-operational-status.js";

/** Dedicated process entry point. The API listener is never started here. */
export async function startWorkerProcess(
  env: ProductionEnvironment = process.env as ProductionEnvironment,
  createHost: typeof createCloudPilotHostFromEnvironment = createCloudPilotHostFromEnvironment
): Promise<CloudPilotApplicationHost> {
  if (env.CLOUDPILOT_ENABLE_REMEDIATION_WORKER !== "true") {
    throw new Error("Remediation worker requires CLOUDPILOT_ENABLE_REMEDIATION_WORKER=true.");
  }
  const host = createHost(createProductionAuthConfig(env), env);
  await host.startWorkerOnly();
  return host;
}

if (require.main === module) {
  const env = process.env as ProductionEnvironment;
  void (async () => {
    if (env.CLOUDPILOT_ENABLE_REMEDIATION_WORKER !== "true") throw new Error("Worker disabled.");
    const stopFiles = [env.CLOUDPILOT_WORKER_STOP_FILE, env.CLOUDPILOT_WORKER_PAUSE_FILE]
      .filter((file): file is string => !!file);
    if (stopFiles.some((file) => !isAbsolute(file) || existsSync(file))) throw new Error("Worker stop requested or stop path invalid.");
    const host = createCloudPilotHostFromEnvironment(createProductionAuthConfig(env), env);
    installGracefulShutdown(host);
    await host.startWorkerOnly();
    const stateDirectory = workerStateDirectory();
    if (stateDirectory && host.artifactOnlyRemediationWorker) {
      const report = () => {
        const worker = host.artifactOnlyRemediationWorker!;
        try { publishWorkerHeartbeat(stateDirectory, {
          at: new Date().toISOString(), pid: process.pid,
          state: worker.operationalState as "idle" | "polling" | "executing" | "error" | "draining",
          lastPollAt: worker.lastPollAt?.toISOString() ?? null
        }); } catch { /* Status diagnostics cannot alter execution or lease safety. */ }
      };
      report();
      const heartbeat = setInterval(report, 2_000);
      heartbeat.unref();
    }
    if (stopFiles.length) {
      const timer = setInterval(() => {
        if (stopFiles.some((file) => existsSync(file))) {
          clearInterval(timer);
          void host.stop().catch(() => { process.exitCode = 1; });
        }
      }, 1_000);
      timer.unref();
    }
    process.stdout.write("CloudPilot remediation worker ready.\n");
  })().catch(() => {
    process.stderr.write("CloudPilot remediation worker startup failed; check configuration and database readiness.\n");
    process.exitCode = 1;
  });
}
