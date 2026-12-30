import { beforeEach, describe, expect, it, vi } from "vitest";
import { getDaemon, resetDaemon } from "../../lib/daemon";
import { checkDaemon, hasChosenDaemon, normaliseAddress } from "./connect";
import { DAEMON, fakeDaemon } from "./testing";

describe("normaliseAddress", () => {
  it.each([
    ["100.64.0.2", "http://100.64.0.2:7433"],
    ["  100.64.0.2:9000 ", "http://100.64.0.2:9000"],
    ["my-mac", "http://my-mac:7433"],
    ["http://my-mac:7433/", "http://my-mac:7433"],
    ["https://my-mac.tailnet.ts.net", "https://my-mac.tailnet.ts.net"],
    ["https://relay.example.com/d/abc/", "https://relay.example.com/d/abc"],
    ["[fd7a:115c:a1e0::1]:7433", "http://[fd7a:115c:a1e0::1]:7433"],
  ])("accepts %s", (input, expected) => {
    expect(normaliseAddress(input)).toBe(expected);
  });

  it.each([
    "",
    "   ",
    "my mac",
    "ftp://my-mac",
    "http://",
    "http://user:pass@my-mac",
    "my-mac:7433?token=abc",
    "my-mac:notaport",
  ])("rejects %j", (input) => {
    expect(normaliseAddress(input)).toBeNull();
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
