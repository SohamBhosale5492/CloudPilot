import { extractJsonIntegerToken, parsePositiveGitHubId } from "./exact-json-integer.js";

const DEFAULT_OAUTH_BASE = "https://github.com";
const DEFAULT_API_BASE = "https://api.github.com";
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TOKEN_BYTES = 64 * 1024;
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_INSTALLATION_PAGES = 20;

export interface GitHubAppOAuthEnv {
  GITHUB_APP_CLIENT_ID?: string;
  GITHUB_APP_CLIENT_SECRET?: string;
  GITHUB_APP_OAUTH_REDIRECT_URI?: string;
}

export interface GitHubAppOAuthConfig {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUri?: string;
}

export type GitHubAppUserOAuthErrorCode =
  | "not_configured"
  | "invalid_code"
  | "token_exchange_failed"
  | "user_profile_failed"
  | "installations_lookup_failed"
  | "timeout";

export class GitHubAppUserOAuthError extends Error {
  constructor(
    readonly code: GitHubAppUserOAuthErrorCode,
    message: string
  ) {
    super(message);
    this.name = "GitHubAppUserOAuthError";
  }
}

export interface VerifiedGitHubAppUserAuthorization {
  readonly githubUserId: string;
  readonly githubLogin: string;
  readonly authorizedInstallationIds: ReadonlySet<string>;
}

export interface GitHubAppUserOAuthClientOptions {
  readonly fetchImpl?: typeof fetch;
  readonly oauthBaseUrl?: string;
  readonly apiBaseUrl?: string;
  readonly timeoutMs?: number;
}

function validateOrigin(raw: string): string {
  const url = new URL(raw);
  const isLoopback = ["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname.toLowerCase());
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("GitHub App OAuth base URL must not contain credentials or query strings.");
  }
  if (url.protocol !== "https:" && !(isLoopback && url.protocol === "http:")) {
    throw new Error("GitHub App OAuth base URL must use HTTPS (or loopback HTTP for tests).");
  }
  return url.origin;
}

export function readGitHubAppOAuthConfigFromEnv(env: GitHubAppOAuthEnv): GitHubAppOAuthConfig | null {
  const clientId = env.GITHUB_APP_CLIENT_ID?.trim() ?? "";
  const clientSecret = env.GITHUB_APP_CLIENT_SECRET?.trim() ?? "";
  if (!clientId && !clientSecret) return null;
  if (!clientId || !clientSecret) {
    throw new Error("GITHUB_APP_CLIENT_ID and GITHUB_APP_CLIENT_SECRET must both be configured together.");
  }
  const redirectUri = env.GITHUB_APP_OAUTH_REDIRECT_URI?.trim();
  if (redirectUri) {
    const parsed = new URL(redirectUri);
    const isLoopback = ["127.0.0.1", "localhost", "[::1]", "::1"].includes(parsed.hostname.toLowerCase());
    if (parsed.protocol !== "https:" && !(isLoopback && parsed.protocol === "http:")) {
      throw new Error("GITHUB_APP_OAUTH_REDIRECT_URI must use HTTPS (or loopback HTTP for local development).");
    }
    return { clientId, clientSecret, redirectUri: parsed.toString() };
  }
  return { clientId, clientSecret };
}

async function readBoundedText(response: Response, maxBytes: number, errorCode: GitHubAppUserOAuthErrorCode): Promise<string> {
  const headerLength = response.headers.get("content-length");
  if (headerLength) {
    const declared = Number.parseInt(headerLength, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new GitHubAppUserOAuthError(errorCode, "GitHub API response exceeded size limit.");
    }
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new GitHubAppUserOAuthError(errorCode, "GitHub API response exceeded size limit.");
    }
    return text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new GitHubAppUserOAuthError(errorCode, "GitHub API response exceeded size limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Exchanges an optional GitHub App installation callback `code` for a short-lived user access token,
 * verifies the authorizing GitHub account and `GET /user/installations`, and immediately discards the token.
 */
export class GitHubAppUserOAuthClient {
  private readonly fetchImpl: typeof fetch;
  private readonly oauthOrigin: string;
  private readonly apiOrigin: string;
  private readonly timeoutMs: number;

  constructor(
    private readonly config: GitHubAppOAuthConfig,
    options: GitHubAppUserOAuthClientOptions = {}
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.oauthOrigin = validateOrigin(options.oauthBaseUrl ?? DEFAULT_OAUTH_BASE);
    this.apiOrigin = validateOrigin(options.apiBaseUrl ?? DEFAULT_API_BASE);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async verifyUserInstallations(code: string): Promise<VerifiedGitHubAppUserAuthorization> {
    const cleanCode = typeof code === "string" ? code.trim() : "";
    if (!cleanCode || cleanCode.length > 512 || /[\u0000-\u0020\u007f]/.test(cleanCode)) {
      throw new GitHubAppUserOAuthError("invalid_code", "Invalid GitHub App authorization code.");
    }
    const userAccessToken = await this.exchangeCode(cleanCode);
    const profile = await this.fetchUserProfile(userAccessToken);
    const installations = await this.fetchUserInstallations(userAccessToken);
    return {
      githubUserId: profile.githubUserId,
      githubLogin: profile.githubLogin,
      authorizedInstallationIds: installations
    };
  }

  private async exchangeCode(code: string): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const params = new URLSearchParams({
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        code
      });
      if (this.config.redirectUri) params.set("redirect_uri", this.config.redirectUri);

      const response = await this.fetchImpl(new URL("/login/oauth/access_token", this.oauthOrigin).toString(), {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": "CloudPilot"
        },
        body: params.toString(),
        redirect: "manual",
        signal: controller.signal
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        throw new GitHubAppUserOAuthError("token_exchange_failed", "GitHub OAuth token endpoint redirected unexpectedly.");
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new GitHubAppUserOAuthError("token_exchange_failed", "GitHub App authorization code exchange failed.");
      }
      const text = await readBoundedText(response, MAX_TOKEN_BYTES, "token_exchange_failed");
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(text) as Record<string, unknown>;
      } catch {
        throw new GitHubAppUserOAuthError("token_exchange_failed", "GitHub App token endpoint returned invalid JSON.");
      }
      if (typeof payload.error === "string") {
        if (payload.error === "bad_verification_code") {
          throw new GitHubAppUserOAuthError("invalid_code", "GitHub rejected the App authorization code.");
        }
        throw new GitHubAppUserOAuthError("token_exchange_failed", "GitHub App authorization code exchange returned an error.");
      }
      if (typeof payload.access_token !== "string" || payload.access_token.trim().length < 10) {
        throw new GitHubAppUserOAuthError("token_exchange_failed", "GitHub App token response did not include an access token.");
      }
      return payload.access_token;
    } catch (error) {
      if (error instanceof GitHubAppUserOAuthError) throw error;
      if (error instanceof Error && error.name === "AbortError") {
        throw new GitHubAppUserOAuthError("timeout", "GitHub App authorization exchange timed out.");
      }
      throw new GitHubAppUserOAuthError("token_exchange_failed", "GitHub App authorization exchange failed.");
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchUserProfile(accessToken: string): Promise<{ githubUserId: string; githubLogin: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(new URL("/user", this.apiOrigin).toString(), {
        method: "GET",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "CloudPilot"
        },
        redirect: "manual",
        signal: controller.signal
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        throw new GitHubAppUserOAuthError("user_profile_failed", "GitHub user API returned an unexpected redirect.");
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new GitHubAppUserOAuthError("user_profile_failed", "GitHub user profile verification failed.");
      }
      const text = await readBoundedText(response, MAX_JSON_BYTES, "user_profile_failed");
      const payload = JSON.parse(text) as Record<string, unknown>;
      const id = parsePositiveGitHubId(extractJsonIntegerToken(text, ["id"]) ?? payload.id);
      const login = typeof payload.login === "string" ? payload.login.trim() : "";
      if (!id || !login || login.length > 100) {
        throw new GitHubAppUserOAuthError("user_profile_failed", "GitHub profile did not include a valid account identifier.");
      }
      return { githubUserId: id, githubLogin: login };
    } catch (error) {
      if (error instanceof GitHubAppUserOAuthError) throw error;
      if (error instanceof Error && error.name === "AbortError") {
        throw new GitHubAppUserOAuthError("timeout", "GitHub user profile verification timed out.");
      }
      throw new GitHubAppUserOAuthError("user_profile_failed", "GitHub user profile verification failed.");
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchUserInstallations(accessToken: string): Promise<Set<string>> {
    const ids = new Set<string>();
    for (let page = 1; page <= MAX_INSTALLATION_PAGES; page += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const url = new URL(`/user/installations?per_page=100&page=${page}`, this.apiOrigin);
        const response = await this.fetchImpl(url.toString(), {
          method: "GET",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "CloudPilot"
          },
          redirect: "manual",
          signal: controller.signal
        });
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel().catch(() => undefined);
          throw new GitHubAppUserOAuthError("installations_lookup_failed", "GitHub installations API returned an unexpected redirect.");
        }
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new GitHubAppUserOAuthError("installations_lookup_failed", "Could not verify user GitHub App installations.");
        }
        const text = await readBoundedText(response, MAX_JSON_BYTES, "installations_lookup_failed");
        const payload = JSON.parse(text) as Record<string, unknown>;
        const entries = payload.installations;
        if (!Array.isArray(entries)) {
          throw new GitHubAppUserOAuthError("installations_lookup_failed", "GitHub installations response had an unexpected format.");
        }
        for (let i = 0; i < entries.length; i += 1) {
          const item = entries[i];
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const id = parsePositiveGitHubId(extractJsonIntegerToken(text, ["installations", i, "id"]) ?? (item as Record<string, unknown>).id);
          if (id) ids.add(id);
        }
        if (entries.length < 100) break;
      } catch (error) {
        if (error instanceof GitHubAppUserOAuthError) throw error;
        if (error instanceof Error && error.name === "AbortError") {
          throw new GitHubAppUserOAuthError("timeout", "GitHub user installations verification timed out.");
        }
        throw new GitHubAppUserOAuthError("installations_lookup_failed", "Could not verify user GitHub App installations.");
      } finally {
        clearTimeout(timer);
      }
    }
    return ids;
  }
}
