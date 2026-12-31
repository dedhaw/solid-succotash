import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeBroadcastChannel } from "../test/fakeBroadcastChannel";

const NO_WORKTREE = /Select a worktree/;

/**
 * Loads the app the way a newly opened window does: fresh modules (so a fresh
 * store, read from localStorage) at the window's own URL.
 */
async function openWindow(search = "") {
  window.history.replaceState(null, "", `/${search}`);
  vi.resetModules();
  const [{ App }, { useShell }, daemon] = await Promise.all([
    import("./App"),
    import("./store"),
    import("../lib/daemon"),
  ]);
  await daemon.initDaemon();
  return { App, shell: useShell };
}

// The first import reads the whole app from disk, which can take longer than a
// test may on a busy machine. Every later `openWindow` finds it already read.
beforeAll(async () => {
  await import("./App");
}, 60_000);

beforeEach(() => {
  FakeBroadcastChannel.reset();
  vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
  vi.stubGlobal(
    "fetch",
    // The editor lists the worktree's files as soon as it has a worktree, and
    // a reply can land after a test has finished: it must be a real listing.
    vi.fn(async (input: RequestInfo | URL) => {
      const { pathname } = new URL(String(input instanceof Request ? input.url : input));
      const body = pathname === "/api/fs/tree" ? { path: "", entries: [], truncated: false } : {};
      return new Response(JSON.stringify(body), { status: 200 });
    }),
  );
});

describe("pop-out and widget windows", () => {
  it("open on the worktree that is active in the main window", async () => {
    const main = await openWindow();
    main.shell.getState().setActiveWorktree("/repo/feature");

    const popOut = await openWindow("?view=editor");
    render(<popOut.App />);
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(screen.queryByText(NO_WORKTREE)).not.toBeInTheDocument();
    expect(popOut.shell.getState().activeWorktree).toBe("/repo/feature");
  });

  it("follow the main window when the worktree changes there", async () => {
    const main = await openWindow();
    const widget = await openWindow("?view=agents&widget=1");
    render(<widget.App />);
    expect(screen.getByText(NO_WORKTREE)).toBeInTheDocument();

    act(() => main.shell.getState().setActiveWorktree("/repo/feature"));
    expect(screen.queryByText(NO_WORKTREE)).not.toBeInTheDocument();
  });

  it("send a request for a panel they do not show to the main window", async () => {
    // Stands in for the main window. (Its side is tested in features/windows.)
    const mainWindow = new FakeBroadcastChannel("workspace.windows");
    const forwarded: unknown[] = [];
    mainWindow.addEventListener("message", (event) => forwarded.push((event as MessageEvent).data));

    const widget = await openWindow("?view=agents&widget=1");
    render(<widget.App />);
    // What clicking a session in the Agents panel does.
    widget.shell.getState().setActiveMain("terminal");
    window.dispatchEvent(new CustomEvent("workspace:focus-terminal", { detail: { id: "t1" } }));

    expect(forwarded).toEqual([
      { type: "intent", event: "workspace:focus-terminal", detail: { id: "t1" } },
    ]);
    // The widget's own idea of the main tab is not remembered for the main window.
    expect(localStorage.getItem("workspace.shell") ?? "").not.toContain("activeMain");
  });
});

describe("another full workspace window", () => {
  it("does not answer a pop-out's request: it may be in another worktree", async () => {
    vi.stubGlobal("opener", {});
    const extra = await openWindow();
    vi.stubGlobal("opener", null);
    const onFocus = vi.fn();
    window.addEventListener("workspace:focus-terminal", onFocus);
    extra.shell.getState().setActiveMain("editor");

    const popOut = new FakeBroadcastChannel("workspace.windows");
    popOut.postMessage({ type: "intent", event: "workspace:focus-terminal", detail: { id: "t1" } });

    window.removeEventListener("workspace:focus-terminal", onFocus);
    expect(onFocus).not.toHaveBeenCalled();
    expect(extra.shell.getState().activeMain).toBe("editor");
  });
});

describe("main window top bar", () => {
  it("drags the window from anywhere on the bar, but not from its buttons", async () => {
    const { App } = await openWindow();
    const { container } = render(<App />);
    const bar = container.querySelector("header.topbar");
    // "deep" covers the labels inside; a bare attribute would only count for
    // clicks on the bar's own background, which the labels almost fully cover.
    expect(bar).toHaveAttribute("data-tauri-drag-region", "deep");
    expect(bar).toContainElement(screen.getByText("Workspace"));
    for (const child of bar?.querySelectorAll("[data-tauri-drag-region]") ?? []) {
      expect(child).not.toHaveAttribute("data-tauri-drag-region", "false");
    }
    // Tauri never drags from a button unless it is marked as a drag region.
    expect(screen.getByRole("button", { name: "Settings" })).not.toHaveAttribute(
      "data-tauri-drag-region",
    );
  });

  it("names the repository in the centre, and just the app when there is none", async () => {
    const { App, shell } = await openWindow();
    render(<App />);
    expect(screen.getByText("Workspace")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Switch repository" })).not.toBeInTheDocument();

    // Before the daemon has listed it, a worktree stands in for its repository.
    act(() => shell.getState().setActiveWorktree("/private/tmp/checkouts/fix-login"));
    expect(screen.getByRole("button", { name: "Switch repository" })).toHaveTextContent(
      "fix-login",
    );
    // The label stays in the DOM to slide out; it is hidden from everyone.
    expect(screen.getByText("Workspace")).toHaveAttribute("aria-hidden", "true");
  });

  it("restores the repository's tabs and layout from before a reload", async () => {
    const repo = { id: "r1", path: "/repo", name: "repo" };
    const worktree = {
      repo: "r1",
      path: "/repo",
      branch: "main",
      head: "abc",
      detached: false,
      bare: false,
      locked: false,
      prunable: false,
      main: true,
      dirty: false,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const { pathname } = new URL(String(input instanceof Request ? input.url : input));
        let body: unknown = {};
        if (pathname === "/api/fs/tree") body = { path: "", entries: [], truncated: false };
        if (pathname === "/api/worktrees") body = [{ repo, worktrees: [worktree], error: null }];
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );

    const before = await openWindow();
    before.shell.getState().setActiveWorktree("/repo");
    const first = render(<before.App />);
    const { useWorkspace: workspaceBefore } = await import("./workspace/store");
    await waitFor(() => expect(workspaceBefore.getState().repo?.id).toBe("r1"));
    act(() => {
      workspaceBefore.getState().openTab("editor");
      workspaceBefore.getState().setLayout("cols2");
    });
    first.unmount();

    const { App } = await openWindow();
    const { container } = render(<App />);
    const { useWorkspace } = await import("./workspace/store");
    await waitFor(() => expect(useWorkspace.getState().repo?.id).toBe("r1"));
    expect(useWorkspace.getState().layout).toBe("cols2");
    expect(container.querySelectorAll(".st-pane")).toHaveLength(2);
    expect(screen.getByRole("tab", { name: "Untitled" })).toHaveAttribute("aria-selected", "true");
  });
});
