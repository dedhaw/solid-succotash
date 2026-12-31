import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeBroadcastChannel } from "../test/fakeBroadcastChannel";

const A = "http://machine-a:7433";
const B = "http://machine-b:7433";

/**
 * Loads the store the way a newly opened window does: fresh modules, state
 * read from localStorage, then the daemon target resolved.
 */
async function openWindow(target: { url: string; embedded?: boolean }, search = "") {
  window.history.replaceState(null, "", `/${search}`);
  vi.resetModules();
  const daemon = await import("../lib/daemon");
  const { useShell } = await import("./store");
  const seeded = useShell.getState().activeWorktree;
  // What `initDaemon` does once it knows the target.
  daemon.setDaemon(target);
  return { daemon, shell: useShell, seeded };
}

/**
 * A further full workspace window. In a browser that is a tab the app opened
 * itself (`newWorkspaceWindow`), which is how the store tells it apart.
 */
async function openExtraWindow(target: { url: string; embedded?: boolean }) {
  vi.stubGlobal("opener", {});
  try {
    return await openWindow(target);
  } finally {
    vi.stubGlobal("opener", null);
  }
}

beforeEach(() => {
  FakeBroadcastChannel.reset();
  vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
});

describe("shell state across reloads", () => {
  it("starts with no worktree and the terminal tab", async () => {
    const { shell } = await openWindow({ url: A });
    expect(shell.getState().activeWorktree).toBeNull();
    expect(shell.getState().activeMain).toBe("terminal");
  });

  it("restores the active worktree and the main tab", async () => {
    const first = await openWindow({ url: A });
    first.shell.getState().setActiveWorktree("/repo/feature");
    first.shell.getState().setActiveMain("editor");

    const reloaded = await openWindow({ url: A });
    // Not before the daemon is known: until then panels would ask the default
    // address for a path that may belong to another machine.
    expect(reloaded.seeded).toBeNull();
    expect(reloaded.shell.getState().activeWorktree).toBe("/repo/feature");
    expect(reloaded.shell.getState().activeMain).toBe("editor");
  });

  it("forgets a worktree that was deselected", async () => {
    const first = await openWindow({ url: A });
    first.shell.getState().setActiveWorktree("/repo/feature");
    first.shell.getState().setActiveWorktree(null);
    expect((await openWindow({ url: A })).shell.getState().activeWorktree).toBeNull();
  });

  it("survives unreadable saved state", async () => {
    localStorage.setItem("workspace.shell", "{ not json");
    const { shell } = await openWindow({ url: A });
    expect(shell.getState().activeWorktree).toBeNull();
    shell.getState().setActiveWorktree("/repo");
    expect((await openWindow({ url: A })).shell.getState().activeWorktree).toBe("/repo");
  });
});

describe("saved shell state that is damaged", () => {
  it("keeps the worktrees that can be read beside ones that cannot", async () => {
    localStorage.setItem(
      "workspace.shell",
      JSON.stringify({ activeMain: 7, worktrees: { [A]: 12, [B]: "/home/b/repo" } }),
    );
    const { daemon, shell } = await openWindow({ url: A });
    expect(shell.getState().activeWorktree).toBeNull();
    expect(shell.getState().activeMain).toBe("terminal");
    daemon.setDaemon({ url: B });
    expect(shell.getState().activeWorktree).toBe("/home/b/repo");
  });

  it("starts empty from a value that is no object", async () => {
    for (const saved of ["null", "3", '{"worktrees":null}']) {
      localStorage.setItem("workspace.shell", saved);
      const { shell } = await openWindow({ url: A });
      expect(shell.getState().activeWorktree).toBeNull();
      shell.getState().setActiveWorktree("/repo");
      expect((await openWindow({ url: A })).shell.getState().activeWorktree).toBe("/repo");
    }
  });
});

describe("the active worktree belongs to one daemon", () => {
  it("is not shown for another daemon, and comes back with its own", async () => {
    const { daemon, shell } = await openWindow({ url: A });
    shell.getState().setActiveWorktree("/home/a/repo");

    daemon.setDaemon({ url: B });
    expect(shell.getState().activeWorktree).toBeNull();
    shell.getState().setActiveWorktree("/home/b/other");

    daemon.setDaemon({ url: A });
    expect(shell.getState().activeWorktree).toBe("/home/a/repo");
    daemon.setDaemon({ url: B });
    expect(shell.getState().activeWorktree).toBe("/home/b/other");
  });

  it("is dropped at startup if the app now points at another daemon", async () => {
    const first = await openWindow({ url: A });
    first.shell.getState().setActiveWorktree("/home/a/repo");
    expect((await openWindow({ url: B })).shell.getState().activeWorktree).toBeNull();
  });

  it("keys the embedded daemon by name, because its port changes every launch", async () => {
    const first = await openWindow({ url: "http://127.0.0.1:50001", embedded: true });
    first.shell.getState().setActiveWorktree("/repo");

    const relaunched = await openWindow({ url: "http://127.0.0.1:50002", embedded: true });
    expect(relaunched.shell.getState().activeWorktree).toBe("/repo");
    // A remote daemon that happens to share the URL is still a different daemon.
    relaunched.daemon.setDaemon({ url: "http://127.0.0.1:50002" });
    expect(relaunched.shell.getState().activeWorktree).toBeNull();
  });
});

describe("shell state across windows", () => {
  it("seeds a pop-out with the main window's worktree", async () => {
    const main = await openWindow({ url: A });
    main.shell.getState().setActiveWorktree("/repo");
    const popOut = await openWindow({ url: A }, "?view=editor");
    expect(popOut.shell.getState().activeWorktree).toBe("/repo");
  });

  it("passes a change to every other window, in both directions", async () => {
    const main = await openWindow({ url: A });
    const popOut = await openWindow({ url: A }, "?view=agents&widget=1");

    main.shell.getState().setActiveWorktree("/repo/one");
    expect(popOut.shell.getState().activeWorktree).toBe("/repo/one");

    popOut.shell.getState().setActiveWorktree("/repo/two");
    expect(main.shell.getState().activeWorktree).toBe("/repo/two");

    main.shell.getState().setActiveWorktree(null);
    expect(popOut.shell.getState().activeWorktree).toBeNull();
  });

  it("ignores a change from a window that talks to another daemon", async () => {
    const main = await openWindow({ url: A });
    main.shell.getState().setActiveWorktree("/home/a/repo");
    const other = await openWindow({ url: B });
    other.shell.getState().setActiveWorktree("/home/b/repo");
    expect(main.shell.getState().activeWorktree).toBe("/home/a/repo");
  });

  it("keeps a selection made before the daemon was known", async () => {
    window.history.replaceState(null, "", "/");
    vi.resetModules();
    const daemon = await import("../lib/daemon");
    const { useShell } = await import("./store");
    useShell.getState().setActiveWorktree("/repo/early");
    daemon.setDaemon({ url: A });
    expect(useShell.getState().activeWorktree).toBe("/repo/early");
    expect((await openWindow({ url: A })).shell.getState().activeWorktree).toBe("/repo/early");
  });

  it("ignores messages that are not a worktree change", async () => {
    const { shell } = await openWindow({ url: A });
    shell.getState().setActiveWorktree("/repo");
    const stranger = new FakeBroadcastChannel("workspace.windows");
    stranger.postMessage(null);
    stranger.postMessage({ type: "worktree", daemon: A, path: 42 });
    stranger.postMessage({ type: "intent", event: "workspace:open-url", detail: {} });
    expect(shell.getState().activeWorktree).toBe("/repo");
  });

  it("does not let a pop-out change the main window's remembered tab", async () => {
    const main = await openWindow({ url: A });
    main.shell.getState().setActiveMain("editor");

    const popOut = await openWindow({ url: A }, "?view=agents");
    // A pop-out shows one panel; the main window's tab means nothing to it.
    expect(popOut.shell.getState().activeMain).toBe("terminal");
    popOut.shell.getState().setActiveMain("browser");

    expect((await openWindow({ url: A })).shell.getState().activeMain).toBe("editor");
  });

  it("falls back to storage events where BroadcastChannel is missing", async () => {
    vi.stubGlobal("BroadcastChannel", undefined);
    const { shell } = await openWindow({ url: A });

    shell.getState().setActiveWorktree("/repo/one");
    const sent = localStorage.getItem("workspace.windows");
    expect(JSON.parse(sent ?? "null").message).toEqual({
      type: "worktree",
      daemon: A,
      path: "/repo/one",
    });

    // What another window's write looks like from here.
    const message = { type: "worktree", daemon: A, path: "/repo/two" };
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "workspace.windows",
        newValue: JSON.stringify({ sent: 1, at: 0, message }),
      }),
    );
    expect(shell.getState().activeWorktree).toBe("/repo/two");

    // Other keys, a cleared one, and what another version may write there.
    const raise = (key: string, newValue: string | null) =>
      window.dispatchEvent(new StorageEvent("storage", { key, newValue }));
    raise("workspace.layout", JSON.stringify({ message: { ...message, path: "/no" } }));
    raise("workspace.windows", null);
    raise("workspace.windows", "{ not json");
    expect(shell.getState().activeWorktree).toBe("/repo/two");
  });
});

describe("the desktop app's windows", () => {
  /** A window of the desktop app with this label; `fails`: an older shell that cannot say. */
  async function openLabelled(label: string, fails = false) {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
    vi.doMock("@tauri-apps/api/window", () => ({
      getCurrentWindow: () => {
        if (fails) throw new Error("no window api");
        return { label };
      },
    }));
    const opened = await openWindow({ url: A });
    return { ...opened, role: (await import("./store")).windowRole() };
  }

  afterEach(() => {
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
    vi.doUnmock("@tauri-apps/api/window");
  });

  it("remember the first one's worktree only", async () => {
    const main = await openLabelled("main");
    expect(main.role).toBe("main");
    main.shell.getState().setActiveWorktree("/repo/one");

    const second = await openLabelled("main:2");
    expect(second.role).toBe("extra");
    expect(second.shell.getState().activeWorktree).toBeNull();
    second.shell.getState().setActiveWorktree("/repo/two");
    expect(main.shell.getState().activeWorktree).toBe("/repo/one");
    expect((await openLabelled("main")).shell.getState().activeWorktree).toBe("/repo/one");
  });

  it("one that cannot say which it is counts as the first: nothing it does is lost", async () => {
    const only = await openLabelled("", true);
    expect(only.role).toBe("main");
    only.shell.getState().setActiveWorktree("/repo");
    expect((await openLabelled("", true)).shell.getState().activeWorktree).toBe("/repo");
  });
});

describe("a message channel between windows", () => {
  it("goes quiet for a listener that stopped, with and without BroadcastChannel", async () => {
    for (const channel of [FakeBroadcastChannel, undefined]) {
      vi.stubGlobal("BroadcastChannel", channel);
      const { openWindowChannel } = await import("./windowChannel");
      const heard = vi.fn();
      const stop = openWindowChannel().subscribe(heard);
      const send = (message: unknown) => {
        if (channel) new FakeBroadcastChannel("workspace.windows").postMessage(message);
        else
          window.dispatchEvent(
            new StorageEvent("storage", {
              key: "workspace.windows",
              newValue: JSON.stringify({ message }),
            }),
          );
      };
      send("one");
      stop();
      send("two");
      expect(heard.mock.calls).toEqual([["one"]]);
    }
  });

  it("does not fail the sender when a message cannot be sent", async () => {
    const { openWindowChannel } = await import("./windowChannel");
    const heard = vi.fn();
    openWindowChannel().subscribe(heard);
    const sender = openWindowChannel();
    // A function cannot be copied to another window.
    expect(() => sender.post({ run: () => {} })).not.toThrow();
    sender.post("after");
    expect(heard.mock.calls).toEqual([["after"]]);
  });
});

describe("another full workspace window", () => {
  it("starts with no worktree, whatever the first window has selected", async () => {
    const main = await openWindow({ url: A });
    main.shell.getState().setActiveWorktree("/repo/one");
    main.shell.getState().setActiveMain("editor");

    const extra = await openExtraWindow({ url: A });
    expect(extra.shell.getState().activeWorktree).toBeNull();
    expect(extra.shell.getState().activeMain).toBe("terminal");
  });

  it("keeps its own worktree and tab, and leaves the first window's alone", async () => {
    const main = await openWindow({ url: A });
    main.shell.getState().setActiveWorktree("/repo/one");
    main.shell.getState().setActiveMain("editor");
    const extra = await openExtraWindow({ url: A });

    extra.shell.getState().setActiveWorktree("/repo/two");
    extra.shell.getState().setActiveMain("browser");
    expect(main.shell.getState().activeWorktree).toBe("/repo/one");

    main.shell.getState().setActiveWorktree("/repo/three");
    expect(extra.shell.getState().activeWorktree).toBe("/repo/two");

    // Nothing of it is remembered: a pop-out and a relaunch get the first window's.
    const popOut = await openWindow({ url: A }, "?view=editor");
    expect(popOut.shell.getState().activeWorktree).toBe("/repo/three");
    const relaunched = await openWindow({ url: A });
    expect(relaunched.shell.getState().activeWorktree).toBe("/repo/three");
    expect(relaunched.shell.getState().activeMain).toBe("editor");
  });

  it("drops its worktree when the app is pointed at another daemon", async () => {
    const extra = await openExtraWindow({ url: A });
    extra.shell.getState().setActiveWorktree("/home/a/repo");
    extra.daemon.setDaemon({ url: B });
    expect(extra.shell.getState().activeWorktree).toBeNull();
  });
});

describe("going back to the welcome screen", () => {
  it("deselects the worktree for pop-outs and for the next launch too", async () => {
    const main = await openWindow({ url: A });
    const popOut = await openWindow({ url: A }, "?view=editor");
    main.shell.getState().setActiveWorktree("/repo");
    main.shell.getState().dismissWelcome();

    main.shell.getState().showWelcome();
    expect(main.shell.getState().activeWorktree).toBeNull();
    expect(main.shell.getState().welcomeDismissed).toBe(false);
    expect(popOut.shell.getState().activeWorktree).toBeNull();
    expect((await openWindow({ url: A })).shell.getState().activeWorktree).toBeNull();
  });
});
