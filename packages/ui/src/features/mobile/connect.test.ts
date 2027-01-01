import { beforeEach, describe, expect, it, vi } from "vitest";
import { getDaemon, resetDaemon } from "../../lib/daemon";
import { ACCEPTED, effectivePort, REJECTED } from "../network/address.testing";
import { checkDaemon, hasChosenDaemon, normaliseAddress } from "./connect";
import { DAEMON, fakeDaemon } from "./testing";

describe("normaliseAddress (connect screen)", () => {
  // The same table the Machines panel's `normaliseUrl` is held to.
  it.each(ACCEPTED)("reads %j as %s", (input, url, port) => {
    expect(normaliseAddress(input)).toBe(url);
    expect(effectivePort(url)).toBe(port);
  });

  it.each(REJECTED)("rejects %j", (input) => {
    expect(normaliseAddress(input)).toBeNull();
  });

  it.each([
    ["my-mac", "http://my-mac:7433"],
    ["https://my-mac.tailnet.ts.net", "https://my-mac.tailnet.ts.net"],
    ["https://relay.example.com/d/abc/", "https://relay.example.com/d/abc"],
  ])("accepts %s", (input, expected) => {
    expect(normaliseAddress(input)).toBe(expected);
  });
});

describe("checkDaemon", () => {
  beforeEach(async () => {
    vi.stubGlobal("fetch", fakeDaemon());
    await resetDaemon();
  });

  it("accepts a daemon that answers and takes the token", async () => {
    expect(await checkDaemon("100.64.0.2", "secret")).toEqual({
      ok: true,
      url: DAEMON,
      version: "0.1.0",
    });
  });

  it("never changes the daemon the app is pointed at", async () => {
    const before = getDaemon();
    await checkDaemon("100.64.0.2", "secret");
    expect(getDaemon()).toBe(before);
    expect(hasChosenDaemon()).toBe(false);
  });

  it("reports an address that is not one without touching the network", async () => {
    const result = await checkDaemon("not an address", "secret");
    expect(result).toMatchObject({ ok: false, reason: "invalid" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reports an unreachable machine and mentions the VPN", async () => {
    const result = await checkDaemon("100.64.0.9", "secret");
    expect(result).toMatchObject({ ok: false, reason: "unreachable" });
    expect(result.ok ? "" : result.message).toMatch(/VPN/);
  });

  it("checks a bare IPv6 address, and the port that was typed", async () => {
    const calls = () => vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    expect(await checkDaemon("fd7a:115c:a1e0::4438:223f", "secret")).toMatchObject({
      reason: "unreachable",
    });
    expect(calls()).toEqual(["http://[fd7a:115c:a1e0::4438:223f]:7433/health"]);

    vi.mocked(fetch).mockClear();
    await checkDaemon("100.64.0.9:80", "secret");
    expect(calls()).toEqual(["http://100.64.0.9/health"]);
  });

  it("does not blame the VPN when the address is this machine", async () => {
    const result = await checkDaemon("127.0.0.1:7650", "secret");
    expect(result).toMatchObject({ ok: false, reason: "unreachable" });
    expect(result.ok ? "" : result.message).not.toMatch(/VPN/);
    expect(result.ok ? "" : result.message).toMatch(/running on this machine/);
  });

  it("reports a wrong token, and a missing one, even though /health passed", async () => {
    expect(await checkDaemon("100.64.0.2", "nope")).toMatchObject({
      ok: false,
      reason: "unauthorized",
      message: expect.stringMatching(/rejected that token/),
    });
    expect(await checkDaemon("100.64.0.2")).toMatchObject({
      ok: false,
      reason: "unauthorized",
      message: expect.stringMatching(/needs a token/),
    });
  });

  it("does not put the token in the URL", async () => {
    await checkDaemon("100.64.0.2", "secret");
    for (const [url] of vi.mocked(fetch).mock.calls) expect(String(url)).not.toContain("secret");
  });

  it("reports something that answers but is not a Workspace daemon", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<html>router login</html>", { status: 200 })),
    );
    expect(await checkDaemon("192.168.1.1:80", "secret")).toMatchObject({
      ok: false,
      reason: "not-daemon",
    });
  });

  it("reports a connection lost between the two questions", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.endsWith("/health")) return new Response('{"name":"workspaced"}');
      throw new TypeError("Failed to fetch");
    });
    const result = await checkDaemon("100.64.0.2", "secret");
    expect(result).toMatchObject({ ok: false, reason: "unreachable" });
    expect(result.ok ? "" : result.message).toMatch(/Lost the connection .* checking the token/);
  });

  it("gives up on a machine that stops halfway through its answer", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
        const body = new ReadableStream({
          start: (stream) =>
            init?.signal?.addEventListener("abort", () => stream.error(new Error("aborted"))),
        });
        return new Response(body);
      });
      const pending = checkDaemon("100.64.0.2", "secret");
      await vi.advanceTimersByTimeAsync(6000);
      expect(await pending).toMatchObject({ ok: false, reason: "unreachable" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up on a machine that never answers", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          (_url: string, init?: RequestInit) =>
            new Promise((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted")));
            }),
        ),
      );
      const pending = checkDaemon("100.64.0.2", "secret");
      await vi.advanceTimersByTimeAsync(6000);
      expect(await pending).toMatchObject({ ok: false, reason: "unreachable" });
    } finally {
      vi.useRealTimers();
    }
  });
});
