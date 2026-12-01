import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CloudPilotApplicationHost } from "../../src/host.js";
import { startWorkerProcess } from "../../src/worker-main.js";

const env = {
  DATABASE_URL: "postgresql://test:test@127.0.0.1:55432/test",
  OIDC_ISSUER: "https://login.microsoftonline.com/00000000-0000-0000-0000-000000000001/v2.0",
  OIDC_AUDIENCE: "00000000-0000-0000-0000-000000000002",
  OIDC_TENANT_ID: "00000000-0000-0000-0000-000000000001",
  OIDC_ALLOWED_CLIENT_IDS: "00000000-0000-0000-0000-000000000003"
};

test("dedicated worker refuses disabled configuration before host composition", async () => {
  let composed = false;
  await assert.rejects(startWorkerProcess(env, (() => { composed = true; throw new Error("unexpected"); }) as never),
    /requires CLOUDPILOT_ENABLE_REMEDIATION_WORKER=true/);
  assert.equal(composed, false);
});

test("dedicated worker starts only the worker lifecycle", async () => {
  const calls: string[] = [];
  const host = { async startWorkerOnly() { calls.push("worker"); return 0; }, async stop() { calls.push("stop"); } };
  const started = await startWorkerProcess({ ...env, CLOUDPILOT_ENABLE_REMEDIATION_WORKER: "true" },
    (() => host as CloudPilotApplicationHost) as never);
  assert.equal(started, host);
  assert.deepEqual(calls, ["worker"]);
  await started.stop();
  assert.deepEqual(calls, ["worker", "stop"]);
});

for (const stopVariable of ["CLOUDPILOT_WORKER_STOP_FILE", "CLOUDPILOT_WORKER_PAUSE_FILE"]) {
test(`${stopVariable} rejects startup with a stop marker`, () => {
  const directory = mkdtempSync(join(tmpdir(), "cloudpilot-worker-stop-test-"));
  const marker = join(directory, "stop.requested");
  writeFileSync(marker, "");
  try {
    const result = spawnSync(process.execPath, [join(__dirname, "../../src/worker-main.js")], {
      env: { ...process.env, CLOUDPILOT_ENABLE_REMEDIATION_WORKER: "true",
        CLOUDPILOT_WORKER_STOP_FILE: "", CLOUDPILOT_WORKER_PAUSE_FILE: "", [stopVariable]: marker,
        DATABASE_URL: "postgresql://invalid:invalid@127.0.0.1:1/never_connect" },
      encoding: "utf8", timeout: 5_000
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /worker startup failed/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
}
