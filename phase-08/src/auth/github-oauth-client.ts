import type { GitHubOAuthConfiguration } from "./auth-providers.js";

export const GITHUB_OAUTH_ISSUER = "https://github.com";
const DEFAULT_AUTHORIZE_BASE = "https://github.com";
const DEFAULT_API_BASE = "https://api.github.com";
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;
const MAX_USER_RESPONSE_BYTES = 256 * 1024;

export type GitHubOAuthErrorCode =
  | "cancelled"
  | "invalid_code"
  | "token_exchange_failed"
  | "user_profile_failed"
  | "timeout";

export interface GitHubOAuthErrorDetails {
  readonly providerError?: string;
  readonly httpStatus?: number;
  readonly operation?: "token_exchange" | "user_profile";
}

function sanitizeProviderErrorCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(trimmed)) return undefined;
  return trimmed.toLowerCase();
}

export class GitHubOAuthClientError extends Error {
  readonly details?: GitHubOAuthErrorDetails;

  constructor(
    readonly code: GitHubOAuthErrorCode,
    message: string,
    details?: GitHubOAuthErrorDetails
  ) {
    super(message);
    this.name = "GitHubOAuthClientError";
    if (details) {
      this.details = Object.freeze({ ...details });
    }
  }
}

export interface VerifiedGitHubUserProfile {
  readonly subject: string;
  readonly login: string;
  readonly displayName: string;
}

export interface GitHubOAuthClientOptions {
  readonly fetchImpl?: typeof fetch;
  readonly oauthBaseUrl?: string;
  readonly apiBaseUrl?: string;
  readonly timeoutMs?: number;
}

function validateOAuthServiceOrigin(raw: string, fallback: string): string {
  const url = new URL(raw);
  const isLoopback = ["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname.toLowerCase());
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("OAuth service URL must not contain credentials or query strings.");
  }
  if (url.protocol !== "https:" && !(isLoopback && url.protocol === "http:")) {
    throw new Error(`Invalid OAuth service URL protocol for ${fallback}.`);
  }
  return url.origin;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const length = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(length) && length > maxBytes) {
      await response.body?.cancel();
      throw new GitHubOAuthClientError("user_profile_failed", "Provider response exceeded permitted size limit.");
    }
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new GitHubOAuthClientError("user_profile_failed", "Provider response exceeded permitted size limit.");
    }
    return text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new GitHubOAuthClientError("user_profile_failed", "Provider response exceeded permitted size limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c)), total).toString("utf8");
}

function sanitizeDisplayName(nameValue: unknown, login: string): string {
  const raw = typeof nameValue === "string" ? nameValue.normalize("NFC").trim() : "";
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "");
  const fallback = login.normalize("NFC").trim().replace(/[\u0000-\u001f\u007f]/g, "");
  const candidate = cleaned.length > 0 ? cleaned : fallback;
  return Array.from(candidate).slice(0, 120).join("");
}

export class GitHubOAuthClient {
  private readonly fetchImpl: typeof fetch;
  private readonly oauthBaseOrigin: string;
  private readonly apiBaseOrigin: string;
  private readonly timeoutMs: number;

  constructor(
    private readonly config: GitHubOAuthConfiguration,
    options: GitHubOAuthClientOptions = {}
  ) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.oauthBaseOrigin = validateOAuthServiceOrigin(options.oauthBaseUrl ?? DEFAULT_AUTHORIZE_BASE, DEFAULT_AUTHORIZE_BASE);
    this.apiBaseOrigin = validateOAuthServiceOrigin(options.apiBaseUrl ?? DEFAULT_API_BASE, DEFAULT_API_BASE);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  buildAuthorizationUrl(params: { state: string; codeChallenge: string }): string {
    const url = new URL("/login/oauth/authorize", this.oauthBaseOrigin);
    url.searchParams.set("client_id", this.config.clientId);
    url.searchParams.set("redirect_uri", this.config.callbackUrl);
    url.searchParams.set("state", params.state);
    url.searchParams.set("code_challenge", params.codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    if (this.config.scopes.length > 0) {
      url.searchParams.set("scope", this.config.scopes.join(" "));
    }
    return url.toString();
  }

  async exchangeCodeForProfile(input: {
    code: string;
    codeVerifier: string;
  }): Promise<VerifiedGitHubUserProfile> {
    if (typeof input.code !== "string" || input.code.length === 0 || input.code.length > 512 || /[\s\u0000-\u001f\u007f]/.test(input.code)) {
      throw new GitHubOAuthClientError("invalid_code", "Authorization code is missing or malformed.");
    }
    if (typeof input.codeVerifier !== "string" || input.codeVerifier.length < 32 || input.codeVerifier.length > 128) {
      throw new GitHubOAuthClientError("invalid_code", "PKCE verifier is missing or malformed.");
    }

    let accessToken: string | undefined;
    try {
      accessToken = await this.exchangeAuthorizationCode(input.code, input.codeVerifier);
      return await this.fetchVerifiedUser(accessToken);
    } finally {
      // Provider access token is intentionally ephemeral and discarded once identity retrieval finishes.
      accessToken = undefined;
    }
  }

  private async exchangeAuthorizationCode(code: string, codeVerifier: string): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const tokenUrl = new URL("/login/oauth/access_token", this.oauthBaseOrigin);
      const body = new URLSearchParams({
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        code,
        redirect_uri: this.config.callbackUrl,
        code_verifier: codeVerifier
      });

      const response = await this.fetchImpl(tokenUrl.toString(), {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": "CloudPilot"
        },
        body: body.toString(),
        redirect: "manual",
        signal: controller.signal
      });

      if (response.status >= 300 && response.status < 400) {
        throw new GitHubOAuthClientError(
          "token_exchange_failed",
          "GitHub OAuth token endpoint returned an unexpected redirect.",
          { httpStatus: response.status }
        );
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new GitHubOAuthClientError(
          "token_exchange_failed",
          `GitHub OAuth token exchange failed (HTTP ${response.status}).`,
          { httpStatus: response.status }
        );
      }

      const text = await readBoundedText(response, MAX_TOKEN_RESPONSE_BYTES);
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(text) as Record<string, unknown>;
      } catch {
        throw new GitHubOAuthClientError("token_exchange_failed", "GitHub OAuth token exchange returned invalid JSON.");
      }

      if (typeof payload.error === "string") {
        const providerError = sanitizeProviderErrorCode(payload.error) ?? "unrecognized_oauth_error";
        if (payload.error === "bad_verification_code" || payload.error === "incorrect_client_credentials") {
          throw new GitHubOAuthClientError(
            payload.error === "bad_verification_code" ? "invalid_code" : "token_exchange_failed",
            "GitHub rejected the authorization code exchange.",
            { providerError, httpStatus: response.status }
          );
        }
        throw new GitHubOAuthClientError(
          "token_exchange_failed",
          "GitHub returned an OAuth token error.",
          { providerError, httpStatus: response.status }
        );
      }

      const token = payload.access_token;
      if (typeof token !== "string" || token.trim().length < 10) {
        throw new GitHubOAuthClientError("token_exchange_failed", "GitHub OAuth response did not contain a valid access token.");
      }
      return token;
    } catch (error) {
      if (error instanceof GitHubOAuthClientError) throw error;
      if (error instanceof Error && error.name === "AbortError") {
        throw new GitHubOAuthClientError("timeout", "GitHub OAuth token exchange timed out.", { operation: "token_exchange" });
      }
      throw new GitHubOAuthClientError("token_exchange_failed", "GitHub OAuth token exchange failed.");
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchVerifiedUser(accessToken: string): Promise<VerifiedGitHubUserProfile> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const userUrl = new URL("/user", this.apiBaseOrigin);
      const response = await this.fetchImpl(userUrl.toString(), {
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
        throw new GitHubOAuthClientError(
          "user_profile_failed",
          "GitHub user profile API returned an unexpected redirect.",
          { httpStatus: response.status }
        );
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new GitHubOAuthClientError(
          "user_profile_failed",
          `GitHub user profile request failed (HTTP ${response.status}).`,
          { httpStatus: response.status }
        );
      }

      const text = await readBoundedText(response, MAX_USER_RESPONSE_BYTES);
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(text) as Record<string, unknown>;
      } catch {
        throw new GitHubOAuthClientError("user_profile_failed", "GitHub user profile endpoint returned invalid JSON.");
      }

      if (typeof payload.id !== "number" || !Number.isSafeInteger(payload.id) || payload.id <= 0) {
        throw new GitHubOAuthClientError("user_profile_failed", "GitHub profile did not include a valid immutable user identifier.");
      }
      if (typeof payload.login !== "string" || payload.login.trim().length === 0 || payload.login.length > 100) {
        throw new GitHubOAuthClientError("user_profile_failed", "GitHub profile did not include a valid account login.");
      }

      const login = payload.login.trim();
      return {
        subject: String(payload.id),
        login,
        displayName: sanitizeDisplayName(payload.name, login)
      };
    } catch (error) {
      if (error instanceof GitHubOAuthClientError) throw error;
      if (error instanceof Error && error.name === "AbortError") {
        throw new GitHubOAuthClientError("timeout", "GitHub user profile request timed out.", { operation: "user_profile" });
      }
      throw new GitHubOAuthClientError("user_profile_failed", "GitHub user profile lookup failed.");
    } finally {
      clearTimeout(timer);
    }
  }
}
