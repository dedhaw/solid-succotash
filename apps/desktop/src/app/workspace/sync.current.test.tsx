import { act, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonEvent } from "../../lib/events";
import { useShell } from "../store";
import { resetWorkspace, useWorkspace } from "./store";
import { useWorkspaceSync } from "./sync";

/** Handlers the sync registered with the event stream, by topic. */
const handlers = new Map<string, Set<(event: DaemonEvent) => void>>();

vi.mock("../../lib/events", () => ({
  subscribe: (handler: (event: DaemonEvent) => void, topic = "*") => {
    const set = handlers.get(topic) ?? new Set();
    handlers.set(topic, set);
    set.add(handler);
    return () => set.delete(handler);
  },
}));

function emit(topic: string, kind: string) {
  for (const handler of handlers.get(topic) ?? []) handler({ topic, kind, payload: {}, ts_ms: 1 });
}

const main = {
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
const hotfix = { ...main, path: "/code/app/hotfix", branch: "hotfix", main: false };

/** What git would say right now; the fake daemon asks it on every request, as the real one does. */
let worktrees = [main];
let lists = 0;

function Sync() {
  useWorkspaceSync();
  return null;
}

const branches = () => useWorkspace.getState().workspaces.map((workspace) => workspace.branch);

beforeEach(() => {
  handlers.clear();
  worktrees = [main];
  lists = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const { pathname } = new URL(String(input));
      if (pathname === "/api/worktrees") {
        lists += 1;
        const body = [
          { repo: { id: "r1", path: "/code/app", name: "app" }, worktrees, error: null },
        ];
        return new Response(JSON.stringify(body), { status: 200 });
      }
      return new Response("[]", { status: 200 });
    }),
  );
  resetWorkspace();
  useShell.setState({ activeWorktree: null, daemonStatus: "online" });
});

afterEach(() => {
  act(() => useShell.getState().setActiveWorktree(null));
  vi.unstubAllGlobals();
});

describe("useWorkspaceSync: keeping the sidebar's worktrees current", () => {
  // The daemon does not watch git, so it sends no `worktrees` event for any of
  // these. The sidebar is where worktrees are listed; it has to ask again.
  it.each([
    ["a terminal's process exits", () => emit("terminal", "exited")],
    ["an agent finishes", () => emit("agents", "finished")],
    ["the window gets the focus back", () => window.dispatchEvent(new Event("focus"))],
    ["the page becomes visible again", () => document.dispatchEvent(new Event("visibilitychange"))],
  ] as [string, () => void][])("lists a worktree added with git once %s", async (_name, happen) => {
    render(<Sync />);
    await waitFor(() => expect(useWorkspace.getState().repos).toHaveLength(1));
    act(() => useWorkspace.getState().openRepo("r1"));
    expect(branches()).toEqual(["main"]);

    worktrees = [main, hotfix];
    act(happen);

    await waitFor(() => expect(branches()).toEqual(["main", "hotfix"]));
  });

  it("does not ask git again for events that leave it alone", async () => {
    render(<Sync />);
    await waitFor(() => expect(useWorkspace.getState().repos).toHaveLength(1));
    const before = lists;

    act(() => {
      emit("terminal", "created");
      emit("terminal", "output");
      emit("agents", "started");
    });
    await act(async () => {});

    expect(lists).toBe(before);
  });

  it("does not ask while the daemon is offline", async () => {
    render(<Sync />);
    await waitFor(() => expect(useWorkspace.getState().repos).toHaveLength(1));
    act(() => useShell.setState({ daemonStatus: "offline" }));
    const before = lists;

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {});

    expect(lists).toBe(before);
  });
});
