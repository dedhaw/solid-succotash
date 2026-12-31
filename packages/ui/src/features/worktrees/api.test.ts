/**
 * What runs in each worktree: the Worktrees list's badge, and the "still
 * running" warning before a worktree is removed (there and in the sidebar).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setDaemon } from "../../lib/daemon";
import { activity, agentsIn, inUseAt } from "./api";

let routes: Record<string, unknown> = {};

beforeEach(() => {
  setDaemon({ url: "http://host:1", token: "secret" });
  routes = { "/api/agents/sessions": [], "/api/terminal": [], "/api/agents/chats": [] };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (!(path in routes)) return new Response("{}", { status: 404 });
      return new Response(JSON.stringify(routes[path]), { status: 200 });
    }),
  );
});

describe("agents running in a worktree", () => {
  it("counts a chat whose agent is alive, and not one that ended", async () => {
    routes["/api/agents/chats"] = [
      { id: "c1", worktree: "/code/app-login", status: "working", running: true },
      { id: "c2", worktree: "/code/app-login/", status: "idle", running: true },
      { id: "c3", worktree: "/code/app-login", status: "done", running: false },
    ];
    const running = await activity();
    expect(agentsIn(running.agents, "/code/app-login")).toBe(2);
    expect(inUseAt(running, "/code/app-login")).toBe(
      "2 agents are still running in it and will be left without a directory.",
    );
    expect(inUseAt(running, "/code/app")).toBeNull();
  });

  it("counts a chat in its home, the worktree made for its work, not where it started", async () => {
    routes["/api/agents/chats"] = [
      { id: "c1", worktree: "/code/app", home: "/code/app-login", running: true },
    ];
    const running = await activity();
    expect(agentsIn(running.agents, "/code/app-login")).toBe(1);
    expect(agentsIn(running.agents, "/code/app")).toBe(0);
  });

  it("counts a terminal agent in its home too, and only there", async () => {
    routes["/api/agents/sessions"] = [
      {
        id: "s1",
        worktree: "/code/app",
        home: "/code/app-login/",
        terminal_id: "t1",
        status: "running",
      },
    ];
    const running = await activity();
    expect(agentsIn(running.agents, "/code/app-login")).toBe(1);
    expect(agentsIn(running.agents, "/code/app")).toBe(0);
  });

  it("counts chats and terminal agents together, and survives a daemon without chats", async () => {
    routes["/api/agents/sessions"] = [
      { id: "s1", worktree: "/code/app", terminal_id: "t1", status: "running" },
    ];
    routes["/api/agents/chats"] = [{ id: "c1", worktree: "/code/app", running: true }];
    expect(agentsIn((await activity()).agents, "/code/app")).toBe(2);

    delete routes["/api/agents/chats"];
    expect(agentsIn((await activity()).agents, "/code/app")).toBe(1);
  });
});
