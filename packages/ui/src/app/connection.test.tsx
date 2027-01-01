import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, setDaemon } from "../lib/daemon";
import { useDaemonConnection } from "./connection";
import { useShell } from "./store";
import { TryNow } from "./TryNow";

const stream = vi.hoisted(() => ({ closed: () => {}, dialAgain: vi.fn(), quiet: false }));
vi.mock("../lib/events", async (original) => ({
  ...(await original<typeof import("../lib/events")>()),
  dialAgain: stream.dialAgain,
  isStreamQuiet: () => stream.quiet,
  onStreamClosed: (listener: () => void) => {
    stream.closed = listener;
    return () => {};
  },
}));

/** The daemon: up, refusing connections, taking them without a word, or answering after 3 seconds. */
let daemon: "up" | "gone" | "mute" | "slow";
let asked: number;
const status = () => useShell.getState().daemonStatus;
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(async () => {
  vi.useFakeTimers();
  daemon = "up";
  asked = 0;
  stream.quiet = false;
  stream.dialAgain.mockClear();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      asked += 1;
      if (daemon === "up") return new Response("{}");
      if (daemon === "gone") throw new TypeError("Load failed");
      if (daemon === "slow") {
        return new Promise((resolve, reject) => {
          setTimeout(() => resolve(new Response("{}")), 3000);
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      }
      return new Promise((_, reject) =>
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
      );
    }),
  );
  setDaemon({ url: "http://127.0.0.1:7433" });
  renderHook(() => useDaemonConnection());
  await pass(0);
  expect(status()).toBe("online");
});

afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(document, "hidden");
});

/** Takes the daemon away and waits until the window says so. */
async function lose(how: "gone" | "mute") {
  daemon = how;
  await pass(10_000);
  expect(status()).toBe("offline");
  asked = 0;
  stream.dialAgain.mockClear();
}

it.each(["gone", "mute"] as const)(
  "is back 1.5 seconds after a daemon that was %s",
  async (how) => {
    await lose(how);
    daemon = "up";
    await pass(1500);
    expect(status()).toBe("online");
    expect(stream.dialAgain).toHaveBeenCalled();
  },
);

it("does not hammer a daemon that is gone, and less in a hidden window", async () => {
  await lose("gone");
  await pass(30_000);
  expect(asked).toBe(20);
  Object.defineProperty(document, "hidden", { value: true, configurable: true });
  await pass(1500);
  asked = 0;
  await pass(30_000);
  expect(asked).toBe(6);
});

it("uses up the connections that died with a silent daemon, once", async () => {
  daemon = "mute";
  await pass(9000);
  expect(status()).toBe("offline");
  // The check that hung, and five short ones at once.
  expect(asked).toBe(1 + 1 + 5);
  await pass(15_000);
  expect(asked).toBe(7 + 10);
});

it("starts the checks 1.5 seconds apart, also when each one hangs", async () => {
  await lose("mute");
  for (let n = 1; n <= 8; n++) {
    await pass(1500);
    expect(asked).toBe(n);
  }
});

it("does the same at the next loss, and for another daemon", async () => {
  daemon = "mute";
  await pass(9000);
  expect(asked).toBe(7);
  daemon = "up";
  await pass(1500);
  expect(status()).toBe("online");

  asked = 0;
  daemon = "mute";
  await pass(9000);
  expect(asked).toBe(6);

  // The short checks of the last daemon are out: they count no longer.
  asked = 0;
  daemon = "slow";
  act(() => setDaemon({ url: "http://127.0.0.1:7434" }));
  await pass(2900);
  expect(status()).toBe("connecting");
  await pass(200);
  expect(status()).toBe("online");
});

it("takes the answer to a short check like any other", async () => {
  daemon = "mute";
  await pass(8900);
  // The first check gives up at 9 seconds; the short ones meet a daemon that is back.
  daemon = "up";
  await pass(200);
  expect(status()).toBe("online");
  expect(stream.dialAgain).toHaveBeenCalled();
});

it("never calls a daemon offline that takes 3 seconds, and comes back to one", async () => {
  const seen = new Set<string>();
  const stop = useShell.subscribe((state) => seen.add(state.daemonStatus));
  daemon = "slow";
  await pass(30_000);
  expect(seen).not.toContain("offline");
  stop();

  daemon = "up";
  await pass(5000);
  await lose("mute");
  daemon = "slow";
  await pass(1500 + 3000);
  expect(status()).toBe("online");
});

it("asks as seldom as before while the daemon answers", async () => {
  asked = 0;
  await pass(30_000);
  expect(asked).toBe(6);
});

it.each([
  ["the window gets the focus", () => fireEvent.focus(window)],
  ["the network is back", () => fireEvent(window, new Event("online"))],
  ["the window is shown", () => fireEvent(document, new Event("visibilitychange"))],
  ["the window is tapped", () => fireEvent.pointerDown(document.body)],
])("tries at once when %s", async (_, what) => {
  await lose("gone");
  await pass(500);
  daemon = "up";
  act(what);
  await pass(0);
  expect(status()).toBe("online");
});

it("tries at once with Try now, and says that it does", async () => {
  await lose("mute");
  render(<TryNow />);
  fireEvent.click(screen.getByRole("button", { name: "Try now" }));
  expect(asked).toBe(1);
  const button = screen.getByRole("button", { name: "Trying…" });
  fireEvent.click(button);
  expect(asked).toBe(1);
  await pass(4000);
  expect(button).toHaveTextContent("Try now");
});

it("notices a lost daemon when its event stream closes, but not a quick restart", async () => {
  daemon = "gone";
  act(() => stream.closed());
  await pass(1400);
  expect(status()).toBe("online");
  await pass(200);
  expect(status()).toBe("offline");

  daemon = "up";
  await pass(1500);
  daemon = "gone";
  act(() => stream.closed());
  await pass(1000);
  daemon = "up";
  await pass(1000);
  expect(status()).toBe("online");
});

it("does not say offline for an old check while a newer one is out", async () => {
  daemon = "mute";
  await pass(5000);
  await pass(3000);
  daemon = "up";
  fireEvent.focus(window);
  await pass(2000);
  expect(status()).toBe("online");
});

it("ends reads that hang, so that a check can get out, and has them read again", async () => {
  daemon = "mute";
  const list = api("/api/worktrees");
  const said = expect(list).rejects.toThrow(new TypeError("Can't reach the daemon"));
  let sent = "waits";
  void api("/api/agents/chats", { method: "POST", body: {} }).catch(() => {
    sent = "ended";
  });
  await pass(10_000);
  await said;
  // Nobody knows what became of a change, so it is left to its connection.
  expect(sent).toBe("waits");
  daemon = "up";
  await pass(1500);
  expect(stream.dialAgain).toHaveBeenLastCalledWith(true);
});

it("leaves a slow read alone while the daemon answers its checks", async () => {
  let ended = false;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (String(url).endsWith("/health")) return new Response("{}");
    init?.signal?.addEventListener("abort", () => {
      ended = true;
    });
    return new Promise(() => {});
  });
  void api("/api/worktrees");
  await pass(20_000);
  expect(ended).toBe(false);
});

it.each([
  ["a phone", true],
  ["a computer", false],
])("back in front with a stream that went quiet, on %s", async (_, touch) => {
  vi.stubGlobal("matchMedia", () => ({ matches: touch }));
  stream.quiet = true;
  stream.dialAgain.mockClear();
  fireEvent(document, new Event("visibilitychange"));
  await pass(0);
  expect(stream.dialAgain).toHaveBeenLastCalledWith(touch);
  // Once: the next check finds a new stream.
  stream.quiet = false;
  await pass(5000);
  expect(stream.dialAgain).toHaveBeenLastCalledWith(false);
});
