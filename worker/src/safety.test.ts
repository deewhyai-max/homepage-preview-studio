// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

import { JobError } from "./errors.ts";
import {
  assertPublicHost,
  isBlockedIp,
  isBlockedRequestHost,
  resolveHostAddresses,
  type DnsResolver,
} from "./safety.ts";

function errWithCode(code: string, message = code): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

describe("safety SSRF and DNS resolution", () => {
  it("blocks private IPv4, loopback, link-local, non-canonical IPv6, and internal hosts", () => {
    expect(isBlockedIp("127.0.0.1")).toBe(true);
    expect(isBlockedIp("10.0.0.1")).toBe(true);
    expect(isBlockedIp("192.168.1.50")).toBe(true);
    expect(isBlockedIp("169.254.169.254")).toBe(true);
    expect(isBlockedIp("::1")).toBe(true);
    expect(isBlockedIp("0:0:0:0:0:0:0:1")).toBe(true);
    expect(isBlockedIp("fe80::1%eth0")).toBe(true);
    expect(isBlockedIp("fd12:3456:789a::1")).toBe(true);
    expect(isBlockedIp("::ffff:127.0.0.1")).toBe(true);
    expect(isBlockedIp("::ffff:7f00:1")).toBe(true);
    expect(isBlockedIp("64:ff9b::127.0.0.1")).toBe(true);

    expect(isBlockedIp("216.198.79.1")).toBe(false);
    expect(isBlockedIp("2a05:d014:58f:6200::258")).toBe(false);
    expect(isBlockedRequestHost("localhost")).toBe(true);
    expect(isBlockedRequestHost("metadata.google.internal")).toBe(true);
    expect(isBlockedRequestHost("127.0.0.1")).toBe(true);
    expect(isBlockedRequestHost("[::1]")).toBe(true);
    expect(isBlockedRequestHost("www.oderflowng.store")).toBe(false);
    expect(isBlockedRequestHost("blaze-la.netlify.app")).toBe(false);
  });

  it("rejects private IPs and localhost in assertPublicHost without calling DNS", async () => {
    const resolver: DnsResolver = {
      lookup: vi.fn() as unknown as DnsResolver["lookup"],
      resolve4: vi.fn() as unknown as DnsResolver["resolve4"],
      resolve6: vi.fn() as unknown as DnsResolver["resolve6"],
    };
    await expect(assertPublicHost("127.0.0.1", resolver)).rejects.toThrow(/private network/i);
    await expect(assertPublicHost("localhost", resolver)).rejects.toThrow(/private network/i);
    await expect(assertPublicHost("[::1]", resolver)).rejects.toThrow(/private network/i);
    expect(resolver.lookup).not.toHaveBeenCalled();
  });

  it("supports IPv4-only domains even when IPv6 lookup fails with EAI_AGAIN / ENODATA", async () => {
    const resolver: DnsResolver = {
      lookup: vi.fn().mockImplementation(async (_host, opts) => {
        if (opts && typeof opts === "object" && opts.family === 6) {
          throw errWithCode("EAI_AGAIN");
        }
        throw errWithCode("EAI_AGAIN");
      }) as unknown as DnsResolver["lookup"],
      resolve4: vi.fn().mockResolvedValue(["216.198.79.1"]) as unknown as DnsResolver["resolve4"],
      resolve6: vi
        .fn()
        .mockRejectedValue(errWithCode("ENODATA")) as unknown as DnsResolver["resolve6"],
    };
    await expect(assertPublicHost("www.oderflowng.store", resolver)).resolves.toBeUndefined();
    expect(resolver.resolve4).toHaveBeenCalledWith("www.oderflowng.store");
    expect(resolver.resolve6).toHaveBeenCalledWith("www.oderflowng.store");
  });

  it("supports IPv6-only domains when IPv4 query fails with ESERVFAIL or ENOTFOUND", async () => {
    const resolver: DnsResolver = {
      lookup: vi.fn().mockImplementation(async (_host, opts) => {
        if (opts && typeof opts === "object" && opts.family === 4) {
          throw errWithCode("ESERVFAIL");
        }
        return [
          { address: "2a05:d014:58f:6200::258", family: 6 },
          { address: "2a05:d014:58f:6200::259", family: 6 },
        ];
      }) as unknown as DnsResolver["lookup"],
      resolve4: vi
        .fn()
        .mockRejectedValue(errWithCode("ESERVFAIL")) as unknown as DnsResolver["resolve4"],
      resolve6: vi
        .fn()
        .mockResolvedValue([
          "2a05:d014:58f:6200::258",
          "2a05:d014:58f:6200::259",
        ]) as unknown as DnsResolver["resolve6"],
    };

    const ips = await resolveHostAddresses("blaze-la.netlify.app", resolver, { retryDelaysMs: [] });
    expect(ips).toEqual(["2a05:d014:58f:6200::258", "2a05:d014:58f:6200::259"]);
    await expect(
      assertPublicHost("blaze-la.netlify.app", resolver, { retryDelaysMs: [] }),
    ).resolves.toBeUndefined();
  });

  it("falls back to OS IPv6 lookup when c-ares resolve4 and resolve6 fail with ESERVFAIL", async () => {
    const resolver: DnsResolver = {
      lookup: vi.fn().mockImplementation(async (_host, opts) => {
        if (opts && typeof opts === "object" && opts.family === 6) {
          return [{ address: "2a05:d014:58f:6200::258", family: 6 }];
        }
        throw errWithCode("ENOTFOUND");
      }) as unknown as DnsResolver["lookup"],
      resolve4: vi
        .fn()
        .mockRejectedValue(errWithCode("ESERVFAIL")) as unknown as DnsResolver["resolve4"],
      resolve6: vi
        .fn()
        .mockRejectedValue(errWithCode("ESERVFAIL")) as unknown as DnsResolver["resolve6"],
    };

    await expect(
      assertPublicHost("blaze-la.netlify.app", resolver, { retryDelaysMs: [] }),
    ).resolves.toBeUndefined();
  });

  it("supports dual-stack domains and still blocks if either family returns a private IP", async () => {
    const publicDual: DnsResolver = {
      lookup: vi
        .fn()
        .mockRejectedValue(errWithCode("EAI_AGAIN")) as unknown as DnsResolver["lookup"],
      resolve4: vi.fn().mockResolvedValue(["35.157.26.135"]) as unknown as DnsResolver["resolve4"],
      resolve6: vi
        .fn()
        .mockResolvedValue(["2a05:d014:58f:6200::258"]) as unknown as DnsResolver["resolve6"],
    };
    const ips = await resolveHostAddresses("dualstack.example", publicDual, { retryDelaysMs: [] });
    expect(ips).toEqual(["35.157.26.135", "2a05:d014:58f:6200::258"]);
    await expect(
      assertPublicHost("dualstack.example", publicDual, { retryDelaysMs: [] }),
    ).resolves.toBeUndefined();

    const leakyDual: DnsResolver = {
      lookup: vi
        .fn()
        .mockRejectedValue(errWithCode("EAI_AGAIN")) as unknown as DnsResolver["lookup"],
      resolve4: vi.fn().mockResolvedValue(["35.157.26.135"]) as unknown as DnsResolver["resolve4"],
      resolve6: vi.fn().mockResolvedValue(["fd00::1"]) as unknown as DnsResolver["resolve6"],
    };
    await expect(
      assertPublicHost("rebind.example", leakyDual, { retryDelaysMs: [] }),
    ).rejects.toThrow(/private network/i);
  });

  it("retries boundedly on temporary DNS failures and succeeds once resolver recovers", async () => {
    let calls = 0;
    const flaky: DnsResolver = {
      lookup: vi
        .fn()
        .mockRejectedValue(errWithCode("EAI_AGAIN")) as unknown as DnsResolver["lookup"],
      resolve4: vi
        .fn()
        .mockRejectedValue(errWithCode("ESERVFAIL")) as unknown as DnsResolver["resolve4"],
      resolve6: vi.fn().mockImplementation(async () => {
        calls++;
        if (calls < 3) throw errWithCode("ESERVFAIL");
        return ["2a05:d014:58f:6200::258"];
      }) as unknown as DnsResolver["resolve6"],
    };

    const ips = await resolveHostAddresses("flaky-v6.example", flaky, {
      retryDelaysMs: [1, 1],
    });
    expect(ips).toEqual(["2a05:d014:58f:6200::258"]);
    expect(calls).toBe(3);
  });

  it("classifies persistent temporary DNS failures as retryable temporary errors rather than invalid websites", async () => {
    const tempFail: DnsResolver = {
      lookup: vi
        .fn()
        .mockRejectedValue(errWithCode("EAI_AGAIN")) as unknown as DnsResolver["lookup"],
      resolve4: vi
        .fn()
        .mockRejectedValue(errWithCode("ESERVFAIL")) as unknown as DnsResolver["resolve4"],
      resolve6: vi
        .fn()
        .mockRejectedValue(errWithCode("ENODATA")) as unknown as DnsResolver["resolve6"],
    };

    try {
      await assertPublicHost("temp-broken.example", tempFail, { retryDelaysMs: [1, 1] });
      expect.unreachable("Expected assertPublicHost to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(JobError);
      const je = err as JobError;
      expect(je.retryable).toBe(true);
      expect(je.userMessage).toMatch(/temporarily failed/i);
      expect(je.userMessage).toMatch(/ESERVFAIL/i);
    }
    expect(tempFail.resolve4).toHaveBeenCalledTimes(3);
  });

  it("fails fast without retries when both IPv4 and IPv6 report nonexistent domain", async () => {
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
    try {
      await assertPublicHost("nonexistent.invalid", resolver, { retryDelaysMs: [1, 1] });
      expect.unreachable("Expected assertPublicHost to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(JobError);
      const je = err as JobError;
      expect(je.retryable).toBe(false);
      expect(je.userMessage).toMatch(/couldn't find|could not be resolved/i);
    }
    expect(resolver.resolve4).toHaveBeenCalledTimes(1);
  });

  it("resolves live public dual-stack and IPv6-capable hosts", async () => {
    await expect(assertPublicHost("blaze-la.netlify.app")).resolves.toBeUndefined();
    await expect(assertPublicHost("ipv6.google.com")).resolves.toBeUndefined();
    await expect(assertPublicHost("www.oderflowng.store")).resolves.toBeUndefined();
    await expect(assertPublicHost("oderflowng.store")).resolves.toBeUndefined();
    await expect(assertPublicHost("example.com")).resolves.toBeUndefined();
  });
});
