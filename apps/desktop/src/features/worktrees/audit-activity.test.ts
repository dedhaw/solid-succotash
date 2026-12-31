/**
 * audit: the Worktrees list counts the agents running in each worktree, for
 * its badge and for the "still running" warning before a removal.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setDaemon } from "../../lib/daemon";
import { activity, agentsIn } from "./api";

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

describe("audit: agents running in a worktree", () => {
  it("counts a chat that is working there", async () => {
    routes["/api/agents/chats"] = [
      {
        id: "c1",
        provider: "claude",
        worktree: "/code/app-login",
        status: "working",
        running: true,
      },
    ];
    const running = await activity();
    expect(agentsIn(running.agents, "/code/app-login")).toBe(1);
  });

  it("counts a terminal agent in the worktree it created", async () => {
    routes["/api/agents/sessions"] = [
      {
        id: "s1",
        provider: "codex",
        worktree: "/code/app",
        terminal_id: "t1",
        status: "running",
        spawned: ["/code/app-login"],
      },
    ];
    const running = await activity();
    expect(agentsIn(running.agents, "/code/app")).toBe(1);
    // The sidebar and the tray list it in fix/login too (`worksIn`).
    expect(agentsIn(running.agents, "/code/app-login")).toBe(1);
  });
});
