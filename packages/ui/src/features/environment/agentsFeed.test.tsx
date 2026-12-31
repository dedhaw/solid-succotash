/** The Environment tray's feed of terminal agents (`useEnvFeed`, data.ts). */
import { act, render, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EnvTray } from "../../app/shell/EnvTray";
import { useShell } from "../../app/store";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import { setDaemon } from "../../lib/daemon";
import type { DaemonEvent } from "../../lib/events";
import type { Session } from "../agents/types";
import type { RepoWorktrees, Worktree } from "../worktrees/api";
import { resetEnv, useEnv } from "./data";

const handlers = new Set<(event: DaemonEvent) => void>();

vi.mock("../../lib/events", () => ({
  subscribe: (handler: (event: DaemonEvent) => void) => {
    handlers.add(handler);
    return () => handlers.delete(handler);
  },
}));

function emit(topic: string, kind: string, payload: unknown = {}) {
  act(() => {
    for (const handler of [...handlers]) handler({ topic, kind, payload, ts_ms: 1 });
  });
}

const worktree = (path: string, branch: string, main = false): Worktree => ({
  repo: "r1",
  path,
  branch,
  head: "abc1234def",
  detached: false,
  bare: false,
  locked: false,
  prunable: false,
  main,
  dirty: false,
});

const APP: RepoWorktrees = {
  repo: { id: "r1", path: "/code/app", name: "app" },
  worktrees: [worktree("/code/app", "main", true), worktree("/code/app-login", "feat/login")],
  error: null,
};

const terminal = (more: Partial<Session> = {}): Session => ({
  id: "s1",
  provider: "codex",
  worktree: "/code/app",
  terminal_id: "t1",
  title: "",
  status: "running",
  exit_code: null,
  started_at_ms: 1,
  ...more,
});

/** Answers by path. A function may return a promise, to answer late. */
let routes: Record<string, () => unknown> = {};

beforeEach(() => {
  handlers.clear();
  useShell.setState({ activeWorktree: null, welcomeDismissed: false });
  resetWorkspace();
  resetEnv();
  setDaemon({ url: "http://host:1", token: "secret" });
  routes = {
    "/api/fs/tree": () => ({ path: "", entries: [], truncated: false }),
    "/api/changes": () => ({
      worktree: "/code/app",
      files: [],
      totals: { files: 0, added: 0, removed: 0 },
      truncated: false,
    }),
    "/api/agents/chats": () => [],
    "/api/agents/sessions": () => [],
    "/api/agents/providers": () => [
      { id: "claude", name: "Claude Code" },
      { id: "codex", name: "Codex" },
    ],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const route = routes[new URL(String(input)).pathname];
      if (!route) return new Response(JSON.stringify({ code: "not_found" }), { status: 404 });
      return new Response(JSON.stringify((await route()) ?? null), { status: 200 });
    }),
  );
  useWorkspace.getState().syncDaemon([APP], []);
  useWorkspace.getState().openRepo("r1");
  useWorkspace.setState({ trayTab: "agents" });
});

const page = () => within(document.getElementById("env-page-agents") as HTMLElement);

describe("terminal agent sessions in the tray", () => {
  it("keeps the newest answer when two requests for the sessions finish out of order", async () => {
    let answerFirst: (sessions: Session[]) => void = () => {};
    let asked = 0;
    routes["/api/agents/sessions"] = () => {
      asked += 1;
      // The first request (sent when the tray mounts) is slow.
      if (asked === 1) return new Promise<Session[]>((resolve) => (answerFirst = resolve));
      // The second, sent because an agent started, already has it.
      return [terminal()];
    };
    render(<EnvTray shown />);
    await waitFor(() => expect(asked).toBe(1));

    emit("agents", "started", { worktree: "/code/app" });
    await waitFor(() => expect(useEnv.getState().sessions).toHaveLength(1));

    // The answer from before the agent started arrives last.
    await act(async () => {
      answerFirst([]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(useEnv.getState().sessions).toHaveLength(1);
    expect(page().getByRole("button", { name: "Codex, terminal, working" })).toBeInTheDocument();
  });
});
