const GIT_BRANCH_MAX_LENGTH = 255;

/**
 * Validates branch names monotonically with PostgreSQL `ck_project_github_repositories_branches`
 * and `git check-ref-format` rules (without `refs/heads/` prefix).
 */
export function isValidGitBranchName(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length < 1 || value.length > GIT_BRANCH_MAX_LENGTH) return false;
  if (value !== value.trim()) return false;
  if (/[\u0000-\u0020\u007f~^:?*[\]\\]/.test(value)) return false;
  if (value.includes("..") || value.includes("@{")) return false;
  if (value.startsWith("/") || value.endsWith("/") || value.includes("//")) return false;
  if (value.startsWith(".") || value.includes("/.")) return false;
  if (value.endsWith(".lock") || value === "@") return false;
  return true;
}

export function normalizeGitBranchName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return isValidGitBranchName(trimmed) ? trimmed : null;
}
