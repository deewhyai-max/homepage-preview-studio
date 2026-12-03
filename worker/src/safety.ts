import type { LookupAddress } from "node:dns";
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

/** Expand any valid IPv6 address (including embedded IPv4) into 8 16-bit hextets. */
function parseIpv6Words(ip: string): number[] | null {
  let work = ip.toLowerCase();
  const lastColon = work.lastIndexOf(":");
  if (lastColon >= 0 && work.slice(lastColon + 1).includes(".")) {
    const v4Part = work.slice(lastColon + 1);
    if (!net.isIPv4(v4Part)) return null;
    const octets = v4Part.split(".").map(Number);
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    work = `${work.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = work.split("::");
  if (halves.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (part === "") return [];
    const tokens = part.split(":");
    const words: number[] = [];
    for (const t of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(t)) return null;
      words.push(Number.parseInt(t, 16));
    }
    return words;
  };

  const left = parsePart(halves[0] ?? "");
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;

  const right = parsePart(halves[1] ?? "");
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function wordsToIpv4(hi: number, lo: number): string {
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
    const words = parseIpv6Words(ip);
    if (!words) return true;
    const allZeroPrefix = words.slice(0, 5).every((w) => w === 0);
    // Unspecified (::) and Loopback (::1)
    if (allZeroPrefix && words[5] === 0 && words[6] === 0 && (words[7] === 0 || words[7] === 1)) {
      return true;
    }
    // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d)
    if (allZeroPrefix && (words[5] === 0xffff || words[5] === 0)) {
      return isBlockedIp(wordsToIpv4(words[6]!, words[7]!));
    }
    // NAT64 well-known prefix (64:ff9b::/96) embedding private IPv4
    if (
      words[0] === 0x0064 &&
      words[1] === 0xff9b &&
      words[2] === 0 &&
      words[3] === 0 &&
      words[4] === 0 &&
      words[5] === 0
    ) {
      return isBlockedIp(wordsToIpv4(words[6]!, words[7]!));
    }
    const w0 = words[0]!;
    // Unique local (fc00::/7)
    if ((w0 & 0xfe00) === 0xfc00) return true;
    // Link-local (fe80::/10)
    if ((w0 & 0xffc0) === 0xfe80) return true;
    // Site-local deprecated (fec0::/10)
    if ((w0 & 0xffc0) === 0xfec0) return true;
    // Multicast (ff00::/8)
    if ((w0 & 0xff00) === 0xff00) return true;
    return false;
  }
  return false;
}

/** Fast check used on every browser request (no DNS). */
export function isBlockedRequestHost(hostname: string): boolean {
  const h = stripIpv6Zone(hostname.replace(/^\[|\]$/g, "").toLowerCase());
  if (!h) return true;
  if (isPrivateHost(h) || h === "metadata.google.internal" || h.endsWith(".internal")) return true;
  return net.isIP(h) !== 0 && isBlockedIp(h);
}

const TEMPORARY_DNS_ERRORS = new Set([
  "EAI_AGAIN",
  "ETIMEDOUT",
  "ESERVFAIL",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_FAIL",
  "TIMEOUT",
  "SERVFAIL",
  "REFUSED",
  "FORMERR",
]);

const NO_RECORD_ERRORS = new Set(["ENODATA", "EAI_NODATA", "ENOENT", "ENOTFOUND"]);

const DEFAULT_RETRY_DELAYS_MS = [250, 600] as const;

export interface DnsResolver {
  lookup: typeof dns.lookup;
  resolve4: typeof dns.resolve4;
  resolve6: typeof dns.resolve6;
}

export interface ResolveOptions {
  retryDelaysMs?: readonly number[];
}

const defaultResolver: DnsResolver = {
  lookup: dns.lookup.bind(dns),
  resolve4: dns.resolve4.bind(dns),
  resolve6: dns.resolve6.bind(dns),
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function errorCode(err: unknown): string | undefined {
  if (err && typeof err === "object" && "code" in err && typeof err.code === "string") {
    return err.code;
  }
  return undefined;
}

function isTemporaryDnsError(err: unknown): boolean {
  const code = errorCode(err);
  return Boolean(code && TEMPORARY_DNS_ERRORS.has(code));
}

function isNoRecordDnsError(err: unknown): boolean {
  const code = errorCode(err);
  return Boolean(code && NO_RECORD_ERRORS.has(code));
}

function temporaryDnsError(hostname: string, err: unknown): JobError {
  const code = errorCode(err);
  const suffix = code ? ` (${code})` : "";
  return new JobError(
    `DNS lookup temporarily failed for "${hostname}"${suffix}. Check your network or DNS resolver and try again.`,
    true,
    { cause: err },
  );
}

function notFoundDnsError(hostname: string, err: unknown): JobError {
  const code = errorCode(err);
  const suffix = code ? ` (${code})` : "";
  return new JobError(
    `We couldn't find that website ("${hostname}" could not be resolved${suffix}). Check the address and try again.`,
    false,
    { cause: err },
  );
}

function collectLookupIps(res: PromiseSettledResult<LookupAddress | LookupAddress[]>): string[] {
  if (res.status !== "fulfilled") return [];
  const val = res.value;
  if (Array.isArray(val)) return val.map((r) => r.address).filter(Boolean);
  if (val && typeof val === "object" && "address" in val && typeof val.address === "string") {
    return [val.address];
  }
  return [];
}

function collectResolveIps(res: PromiseSettledResult<string[]>): string[] {
  if (res.status !== "fulfilled" || !Array.isArray(res.value)) return [];
  return res.value.filter(Boolean);
}

/**
 * Resolve a public hostname to all reachable IPv4 and IPv6 addresses.
 * Resolves IPv4 (A) and IPv6 (AAAA) independently via both OS getaddrinfo
 * (family 4 / family 6) and direct c-ares queries (resolve4 / resolve6),
 * with bounded retries on temporary resolver failures.
 */
export async function resolveHostAddresses(
  hostname: string,
  resolver: DnsResolver = defaultResolver,
  options: ResolveOptions = {},
): Promise<string[]> {
  const retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  let lastDirectErrors: unknown[] = [];
  let lastLookupErrors: unknown[] = [];

  for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
    const [v4Lookup, v6Lookup, v4Direct, v6Direct] = await Promise.allSettled([
      resolver.lookup(hostname, { family: 4, all: true, verbatim: true }),
      resolver.lookup(hostname, { family: 6, all: true, verbatim: true }),
      resolver.resolve4(hostname),
      resolver.resolve6(hostname),
    ]);

    const ips = Array.from(
      new Set([
        ...collectLookupIps(v4Lookup),
        ...collectLookupIps(v6Lookup),
        ...collectResolveIps(v4Direct),
        ...collectResolveIps(v6Direct),
      ]),
    );

    if (ips.length > 0) return ips;

    const directErrors: unknown[] = [];
    if (v4Direct.status === "rejected") directErrors.push(v4Direct.reason);
    if (v6Direct.status === "rejected") directErrors.push(v6Direct.reason);

    const lookupErrors: unknown[] = [];
    if (v4Lookup.status === "rejected") lookupErrors.push(v4Lookup.reason);
    if (v6Lookup.status === "rejected") lookupErrors.push(v6Lookup.reason);

    lastDirectErrors = directErrors;
    lastLookupErrors = lookupErrors;

    const allErrors = [...directErrors, ...lookupErrors];
    const hasTemp = allErrors.some(isTemporaryDnsError);
    const allDirectConfirmedEmpty =
      directErrors.length === 2 && directErrors.every(isNoRecordDnsError);

    if (!hasTemp || allDirectConfirmedEmpty || attempt === retryDelays.length) {
      break;
    }

    const delayMs = retryDelays[attempt] ?? 0;
    if (delayMs > 0) await sleep(delayMs);
  }

  const tempDirectErr = lastDirectErrors.find(isTemporaryDnsError);
  if (tempDirectErr) throw temporaryDnsError(hostname, tempDirectErr);

  const allDirectEmpty =
    lastDirectErrors.length === 2 && lastDirectErrors.every(isNoRecordDnsError);
  if (allDirectEmpty) {
    throw notFoundDnsError(hostname, lastDirectErrors[0]);
  }

  const tempLookupErr = lastLookupErrors.find(isTemporaryDnsError);
  if (tempLookupErr) throw temporaryDnsError(hostname, tempLookupErr);

  const firstErr = lastDirectErrors[0] ?? lastLookupErrors[0];
  throw notFoundDnsError(hostname, firstErr);
}

/** Full check before navigating: resolve the name and refuse private addresses. */
export async function assertPublicHost(
  hostname: string,
  resolver: DnsResolver = defaultResolver,
  options: ResolveOptions = {},
): Promise<void> {
  const h = stripIpv6Zone(hostname.replace(/^\[|\]$/g, "").toLowerCase());
  if (isBlockedRequestHost(h)) {
    throw new JobError("That address points to a private network and can't be recorded.");
  }
  if (net.isIP(h)) return;

  const addresses = await resolveHostAddresses(h, resolver, options);
  if (addresses.length === 0) {
    throw new JobError(
      `We couldn't find that website ("${h}" returned no IP addresses). Check the address and try again.`,
    );
  }
  if (addresses.some((ip) => isBlockedIp(ip))) {
    throw new JobError("That address points to a private network and can't be recorded.");
  }
}
