import dns from "node:dns/promises";
import net from "node:net";

import { isPrivateHost } from "../../src/lib/recording.ts";
import { JobError } from "./errors.ts";

// Stop the recorder from being pointed at private networks (cloud metadata,
// internal services) — it only ever records public websites.

function v4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
}

const V4_BLOCKS: [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
];

function stripIpv6Zone(ip: string): string {
  const idx = ip.indexOf("%");
  return idx >= 0 ? ip.slice(0, idx) : ip;
}

function mappedHexIpv4(lowerIpv6: string): string | null {
  const m = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lowerIpv6);
  if (!m?.[1] || !m[2]) return null;
  const hi = Number.parseInt(m[1], 16);
  const lo = Number.parseInt(m[2], 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

export function isBlockedIp(rawIp: string): boolean {
  const ip = stripIpv6Zone(rawIp.trim());
  if (net.isIPv4(ip)) {
    const n = v4ToInt(ip);
    return V4_BLOCKS.some(([base, bits]) => {
      const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
      return (n & mask) === (v4ToInt(base) & mask);
    });
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    const mappedDotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mappedDotted?.[1]) return isBlockedIp(mappedDotted[1]);
    const mappedHex = mappedHexIpv4(lower);
    if (mappedHex) return isBlockedIp(mappedHex);
    return (
      lower === "::" ||
      lower === "::1" ||
      lower.startsWith("fc") ||
      lower.startsWith("fd") ||
      lower.startsWith("fe8") ||
      lower.startsWith("fe9") ||
      lower.startsWith("fea") ||
      lower.startsWith("feb") ||
      lower.startsWith("ff")
    );
  }
  return false;
}

/** Fast check used on every browser request (no DNS). */
export function isBlockedRequestHost(hostname: string): boolean {
  const h = stripIpv6Zone(hostname.replace(/^\[|\]$/g, "").toLowerCase());
  if (isPrivateHost(h)) return true;
  return net.isIP(h) !== 0 && isBlockedIp(h);
}

const TEMPORARY_LOOKUP_ERRORS = new Set([
  "EAI_AGAIN",
  "ETIMEDOUT",
  "ESERVFAIL",
  "ECONNREFUSED",
  "EAI_FAIL",
  "EAI_NODATA",
]);

const EMPTY_FAMILY_ERRORS = new Set(["ENODATA", "ENOTFOUND", "ENOENT", "EAI_NODATA"]);

export interface DnsResolver {
  lookup: typeof dns.lookup;
  resolve4: typeof dns.resolve4;
  resolve6: typeof dns.resolve6;
}

const defaultResolver: DnsResolver = {
  lookup: dns.lookup.bind(dns),
  resolve4: dns.resolve4.bind(dns),
  resolve6: dns.resolve6.bind(dns),
};

function errorCode(err: unknown): string | undefined {
  if (err && typeof err === "object" && "code" in err && typeof err.code === "string") {
    return err.code;
  }
  return undefined;
}

function dnsFailureError(hostname: string, err: unknown): JobError {
  const code = errorCode(err);
  if (code && TEMPORARY_LOOKUP_ERRORS.has(code)) {
    return new JobError(
      `DNS lookup temporarily failed for "${hostname}" (${code}). Check your network or DNS resolver and try again.`,
      true,
      { cause: err },
    );
  }
  const suffix = code ? ` (${code})` : "";
  return new JobError(
    `We couldn't find that website ("${hostname}" could not be resolved${suffix}). Check the address and try again.`,
    false,
    { cause: err },
  );
}

/**
 * Resolve a public hostname to all IPv4/IPv6 addresses.
 * Primary: OS dns.lookup(). If it fails with a temporary resolver error
 * (e.g. EAI_AGAIN on Windows/Node getaddrinfo), fall back to direct DNS
 * resolve4() and resolve6() queries and handle empty-family responses safely.
 */
export async function resolveHostAddresses(
  hostname: string,
  resolver: DnsResolver = defaultResolver,
): Promise<string[]> {
  let primaryErr: unknown;
  try {
    const records = await resolver.lookup(hostname, { all: true, verbatim: true });
    const ips = records.map((r) => r.address).filter(Boolean);
    if (ips.length > 0) return Array.from(new Set(ips));
  } catch (err) {
    primaryErr = err;
    const code = errorCode(err);
    if (!code || !TEMPORARY_LOOKUP_ERRORS.has(code)) {
      throw dnsFailureError(hostname, err);
    }
  }

  // Fallback for temporary OS resolver failures (such as EAI_AGAIN) or empty lookup results.
  const [v4Res, v6Res] = await Promise.allSettled([
    resolver.resolve4(hostname),
    resolver.resolve6(hostname),
  ]);

  const collected: string[] = [];
  if (v4Res.status === "fulfilled") collected.push(...v4Res.value);
  if (v6Res.status === "fulfilled") collected.push(...v6Res.value);

  const unique = Array.from(new Set(collected.filter(Boolean)));
  if (unique.length > 0) return unique;

  const fallbackErrors: unknown[] = [];
  if (v4Res.status === "rejected") fallbackErrors.push(v4Res.reason);
  if (v6Res.status === "rejected") fallbackErrors.push(v6Res.reason);

  const nonEmptyErr = fallbackErrors.find((e) => {
    const code = errorCode(e);
    return !code || !EMPTY_FAMILY_ERRORS.has(code);
  });

  throw dnsFailureError(hostname, nonEmptyErr ?? fallbackErrors[0] ?? primaryErr);
}

/** Full check before navigating: resolve the name and refuse private addresses. */
export async function assertPublicHost(
  hostname: string,
  resolver: DnsResolver = defaultResolver,
): Promise<void> {
  const h = stripIpv6Zone(hostname.replace(/^\[|\]$/g, "").toLowerCase());
  if (isBlockedRequestHost(h)) {
    throw new JobError("That address points to a private network and can't be recorded.");
  }
  if (net.isIP(h)) return;

  const addresses = await resolveHostAddresses(h, resolver);
  if (addresses.length === 0) {
    throw new JobError(
      `We couldn't find that website ("${h}" returned no IP addresses). Check the address and try again.`,
    );
  }
  if (addresses.some((ip) => isBlockedIp(ip))) {
    throw new JobError("That address points to a private network and can't be recorded.");
  }
}
