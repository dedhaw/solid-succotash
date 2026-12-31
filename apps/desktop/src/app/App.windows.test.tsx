import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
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

  it("keeps the worktree's own name visible and the full path in the tooltip", async () => {
    const { App, shell } = await openWindow();
    const path = "/private/tmp/claude-501/s/checkouts/fix-login";
    shell.getState().setActiveWorktree(path);
    const { container } = render(<App />);

    const label = container.querySelector(".topbar-worktree");
    expect(label).toHaveAttribute("title", path);
    expect(label).toHaveTextContent(path);
    // The name is its own element, which the stylesheet never shrinks.
    expect(label?.querySelector(".topbar-worktree-name")).toHaveTextContent(/^fix-login$/);
    expect(label?.querySelector(".topbar-worktree-parent")).toHaveTextContent(
      "/private/tmp/claude-501/s/checkouts/",
    );
  });

  it("says so when no worktree is selected", async () => {
    const { App } = await openWindow();
    render(<App />);
    expect(screen.getByText("No worktree selected")).toBeInTheDocument();
  });

  it("restores the tab and worktree from before a reload", async () => {
    const before = await openWindow();
    before.shell.getState().setActiveWorktree("/repo/feature");
    before.shell.getState().setActiveMain("editor");

    const { App } = await openWindow();
    const { container } = render(<App />);
    expect(screen.getByRole("tab", { name: "Editor" })).toHaveAttribute("aria-selected", "true");
    expect(container.querySelector(".topbar-worktree")).toHaveAttribute("title", "/repo/feature");
  });
});
