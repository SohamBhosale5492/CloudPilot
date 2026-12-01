import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type http from "node:http";
import type { PrismaClient } from "@prisma/client";
import type { SessionAuthenticationResult, SessionAuthenticator } from "../../../phase-06/src/api/server.js";
import type { SessionConfiguration } from "./auth-providers.js";

export const OAUTH_TX_COOKIE_NAME = "cloudpilot_oauth_tx";
export const CSRF_COOKIE_NAME = "cloudpilot_csrf";
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const LAST_SEEN_UPDATE_INTERVAL_MS = 60 * 1000;

export function sessionCookieName(cookieSecure: boolean): string {
  return cookieSecure ? "__Host-cloudpilot_session" : "cloudpilot_session";
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function sha256Base64Url(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("base64url");
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export function parseCookies(req: Pick<http.IncomingMessage, "headers">): Map<string, string> {
  const result = new Map<string, string>();
  const raw = req.headers.cookie;
  if (!raw || typeof raw !== "string") return result;
  for (const part of raw.split(";")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const val = part.slice(eqIndex + 1).trim();
    if (!key) continue;
    try {
      result.set(key, decodeURIComponent(val));
    } catch {
      result.set(key, val);
    }
  }
  return result;
}

function formatCookie(
  name: string,
  value: string,
  options: {
    httpOnly: boolean;
    secure: boolean;
    sameSite: "Lax" | "Strict";
    path: string;
    maxAgeSeconds?: number;
  }
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${options.path}`,
    `SameSite=${options.sameSite}`
  ];
  if (options.maxAgeSeconds !== undefined) {
    parts.push(`Max-Age=${options.maxAgeSeconds}`);
  }
  if (options.httpOnly) parts.push("HttpOnly");
  if (options.secure) parts.push("Secure");
  return parts.join("; ");
}

export function appendSetCookies(res: http.ServerResponse, cookies: readonly string[]): void {
  if (cookies.length === 0) return;
  const existing = res.getHeader("Set-Cookie");
  const prior = Array.isArray(existing) ? existing.map(String) : existing ? [String(existing)] : [];
  res.setHeader("Set-Cookie", [...prior, ...cookies]);
}

function isOriginAllowedForRequest(
  req: http.IncomingMessage,
  allowedOrigins: ReadonlySet<string>
): boolean {
  const originHeader = typeof req.headers.origin === "string" ? req.headers.origin.trim() : undefined;
  if (originHeader) {
    if (allowedOrigins.size === 0) return false;
    return allowedOrigins.has(originHeader);
  }
  const refererHeader = typeof req.headers.referer === "string" ? req.headers.referer.trim() : undefined;
  if (refererHeader) {
    if (allowedOrigins.size === 0) return false;
    try {
      const parsed = new URL(refererHeader);
      return allowedOrigins.has(parsed.origin);
    } catch {
      return false;
    }
  }
  return true;
}

export class OAuthStateValidationError extends Error {
  constructor(
    readonly code: "missing_state" | "invalid_or_expired_state" | "cookie_mismatch",
    message: string
  ) {
    super(message);
    this.name = "OAuthStateValidationError";
  }
}

export class DatabaseSessionService implements SessionAuthenticator {
  private readonly allowedOrigins: ReadonlySet<string>;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly config: SessionConfiguration,
    private readonly now: () => Date = () => new Date()
  ) {
    this.allowedOrigins = new Set(config.allowedOrigins);
  }

  get cookieName(): string {
    return sessionCookieName(this.config.cookieSecure);
  }

  async createOAuthTransaction(returnPath: string): Promise<{
    state: string;
    codeChallenge: string;
    txCookieHeader: string;
  }> {
    const state = randomBytes(32).toString("base64url");
    const flowNonce = randomBytes(32).toString("base64url");
    const pkceVerifier = randomBytes(32).toString("base64url");
    const codeChallenge = sha256Base64Url(pkceVerifier);
    const createdAt = this.now();
    const expiresAt = new Date(createdAt.getTime() + OAUTH_STATE_TTL_MS);

    await this.prisma.oAuthAuthState.create({
      data: {
        provider: "github",
        stateHash: sha256Hex(state),
        flowNonceHash: sha256Hex(flowNonce),
        codeChallengeHash: sha256Hex(pkceVerifier),
        returnPath,
        createdAt,
        expiresAt
      }
    });

    const txCookieHeader = formatCookie(OAUTH_TX_COOKIE_NAME, `${flowNonce}.${pkceVerifier}`, {
      httpOnly: true,
      secure: this.config.cookieSecure,
      sameSite: "Lax",
      path: "/api/v1/auth/github/callback",
      maxAgeSeconds: Math.floor(OAUTH_STATE_TTL_MS / 1000)
    });

    return { state, codeChallenge, txCookieHeader };
  }

  clearOAuthTransactionCookie(): string {
    return formatCookie(OAUTH_TX_COOKIE_NAME, "", {
      httpOnly: true,
      secure: this.config.cookieSecure,
      sameSite: "Lax",
      path: "/api/v1/auth/github/callback",
      maxAgeSeconds: 0
    });
  }

  async consumeOAuthTransaction(
    req: http.IncomingMessage,
    state: string
  ): Promise<{ returnPath: string; pkceVerifier: string }> {
    if (!state || state.length < 24 || state.length > 256 || /[\s\u0000-\u001f\u007f]/.test(state)) {
      throw new OAuthStateValidationError("missing_state", "Invalid or missing OAuth state parameter.");
    }
    const cookies = parseCookies(req);
    const txCookie = cookies.get(OAUTH_TX_COOKIE_NAME);
    if (!txCookie) {
      throw new OAuthStateValidationError("cookie_mismatch", "Missing OAuth transaction verification cookie.");
    }
    const dot = txCookie.indexOf(".");
    if (dot <= 10 || dot >= txCookie.length - 10) {
      throw new OAuthStateValidationError("cookie_mismatch", "Malformed OAuth transaction cookie.");
    }
    const flowNonce = txCookie.slice(0, dot);
    const pkceVerifier = txCookie.slice(dot + 1);
    const currentNow = this.now();

    const rows = await this.prisma.$queryRaw<Array<{ return_path: string }>>`
      UPDATE public.oauth_auth_states
      SET consumed_at = ${currentNow}
      WHERE provider = 'github'
        AND state_hash = ${sha256Hex(state)}
        AND flow_nonce_hash = ${sha256Hex(flowNonce)}
        AND code_challenge_hash = ${sha256Hex(pkceVerifier)}
        AND consumed_at IS NULL
        AND expires_at > ${currentNow}
      RETURNING return_path
    `;
    const consumed = rows[0];
    if (!consumed) {
      throw new OAuthStateValidationError("invalid_or_expired_state", "OAuth authorization state is invalid, expired, or already used.");
    }
    return { returnPath: consumed.return_path, pkceVerifier };
  }

  async createSession(input: {
    identityUserId: string;
    tenantId: string;
    issuer: string;
    subject: string;
    authProvider: "github";
    displayName: string;
    priorSessionCookieToken?: string;
  }): Promise<{ sessionId: string; setCookieHeaders: string[] }> {
    const currentNow = this.now();
    const expiresAt = new Date(currentNow.getTime() + this.config.ttlSeconds * 1000);
    const rawToken = randomBytes(32).toString("base64url");
    const rawCsrfToken = randomBytes(32).toString("base64url");

    const session = await this.prisma.$transaction(async (tx) => {
      if (input.priorSessionCookieToken) {
        await tx.authSession.updateMany({
          where: {
            tokenHash: sha256Hex(input.priorSessionCookieToken),
            revokedAt: null
          },
          data: { revokedAt: currentNow }
        });
      }
      return tx.authSession.create({
        data: {
          tokenHash: sha256Hex(rawToken),
          csrfTokenHash: sha256Hex(rawCsrfToken),
          identityUserId: input.identityUserId,
          tenantId: input.tenantId,
          issuer: input.issuer,
          subject: input.subject,
          authProvider: input.authProvider,
          displayName: input.displayName,
          createdAt: currentNow,
          lastSeenAt: currentNow,
          expiresAt
        }
      });
    });

    const sessionCookie = formatCookie(this.cookieName, rawToken, {
      httpOnly: true,
      secure: this.config.cookieSecure,
      sameSite: "Lax",
      path: "/",
      maxAgeSeconds: this.config.ttlSeconds
    });
    const csrfCookie = formatCookie(CSRF_COOKIE_NAME, rawCsrfToken, {
      httpOnly: false,
      secure: this.config.cookieSecure,
      sameSite: "Lax",
      path: "/",
      maxAgeSeconds: this.config.ttlSeconds
    });

    return {
      sessionId: session.id,
      setCookieHeaders: [sessionCookie, csrfCookie]
    };
  }

  readSessionCookieToken(req: Pick<http.IncomingMessage, "headers">): string | undefined {
    const cookies = parseCookies(req);
    return cookies.get(this.cookieName) ?? cookies.get("cloudpilot_session");
  }

  clearSessionCookies(): string[] {
    return [
      formatCookie(this.cookieName, "", {
        httpOnly: true,
        secure: this.config.cookieSecure,
        sameSite: "Lax",
        path: "/",
        maxAgeSeconds: 0
      }),
      formatCookie("cloudpilot_session", "", {
        httpOnly: true,
        secure: this.config.cookieSecure,
        sameSite: "Lax",
        path: "/",
        maxAgeSeconds: 0
      }),
      formatCookie(CSRF_COOKIE_NAME, "", {
        httpOnly: false,
        secure: this.config.cookieSecure,
        sameSite: "Lax",
        path: "/",
        maxAgeSeconds: 0
      })
    ];
  }

  async revokeSessionByRequest(req: http.IncomingMessage): Promise<string[]> {
    const rawToken = this.readSessionCookieToken(req);
    if (rawToken) {
      await this.prisma.authSession.updateMany({
        where: { tokenHash: sha256Hex(rawToken), revokedAt: null },
        data: { revokedAt: this.now() }
      });
    }
    return this.clearSessionCookies();
  }

  async authenticateRequest(
    req: http.IncomingMessage,
    method: string
  ): Promise<SessionAuthenticationResult> {
    const rawToken = this.readSessionCookieToken(req);
    if (!rawToken) {
      return { status: "none" };
    }

    const currentNow = this.now();
    const session = await this.prisma.authSession.findUnique({
      where: { tokenHash: sha256Hex(rawToken) },
      include: { user: { select: { id: true, status: true, displayName: true } } }
    });

    if (!session || session.revokedAt !== null || session.expiresAt <= currentNow || session.user.status !== "active") {
      return { status: "unauthenticated", error: "Unauthorized: Invalid or expired session." };
    }

    const upperMethod = method.toUpperCase();
    const isStateChanging = upperMethod !== "GET" && upperMethod !== "HEAD" && upperMethod !== "OPTIONS";
    if (isStateChanging) {
      if (!isOriginAllowedForRequest(req, this.allowedOrigins)) {
        return { status: "csrf_forbidden", error: "Forbidden: Untrusted request origin." };
      }
      const csrfHeader = typeof req.headers["x-cloudpilot-csrf"] === "string"
        ? req.headers["x-cloudpilot-csrf"].trim()
        : "";
      if (!csrfHeader || !timingSafeHexEqual(sha256Hex(csrfHeader), session.csrfTokenHash)) {
        return { status: "csrf_forbidden", error: "Forbidden: Missing or invalid CSRF token." };
      }
    }

    if (currentNow.getTime() - session.lastSeenAt.getTime() >= LAST_SEEN_UPDATE_INTERVAL_MS) {
      await this.prisma.authSession.updateMany({
        where: { id: session.id, revokedAt: null },
        data: { lastSeenAt: currentNow }
      });
    }

    return {
      status: "authenticated",
      identity: {
        userId: session.subject,
        tenantId: session.tenantId,
        roles: [],
        issuer: session.issuer,
        authProvider: "github",
        displayName: session.user.displayName ?? session.displayName ?? undefined,
        identityUserId: session.identityUserId
      }
    };
  }
}
