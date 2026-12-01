import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { URL } from "node:url";

export type TelemetryNetworkMode =
  | "hosted_saas"
  | "trusted_local_development"
  | "trusted_self_hosted";

export type TelemetryDiagnosticCode =
  | "TARGET_INVALID"
  | "SSRF_BLOCKED"
  | "PROBE_TIMEOUT"
  | "PROBE_FAILED"
  | "RESPONSE_TOO_LARGE"
  | "REDIRECT_DISALLOWED";

export interface TelemetryDnsAddress {
  address: string;
  family: 4 | 6;
}

export type TelemetryDnsResolver = (
  hostname: string,
  options: { all: true; verbatim: true }
) => Promise<TelemetryDnsAddress[]>;

export interface TelemetryPrivateCidrRule {
  protocol?: "http:" | "https:";
  cidr: string;
  family: 4 | 6;
  network: bigint;
  prefixLength: number;
  port: number;
}

export interface TelemetryNetworkPolicy {
  readonly mode: TelemetryNetworkMode;
  readonly allowedLocalOrigins: ReadonlySet<string>;
  readonly allowedPrivateOrigins: ReadonlySet<string>;
  readonly allowedPrivateCidrs: readonly TelemetryPrivateCidrRule[];
  readonly allowedPublicPorts: ReadonlySet<number>;
  readonly allowPrivateIps?: false;
}

export interface TelemetryNetworkPolicyEnvironment {
  CLOUDPILOT_TELEMETRY_NETWORK_MODE?: string;
  CLOUDPILOT_TELEMETRY_ALLOWED_LOCAL_TARGETS?: string;
  CLOUDPILOT_TELEMETRY_ALLOWED_PRIVATE_TARGETS?: string;
  CLOUDPILOT_TELEMETRY_ALLOWED_PUBLIC_PORTS?: string;
}

export interface TelemetryUrlValidationOptions {
  rejectCredentials?: boolean;
  rejectSensitiveQueryParams?: boolean;
}

export interface TelemetryUrlValidationResult {
  valid: boolean;
  sanitizedUrl?: string;
  normalizedHostname?: string;
  protocol?: "http:" | "https:";
  port?: number;
  isIpLiteral?: boolean;
  ipFamily?: 4 | 6;
  normalizedIp?: string;
  reason?: string;
  diagnosticCode?: "TARGET_INVALID" | "SSRF_BLOCKED";
}

export interface GuardedFetchOptions {
  timeoutMs?: number;
  maxResponseBytes?: number;
  dnsResolver?: TelemetryDnsResolver;
}

export class TelemetryNetworkPolicyError extends Error {
  constructor(
    readonly diagnosticCode: TelemetryDiagnosticCode,
    message: string
  ) {
    super(message);
    this.name = "TelemetryNetworkPolicyError";
  }
}

export const SENSITIVE_QUERY_PATTERNS = [
  "token",
  "secret",
  "key",
  "auth",
  "pass",
  "pwd",
  "credential",
  "sig",
  "session",
  "bearer"
] as const;

export const DEFAULT_PUBLIC_TELEMETRY_PORTS: ReadonlySet<number> = new Set([
  80,
  443,
  3100,
  4002,
  8080,
  8443,
  9090,
  16686
]);

/** Sensitive infrastructure/database/management ports unconditionally denied for telemetry HTTP requests. */
export const BLOCKED_INFRASTRUCTURE_PORTS: ReadonlySet<number> = new Set([
  21, 22, 23, 25, 53, 69, 110, 111, 135, 137, 138, 139, 143, 161, 389,
  445, 465, 514, 587, 636, 873, 993, 995, 1433, 1521, 2049, 2375, 2376,
  3306, 3389, 5432, 5900, 6379, 6443, 9200, 10250, 10255, 11211, 27017
]);

const ALWAYS_BLOCKED_METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.internal",
  "metadata",
  "instance-data",
  "169.254.169.254",
  "168.63.129.16",
  "100.100.100.200",
  "fd00:ec2::254"
]);

const INTERNAL_HOST_SUFFIXES = [
  ".metadata.google.internal",
  ".internal",
  ".local",
  ".localhost",
  ".localdomain",
  ".lan",
  ".home",
  ".corp",
  ".arpa",
  ".svc",
  ".cluster.local"
] as const;

export const HOSTED_SAAS_POLICY: TelemetryNetworkPolicy = Object.freeze({
  mode: "hosted_saas",
  allowedLocalOrigins: new Set<string>(),
  allowedPrivateOrigins: new Set<string>(),
  allowedPrivateCidrs: [],
  allowedPublicPorts: DEFAULT_PUBLIC_TELEMETRY_PORTS
});

export function createHostedSaasPolicy(allowedPublicPorts?: Iterable<number>): TelemetryNetworkPolicy {
  const ports = allowedPublicPorts ? validatePublicPortSet(Array.from(allowedPublicPorts)) : DEFAULT_PUBLIC_TELEMETRY_PORTS;
  return Object.freeze({
    mode: "hosted_saas",
    allowedLocalOrigins: new Set<string>(),
    allowedPrivateOrigins: new Set<string>(),
    allowedPrivateCidrs: [],
    allowedPublicPorts: ports
  });
}

export function createTrustedLocalPolicy(
  allowedLocalTargets: readonly string[],
  allowedPublicPorts?: Iterable<number>
): TelemetryNetworkPolicy {
  const origins = parseAllowedLocalTargets(allowedLocalTargets);
  const ports = allowedPublicPorts ? validatePublicPortSet(Array.from(allowedPublicPorts)) : DEFAULT_PUBLIC_TELEMETRY_PORTS;
  return Object.freeze({
    mode: "trusted_local_development",
    allowedLocalOrigins: origins,
    allowedPrivateOrigins: new Set<string>(),
    allowedPrivateCidrs: [],
    allowedPublicPorts: ports
  });
}

export function createTrustedSelfHostedPolicy(
  allowedPrivateTargets: readonly string[],
  allowedPublicPorts?: Iterable<number>
): TelemetryNetworkPolicy {
  const { origins, cidrs } = parseAllowedPrivateTargets(allowedPrivateTargets);
  const ports = allowedPublicPorts ? validatePublicPortSet(Array.from(allowedPublicPorts)) : DEFAULT_PUBLIC_TELEMETRY_PORTS;
  return Object.freeze({
    mode: "trusted_self_hosted",
    allowedLocalOrigins: new Set<string>(),
    allowedPrivateOrigins: origins,
    allowedPrivateCidrs: cidrs,
    allowedPublicPorts: ports
  });
}

/**
 * Resolves deployment telemetry network policy from environment variables.
 * Fails closed: missing mode defaults strictly to hosted_saas; invalid mode or allowlist throws.
 */
export function resolveTelemetryNetworkPolicyFromEnv(
  env: TelemetryNetworkPolicyEnvironment = process.env as TelemetryNetworkPolicyEnvironment
): TelemetryNetworkPolicy {
  const rawMode = env.CLOUDPILOT_TELEMETRY_NETWORK_MODE;
  const mode: TelemetryNetworkMode =
    rawMode === undefined
      ? "hosted_saas"
      : parseTelemetryNetworkMode(rawMode);

  const publicPorts = parsePublicPortsEnv(env.CLOUDPILOT_TELEMETRY_ALLOWED_PUBLIC_PORTS);

  if (mode === "hosted_saas") {
    return createHostedSaasPolicy(publicPorts);
  }

  if (mode === "trusted_local_development") {
    const rawTargets = env.CLOUDPILOT_TELEMETRY_ALLOWED_LOCAL_TARGETS?.trim() ?? "";
    const entries = rawTargets ? rawTargets.split(",").map((item) => item.trim()).filter(Boolean) : [];
    return createTrustedLocalPolicy(entries, publicPorts);
  }

  const rawPrivate = env.CLOUDPILOT_TELEMETRY_ALLOWED_PRIVATE_TARGETS?.trim() ?? "";
  const entries = rawPrivate ? rawPrivate.split(",").map((item) => item.trim()).filter(Boolean) : [];
  return createTrustedSelfHostedPolicy(entries, publicPorts);
}

function parseTelemetryNetworkMode(value: string): TelemetryNetworkMode {
  const trimmed = value.trim();
  if (trimmed === "hosted_saas" || trimmed === "trusted_local_development" || trimmed === "trusted_self_hosted") {
    return trimmed;
  }
  throw new Error(
    `Invalid CLOUDPILOT_TELEMETRY_NETWORK_MODE '${value}'. Must be 'hosted_saas', 'trusted_local_development', or 'trusted_self_hosted'.`
  );
}

function parsePublicPortsEnv(raw: string | undefined): ReadonlySet<number> {
  if (raw === undefined) {
    return DEFAULT_PUBLIC_TELEMETRY_PORTS;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("CLOUDPILOT_TELEMETRY_ALLOWED_PUBLIC_PORTS must not be empty when specified.");
  }
  const parsed = trimmed.split(",").map((part) => {
    const token = part.trim();
    if (!/^[1-9]\d*$/.test(token)) {
      throw new Error(`Invalid port '${part}' in CLOUDPILOT_TELEMETRY_ALLOWED_PUBLIC_PORTS.`);
    }
    return Number.parseInt(token, 10);
  });
  return validatePublicPortSet(parsed);
}

function validatePublicPortSet(ports: readonly number[]): ReadonlySet<number> {
  const set = new Set<number>();
  for (const port of ports) {
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error(`Invalid telemetry port '${port}'.`);
    }
    if (BLOCKED_INFRASTRUCTURE_PORTS.has(port)) {
      throw new Error(`Port ${port} is a blocked infrastructure port and cannot be permitted for telemetry.`);
    }
    set.add(port);
  }
  return set;
}

function parseAllowedLocalTargets(entries: readonly string[]): ReadonlySet<string> {
  const origins = new Set<string>();
  for (const entry of entries) {
    let parsed: URL;
    try {
      parsed = new URL(entry);
    } catch {
      throw new Error(`Invalid local telemetry target allowlist entry '${entry}'.`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Local telemetry allowlist entry '${entry}' must use http or https.`);
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash || (parsed.pathname && parsed.pathname !== "/")) {
      throw new Error(`Local telemetry allowlist entry '${entry}' must specify scheme, host, and port only.`);
    }
    if (!parsed.port) {
      throw new Error(`Local telemetry allowlist entry '${entry}' must include an explicit port.`);
    }
    const port = Number.parseInt(parsed.port, 10);
    if (!Number.isInteger(port) || port <= 0 || port > 65535 || BLOCKED_INFRASTRUCTURE_PORTS.has(port)) {
      throw new Error(`Local telemetry allowlist entry '${entry}' uses an invalid or prohibited port.`);
    }
    const cleanHost = normalizeHostname(parsed.hostname);
    if (cleanHost.includes("*") || !isStrictLoopbackHost(cleanHost)) {
      throw new Error(`Local telemetry allowlist entry '${entry}' must target a loopback host (127.0.0.1, localhost, or [::1]).`);
    }
    origins.add(formatOrigin(parsed.protocol, cleanHost, port));
  }
  return origins;
}

function parseAllowedPrivateTargets(entries: readonly string[]): {
  origins: ReadonlySet<string>;
  cidrs: readonly TelemetryPrivateCidrRule[];
} {
  const origins = new Set<string>();
  const cidrs: TelemetryPrivateCidrRule[] = [];

  for (const entry of entries) {
    if (entry.includes("*")) {
      throw new Error(`Wildcard target '${entry}' is forbidden in CLOUDPILOT_TELEMETRY_ALLOWED_PRIVATE_TARGETS.`);
    }

    // Check CIDR:port syntax: e.g. 10.20.0.0/16:9090 or [fd10::/64]:9090 or http://10.20.0.0/16:9090
    const cidrMatch = entry.match(/^(?:(https?):\/\/)?(?:\[([0-9a-fA-F:]+\/\d{1,3})\]|(\d+\.\d+\.\d+\.\d+\/\d{1,2})):(\d{1,5})$/);
    if (cidrMatch) {
      const protocol = cidrMatch[1] ? (`${cidrMatch[1]}:` as "http:" | "https:") : undefined;
      const cidrText = cidrMatch[2] ?? cidrMatch[3]!;
      const port = Number.parseInt(cidrMatch[4]!, 10);
      if (!Number.isInteger(port) || port <= 0 || port > 65535 || BLOCKED_INFRASTRUCTURE_PORTS.has(port)) {
        throw new Error(`Private telemetry CIDR entry '${entry}' uses an invalid or prohibited port.`);
      }
      const parsedCidr = parsePrivateCidrRule(cidrText, protocol, port);
      cidrs.push(parsedCidr);
      continue;
    }

    let parsed: URL;
    try {
      parsed = new URL(entry);
    } catch {
      throw new Error(`Invalid private telemetry target allowlist entry '${entry}'.`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Private telemetry allowlist entry '${entry}' must use http or https.`);
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash || (parsed.pathname && parsed.pathname !== "/")) {
      throw new Error(`Private telemetry allowlist entry '${entry}' must specify scheme, host, and port only.`);
    }
    const cleanHost = normalizeHostname(parsed.hostname);
    if (!cleanHost) {
      throw new Error(`Private telemetry allowlist entry '${entry}' has an empty host.`);
    }
    const port = effectivePort(parsed);
    if (BLOCKED_INFRASTRUCTURE_PORTS.has(port)) {
      throw new Error(`Private telemetry allowlist entry '${entry}' uses prohibited port ${port}.`);
    }
    if (isAlwaysProhibitedHostname(cleanHost)) {
      throw new Error(`Infrastructure/metadata destination '${entry}' cannot be allowlisted.`);
    }
    const ipInfo = parseNormalizedIp(cleanHost);
    if (ipInfo && classifyIpAddress(ipInfo) === "always_blocked") {
      throw new Error(`Prohibited network address '${entry}' cannot be allowlisted.`);
    }
    origins.add(formatOrigin(parsed.protocol, cleanHost, port));
  }

  return { origins, cidrs };
}

function parsePrivateCidrRule(
  cidrText: string,
  protocol: "http:" | "https:" | undefined,
  port: number
): TelemetryPrivateCidrRule {
  const slashIdx = cidrText.indexOf("/");
  if (slashIdx <= 0) {
    throw new Error(`Malformed CIDR '${cidrText}'.`);
  }
  const ipStr = cidrText.slice(0, slashIdx);
  const prefix = Number.parseInt(cidrText.slice(slashIdx + 1), 10);
  const parsedIp = parseNormalizedIp(ipStr);
  if (!parsedIp) {
    throw new Error(`Invalid IP in CIDR '${cidrText}'.`);
  }
  if (parsedIp.family === 4) {
    if (!Number.isInteger(prefix) || prefix < 8 || prefix > 32) {
      throw new Error(`IPv4 CIDR '${cidrText}' must have a prefix between /8 and /32.`);
    }
    const mask = (~0n << BigInt(32 - prefix)) & 0xffffffffn;
    const network = parsedIp.value & mask;
    if (prefix <= 16) {
      // Refuse broad ranges overlapping always-blocked 0/8, 127/8? Wait: forbid overlapping 169.254/16 or 0/8 or multicast
      if ((network >> 24n) === 0n || (network >> 24n) >= 224n || ((network >> 16n) === ((169n << 8n) | 254n))) {
        throw new Error(`CIDR '${cidrText}' overlaps prohibited link-local/unspecified/multicast ranges.`);
      }
    } else if (classifyIpAddress({ family: 4, value: network, canonical: ipStr }) === "always_blocked") {
      throw new Error(`CIDR '${cidrText}' falls within an always-blocked network range.`);
    }
    return { protocol, cidr: cidrText, family: 4, network, prefixLength: prefix, port };
  }

  if (!Number.isInteger(prefix) || prefix < 16 || prefix > 128) {
    throw new Error(`IPv6 CIDR '${cidrText}' must have a prefix between /16 and /128.`);
  }
  const mask = ((1n << 128n) - 1n) ^ ((1n << BigInt(128 - prefix)) - 1n);
  const network = parsedIp.value & mask;
  if (classifyIpAddress({ family: 6, value: network, canonical: ipStr }) === "always_blocked") {
    throw new Error(`IPv6 CIDR '${cidrText}' falls within an always-blocked network range.`);
  }
  return { protocol, cidr: cidrText, family: 6, network, prefixLength: prefix, port };
}

function normalizeHostname(rawHostname: string): string {
  return rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

function effectivePort(parsed: URL): number {
  if (parsed.port) {
    return Number.parseInt(parsed.port, 10);
  }
  return parsed.protocol === "https:" ? 443 : 80;
}

function formatOrigin(protocol: string, cleanHost: string, port: number): string {
  const bracketed = cleanHost.includes(":") ? `[${cleanHost}]` : cleanHost;
  return `${protocol}//${bracketed}:${port}`;
}

function isAlwaysProhibitedHostname(cleanHost: string): boolean {
  if (!cleanHost) return true;
  if (cleanHost.includes("%")) return true; // IPv6 zone IDs are never allowed
  if (ALWAYS_BLOCKED_METADATA_HOSTS.has(cleanHost)) return true;
  if (cleanHost.endsWith(".metadata.google.internal")) return true;
  return false;
}

function isInternalDomainName(cleanHost: string): boolean {
  if (!cleanHost.includes(".")) return true;
  return INTERNAL_HOST_SUFFIXES.some((suffix) => cleanHost.endsWith(suffix));
}

function isStrictLoopbackHost(cleanHost: string): boolean {
  if (cleanHost === "localhost" || cleanHost.endsWith(".localhost")) return true;
  const parsed = parseNormalizedIp(cleanHost);
  return parsed !== null && classifyIpAddress(parsed) === "loopback";
}

interface ParsedIp {
  family: 4 | 6;
  value: bigint;
  canonical: string;
}

function parseIpv4DottedOrInteger(host: string): ParsedIp | null {
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    const num = host.toLowerCase().startsWith("0x") ? Number.parseInt(host, 16) : Number.parseInt(host, 10);
    if (!Number.isSafeInteger(num) || num < 0 || num > 0xffffffff) return null;
    const a = (num >>> 24) & 255;
    const b = (num >>> 16) & 255;
    const c = (num >>> 8) & 255;
    const d = num & 255;
    return { family: 4, value: BigInt(num >>> 0), canonical: `${a}.${b}.${c}.${d}` };
  }

  const parts = host.split(".");
  if (parts.length < 2 || parts.length > 4) return null;
  const parsedParts: number[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (!part) return null;
    let num: number;
    if (/^0x[0-9a-f]+$/i.test(part)) {
      num = Number.parseInt(part, 16);
    } else if (/^0[0-7]+$/.test(part)) {
      num = Number.parseInt(part, 8);
    } else if (/^\d+$/.test(part)) {
      num = Number.parseInt(part, 10);
    } else {
      return null;
    }
    const maxForPart = i === parts.length - 1 && parts.length < 4
      ? (1 << (8 * (5 - parts.length))) - 1
      : 255;
    if (!Number.isSafeInteger(num) || num < 0 || num > maxForPart) return null;
    parsedParts.push(num);
  }

  let value32 = 0;
  if (parsedParts.length === 4) {
    value32 = ((parsedParts[0]! << 24) | (parsedParts[1]! << 16) | (parsedParts[2]! << 8) | parsedParts[3]!) >>> 0;
  } else if (parsedParts.length === 3) {
    value32 = ((parsedParts[0]! << 24) | (parsedParts[1]! << 16) | parsedParts[2]!) >>> 0;
  } else {
    value32 = ((parsedParts[0]! << 24) | parsedParts[1]!) >>> 0;
  }
  const a = (value32 >>> 24) & 255;
  const b = (value32 >>> 16) & 255;
  const c = (value32 >>> 8) & 255;
  const d = value32 & 255;
  return { family: 4, value: BigInt(value32), canonical: `${a}.${b}.${c}.${d}` };
}

function parseIpv6BigInt(host: string): bigint | null {
  if (host.includes("%")) return null;
  let working = host.toLowerCase();

  // Handle embedded IPv4 tail if present
  const lastColon = working.lastIndexOf(":");
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const ipv4 = parseIpv4DottedOrInteger(working.slice(lastColon + 1));
    if (!ipv4) return null;
    const hi = Number((ipv4.value >> 16n) & 0xffffn).toString(16);
    const lo = Number(ipv4.value & 0xffffn).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = working.split("::");
  if (doubleColonParts.length > 2) return null;

  let hextets: number[] = [];
  if (doubleColonParts.length === 2) {
    const left = doubleColonParts[0] ? doubleColonParts[0].split(":") : [];
    const right = doubleColonParts[1] ? doubleColonParts[1].split(":") : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    const parseGroup = (group: string) => {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      return Number.parseInt(group, 16);
    };
    const leftNums = left.map(parseGroup);
    const rightNums = right.map(parseGroup);
    if (leftNums.some((n) => n === null) || rightNums.some((n) => n === null)) return null;
    hextets = [
      ...(leftNums as number[]),
      ...Array<number>(missing).fill(0),
      ...(rightNums as number[])
    ];
  } else {
    const groups = working.split(":");
    if (groups.length !== 8) return null;
    for (const group of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      hextets.push(Number.parseInt(group, 16));
    }
  }

  if (hextets.length !== 8) return null;
  let result = 0n;
  for (const h of hextets) {
    result = (result << 16n) | BigInt(h);
  }
  return result;
}

export function parseNormalizedIp(raw: string): ParsedIp | null {
  const clean = normalizeHostname(raw);
  if (!clean || clean.includes("%")) return null;
  if (clean.includes(":")) {
    const v6 = parseIpv6BigInt(clean);
    if (v6 === null) return null;
    const canonical = v6 === 1n ? "::1" : v6 === 0n ? "::" : clean;
    return { family: 6, value: v6, canonical };
  }
  return parseIpv4DottedOrInteger(clean);
}

type IpClassification = "always_blocked" | "loopback" | "private" | "public";

function classifyIpv4Int(v4: bigint): IpClassification {
  const a = Number((v4 >> 24n) & 0xffn);
  const b = Number((v4 >> 16n) & 0xffn);
  const c = Number((v4 >> 8n) & 0xffn);
  const d = Number(v4 & 0xffn);

  // Always blocked infrastructure, link-local/IMDS, unspecified, multicast, broadcast/reserved
  if (a === 0) return "always_blocked"; // 0.0.0.0/8
  if (a === 169 && b === 254) return "always_blocked"; // 169.254.0.0/16 (IMDS / link-local)
  if (a === 168 && b === 63 && c === 129 && d === 16) return "always_blocked"; // Azure Wireserver
  if (a === 100 && b === 100 && c === 100 && d === 200) return "always_blocked"; // Alibaba IMDS
  if (a >= 224) return "always_blocked"; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved & 255.255.255.255

  // Loopback
  if (a === 127) return "loopback"; // 127.0.0.0/8

  // Private / non-publicly-routable ranges
  if (a === 10) return "private"; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return "private"; // 100.64.0.0/10 CGNAT
  if (a === 172 && b >= 16 && b <= 31) return "private"; // 172.16.0.0/12
  if (a === 192 && b === 168) return "private"; // 192.168.0.0/16
  if (a === 192 && b === 0 && c === 0) return "private"; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return "private"; // 192.0.2.0/24 TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return "private"; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return "private"; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return "private"; // 203.0.113.0/24 TEST-NET-3

  return "public";
}

function classifyIpAddress(ip: ParsedIp): IpClassification {
  if (ip.family === 4) {
    return classifyIpv4Int(ip.value);
  }

  const v6 = ip.value;
  if (v6 === 0n) return "always_blocked"; // :: unspecified
  if (v6 === 1n) return "loopback"; // ::1 loopback

  // IPv4-mapped IPv6 ::ffff:0:0/96
  if ((v6 >> 32n) === 0xffffn) {
    return classifyIpv4Int(v6 & 0xffffffffn);
  }

  // Deprecated IPv4-compatible IPv6 ::/96 (excluding :: and ::1 handled above)
  if ((v6 >> 32n) === 0n) {
    return classifyIpv4Int(v6 & 0xffffffffn);
  }

  // Transition / special non-public IPv6 ranges (6to4 2002::/16, Teredo 2001::/32, NAT64 64:ff9b::/96 & 64:ff9b:1::/48)
  const top16 = Number((v6 >> 112n) & 0xffffn);
  const top32 = Number((v6 >> 96n) & 0xffffffffn);
  if (top16 === 0x2002) {
    // 6to4 embeds IPv4 in bits 96..65 -> check embedded IPv4; block unconditionally if not public, or block all 6to4
    const embeddedV4 = (v6 >> 80n) & 0xffffffffn;
    const embeddedClass = classifyIpv4Int(embeddedV4);
    return embeddedClass === "public" ? "private" : embeddedClass;
  }
  if (top32 === 0x20010000) return "always_blocked"; // Teredo 2001::/32
  if (top32 === 0x20010db8) return "always_blocked"; // Documentation 2001:db8::/32
  if ((v6 >> 96n) === 0x0064ff9bn) return "always_blocked"; // NAT64 well-known 64:ff9b::/96
  if ((v6 >> 80n) === 0x0064ff9b0001n) return "always_blocked"; // NAT64 local 64:ff9b:1::/48
  if ((v6 >> 64n) === 0x0100000000000000n) return "always_blocked"; // Discard 100::/64

  // Multicast ff00::/8
  if ((v6 >> 120n) === 0xffn) return "always_blocked";
  // Link-local fe80::/10
  if ((v6 >> 118n) === (0xfe80n >> 6n)) return "always_blocked";
  // Deprecated site-local fec0::/10
  if ((v6 >> 118n) === (0xfec0n >> 6n)) return "always_blocked";
  // AWS IPv6 IMDS fd00:ec2::254
  if (v6 === 0xfd000ec2000000000000000000000254n) return "always_blocked";

  // Unique local fc00::/7
  if ((v6 >> 121n) === (0xfc00n >> 9n)) return "private";

  return "public";
}

function matchesCidrRule(
  rule: TelemetryPrivateCidrRule,
  protocol: "http:" | "https:",
  port: number,
  ip: ParsedIp
): boolean {
  if (rule.port !== port) return false;
  if (rule.protocol && rule.protocol !== protocol) return false;
  if (rule.family !== ip.family) return false;
  if (ip.family === 4) {
    const mask = (~0n << BigInt(32 - rule.prefixLength)) & 0xffffffffn;
    return (ip.value & mask) === rule.network;
  }
  const mask = ((1n << 128n) - 1n) ^ ((1n << BigInt(128 - rule.prefixLength)) - 1n);
  return (ip.value & mask) === rule.network;
}

function checkResolvedIpAgainstPolicy(
  policy: TelemetryNetworkPolicy,
  protocol: "http:" | "https:",
  cleanHost: string,
  port: number,
  ip: ParsedIp
): { allowed: true } | { allowed: false; reason: string } {
  const classification = classifyIpAddress(ip);
  if (classification === "always_blocked") {
    return { allowed: false, reason: "Destination IP address is blocked by SSRF policy." };
  }

  if (policy.mode === "hosted_saas") {
    if (classification !== "public") {
      return {
        allowed: false,
        reason: `Non-public destination (${classification}) is prohibited in hosted SaaS mode. Inspecting private or localhost targets requires a secure runtime connector.`
      };
    }
    if (!policy.allowedPublicPorts.has(port)) {
      return {
        allowed: false,
        reason: `Destination port ${port} is not permitted for telemetry requests in hosted SaaS mode.`
      };
    }
    return { allowed: true };
  }

  if (policy.mode === "trusted_local_development") {
    if (classification === "loopback") {
      const originByHost = formatOrigin(protocol, cleanHost, port);
      const originByIp = formatOrigin(protocol, ip.canonical, port);
      if (!policy.allowedLocalOrigins.has(originByHost) && !policy.allowedLocalOrigins.has(originByIp)) {
        return {
          allowed: false,
          reason: "Local destination is not in the operator-approved local telemetry allowlist."
        };
      }
      return { allowed: true };
    }
    if (classification === "private") {
      return {
        allowed: false,
        reason: "Private network destinations are not permitted in trusted local development mode unless explicitly self-hosted."
      };
    }
    if (!policy.allowedPublicPorts.has(port)) {
      return {
        allowed: false,
        reason: `Destination port ${port} is not permitted by telemetry network security policy.`
      };
    }
    return { allowed: true };
  }

  // trusted_self_hosted
  if (classification === "loopback" || classification === "private") {
    const originByHost = formatOrigin(protocol, cleanHost, port);
    const originByIp = formatOrigin(protocol, ip.canonical, port);
    const originMatched =
      policy.allowedPrivateOrigins.has(originByHost) ||
      policy.allowedPrivateOrigins.has(originByIp);
    const cidrMatched = policy.allowedPrivateCidrs.some((rule) => matchesCidrRule(rule, protocol, port, ip));
    if (!originMatched && !cidrMatched) {
      return {
        allowed: false,
        reason: "Private or loopback destination is not in the operator-approved self-hosted telemetry allowlist."
      };
    }
    return { allowed: true };
  }

  const publicOriginMatched =
    policy.allowedPrivateOrigins.has(formatOrigin(protocol, cleanHost, port)) ||
    policy.allowedPrivateOrigins.has(formatOrigin(protocol, ip.canonical, port));
  if (!publicOriginMatched && !policy.allowedPublicPorts.has(port)) {
    return {
      allowed: false,
      reason: `Destination port ${port} is not permitted by telemetry network security policy.`
    };
  }
  return { allowed: true };
}

/**
 * Validates and sanitizes a telemetry URL syntactically and against the active deployment network policy.
 * Rejects embedded URL credentials unless allowLegacyCredentialsRedaction is explicitly needed for non-telemetry hints.
 */
export function validateTelemetryUrl(
  rawUrl: string,
  policy: TelemetryNetworkPolicy = HOSTED_SAAS_POLICY,
  options: TelemetryUrlValidationOptions = {}
): TelemetryUrlValidationResult {
  const rejectCredentials = options.rejectCredentials ?? true;
  const rejectSensitiveQueryParams = options.rejectSensitiveQueryParams ?? false;

  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    return {
      valid: false,
      reason: "URL must be a non-empty string.",
      diagnosticCode: "TARGET_INVALID"
    };
  }
  if (/[\u0000-\u001f\u007f]/.test(rawUrl)) {
    return {
      valid: false,
      reason: "URL contains invalid control characters.",
      diagnosticCode: "TARGET_INVALID"
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      valid: false,
      reason: "Malformed URL.",
      diagnosticCode: "TARGET_INVALID"
    };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      valid: false,
      reason: `Unsupported protocol ${parsed.protocol}. Only http and https are allowed.`,
      diagnosticCode: "TARGET_INVALID"
    };
  }

  if (parsed.username || parsed.password) {
    if (rejectCredentials) {
      return {
        valid: false,
        reason: "URL credentials are forbidden by telemetry security policy.",
        diagnosticCode: "TARGET_INVALID"
      };
    }
    parsed.username = "";
    parsed.password = "";
  }

  if (parsed.port !== "") {
    const explicitPort = Number.parseInt(parsed.port, 10);
    if (!Number.isInteger(explicitPort) || explicitPort <= 0 || explicitPort > 65535) {
      return {
        valid: false,
        reason: `Invalid port ${parsed.port}.`,
        diagnosticCode: "TARGET_INVALID"
      };
    }
  }

  const port = effectivePort(parsed);
  if (BLOCKED_INFRASTRUCTURE_PORTS.has(port)) {
    return {
      valid: false,
      reason: `Destination port ${port} is prohibited by telemetry network security policy.`,
      diagnosticCode: "SSRF_BLOCKED"
    };
  }

  const cleanHost = normalizeHostname(parsed.hostname);
  if (isAlwaysProhibitedHostname(cleanHost)) {
    return {
      valid: false,
      reason: "Infrastructure or cloud metadata destination is blocked by SSRF policy.",
      diagnosticCode: "SSRF_BLOCKED"
    };
  }

  const protocol = parsed.protocol as "http:" | "https:";
  const parsedIp = parseNormalizedIp(cleanHost);

  if (parsedIp) {
    const decision = checkResolvedIpAgainstPolicy(policy, protocol, cleanHost, port, parsedIp);
    if (!decision.allowed) {
      return {
        valid: false,
        reason: decision.reason,
        diagnosticCode: "SSRF_BLOCKED"
      };
    }
  } else {
    // Domain hostname checks before DNS resolution
    if (cleanHost === "localhost" || cleanHost.endsWith(".localhost")) {
      if (policy.mode === "hosted_saas") {
        return {
          valid: false,
          reason: "Loopback destination (localhost) is prohibited in hosted SaaS mode. Inspecting localhost services requires a secure runtime connector.",
          diagnosticCode: "SSRF_BLOCKED"
        };
      }
      if (policy.mode === "trusted_local_development") {
        const origin = formatOrigin(protocol, cleanHost, port);
        if (!policy.allowedLocalOrigins.has(origin)) {
          return {
            valid: false,
            reason: "Local destination is not in the operator-approved local telemetry allowlist.",
            diagnosticCode: "SSRF_BLOCKED"
          };
        }
      } else if (!policy.allowedPrivateOrigins.has(formatOrigin(protocol, cleanHost, port))) {
        return {
          valid: false,
          reason: "Loopback destination is not in the operator-approved self-hosted telemetry allowlist.",
          diagnosticCode: "SSRF_BLOCKED"
        };
      }
    } else if (isInternalDomainName(cleanHost)) {
      if (policy.mode !== "trusted_self_hosted") {
        return {
          valid: false,
          reason: "Internal or single-label hostname is prohibited by deployment telemetry network security policy.",
          diagnosticCode: "SSRF_BLOCKED"
        };
      }
      if (!policy.allowedPrivateOrigins.has(formatOrigin(protocol, cleanHost, port))) {
        return {
          allowed: false as never,
          valid: false,
          reason: "Internal hostname is not in the operator-approved self-hosted telemetry allowlist.",
          diagnosticCode: "SSRF_BLOCKED"
        } as TelemetryUrlValidationResult;
      }
    } else {
      // Multi-label public domain name
      const origin = formatOrigin(protocol, cleanHost, port);
      const explicitlyApprovedPrivateOrigin =
        (policy.mode === "trusted_self_hosted" && policy.allowedPrivateOrigins.has(origin)) ||
        (policy.mode === "trusted_local_development" && policy.allowedLocalOrigins.has(origin));
      if (!explicitlyApprovedPrivateOrigin && !policy.allowedPublicPorts.has(port)) {
        return {
          valid: false,
          reason: `Destination port ${port} is not permitted by telemetry network security policy.`,
          diagnosticCode: "SSRF_BLOCKED"
        };
      }
    }
  }

  for (const key of Array.from(parsed.searchParams.keys())) {
    const lowerKey = key.toLowerCase();
    if (SENSITIVE_QUERY_PATTERNS.some((pattern) => lowerKey.includes(pattern))) {
      if (rejectSensitiveQueryParams) {
        return {
          valid: false,
          reason: "URL query parameters must not contain secrets or credentials.",
          diagnosticCode: "TARGET_INVALID"
        };
      }
      parsed.searchParams.set(key, "REDACTED");
    }
  }

  return {
    valid: true,
    sanitizedUrl: parsed.toString(),
    normalizedHostname: cleanHost,
    protocol,
    port,
    isIpLiteral: Boolean(parsedIp),
    ipFamily: parsedIp?.family,
    normalizedIp: parsedIp?.canonical
  };
}

const defaultDnsResolver: TelemetryDnsResolver = async (hostname, options) => {
  const records = await dns.promises.lookup(hostname, options);
  return records
    .filter((entry): entry is { address: string; family: 4 | 6 } =>
      (entry.family === 4 || entry.family === 6) && typeof entry.address === "string"
    );
};

async function resolveAndPinDestination(
  validation: TelemetryUrlValidationResult,
  policy: TelemetryNetworkPolicy,
  dnsResolver: TelemetryDnsResolver
): Promise<TelemetryDnsAddress> {
  if (!validation.valid || !validation.protocol || !validation.normalizedHostname || !validation.port) {
    throw new TelemetryNetworkPolicyError(
      validation.diagnosticCode ?? "SSRF_BLOCKED",
      validation.reason ?? "Telemetry destination rejected by security policy."
    );
  }

  const { protocol, normalizedHostname, port } = validation;

  if (validation.isIpLiteral && validation.normalizedIp && validation.ipFamily) {
    return { address: validation.normalizedIp, family: validation.ipFamily };
  }

  let resolved: TelemetryDnsAddress[];
  try {
    resolved = await dnsResolver(normalizedHostname, { all: true, verbatim: true });
  } catch {
    throw new TelemetryNetworkPolicyError("PROBE_FAILED", "Telemetry target hostname could not be resolved.");
  }

  if (!Array.isArray(resolved) || resolved.length === 0) {
    throw new TelemetryNetworkPolicyError("PROBE_FAILED", "Telemetry target DNS resolution returned no addresses.");
  }

  const validatedAddresses: TelemetryDnsAddress[] = [];
  for (const candidate of resolved) {
    if (!candidate || typeof candidate.address !== "string") {
      throw new TelemetryNetworkPolicyError("SSRF_BLOCKED", "Malformed DNS resolution address rejected by policy.");
    }
    const parsedIp = parseNormalizedIp(candidate.address);
    if (!parsedIp || (candidate.family !== 4 && candidate.family !== 6) || parsedIp.family !== candidate.family) {
      throw new TelemetryNetworkPolicyError("SSRF_BLOCKED", "Unrecognized resolved IP address rejected by policy.");
    }
    const check = checkResolvedIpAgainstPolicy(policy, protocol, normalizedHostname, port, parsedIp);
    if (!check.allowed) {
      // Fail closed on mixed or unsafe resolution results without leaking resolved internal IPs.
      throw new TelemetryNetworkPolicyError(
        "SSRF_BLOCKED",
        "Telemetry target resolved to a network address prohibited by deployment security policy."
      );
    }
    validatedAddresses.push({ address: parsedIp.canonical, family: parsedIp.family });
  }

  return validatedAddresses[0]!;
}

/**
 * Guarded Node http/https transport pinned to a pre-validated resolved IP address.
 * Never honors HTTP_PROXY/HTTPS_PROXY env vars, disables automatic redirects,
 * preserves TLS SNI and original hostname certificate verification, and bounds response bytes.
 */
export function createGuardedTelemetryFetch(
  policy: TelemetryNetworkPolicy = HOSTED_SAAS_POLICY,
  options: GuardedFetchOptions = {}
): typeof fetch {
  const dnsResolver = options.dnsResolver ?? defaultDnsResolver;
  const defaultTimeoutMs = options.timeoutMs ?? 5000;
  const defaultMaxBytes = options.maxResponseBytes ?? 2 * 1024 * 1024;

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;

    const validation = validateTelemetryUrl(rawUrl, policy, { rejectCredentials: true });
    if (!validation.valid || !validation.sanitizedUrl) {
      throw new TelemetryNetworkPolicyError(
        validation.diagnosticCode ?? "SSRF_BLOCKED",
        validation.reason ?? "Telemetry destination rejected by security policy."
      );
    }

    const method = (init?.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      throw new TelemetryNetworkPolicyError("TARGET_INVALID", `Unsupported telemetry HTTP method ${method}.`);
    }

    const pinned = await resolveAndPinDestination(validation, policy, dnsResolver);
    const parsedUrl = new URL(validation.sanitizedUrl);
    const targetPort = validation.port!;
    const targetHost = validation.normalizedHostname!;
    const isHttps = parsedUrl.protocol === "https:";
    const transport = isHttps ? https : http;

    const headers: Record<string, string> = {
      accept: "application/json, text/plain;q=0.9, */*;q=0.8",
      connection: "close"
    };
    if (init?.headers) {
      const incoming = new Headers(init.headers);
      incoming.forEach((value, key) => {
        const lower = key.toLowerCase();
        if (lower === "accept" || lower === "user-agent") {
          headers[lower] = value;
        }
      });
    }

    return new Promise<Response>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      let activeReq: http.ClientRequest | undefined;
      let activeRes: http.IncomingMessage | undefined;

      const cleanupAbort = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (init?.signal) {
          init.signal.removeEventListener("abort", onAbort);
        }
      };

      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanupAbort();
        activeRes?.destroy();
        activeReq?.destroy();
        reject(error);
      };

      const onAbort = () => {
        const err = new Error("The operation was aborted");
        err.name = "AbortError";
        fail(err);
      };

      if (init?.signal?.aborted) {
        onAbort();
        return;
      }
      if (init?.signal) {
        init.signal.addEventListener("abort", onAbort, { once: true });
      }

      if (defaultTimeoutMs > 0) {
        timer = setTimeout(() => {
          const timeoutErr = new TelemetryNetworkPolicyError(
            "PROBE_TIMEOUT",
            `Telemetry request timed out after ${defaultTimeoutMs}ms.`
          );
          timeoutErr.name = "AbortError";
          fail(timeoutErr);
        }, defaultTimeoutMs);
      }

      const pinnedLookup: http.RequestOptions["lookup"] = ((_hostname, opts, cb) => {
        const callback = typeof opts === "function" ? opts : cb;
        const wantAll = typeof opts === "object" && opts !== null && "all" in opts && Boolean((opts as { all?: boolean }).all);
        if (wantAll) {
          (callback as unknown as (err: NodeJS.ErrnoException | null, addresses: Array<{ address: string; family: number }>) => void)(
            null,
            [{ address: pinned.address, family: pinned.family }]
          );
        } else {
          callback(null, pinned.address, pinned.family);
        }
      }) as http.RequestOptions["lookup"];

      const requestOptions: https.RequestOptions = {
        protocol: parsedUrl.protocol,
        hostname: targetHost,
        port: targetPort,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method,
        headers: {
          ...headers,
          host: parsedUrl.host
        },
        agent: false,
        lookup: pinnedLookup,
        ...(isHttps
          ? {
              rejectUnauthorized: true,
              ...(isIP(targetHost) === 0 ? { servername: targetHost } : {})
            }
          : {})
      };

      activeReq = transport.request(requestOptions, (res) => {
        activeRes = res;

        // Defense in depth: verify the actual socket remote address matches the pinned validated IP.
        const remoteAddress = res.socket?.remoteAddress;
        if (remoteAddress) {
          const parsedRemote = parseNormalizedIp(remoteAddress);
          const parsedPinned = parseNormalizedIp(pinned.address);
          if (!parsedRemote || !parsedPinned || classifyIpAddress(parsedRemote) === "always_blocked") {
            fail(new TelemetryNetworkPolicyError("SSRF_BLOCKED", "Connected socket remote address rejected by policy."));
            return;
          }
          // Handle IPv4 vs IPv4-mapped IPv6 representations cleanly
          const sameIp = parsedRemote.value === parsedPinned.value ||
            (parsedPinned.family === 4 && parsedRemote.family === 6 && (parsedRemote.value >> 32n) === 0xffffn && (parsedRemote.value & 0xffffffffn) === parsedPinned.value);
          if (!sameIp) {
            fail(new TelemetryNetworkPolicyError("SSRF_BLOCKED", "Connected socket destination mismatched pinned address."));
            return;
          }
        }

        const status = res.statusCode ?? 500;
        const responseHeaders = new Headers();
        for (const [key, val] of Object.entries(res.headers)) {
          if (typeof val === "string") responseHeaders.set(key, val);
          else if (Array.isArray(val)) responseHeaders.set(key, val.join(", "));
        }

        // Never auto-follow 3xx redirects; return status/location cleanly for manual hop validation or rejection.
        if (status >= 300 && status < 400) {
          res.resume();
          settled = true;
          cleanupAbort();
          resolve(new Response(null, { status, statusText: res.statusMessage ?? "", headers: responseHeaders }));
          return;
        }

        const contentLengthHeader = res.headers["content-length"];
        if (contentLengthHeader) {
          const parsedLen = Number.parseInt(String(contentLengthHeader), 10);
          if (Number.isFinite(parsedLen) && parsedLen > defaultMaxBytes) {
            fail(new TelemetryNetworkPolicyError("RESPONSE_TOO_LARGE", `Response exceeded maximum allowed limit of ${defaultMaxBytes} bytes.`));
            return;
          }
        }

        const chunks: Buffer[] = [];
        let total = 0;

        res.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > defaultMaxBytes) {
            fail(new TelemetryNetworkPolicyError("RESPONSE_TOO_LARGE", `Response exceeded maximum allowed limit of ${defaultMaxBytes} bytes.`));
            return;
          }
          chunks.push(Buffer.from(chunk));
        });

        res.on("end", () => {
          if (settled) return;
          settled = true;
          cleanupAbort();
          const body = chunks.length > 0 ? Buffer.concat(chunks, total) : null;
          // 204/304/HEAD cannot construct Response with a body in undici
          const statusAllowsBody = status !== 204 && status !== 205 && status !== 304 && method !== "HEAD";
          resolve(new Response(statusAllowsBody ? body : null, {
            status,
            statusText: res.statusMessage ?? "",
            headers: responseHeaders
          }));
        });

        res.on("error", (err) => fail(err));
      });

      activeReq.on("error", (err) => fail(err));
      activeReq.end();
    });
  };
}
