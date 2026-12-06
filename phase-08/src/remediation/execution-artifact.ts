import { createHash } from "node:crypto";
import { planRemediation, type FindingSummary } from "../../../phase-07/src/remediation/planner.js";

export const EXECUTION_ARTIFACT_SCHEMA_VERSION = 2 as const;
export const EXECUTION_ARTIFACT_MAX_BYTES = 2_097_152;
export const EXECUTION_ARTIFACT_ORIGINAL_FILE_MAX_BYTES = 512 * 1024;
export const REMEDIATION_PLANNER_VERSION = "phase07-planner-v1" as const;

export interface RepositoryFileSnapshot {
  content: string | null;
  contentBase64: string | null;
  blobSha: string | null;
  mode: "100644" | null;
  fileType: "blob" | null;
  isRegularFile: boolean;
}
export interface TrustedRepositorySnapshot {
  immutableRepositoryId: string;
  baseRef: string;
  baseCommitSha: string;
  filePath: string;
  file: RepositoryFileSnapshot;
}
export type PullRequestDeliveryMode = "regular" | "draft";
export interface PullRequestResumeTarget {
  branchName: string;
  commitSha: string;
}

export interface RemediationExecutionArtifact {
  schemaVersion: typeof EXECUTION_ARTIFACT_SCHEMA_VERSION;
  proposalId: string;
  tenantId: string;
  organizationId: string;
  projectId: string;
  repositoryBindingId: string;
  githubRepositoryId: string;
  installationRecordId: string;
  baseRef: string;
  baseCommitSha: string;
  planHash: string;
  plannerVersion: typeof REMEDIATION_PLANNER_VERSION;
  filePath: string;
  operation: "create" | "update";
  originalBlobSha: string | null;
  originalContentSha256: string | null;
  originalContentBase64: string | null;
  originalMode: "100644" | null;
  originalFileType: "blob" | null;
  renderedMode: "100644";
  renderedContent: string;
  renderedContentSha256: string;
  canonicalPatchHash: string;
  createdAt: string;
  pullRequestMode?: PullRequestDeliveryMode;
  resumePullRequest?: PullRequestResumeTarget;
}

export function resolveArtifactPullRequestMode(
  artifact: Pick<RemediationExecutionArtifact, "pullRequestMode"> | null | undefined
): PullRequestDeliveryMode {
  // Legacy v2 artifacts created before pullRequestMode was persisted authorized draft PR delivery.
  return artifact?.pullRequestMode === "regular" ? "regular" : "draft";
}
export interface SealedExecutionArtifact {
  artifact: RemediationExecutionArtifact;
  artifactHash: string;
}
export interface ArtifactScope {
  proposalId: string;
  tenantId: string;
  organizationId: string;
  projectId: string;
  repositoryBindingId: string;
  githubRepositoryId: string;
  installationRecordId: string;
  planHash: string;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
function sha256Bytes(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
function gitBlobSha(value: Uint8Array): string {
  return createHash("sha1").update(`blob ${value.byteLength}\0`, "utf8").update(value).digest("hex");
}
function decodeOriginalBase64(value: unknown): Uint8Array | null {
  if (typeof value !== "string" || value.length > Math.ceil(EXECUTION_ARTIFACT_ORIGINAL_FILE_MAX_BYTES / 3) * 4 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) return null;
  const bytes = Buffer.from(value, "base64");
  if (bytes.byteLength > EXECUTION_ARTIFACT_ORIGINAL_FILE_MAX_BYTES || bytes.toString("base64") !== value) return null;
  try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return null; }
  return bytes;
}
function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  const record = value as Record<string, unknown>;
  return "{" + Object.keys(record).sort().map((key) => JSON.stringify(key) + ":" + stableJson(record[key])).join(",") + "}";
}
function safePath(path: unknown): path is string {
  if (typeof path !== "string" || path.length === 0 || path.length > 256 ||
      !/^[A-Za-z0-9_./-]+$/.test(path) || path.startsWith("/")) return false;
  const segments = path.split("/");
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}
function validSha(value: unknown): value is string {
  return typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value);
}
function exactArtifact(value: unknown): value is RemediationExecutionArtifact {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const a = value as Record<string, unknown>;
  const fields = ["schemaVersion", "proposalId", "tenantId", "organizationId", "projectId", "repositoryBindingId",
    "githubRepositoryId", "installationRecordId", "baseRef", "baseCommitSha", "planHash", "plannerVersion",
    "filePath", "operation", "originalBlobSha", "originalContentSha256", "originalContentBase64", "originalMode", "originalFileType", "renderedMode",
    "renderedContent", "renderedContentSha256", "canonicalPatchHash", "createdAt"];
  const allowedOptional = new Set(["pullRequestMode", "resumePullRequest"]);
  const keys = Object.keys(a);
  if (fields.some((field) => !Object.hasOwn(a, field))) return false;
  if (keys.some((key) => !fields.includes(key) && !allowedOptional.has(key))) return false;
  if (Object.hasOwn(a, "pullRequestMode") && a.pullRequestMode !== "regular" && a.pullRequestMode !== "draft") return false;
  if (Object.hasOwn(a, "resumePullRequest")) {
    const resume = a.resumePullRequest;
    if (!resume || typeof resume !== "object" || Array.isArray(resume)) return false;
    const r = resume as Record<string, unknown>;
    const rKeys = Object.keys(r);
    if (rKeys.length !== 2 || !Object.hasOwn(r, "branchName") || !Object.hasOwn(r, "commitSha")) return false;
    if (typeof r.branchName !== "string" || !/^cloudpilot\/remediation\/[0-9a-f]{40}$/.test(r.branchName)) return false;
    if (typeof r.commitSha !== "string" || !/^[0-9a-f]{40}$/.test(r.commitSha)) return false;
  }
  if (a.schemaVersion !== EXECUTION_ARTIFACT_SCHEMA_VERSION || a.plannerVersion !== REMEDIATION_PLANNER_VERSION) return false;
  for (const field of ["proposalId", "tenantId", "organizationId", "projectId", "repositoryBindingId", "installationRecordId", "baseRef", "createdAt"])
    if (typeof a[field] !== "string" || !(a[field] as string).length) return false;
  if ((a.baseRef as string).length > 256 || /[\u0000-\u001f\u007f]/.test(a.baseRef as string)) return false;
  if (typeof a.githubRepositoryId !== "string" || !/^[1-9]\d*$/.test(a.githubRepositoryId)) return false;
  if (!validSha(a.baseCommitSha) || typeof a.planHash !== "string" || !/^[0-9a-f]{64}$/.test(a.planHash)) return false;
  if (!safePath(a.filePath) || (a.operation !== "create" && a.operation !== "update")) return false;
  if (a.operation === "create" && (a.originalBlobSha !== null || a.originalContentSha256 !== null ||
      a.originalContentBase64 !== null || a.originalMode !== null || a.originalFileType !== null)) return false;
  if (a.operation === "update") {
    const originalBytes = decodeOriginalBase64(a.originalContentBase64);
    if (!validSha(a.originalBlobSha) || typeof a.originalContentSha256 !== "string" ||
        !/^[0-9a-f]{64}$/.test(a.originalContentSha256) || a.originalMode !== "100644" ||
        a.originalFileType !== "blob" || !originalBytes || sha256Bytes(originalBytes) !== a.originalContentSha256 ||
        gitBlobSha(originalBytes) !== a.originalBlobSha) return false;
  }
  if (a.renderedMode !== "100644" || typeof a.renderedContent !== "string" ||
      Buffer.byteLength(a.renderedContent, "utf8") > EXECUTION_ARTIFACT_MAX_BYTES) return false;
  if (typeof a.renderedContentSha256 !== "string" || !/^[0-9a-f]{64}$/.test(a.renderedContentSha256) ||
      typeof a.canonicalPatchHash !== "string" || !/^[0-9a-f]{64}$/.test(a.canonicalPatchHash)) return false;
  const date = new Date(a.createdAt as string);
  return Number.isFinite(date.getTime()) && date.toISOString() === a.createdAt;
}

export function sealExecutionArtifact(artifact: RemediationExecutionArtifact): SealedExecutionArtifact {
  if (!exactArtifact(artifact)) throw new Error("Execution artifact is invalid.");
  const patch = stableJson({
    githubRepositoryId: artifact.githubRepositoryId, baseCommitSha: artifact.baseCommitSha,
    filePath: artifact.filePath, operation: artifact.operation, originalBlobSha: artifact.originalBlobSha,
    originalContentSha256: artifact.originalContentSha256, originalContentBase64: artifact.originalContentBase64,
    originalMode: artifact.originalMode, originalFileType: artifact.originalFileType,
    renderedMode: artifact.renderedMode, renderedContent: artifact.renderedContent
  });
  if (sha256(patch) !== artifact.canonicalPatchHash || sha256(artifact.renderedContent) !== artifact.renderedContentSha256)
    throw new Error("Execution artifact integrity validation failed.");
  if (Buffer.byteLength(stableJson(artifact), "utf8") > EXECUTION_ARTIFACT_MAX_BYTES)
    throw new Error("Execution artifact exceeds the supported size.");
  return { artifact: structuredClone(artifact), artifactHash: sha256(stableJson(artifact)) };
}
export function verifyExecutionArtifact(value: unknown, expectedHash: unknown, scope?: ArtifactScope): value is RemediationExecutionArtifact {
  try {
    if (typeof expectedHash !== "string" || !/^[0-9a-f]{64}$/.test(expectedHash) || !exactArtifact(value)) return false;
    if (sealExecutionArtifact(value).artifactHash !== expectedHash) return false;
    return !scope || (value.proposalId === scope.proposalId && value.tenantId === scope.tenantId &&
      value.organizationId === scope.organizationId && value.projectId === scope.projectId &&
      value.repositoryBindingId === scope.repositoryBindingId && value.githubRepositoryId === scope.githubRepositoryId &&
      value.installationRecordId === scope.installationRecordId && value.planHash === scope.planHash);
  } catch { return false; }
}
export function renderExecutionArtifact(input: {
  scope: ArtifactScope; finding: FindingSummary; snapshot: TrustedRepositorySnapshot; createdAt?: Date; pullRequestMode?: PullRequestDeliveryMode; resumePullRequest?: PullRequestResumeTarget;
}): SealedExecutionArtifact {
  const { scope, snapshot } = input;
  const patch = planRemediation(input.finding);
  if (snapshot.immutableRepositoryId !== scope.githubRepositoryId || !validSha(snapshot.baseCommitSha) ||
      !snapshot.baseRef || snapshot.baseRef.length > 256 || /[\u0000-\u001f\u007f]/.test(snapshot.baseRef) ||
      !safePath(snapshot.filePath) || snapshot.filePath !== patch.filePath ||
      !snapshot.file || snapshot.file.isRegularFile !== true)
    throw new Error("Trusted repository snapshot is invalid.");
  if (!safePath(patch.filePath)) throw new Error("Execution artifact file path is invalid.");
  let originalBytes: Uint8Array | null = null;
  let originalContentBase64: string | null = null;
  let originalContentSha256: string | null = null;
  let originalFileType: "blob" | null = null;
  if (snapshot.file.content === null) {
    if (snapshot.file.contentBase64 !== null || snapshot.file.blobSha !== null || snapshot.file.mode !== null || snapshot.file.fileType !== null)
      throw new Error("Missing repository file metadata is inconsistent.");
  } else {
    if (typeof snapshot.file.content !== "string" || typeof snapshot.file.contentBase64 !== "string" ||
        snapshot.file.mode !== "100644" || snapshot.file.fileType !== "blob" || !validSha(snapshot.file.blobSha))
      throw new Error("Trusted original file metadata is invalid.");
    const decodedOriginalBytes = decodeOriginalBase64(snapshot.file.contentBase64);
    if (!decodedOriginalBytes) throw new Error("Trusted original file bytes are invalid.");
    originalBytes = decodedOriginalBytes;
    let decodedContent: string;
    try { decodedContent = new TextDecoder("utf-8", { fatal: true }).decode(originalBytes); }
    catch { throw new Error("Trusted original file encoding is invalid."); }
    if (decodedContent !== snapshot.file.content || gitBlobSha(originalBytes) !== snapshot.file.blobSha)
      throw new Error("Trusted original file digest is invalid.");
    originalContentBase64 = snapshot.file.contentBase64;
    originalContentSha256 = sha256Bytes(originalBytes);
    originalFileType = "blob";
  }
  const before = snapshot.file.content ?? patch.initialFileContent;
  if (typeof before !== "string") throw new Error("A trusted initial file template is required.");
  const renderedContent = patch.applyPatch(before);
  const operation = snapshot.file.content === null ? "create" : "update";
  const canonicalPatchHash = sha256(stableJson({
    githubRepositoryId: scope.githubRepositoryId, baseCommitSha: snapshot.baseCommitSha,
    filePath: patch.filePath, operation, originalBlobSha: snapshot.file.blobSha,
    originalContentSha256, originalContentBase64, originalMode: snapshot.file.mode,
    originalFileType, renderedMode: "100644", renderedContent
  }));
  const artifact: RemediationExecutionArtifact = {
    schemaVersion: EXECUTION_ARTIFACT_SCHEMA_VERSION,
    proposalId: scope.proposalId, tenantId: scope.tenantId, organizationId: scope.organizationId,
    projectId: scope.projectId, repositoryBindingId: scope.repositoryBindingId,
    githubRepositoryId: scope.githubRepositoryId, installationRecordId: scope.installationRecordId,
    baseRef: snapshot.baseRef, baseCommitSha: snapshot.baseCommitSha, planHash: scope.planHash,
    plannerVersion: REMEDIATION_PLANNER_VERSION, filePath: patch.filePath, operation,
    originalBlobSha: snapshot.file.blobSha, originalContentSha256, originalContentBase64,
    originalMode: snapshot.file.mode, originalFileType,
    renderedMode: "100644", renderedContent, renderedContentSha256: sha256(renderedContent),
    canonicalPatchHash, createdAt: (input.createdAt ?? new Date()).toISOString(),
    pullRequestMode: input.pullRequestMode ?? "regular",
    ...(input.resumePullRequest ? { resumePullRequest: { branchName: input.resumePullRequest.branchName, commitSha: input.resumePullRequest.commitSha } } : {})
  };
  return sealExecutionArtifact(artifact);
}
export interface ArtifactDiffPreview {
  format: "unified";
  filePath: string;
  operation: "create" | "update";
  addedLines: number;
  removedLines: number;
  unifiedDiff: string;
  truncated: boolean;
}

function splitDiffLines(text: string): string[] {
  if (text.length === 0) return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function buildArtifactDiffPreview(artifact: RemediationExecutionArtifact): ArtifactDiffPreview {
  const beforeText = artifact.operation === "update" && artifact.originalContentBase64
    ? Buffer.from(artifact.originalContentBase64, "base64").toString("utf8")
    : "";
  const afterText = artifact.renderedContent;
  const before = splitDiffLines(beforeText);
  const after = splitDiffLines(afterText);

  type DiffOp = { kind: "equal" | "remove" | "add"; line: string };
  const ops: DiffOp[] = [];
  if (before.length * after.length > 250_000) {
    for (const line of before) ops.push({ kind: "remove", line });
    for (const line of after) ops.push({ kind: "add", line });
  } else {
    const m = before.length;
    const n = after.length;
    const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        dp[i][j] = before[i] === after[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (before[i] === after[j]) {
        ops.push({ kind: "equal", line: before[i] });
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ kind: "remove", line: before[i] });
        i += 1;
      } else {
        ops.push({ kind: "add", line: after[j] });
        j += 1;
      }
    }
    while (i < m) { ops.push({ kind: "remove", line: before[i] }); i += 1; }
    while (j < n) { ops.push({ kind: "add", line: after[j] }); j += 1; }
  }

  let addedLines = 0;
  let removedLines = 0;
  for (const op of ops) {
    if (op.kind === "add") addedLines += 1;
    else if (op.kind === "remove") removedLines += 1;
  }

  const headerOld = artifact.operation === "create" ? "--- /dev/null" : `--- a/${artifact.filePath}`;
  const headerNew = `+++ b/${artifact.filePath}`;
  const linesOut: string[] = [headerOld, headerNew];
  if (addedLines === 0 && removedLines === 0) {
    linesOut.push("(no line differences)");
  } else {
    const context = 3;
    const changed = ops.map((op) => op.kind !== "equal");
    let idx = 0;
    while (idx < ops.length) {
      if (!changed[idx]) { idx += 1; continue; }
      const start = Math.max(0, idx - context);
      let end = Math.min(ops.length, idx + context + 1);
      while (end < ops.length) {
        const nextChange = changed.indexOf(true, end);
        if (nextChange !== -1 && nextChange <= end + context) {
          end = Math.min(ops.length, nextChange + context + 1);
        } else {
          break;
        }
      }
      let oldStart = 1;
      let newStart = 1;
      for (let k = 0; k < start; k += 1) {
        if (ops[k].kind !== "add") oldStart += 1;
        if (ops[k].kind !== "remove") newStart += 1;
      }
      let oldLen = 0;
      let newLen = 0;
      for (let k = start; k < end; k += 1) {
        if (ops[k].kind !== "add") oldLen += 1;
        if (ops[k].kind !== "remove") newLen += 1;
      }
      linesOut.push(`@@ -${artifact.operation === "create" ? 0 : oldStart},${oldLen} +${newStart},${newLen} @@`);
      for (let k = start; k < end; k += 1) {
        const prefix = ops[k].kind === "add" ? "+" : ops[k].kind === "remove" ? "-" : " ";
        linesOut.push(`${prefix}${ops[k].line}`);
      }
      idx = end;
    }
  }

  let unifiedDiff = linesOut.join("\n");
  let truncated = false;
  if (unifiedDiff.length > 65_536) {
    unifiedDiff = `${unifiedDiff.slice(0, 65_536)}\n... (diff preview truncated)`;
    truncated = true;
  }

  return {
    format: "unified",
    filePath: artifact.filePath,
    operation: artifact.operation,
    addedLines,
    removedLines,
    unifiedDiff,
    truncated
  };
}

export function executionArtifactMetadata(artifact: RemediationExecutionArtifact, artifactHash: string): Record<string, unknown> {
  return {
    schemaVersion: artifact.schemaVersion, artifactHash, planHash: artifact.planHash,
    repositoryBindingId: artifact.repositoryBindingId, githubRepositoryId: artifact.githubRepositoryId,
    installationRecordId: artifact.installationRecordId, baseRef: artifact.baseRef,
    baseCommitSha: artifact.baseCommitSha, plannerVersion: artifact.plannerVersion,
    filePath: artifact.filePath, operation: artifact.operation, renderedMode: artifact.renderedMode,
    originalBlobSha: artifact.originalBlobSha, originalContentSha256: artifact.originalContentSha256,
    originalMode: artifact.originalMode, originalFileType: artifact.originalFileType,
    renderedContentSha256: artifact.renderedContentSha256, canonicalPatchHash: artifact.canonicalPatchHash,
    pullRequestMode: resolveArtifactPullRequestMode(artifact),
    ...(artifact.resumePullRequest ? { resumePullRequest: artifact.resumePullRequest } : {}),
    createdAt: artifact.createdAt,
    diffPreview: buildArtifactDiffPreview(artifact)
  };
}

/** Future worker gate. This is a pure contract and is not wired to any worker in this stage. */
export function validateApprovedArtifactForExecution(input: {
  artifact: unknown;
  artifactHash: unknown;
  approvedArtifactHash: unknown;
  approvalState: string;
  planHash: string;
  repositoryBindingId: string;
  githubRepositoryId: string;
  installationRecordId: string;
  currentBaseCommitSha: string;
  currentRenderedContent: string;
}): boolean {
  if (input.approvalState !== "approved" || typeof input.artifactHash !== "string" ||
      input.approvedArtifactHash !== input.artifactHash ||
      !verifyExecutionArtifact(input.artifact, input.artifactHash)) return false;
  const artifact = input.artifact;
  return artifact.planHash === input.planHash &&
    artifact.repositoryBindingId === input.repositoryBindingId &&
    artifact.githubRepositoryId === input.githubRepositoryId &&
    artifact.installationRecordId === input.installationRecordId &&
    artifact.baseCommitSha === input.currentBaseCommitSha &&
    artifact.renderedContent === input.currentRenderedContent &&
    sha256(input.currentRenderedContent) === artifact.renderedContentSha256;
}
