import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishWorkerHeartbeat, readWorkerOperationalStatus } from "../../src/jobs/worker-operational-status.js";

test("worker status distinguishes persistent disablement, fresh polling, stale heartbeat and routine pause", () => {
  const directory = mkdtempSync(join(tmpdir(), "cloudpilot-worker-status-"));
  const now = Date.parse("2026-11-27T12:00:00Z");
  try {
    assert.equal(readWorkerOperationalStatus(directory, now).state, "disabled");
    writeFileSync(join(directory, "execution.enabled"), "");
    assert.equal(readWorkerOperationalStatus(directory, now).state, "unavailable");
    publishWorkerHeartbeat(directory, { at: new Date(now).toISOString(), pid: 123, state: "idle", lastPollAt: new Date(now).toISOString() });
    assert.deepEqual(readWorkerOperationalStatus(directory, now), {
      enabled: true, state: "idle", lastPollAt: new Date(now).toISOString(), observedAt: new Date(now).toISOString()
    });
    assert.equal(readWorkerOperationalStatus(directory, now + 11_000).state, "unavailable");
    writeFileSync(join(directory, "stack.paused"), "");
    assert.equal(readWorkerOperationalStatus(directory, now).state, "stopped");
    writeFileSync(join(directory, "stop.requested"), "");
    assert.equal(readWorkerOperationalStatus(directory, now).state, "disabled");
  } finally { rmSync(directory, { recursive: true }); }
});
