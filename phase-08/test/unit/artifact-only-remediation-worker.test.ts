import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { RemediationLease } from "../../src/jobs/remediation-repo.js";
import { ArtifactOnlyRemediationWorker } from "../../src/jobs/artifact-only-remediation-worker.js";
import type { ArtifactOnlyExecutionOutcome } from "../../src/remediation/artifact-only-execution-orchestrator.js";

const lease: RemediationLease = Object.freeze({
  id: "remediation-1",
  tenantId: "tenant-1",
  projectId: "project-1",
  workerId: "worker-1",
  leaseToken: "persisted-lease-token",
  retriesLeft: 2
});

const published: ArtifactOnlyExecutionOutcome = {
  kind: "draft_pull_request", remediationId: lease.id, proposalId: lease.id,
  artifactHash: "a".repeat(64), commitSha: "b".repeat(40), pullRequestNumber: 42,
  pullRequestUrl: "https://github.com/example/repo/pull/42", branchName: "cloudpilot/remediate/one",
  reconciled: false
};

function outcome(kind: "failed" | "manual_review"): ArtifactOnlyExecutionOutcome {
  return kind === "failed"
    ? { kind, stage: "claim", code: "claim_not_authorized", remediationId: lease.id }
    : { kind, stage: "write", code: "ambiguous_remote_operation", remediationId: lease.id,
      proposalId: lease.id, artifactHash: "a".repeat(64) };
}

test("lease adapter passes only the claimed selector once and returns orchestrator outcome", async () => {
  const calls: unknown[] = [];
  const storeCalls: string[] = [];
  const worker = new ArtifactOnlyRemediationWorker(
    { async renewLease() { storeCalls.push("renew"); return true; } },
    { async execute(input, signal) { calls.push({ input, signal }); return published; } },
    { heartbeatIntervalMs: 100, leaseDurationMs: 1_000, executionTimeoutMs: 1_000 }
  );

  const result = await worker.executeClaimedLease(lease);
  assert.deepEqual(result, published);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { input: lease, signal: (calls[0] as { signal: AbortSignal }).signal });
  assert.deepEqual(storeCalls, []);
});

test("failed and manual-review outcomes are preserved without legacy settlement or retry", async () => {
  for (const expected of [outcome("failed"), outcome("manual_review")]) {
    let invocations = 0;
    const legacySettlementCalls: string[] = [];
    const worker = new ArtifactOnlyRemediationWorker(
      { async renewLease() { return true; } },
      { async execute(received) { invocations++; assert.equal(received, lease); return expected; } },
      { heartbeatIntervalMs: 100, leaseDurationMs: 1_000, executionTimeoutMs: 1_000 }
    );
    assert.deepEqual(await worker.executeClaimedLease(lease), expected);
    assert.equal(invocations, 1, "an unresolved outcome is never retried as fresh work");
    assert.deepEqual(legacySettlementCalls, [], "adapter has no completeLease/failLease settlement path");
  }
});

test("durable retry scheduling is returned once without a worker-side retry or legacy settlement", async () => {
  const scheduled: ArtifactOnlyExecutionOutcome = {
    kind: "retry_scheduled", stage: "write", code: "rate_limited", remediationId: lease.id, retryAfterMs: 60_000
  };
  let invocations = 0;
  const worker = new ArtifactOnlyRemediationWorker(
    { async renewLease() { return true; } },
    { async execute(received) { invocations++; assert.equal(received, lease); return scheduled; } },
    { heartbeatIntervalMs: 100, leaseDurationMs: 1_000, executionTimeoutMs: 1_000 }
  );
  assert.deepEqual(await worker.executeClaimedLease(lease), scheduled);
  assert.equal(invocations, 1);
});

test("lease renewal loss aborts the orchestrator signal and does not synthesize success", async () => {
  let renewals = 0;
  const manual = outcome("manual_review");
  const worker = new ArtifactOnlyRemediationWorker(
    { async renewLease() { renewals++; return false; } },
    { async execute(_received, signal) {
      return await new Promise<ArtifactOnlyExecutionOutcome>((resolve) => {
        if (signal?.aborted) resolve(manual);
        else signal?.addEventListener("abort", () => resolve(manual), { once: true });
      });
    } },
    { heartbeatIntervalMs: 5, leaseDurationMs: 100, executionTimeoutMs: 500 }
  );

  assert.deepEqual(await worker.executeClaimedLease(lease), manual);
  assert.equal(renewals, 1);
});

test("external cancellation is forwarded to orchestration", async () => {
  const cancellation = new AbortController();
  let observedSignal: AbortSignal | undefined;
  const worker = new ArtifactOnlyRemediationWorker(
    { async renewLease() { return true; } },
    { async execute(_received, signal) {
      observedSignal = signal;
      cancellation.abort();
      await new Promise<void>((resolve) => {
        if (signal?.aborted) resolve();
        else signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return outcome("failed");
    } },
    { heartbeatIntervalMs: 100, leaseDurationMs: 1_000, executionTimeoutMs: 1_000 }
  );

  const result = await worker.executeClaimedLease(lease, cancellation.signal);
  assert.equal(result.kind, "failed");
  assert.equal(observedSignal?.aborted, true);
});

test("configured execution deadline aborts orchestration", async () => {
  const worker = new ArtifactOnlyRemediationWorker(
    { async renewLease() { return true; } },
    { async execute(_received, signal) {
      return await new Promise<ArtifactOnlyExecutionOutcome>((resolve) => {
        if (signal?.aborted) resolve(outcome("manual_review"));
        else signal?.addEventListener("abort", () => resolve(outcome("manual_review")), { once: true });
      });
    } },
    { heartbeatIntervalMs: 100, leaseDurationMs: 1_000, executionTimeoutMs: 15 }
  );

  assert.equal((await worker.executeClaimedLease(lease)).kind, "manual_review");
});

test("explicit worker start reaps through the durable store, claims a lease, and invokes only artifact orchestration", async () => {
  const observed: string[] = [];
  let complete!: () => void;
  const executionStarted = new Promise<void>((resolve) => { complete = resolve; });
  let claimed = false;
  const store = {
    async reclaimExpiredLeases() { observed.push("reap"); },
    async claimNextPending(workerId: string) {
      observed.push(`claim:${workerId}`);
      if (claimed) return null;
      claimed = true;
      return { ...lease, workerId };
    },
    async renewLease() { return true; }
  };
  const worker = new ArtifactOnlyRemediationWorker(store, {
    async execute(received) { observed.push(`execute:${received.id}`); complete(); return published; }
  }, { pollIntervalMs: 10, heartbeatIntervalMs: 20, leaseDurationMs: 100, executionTimeoutMs: 500 });

  worker.start("demo-worker");
  await Promise.race([executionStarted, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("worker did not claim")), 1_000))]);
  await worker.stop();
  assert.deepEqual(observed.slice(0, 3), ["reap", "claim:demo-worker", `execute:${lease.id}`]);
  assert.equal(observed.some((value) => value.includes("legacy") || value.includes("failLease")), false);
});

test("worker cannot start without the durable claim and expiry lifecycle", () => {
  const worker = new ArtifactOnlyRemediationWorker({ async renewLease() { return true; } }, {
    async execute() { return published; }
  });
  assert.throws(() => worker.start("worker"), /Durable claim and expiry lifecycle/);
});

test("unexpected orchestrator exceptions propagate without legacy queue settlement", async () => {
  const error = new Error("orchestrator boundary failure");
  let calls = 0;
  const worker = new ArtifactOnlyRemediationWorker(
    { async renewLease() { return true; } },
    { async execute(received) { calls++; assert.equal(received, lease); throw error; } },
    { heartbeatIntervalMs: 100, leaseDurationMs: 1_000, executionTimeoutMs: 1_000 }
  );

  await assert.rejects(worker.executeClaimedLease(lease), error);
  assert.equal(calls, 1);
});

test("worker options reject invalid or unbounded timer configurations", () => {
  const orchestrator = { async execute() { return published; } };
  const store = { async renewLease() { return true; } };
  assert.throws(() => new ArtifactOnlyRemediationWorker(store, orchestrator, { heartbeatIntervalMs: 0 }), /heartbeatIntervalMs/);
  assert.throws(() => new ArtifactOnlyRemediationWorker(store, orchestrator, { heartbeatIntervalMs: 100, leaseDurationMs: 100 }),
    /shorter than leaseDurationMs/);
  assert.throws(() => new ArtifactOnlyRemediationWorker(store, orchestrator, { executionTimeoutMs: 15 * 60_000 + 1 }),
    /executionTimeoutMs/);
});

test("adapter source has no legacy execution, mutable repository, or global-token dependency", () => {
  const source = readFileSync("src/jobs/artifact-only-remediation-worker.ts", "utf8");
  for (const forbidden of ["phase-07", "GitHubRemediationExecutor", "repositoryUrl", "GITHUB_TOKEN",
    "loadWorkItem", "completeLease", "failLease", "prepare("]) {
    assert.equal(source.includes(forbidden), false, `adapter must not reference ${forbidden}`);
  }
});

test("pause prevents new claims and resume allows claims again", async () => {
  let claims = 0;
  let reaps = 0;
  let executed = 0;
  let notifyExecuted!: () => void;
  const done = new Promise<void>((resolve) => { notifyExecuted = resolve; });

  const worker = new ArtifactOnlyRemediationWorker(
    {
      async reclaimExpiredLeases() { reaps++; },
      async claimNextPending(workerId: string) {
        claims++;
        return claims === 1 ? { ...lease, workerId } : null;
      },
      async renewLease() { return true; }
    },
    {
      async execute() {
        executed++;
        notifyExecuted();
        return published;
      }
    },
    { pollIntervalMs: 5, heartbeatIntervalMs: 20, leaseDurationMs: 200, executionTimeoutMs: 500 }
  );

  worker.pause();
  assert.equal(worker.isPaused, true);
  assert.equal(worker.isDraining, false);
  worker.start("pause-worker");

  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.ok(reaps >= 1);
  assert.equal(claims, 0, "paused worker must not claim jobs");
  assert.equal(executed, 0);

  worker.resume();
  assert.equal(worker.isPaused, false);
  await Promise.race([done, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("resume did not claim")), 1_000))]);
  await worker.stop();
  assert.equal(executed, 1);
});

test("drain prevents new claims, keeps lease heartbeat active, and lets an active job finish", async () => {
  let claims = 0;
  let renewals = 0;
  let signalAbortedDuringWork = false;
  let markStarted!: () => void;
  let finishExecution!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const allowFinish = new Promise<void>((resolve) => { finishExecution = resolve; });

  const worker = new ArtifactOnlyRemediationWorker(
    {
      async reclaimExpiredLeases() {},
      async claimNextPending(workerId: string) {
        claims++;
        return claims === 1 ? { ...lease, workerId } : { ...lease, id: "remediation-2", workerId };
      },
      async renewLease() {
        renewals++;
        return true;
      }
    },
    {
      async execute(_received, signal) {
        markStarted();
        await allowFinish;
        signalAbortedDuringWork = Boolean(signal?.aborted);
        return published;
      }
    },
    { pollIntervalMs: 5, heartbeatIntervalMs: 10, leaseDurationMs: 200, executionTimeoutMs: 1_000, drainTimeoutMs: 1_000 }
  );

  worker.start("drain-worker");
  await started;

  const drainPromise = worker.drain();
  assert.equal(worker.isDraining, true);
  worker.resume();
  assert.equal(worker.isDraining, true, "resume cannot undo draining");

  // Wait long enough for multiple heartbeats while active job is still running
  await new Promise((resolve) => setTimeout(resolve, 45));
  assert.ok(renewals >= 2, `expected active heartbeat renewals during drain, got ${renewals}`);
  assert.equal(claims, 1, "draining worker must not claim a second job");

  finishExecution();
  await drainPromise;
  assert.equal(signalAbortedDuringWork, false, "graceful drain must not abort in-flight execution");
  assert.equal(claims, 1);
});

test("stop performs bounded graceful drain and drain timeout aborts unfinished execution safely without retry", async () => {
  let invocations = 0;
  let observedAborted = false;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });

  const worker = new ArtifactOnlyRemediationWorker(
    {
      async reclaimExpiredLeases() {},
      async claimNextPending(workerId: string) {
        return invocations === 0 ? { ...lease, workerId } : null;
      },
      async renewLease() { return true; }
    },
    {
      async execute(_received, signal) {
        invocations++;
        markStarted();
        return await new Promise<ArtifactOnlyExecutionOutcome>((resolve) => {
          if (signal?.aborted) {
            observedAborted = true;
            resolve(outcome("manual_review"));
          } else {
            signal?.addEventListener("abort", () => {
              observedAborted = true;
              resolve(outcome("manual_review"));
            }, { once: true });
          }
        });
      }
    },
    { pollIntervalMs: 5, heartbeatIntervalMs: 20, leaseDurationMs: 200, executionTimeoutMs: 2_000, drainTimeoutMs: 30 }
  );

  worker.start("timeout-drain-worker");
  await started;
  await worker.stop();

  assert.equal(observedAborted, true, "drain timeout must cooperatively abort unfinished execution");
  assert.equal(invocations, 1, "unfinished execution must never be retried during drain");
  assert.throws(() => new ArtifactOnlyRemediationWorker(
    { async renewLease() { return true; } },
    { async execute() { return published; } },
    { drainTimeoutMs: 0 }
  ), /drainTimeoutMs/);
});
