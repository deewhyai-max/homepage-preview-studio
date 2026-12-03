// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

import { assertPublicHost, isBlockedIp, isBlockedRequestHost, type DnsResolver } from "./safety.ts";

function errWithCode(code: string, message = code): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

describe("safety SSRF and DNS resolution", () => {
  it("blocks private IPv4, loopback, link-local, and IPv6 addresses", () => {
    expect(isBlockedIp("127.0.0.1")).toBe(true);
    expect(isBlockedIp("10.0.0.1")).toBe(true);
    expect(isBlockedIp("192.168.1.50")).toBe(true);
    expect(isBlockedIp("169.254.169.254")).toBe(true);
    expect(isBlockedIp("::1")).toBe(true);
    expect(isBlockedIp("fe80::1%eth0")).toBe(true);
    expect(isBlockedIp("::ffff:127.0.0.1")).toBe(true);
    expect(isBlockedIp("216.198.79.1")).toBe(false);
    expect(isBlockedRequestHost("localhost")).toBe(true);
    expect(isBlockedRequestHost("127.0.0.1")).toBe(true);
    expect(isBlockedRequestHost("www.oderflowng.store")).toBe(false);
  });

  it("rejects 127.0.0.1 and localhost in assertPublicHost without calling DNS", async () => {
    const resolver: DnsResolver = {
      lookup: vi.fn() as unknown as DnsResolver["lookup"],
      resolve4: vi.fn() as unknown as DnsResolver["resolve4"],
      resolve6: vi.fn() as unknown as DnsResolver["resolve6"],
    };
    await expect(assertPublicHost("127.0.0.1", resolver)).rejects.toThrow(/private network/i);
    await expect(assertPublicHost("localhost", resolver)).rejects.toThrow(/private network/i);
    expect(resolver.lookup).not.toHaveBeenCalled();
  });

  it("falls back to resolve4/resolve6 when dns.lookup throws EAI_AGAIN and handles IPv6 ENODATA", async () => {
    const resolver: DnsResolver = {
      lookup: vi
        .fn()
        .mockRejectedValue(errWithCode("EAI_AGAIN")) as unknown as DnsResolver["lookup"],
      resolve4: vi.fn().mockResolvedValue(["216.198.79.1"]) as unknown as DnsResolver["resolve4"],
      resolve6: vi
        .fn()
        .mockRejectedValue(errWithCode("ENODATA")) as unknown as DnsResolver["resolve6"],
    };
    await expect(assertPublicHost("www.oderflowng.store", resolver)).resolves.toBeUndefined();
    expect(resolver.resolve4).toHaveBeenCalledWith("www.oderflowng.store");
    expect(resolver.resolve6).toHaveBeenCalledWith("www.oderflowng.store");
  });

  it("rejects a hostname if fallback DNS returns any private IP", async () => {
    const resolver: DnsResolver = {
      lookup: vi
        .fn()
        .mockRejectedValue(errWithCode("EAI_AGAIN")) as unknown as DnsResolver["lookup"],
      resolve4: vi.fn().mockResolvedValue(["10.0.0.5"]) as unknown as DnsResolver["resolve4"],
      resolve6: vi
        .fn()
        .mockRejectedValue(errWithCode("ENOTFOUND")) as unknown as DnsResolver["resolve6"],
    };
    await expect(assertPublicHost("internal.corp.example", resolver)).rejects.toThrow(
      /private network/i,
    );
  });

  it("fails safely when neither lookup nor resolve4/resolve6 resolves any address", async () => {
    const resolver: DnsResolver = {
      lookup: vi
        .fn()
        .mockRejectedValue(errWithCode("EAI_AGAIN")) as unknown as DnsResolver["lookup"],
      resolve4: vi
        .fn()
        .mockRejectedValue(errWithCode("ENOTFOUND")) as unknown as DnsResolver["resolve4"],
      resolve6: vi
        .fn()
        .mockRejectedValue(errWithCode("ENODATA")) as unknown as DnsResolver["resolve6"],
    };
    await expect(assertPublicHost("nonexistent.invalid", resolver)).rejects.toThrow(
      /couldn't find|could not be resolved/i,
    );
  });

  it("resolves live public host www.oderflowng.store and oderflowng.store", async () => {
    await expect(assertPublicHost("www.oderflowng.store")).resolves.toBeUndefined();
    await expect(assertPublicHost("oderflowng.store")).resolves.toBeUndefined();
  });
});
