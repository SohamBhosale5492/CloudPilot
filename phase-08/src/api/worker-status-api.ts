import type { AuthenticatedRouteContext, AuthenticatedRouteExtension } from "../../../phase-06/src/api/server.js";
import { readWorkerOperationalStatus } from "../jobs/worker-operational-status.js";

/** Authenticated operational metadata only; no credentials, job payloads, or host paths. */
export class WorkerStatusApiRoutes implements AuthenticatedRouteExtension {
  async handle(context: AuthenticatedRouteContext): Promise<boolean> {
    if (context.method !== "GET" || context.pathname !== "/api/v1/worker/status") return false;
    context.sendJson(200, readWorkerOperationalStatus());
    return true;
  }
}
