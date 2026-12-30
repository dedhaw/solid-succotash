import { beforeEach, describe, expect, it, vi } from "vitest";
import { api, DaemonError, getDaemon, initDaemon, resetDaemon, setDaemon, wsUrl } from "./daemon";

const fetchMock = vi.fn();

beforeEach(async () => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  await resetDaemon();
});

describe("daemon client", () => {
  it("defaults to the local daemon", async () => {
    expect((await initDaemon()).url).toBe("http://127.0.0.1:7433");
  });

  it("remembers a chosen daemon and strips trailing slashes", async () => {
    setDaemon({ url: "http://100.64.0.2:7433/", token: "t" });
    expect(getDaemon().url).toBe("http://100.64.0.2:7433");
    expect(await initDaemon()).toMatchObject({ url: "http://100.64.0.2:7433", token: "t" });
  });

  it("sends the token and JSON body, and parses the response", async () => {
    setDaemon({ url: "http://host:1", token: "secret" });
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));

    const result = await api("/api/things", {
      method: "POST",
      body: { a: 1 },
      query: { q: "x", skip: undefined },
    });

    expect(result).toEqual({ ok: true });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://host:1/api/things?q=x");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      Authorization: "Bearer secret",
      "Content-Type": "application/json",
    });
    expect(init.body).toBe('{"a":1}');
  });

  it("throws DaemonError carrying the daemon's code and message", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ code: "not_found", message: "no such worktree" }), {
        status: 404,
      }),
    );
    const error = await api("/api/worktrees/x").catch((e) => e);
    expect(error).toBeInstanceOf(DaemonError);
    expect(error).toMatchObject({ status: 404, code: "not_found", message: "no such worktree" });
  });

  it("returns undefined for an empty body", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    expect(await api("/api/x", { method: "DELETE" })).toBeUndefined();
  });

  it("builds WebSocket URLs with the token", () => {
    setDaemon({ url: "https://host:1", token: "secret" });
    expect(wsUrl("/api/events")).toBe("wss://host:1/api/events?token=secret");
    setDaemon({ url: "http://host:1" });
    expect(wsUrl("/api/terminal/t1/ws", { cols: 80 })).toBe(
      "ws://host:1/api/terminal/t1/ws?cols=80",
    );
  });
});
