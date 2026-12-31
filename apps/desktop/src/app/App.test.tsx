import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PING_TIMEOUT_MS, resetDaemon, setDaemon } from "../lib/daemon";
import { App } from "./App";
import { useShell } from "./store";

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 200 })));
  window.history.replaceState(null, "", "/");
  useShell.setState({
    settings: null,
    activeMain: "terminal",
    activeWorktree: null,
    // The shell tests are about the panels; the welcome screen has its own below.
    welcomeDismissed: true,
  });
});

function respondWith(routes: Record<string, unknown>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const key = `${init?.method ?? "GET"} ${url.pathname}`;
      return new Response(JSON.stringify(routes[key] ?? {}), { status: 200 });
    }),
  );
}

const repo = { id: "r1", path: "/code/app", name: "app" };
const worktree = {
  repo: "r1",
  path: "/code/app",
  branch: "main",
  head: "abc",
  detached: false,
  bare: false,
  locked: false,
  prunable: false,
  main: true,
  dirty: false,
};

describe("Welcome screen", () => {
  beforeEach(() => useShell.setState({ welcomeDismissed: false }));

  it("replaces the main tabs while no worktree is selected", () => {
    render(<App />);
    expect(screen.getByRole("heading", { name: "Welcome to Workspace" })).toBeInTheDocument();
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
  });

  it("opens a repository by path and lands in its main worktree", async () => {
    const routes: Record<string, unknown> = {
      "POST /api/worktrees/repos": repo,
      "GET /api/worktrees": [],
      "GET /api/fs/tree": { path: "", entries: [], truncated: false },
    };
    respondWith(routes);
    render(<App />);
    const open = screen.getByRole("button", { name: "Open repository" });
    expect(open).toBeDisabled();
    await userEvent.type(screen.getByLabelText("Path of the repository to open"), "/code/app");
    // Once opened, the daemon lists the repository with its main worktree.
    routes["GET /api/worktrees"] = [{ repo, worktrees: [worktree], error: null }];
    await userEvent.click(open);
    expect(await screen.findByRole("tablist")).toBeInTheDocument();
    expect(useShell.getState().activeWorktree).toBe("/code/app");
    expect(screen.queryByRole("heading", { name: "Welcome to Workspace" })).not.toBeInTheDocument();
  });

  it("lists registered repositories and selects one on click", async () => {
    respondWith({
      "GET /api/worktrees": [{ repo, worktrees: [worktree], error: null }],
      "GET /api/fs/tree": { path: "", entries: [], truncated: false },
    });
    render(<App />);
    const main = within(screen.getByRole("main"));
    await userEvent.click(await main.findByRole("button", { name: /app.*1 worktree/ }));
    expect(useShell.getState().activeWorktree).toBe("/code/app");
  });

  it("gives way to the panels when the user skips to a terminal", async () => {
    render(<App />);
    await userEvent.click(screen.getByRole("button", { name: /Skip to a terminal/ }));
    expect(screen.getByRole("tab", { name: "Terminal" })).toHaveAttribute("aria-selected", "true");
  });
});

describe("App shell", () => {
  it("shows sidebar sections and main tabs from the registry", () => {
    render(<App />);
    expect(screen.getByRole("region", { name: "Worktrees" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Agents" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /This machine/ })).toBeInTheDocument();
    const tabs = within(screen.getByRole("tablist"));
    expect(tabs.getByRole("tab", { name: "Terminal" })).toHaveAttribute("aria-selected", "true");
    expect(tabs.getByRole("tab", { name: "Editor" })).toBeInTheDocument();
    expect(tabs.getByRole("tab", { name: "Browser" })).toBeInTheDocument();
  });

  it("switches the visible panel when a tab is clicked", async () => {
    render(<App />);
    await userEvent.click(screen.getByRole("tab", { name: "Editor" }));
    expect(screen.getByRole("tab", { name: "Editor" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "Terminal" })).toHaveAttribute("aria-selected", "false");
  });

  it("opens and closes settings", async () => {
    render(<App />);
    expect(screen.queryByRole("dialog", { name: "Settings" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Settings" }));
    const dialog = screen.getByRole("dialog", { name: "Settings" });
    expect(within(dialog).getByRole("button", { name: "Local models" })).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Close settings" }));
    expect(screen.queryByRole("dialog", { name: "Settings" })).not.toBeInTheDocument();
  });

  it("reports the daemon as connected once the health check passes", async () => {
    render(<App />);
    expect(await screen.findByText("Connected")).toBeInTheDocument();
  });

  it("renders a single panel with no shell for ?view=<feature>", () => {
    window.history.replaceState(null, "", "/?view=terminal&widget=1");
    const { container } = render(<App />);
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(container.querySelector(".single.widget")).not.toBeNull();
  });
});

describe("daemon status", () => {
  const DEAD = "http://10.255.255.1:7433";
  const ok = () => new Response("{}", { status: 200 });

  beforeEach(() => {
    // The store outlives a test; a freshly loaded app starts here.
    useShell.setState({ daemonStatus: "connecting" });
  });

  afterEach(async () => {
    vi.useRealTimers();
    await resetDaemon();
  });

  it("ignores a late answer about the daemon the user switched away from", async () => {
    // Requests to the dead machine hang until the test lets them fail.
    const hung: Array<(reason: Error) => void> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string) =>
        input.startsWith(DEAD)
          ? new Promise<Response>((_, reject) => hung.push(reject))
          : Promise.resolve(ok()),
      ),
    );
    setDaemon({ url: DEAD });
    render(<App />);
    expect(await screen.findByText("Connecting")).toBeInTheDocument();
    expect(hung.length).toBeGreaterThan(0);

    // "Back to this Mac".
    await act(() => resetDaemon());
    expect(await screen.findByText("Connected")).toBeInTheDocument();

    await act(async () => {
      for (const fail of hung) fail(new TypeError("Failed to fetch"));
    });
    expect(screen.getByText("Connected")).toBeInTheDocument();
  });

  it("says the daemon is offline when the health check goes unanswered", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {})),
    );
    setDaemon({ url: DEAD });
    render(<App />);
    await act(() => vi.advanceTimersByTimeAsync(PING_TIMEOUT_MS - 1));
    expect(screen.getByText("Connecting")).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(screen.getByText("Daemon offline")).toBeInTheDocument();
  });
});
