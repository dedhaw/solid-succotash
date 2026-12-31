import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeSocket } from "../test/sockets";
import type { DaemonEvent } from "./events";

const OPEN = { topic: "connection", kind: "open", payload: {} };

/** Fresh copies of both modules: each keeps its socket and target in module state. */
async function load() {
  vi.resetModules();
  const daemon = await import("./daemon");
  const events = await import("./events");
  return { ...daemon, ...events };
}

/** Lets `daemonReady()` and the callbacks chained on it run. */
async function settle() {
  await vi.advanceTimersByTimeAsync(0);
}

function store(target: unknown) {
  localStorage.setItem("workspace.daemon", JSON.stringify(target));
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.opened = [];
  vi.stubGlobal("WebSocket", FakeSocket);
});

afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
  vi.doUnmock("@tauri-apps/api/core");
});

describe("event stream", () => {
  it("shares one socket between subscribers and fans events out by topic", async () => {
    const { subscribe } = await load();
    const all = vi.fn();
    const agents = vi.fn();
    subscribe(all);
    subscribe(agents, "agents");
    await settle();

    expect(FakeSocket.opened).toHaveLength(1);
    expect(FakeSocket.last.url).toBe("ws://127.0.0.1:7433/api/events");

    const exited = { topic: "terminal", kind: "exited", payload: { id: "t1" }, ts_ms: 1 };
    const finished = { topic: "agents", kind: "finished", payload: { id: "a1" }, ts_ms: 2 };
    FakeSocket.last.receive(exited);
    FakeSocket.last.receive(finished);
    FakeSocket.last.onmessage?.({ data: "not json" });

    expect(all.mock.calls).toEqual([[exited], [finished]]);
    expect(agents.mock.calls).toEqual([[finished]]);
  });

  it("opens no socket until the daemon target is known, then dials that one", async () => {
    // Inside the desktop app the address comes from Tauri, a moment later.
    let answer: (info: { url: string; token: string }) => void = () => {};
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
    vi.doMock("@tauri-apps/api/core", () => ({
      invoke: (command: string) =>
        command === "secrets_cmd"
          ? Promise.resolve(null)
          : new Promise((resolve) => (answer = resolve)),
    }));
    const { subscribe } = await load();

    subscribe(vi.fn());
    subscribe(vi.fn());
    await settle();
    expect(FakeSocket.opened).toHaveLength(0);

    answer({ url: "http://127.0.0.1:51234", token: "embedded" });
    await settle();
    expect(FakeSocket.opened.map((socket) => socket.url)).toEqual([
      "ws://127.0.0.1:51234/api/events?token=embedded",
    ]);
  });

  it("tells subscribers each time the stream opens, including reconnects", async () => {
    const { subscribe } = await load();
    const connection = vi.fn<(event: DaemonEvent) => void>();
    const everything = vi.fn();
    subscribe(connection, "connection");
    subscribe(everything);
    await settle();
    expect(connection).not.toHaveBeenCalled();

    vi.setSystemTime(1_000);
    FakeSocket.last.accept();
    expect(connection).toHaveBeenCalledExactlyOnceWith({ ...OPEN, ts_ms: 1_000 });
    expect(everything).toHaveBeenCalledExactlyOnceWith({ ...OPEN, ts_ms: 1_000 });

    // The daemon restarts: the socket drops and is retried 1.5 s later.
    FakeSocket.last.close();
    await vi.advanceTimersByTimeAsync(1499);
    expect(FakeSocket.opened).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeSocket.opened).toHaveLength(2);
    expect(connection).toHaveBeenCalledTimes(1);

    FakeSocket.last.accept();
    expect(connection).toHaveBeenCalledTimes(2);
    expect(connection.mock.lastCall?.[0]).toMatchObject(OPEN);
  });

  it("keeps retrying while the daemon is down", async () => {
    const { subscribe } = await load();
    subscribe(vi.fn());
    await settle();

    FakeSocket.last.onerror?.();
    await vi.advanceTimersByTimeAsync(1500);
    FakeSocket.last.onerror?.();
    await vi.advanceTimersByTimeAsync(1500);
    expect(FakeSocket.opened).toHaveLength(3);
  });

  it("moves to the new daemon when the target changes and drops the old stream", async () => {
    const { subscribe, setDaemon } = await load();
    const handler = vi.fn();
    subscribe(handler);
    await settle();
    const old = FakeSocket.last;
    old.accept();
    handler.mockClear();

    setDaemon({ url: "http://100.64.0.2:7433", token: "a+b/c=" });
    expect(old.readyState).toBe(FakeSocket.CLOSED);
    expect(FakeSocket.opened).toHaveLength(2);
    expect(FakeSocket.last.url).toBe("ws://100.64.0.2:7433/api/events?token=a%2Bb%2Fc%3D");

    // Whatever the previous daemon still had in flight is not ours any more.
    old.receive({ topic: "agents", kind: "finished", payload: {}, ts_ms: 1 });
    old.onopen?.();
    expect(handler).not.toHaveBeenCalled();

    FakeSocket.last.accept();
    expect(handler).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(OPEN));

    // Closing the old socket must not have queued a second connection.
    await vi.advanceTimersByTimeAsync(5000);
    expect(FakeSocket.opened).toHaveLength(2);
  });

  it("leaves a stored null token out of the socket URL", async () => {
    store({ url: "http://100.64.0.9:7433", token: null });
    const { subscribe } = await load();
    subscribe(vi.fn());
    await settle();
    expect(FakeSocket.last.url).toBe("ws://100.64.0.9:7433/api/events");
  });

  it("closes the socket with the last subscriber and reopens for the next", async () => {
    const { subscribe } = await load();
    const first = subscribe(vi.fn());
    const second = subscribe(vi.fn());
    await settle();
    const socket = FakeSocket.last;

    first();
    expect(socket.readyState).not.toBe(FakeSocket.CLOSED);
    second();
    expect(socket.readyState).toBe(FakeSocket.CLOSED);
    await vi.advanceTimersByTimeAsync(5000);
    expect(FakeSocket.opened).toHaveLength(1);

    subscribe(vi.fn());
    await settle();
    expect(FakeSocket.opened).toHaveLength(2);
    expect(FakeSocket.last.url).toBe("ws://127.0.0.1:7433/api/events");
  });

  it("does not come back for a retry nobody waits for any more", async () => {
    const { subscribe } = await load();
    const stop = subscribe(vi.fn());
    await settle();
    FakeSocket.last.close();
    stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(FakeSocket.opened).toHaveLength(1);
  });

  it("dials a new daemon at once while waiting to retry the old one, and only once", async () => {
    const { subscribe, setDaemon } = await load();
    subscribe(vi.fn());
    await settle();
    FakeSocket.last.close();
    setDaemon({ url: "http://100.64.0.2:7433" });
    expect(FakeSocket.opened).toHaveLength(2);
    expect(FakeSocket.last.url).toBe("ws://100.64.0.2:7433/api/events");
    await vi.advanceTimersByTimeAsync(5000);
    expect(FakeSocket.opened).toHaveLength(2);
  });
});
