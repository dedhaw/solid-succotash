import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  api,
  DaemonError,
  getDaemon,
  initDaemon,
  PING_TIMEOUT_MS,
  pingDaemon,
  resetDaemon,
  setDaemon,
  wsUrl,
} from "./daemon";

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

  it("says in words that the daemon did not answer, whatever the browser calls it", async () => {
    for (const own of ["Load failed", "Failed to fetch"]) {
      fetchMock.mockRejectedValueOnce(new TypeError(own));
      await expect(api("/api/worktrees")).rejects.toThrow(new TypeError("Can't reach the daemon"));
    }
    // The connection went while the answer was on its way.
    const cut = new Response("{}");
    vi.spyOn(cut, "text").mockRejectedValue(new TypeError("Load failed"));
    fetchMock.mockResolvedValueOnce(cut);
    await expect(api("/api/worktrees")).rejects.toThrow("Can't reach the daemon");
  });

  it("passes an abort on as it is", async () => {
    const abort = new DOMException("The operation was aborted.", "AbortError");
    fetchMock.mockRejectedValueOnce(abort);
    await expect(api("/api/worktrees")).rejects.toBe(abort);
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

  it("says what came back when an error is not the daemon's own", async () => {
    // A proxy in between answers with a page, or with nothing but a status.
    fetchMock.mockResolvedValueOnce(new Response("upstream is down", { status: 502 }));
    expect(await api("/api/x").catch((e) => e)).toMatchObject({
      status: 502,
      code: "internal",
      message: "upstream is down",
    });
    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 503, statusText: "Service Unavailable" }),
    );
    expect(await api("/api/x").catch((e) => e)).toMatchObject({ message: "Service Unavailable" });
  });

  it("falls back to the default for a stored daemon it cannot read", async () => {
    for (const saved of ["{ not json", "null", '{"token":"t"}', '{"url":7}']) {
      localStorage.setItem("workspace.daemon", saved);
      expect(await initDaemon()).toEqual({ url: "http://127.0.0.1:7433" });
    }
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

  it("drops a token that is not a non-empty string", async () => {
    // What a hand-edited or older localStorage entry can look like.
    for (const token of [null, "", 7, { a: 1 }]) {
      localStorage.setItem("workspace.daemon", JSON.stringify({ url: "http://host:1", token }));
      expect(await initDaemon()).toEqual({ url: "http://host:1" });
      expect(wsUrl("/api/events")).toBe("ws://host:1/api/events");
    }
    setDaemon({ url: "http://host:1", token: null as unknown as string });
    expect(wsUrl("/api/events")).toBe("ws://host:1/api/events");
    expect(localStorage.getItem("workspace.daemon")).toBe('{"url":"http://host:1"}');
  });

  it("skips null and undefined query values", () => {
    setDaemon({ url: "http://host:1" });
    expect(wsUrl("/api/x", { a: null, b: undefined, c: 0, d: false })).toBe(
      "ws://host:1/api/x?c=0&d=false",
    );
  });

  it("percent-encodes the token in WebSocket URLs", () => {
    setDaemon({ url: "http://host:1", token: "a+b/c=" });
    expect(wsUrl("/api/events")).toBe("ws://host:1/api/events?token=a%2Bb%2Fc%3D");
  });
});

describe("before the daemon target is known", () => {
  let answer: (info: { url: string; token: string }) => void;

  /** A fresh module inside the desktop app, where Tauri has not answered yet. */
  async function loadInsideTauri() {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
    vi.doMock("@tauri-apps/api/core", () => ({
      invoke: (command: string) =>
        command === "secrets_cmd"
          ? Promise.resolve(null)
          : new Promise((resolve) => (answer = resolve)),
    }));
    vi.resetModules();
    return import("./daemon");
  }

  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  beforeEach(() => {
    fetchMock.mockImplementation(async () => new Response("{}", { status: 200 }));
  });

  afterEach(() => {
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
    vi.doUnmock("@tauri-apps/api/core");
  });

  it("holds requests and health checks until it is, then sends them there", async () => {
    const fresh = await loadInsideTauri();
    expect(fresh.isDaemonReady()).toBe(false);

    const listed = fresh.api("/api/worktrees");
    const pinged = fresh.pingDaemon();
    await tick();
    expect(fetchMock).not.toHaveBeenCalled();

    answer({ url: "http://127.0.0.1:51234", token: "embedded" });
    await listed;
    expect(await pinged).toBe(true);

    expect(fresh.isDaemonReady()).toBe(true);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "http://127.0.0.1:51234/api/worktrees",
      "http://127.0.0.1:51234/health",
    ]);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.headers).toMatchObject({ Authorization: "Bearer embedded" });
  });

  it("picks the target once however many callers are waiting", async () => {
    const fresh = await loadInsideTauri();
    const seen = vi.fn();
    fresh.onDaemonChange(seen);
    const waiting = [fresh.daemonReady(), fresh.daemonReady(), fresh.api("/api/a")];
    await tick();
    answer({ url: "http://127.0.0.1:51234", token: "embedded" });
    await Promise.all(waiting);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(await fresh.daemonReady()).toMatchObject({ url: "http://127.0.0.1:51234" });
  });

  it("answers a lookup that was started over with the newer one's daemon", async () => {
    const fresh = await loadInsideTauri();
    const first = fresh.initDaemon();
    await tick();
    const answerFirst = answer;
    const second = fresh.initDaemon();
    await tick();
    answerFirst({ url: "http://127.0.0.1:1", token: "old" });
    await tick();
    expect(fresh.isDaemonReady()).toBe(false);
    answer({ url: "http://127.0.0.1:2", token: "new" });
    expect(await first).toMatchObject({ url: "http://127.0.0.1:2" });
    expect(await second).toMatchObject({ url: "http://127.0.0.1:2" });
  });

  it("sends no health check that was called off while waiting", async () => {
    const fresh = await loadInsideTauri();
    const controller = new AbortController();
    const pinged = fresh.pingDaemon(controller.signal);
    await tick();
    controller.abort();
    answer({ url: "http://127.0.0.1:51234", token: "embedded" });
    expect(await pinged).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps a daemon chosen while the embedded one was still being looked up", async () => {
    const fresh = await loadInsideTauri();
    const looking = fresh.daemonReady();
    await tick();
    fresh.setDaemon({ url: "http://100.64.0.2:7433", token: "t" });
    answer({ url: "http://127.0.0.1:51234", token: "embedded" });
    expect(await looking).toMatchObject({ url: "http://100.64.0.2:7433" });
    expect(fresh.getDaemon().url).toBe("http://100.64.0.2:7433");
  });
});

describe("health check", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("answers true or false from the response", async () => {
    setDaemon({ url: "http://host:1", token: "secret" });
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 200 }));
    expect(await pingDaemon()).toBe(true);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("http://host:1/health");
    fetchMock.mockResolvedValueOnce(new Response("", { status: 502 }));
    expect(await pingDaemon()).toBe(false);
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    expect(await pingDaemon()).toBe(false);
  });

  it("gives up on a daemon that never answers", async () => {
    vi.useFakeTimers();
    setDaemon({ url: "http://10.255.255.1:7433" });
    // An unroutable address: the connection just hangs.
    fetchMock.mockReturnValue(new Promise(() => {}));
    const result = vi.fn();
    void pingDaemon().then(result);

    await vi.advanceTimersByTimeAsync(PING_TIMEOUT_MS - 1);
    expect(result).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toHaveBeenCalledExactlyOnceWith(false);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.signal?.aborted).toBe(true);
  });

  it("stops at once when the caller aborts", async () => {
    setDaemon({ url: "http://10.255.255.1:7433" });
    fetchMock.mockReturnValue(new Promise(() => {}));
    const controller = new AbortController();
    const pinged = pingDaemon(controller.signal);
    controller.abort();
    expect(await pinged).toBe(false);
  });
});
