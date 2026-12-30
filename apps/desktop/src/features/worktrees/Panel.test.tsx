import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { listCommands, runCommand } from "../../app/commands";
import { useShell } from "../../app/store";
import type { DaemonEvent } from "../../lib/events";
import type { RepoWorktrees, Worktree } from "./api";
import feature from "./index";
import { WorktreesPanel, worktreeLabel } from "./Panel";

/** Handlers the panel registered with the event stream, by topic. */
const handlers = new Map<string, Set<(event: DaemonEvent) => void>>();

vi.mock("../../lib/events", () => ({
  subscribe: (handler: (event: DaemonEvent) => void, topic = "*") => {
    const set = handlers.get(topic) ?? new Set();
    handlers.set(topic, set);
    set.add(handler);
    return () => set.delete(handler);
  },
}));

function emit(topic: string, kind: string, payload: unknown = {}) {
  for (const handler of handlers.get(topic) ?? []) handler({ topic, kind, payload, ts_ms: 1 });
}

function worktree(overrides: Partial<Worktree>): Worktree {
  return {
    repo: "r1",
    path: "/code/app",
    branch: "main",
    head: "1111111111111111111111111111111111111111",
    detached: false,
    bare: false,
    locked: false,
    prunable: false,
    main: false,
    dirty: false,
    ...overrides,
  };
}

const MAIN = worktree({ main: true });
const FEATURE = worktree({ path: "/code/app-feature", branch: "feature", dirty: true });
const DETACHED = worktree({
  path: "/code/app-old",
  branch: null,
  head: "abcdef0123456789abcdef0123456789abcdef01",
  detached: true,
});

function repo(worktrees: Worktree[]): RepoWorktrees {
  return { repo: { id: "r1", path: "/code/app", name: "app" }, worktrees, error: null };
}

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
}

type Reply = { status?: number; body?: unknown } | Error;

/**
 * A fake daemon. `routes` maps "METHOD /path" to a reply or a function making
 * one; anything unlisted answers 404, like a feature that has not landed.
 */
function daemon(routes: Record<string, Reply | ((call: Call) => Reply)>) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init: RequestInit = {}) => {
      const url = new URL(input);
      const call: Call = {
        method: init.method ?? "GET",
        path: url.pathname,
        query: url.searchParams,
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      };
      calls.push(call);
      const route = routes[`${call.method} ${call.path}`];
      const reply = typeof route === "function" ? route(call) : route;
      if (reply instanceof Error) throw reply;
      if (!reply) {
        return new Response(JSON.stringify({ code: "not_found", message: "no such route" }), {
          status: 404,
        });
      }
      const status = reply.status ?? 200;
      return new Response(status === 204 ? null : JSON.stringify(reply.body ?? null), { status });
    }),
  );
  return {
    calls,
    to: (method: string, path: string) =>
      calls.filter((call) => call.method === method && call.path === path),
  };
}

function invalid(message: string): Reply {
  return { status: 400, body: { code: "invalid", message } };
}

beforeEach(() => {
  handlers.clear();
  useShell.setState({ activeWorktree: null, daemonStatus: "connecting", sidebarHidden: false });
});

const commandIds = () => listCommands().map((command) => command.id);

/** Runs a command the way the palette does, and waits for what it sets off. */
async function run(id: string) {
  await act(async () => {
    expect(runCommand(id)).toBe(true);
  });
}

describe("Worktrees panel", () => {
  it("is registered as a sidebar feature", () => {
    expect(feature).toMatchObject({ id: "worktrees", area: "sidebar", Panel: WorktreesPanel });
  });

  it("shows loading, then each repository with its worktrees", async () => {
    daemon({
      "GET /api/worktrees": { body: [repo([MAIN, FEATURE, DETACHED])] },
    });
    render(<WorktreesPanel />);
    expect(screen.getByText("Loading…")).toBeInTheDocument();

    const list = await screen.findByRole("list", { name: "Worktrees of app" });
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    const [first, second, third] = rows as [HTMLElement, HTMLElement, HTMLElement];

    expect(within(first).getByRole("button", { name: "main" })).toBeInTheDocument();
    // The main worktree cannot be removed, so it offers no such button.
    expect(within(first).queryByRole("button", { name: /Remove worktree/ })).toBeNull();
    expect(within(first).queryByText("Uncommitted changes")).toBeNull();

    expect(within(second).getByText("Uncommitted changes")).toBeInTheDocument();
    expect(within(second).getByRole("button", { name: "Remove worktree feature" })).toBeEnabled();

    // A detached HEAD is named by its short commit id.
    expect(within(third).getByRole("button", { name: "abcdef0" })).toBeInTheDocument();
    expect(within(third).getByText("detached")).toBeInTheDocument();
  });

  it("says so when there are no repositories", async () => {
    daemon({ "GET /api/worktrees": { body: [] } });
    render(<WorktreesPanel />);
    expect(await screen.findByText(/No repositories yet/)).toBeInTheDocument();
  });

  it("explains a failed load and recovers on retry", async () => {
    let healthy = false;
    daemon({
      "GET /api/worktrees": () =>
        healthy
          ? { body: [repo([MAIN])] }
          : { status: 500, body: { code: "internal", message: "disk on fire" } },
    });
    render(<WorktreesPanel />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load worktrees: disk on fire",
    );
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();

    healthy = true;
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: "main" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows a repository that cannot be read without hiding the others", async () => {
    daemon({
      "GET /api/worktrees": {
        body: [
          {
            repo: { id: "r0", path: "/gone", name: "gone" },
            worktrees: [],
            error: "cannot change to '/gone': No such file or directory",
          },
          repo([MAIN]),
        ],
      },
    });
    render(<WorktreesPanel />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not read this repository: cannot change to '/gone'",
    );
    expect(screen.getByRole("button", { name: "New worktree in gone" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Remove repository gone" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "main" })).toBeInTheDocument();
  });

  it("makes the clicked worktree the active one and highlights it", async () => {
    daemon({ "GET /api/worktrees": { body: [repo([MAIN, FEATURE])] } });
    render(<WorktreesPanel />);

    const feature = await screen.findByRole("button", { name: "feature" });
    expect(feature).not.toHaveAttribute("aria-current");

    await userEvent.click(feature);
    expect(useShell.getState().activeWorktree).toBe("/code/app-feature");
    expect(feature).toHaveAttribute("aria-current", "true");
    expect(screen.getByRole("button", { name: "main" })).not.toHaveAttribute("aria-current");
  });

  it("does not offer a bare repository or a missing directory as a place to work", async () => {
    daemon({
      "GET /api/worktrees": {
        body: [
          repo([
            worktree({ main: true, bare: true, branch: null, head: null, path: "/code/app.git" }),
            worktree({ path: "/code/lost", branch: "lost", prunable: true }),
          ]),
        ],
      },
    });
    render(<WorktreesPanel />);

    expect(await screen.findByRole("button", { name: "bare repository" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "lost" })).toBeDisabled();
    expect(screen.getByText("missing")).toBeInTheDocument();
    // A missing worktree can still be cleaned up.
    expect(screen.getByRole("button", { name: "Remove worktree lost" })).toBeEnabled();
  });

  it("adds a repository by path and shows the daemon's reason when it refuses", async () => {
    let repos: RepoWorktrees[] = [];
    const fake = daemon({
      "GET /api/worktrees": () => ({ body: repos }),
      "POST /api/worktrees/repos": (call) => {
        const { path } = call.body as { path: string };
        if (path !== "/code/app") {
          return invalid(`invalid request: ${path} is not a git repository`);
        }
        repos = [repo([MAIN])];
        return { body: repos[0]?.repo };
      },
    });
    render(<WorktreesPanel />);
    await screen.findByText(/No repositories yet/);

    const input = screen.getByLabelText("Repository path");
    const add = screen.getByRole("button", { name: "Add" });
    expect(add).toBeDisabled();

    await userEvent.type(input, "/tmp/nope");
    await userEvent.click(add);
    // Shown without the daemon's "invalid request:" label.
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("/tmp/nope is not a git repository");
    expect(input).toHaveValue("/tmp/nope");

    await userEvent.clear(input);
    await userEvent.type(input, "  /code/app  {Enter}");
    expect(await screen.findByRole("button", { name: "main" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(input).toHaveValue("");
    expect(fake.to("POST", "/api/worktrees/repos").at(-1)?.body).toEqual({ path: "/code/app" });
  });

  it("creates a worktree and makes it the active one", async () => {
    const created = worktree({ path: "/code/app-new", branch: "new" });
    let worktrees = [MAIN];
    const fake = daemon({
      "GET /api/worktrees": () => ({ body: [repo(worktrees)] }),
      "POST /api/worktrees": (call) => {
        const { branch } = call.body as { branch: string };
        if (branch === "main") return invalid("'main' is already checked out at '/code/app'");
        worktrees = [MAIN, created];
        return { body: created };
      },
    });
    render(<WorktreesPanel />);

    await userEvent.click(await screen.findByRole("button", { name: "New worktree in app" }));
    const form = within(screen.getByRole("form", { name: "New worktree in app" }));
    const branch = form.getByLabelText("Branch");
    expect(branch).toHaveFocus();
    expect(form.getByRole("button", { name: "Create" })).toBeDisabled();

    // A refusal from git is shown and the form stays open for another try.
    await userEvent.type(branch, "main");
    await userEvent.click(form.getByRole("button", { name: "Create" }));
    expect(await form.findByRole("alert")).toHaveTextContent("already checked out");
    expect(useShell.getState().activeWorktree).toBeNull();

    await userEvent.clear(branch);
    await userEvent.type(branch, "new");
    await userEvent.click(form.getByRole("button", { name: "Create" }));

    expect(await screen.findByRole("button", { name: "new" })).toHaveAttribute(
      "aria-current",
      "true",
    );
    expect(useShell.getState().activeWorktree).toBe("/code/app-new");
    expect(screen.queryByRole("form")).not.toBeInTheDocument();
    // No path was typed, so none is sent and the daemon picks the default.
    expect(fake.to("POST", "/api/worktrees").at(-1)?.body).toEqual({ repo: "r1", branch: "new" });
  });

  it("sends a chosen path, and cancel closes the form without creating", async () => {
    const fake = daemon({
      "GET /api/worktrees": { body: [repo([MAIN])] },
      "POST /api/worktrees": { body: worktree({ path: "/elsewhere/x", branch: "x" }) },
    });
    render(<WorktreesPanel />);

    await userEvent.click(await screen.findByRole("button", { name: "New worktree in app" }));
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("form")).not.toBeInTheDocument();
    expect(fake.to("POST", "/api/worktrees")).toHaveLength(0);

    await userEvent.click(screen.getByRole("button", { name: "New worktree in app" }));
    await userEvent.type(screen.getByLabelText("Branch"), "x");
    await userEvent.type(screen.getByLabelText("Path (optional)"), "/elsewhere/x{Enter}");
    await waitFor(() =>
      expect(fake.to("POST", "/api/worktrees").at(-1)?.body).toEqual({
        repo: "r1",
        branch: "x",
        path: "/elsewhere/x",
      }),
    );
  });

  it("removes a worktree only after confirmation, and clears it if it was active", async () => {
    let worktrees = [MAIN, worktree({ path: "/code/app-clean", branch: "clean" })];
    const fake = daemon({
      "GET /api/worktrees": () => ({ body: [repo(worktrees)] }),
      "DELETE /api/worktrees": () => {
        worktrees = [MAIN];
        return { status: 204 };
      },
    });
    useShell.setState({ activeWorktree: "/code/app-clean" });
    render(<WorktreesPanel />);

    await userEvent.click(await screen.findByRole("button", { name: "Remove worktree clean" }));
    expect(fake.to("DELETE", "/api/worktrees")).toHaveLength(0);

    // Cancelling changes nothing.
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("group")).not.toBeInTheDocument();
    expect(fake.to("DELETE", "/api/worktrees")).toHaveLength(0);

    await userEvent.click(screen.getByRole("button", { name: "Remove worktree clean" }));
    const confirm = within(screen.getByRole("group", { name: /Remove worktree clean\?/ }));
    await userEvent.click(confirm.getByRole("button", { name: "Remove" }));

    await waitFor(() => expect(screen.queryByRole("button", { name: "clean" })).toBeNull());
    const call = fake.to("DELETE", "/api/worktrees").at(-1);
    expect(Object.fromEntries(call?.query ?? [])).toEqual({
      repo: "r1",
      path: "/code/app-clean",
      force: "false",
    });
    expect(useShell.getState().activeWorktree).toBeNull();
  });

  it("offers a forced removal only after git refuses, and shows why", async () => {
    let worktrees = [MAIN, FEATURE];
    const fake = daemon({
      "GET /api/worktrees": () => ({ body: [repo(worktrees)] }),
      "DELETE /api/worktrees": (call) => {
        if (call.query.get("force") !== "true") {
          return invalid("'/code/app-feature' contains modified or untracked files");
        }
        worktrees = [MAIN];
        return { status: 204 };
      },
    });
    render(<WorktreesPanel />);

    await userEvent.click(await screen.findByRole("button", { name: "Remove worktree feature" }));
    expect(screen.queryByRole("button", { name: "Force remove" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("modified or untracked files");
    expect(screen.getByRole("button", { name: "feature" })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Force remove" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "feature" })).toBeNull());
    expect(fake.to("DELETE", "/api/worktrees").map((call) => call.query.get("force"))).toEqual([
      "false",
      "true",
    ]);
  });

  it("does not offer to force when the failure was not git refusing", async () => {
    daemon({
      "GET /api/worktrees": { body: [repo([MAIN, FEATURE])] },
      "DELETE /api/worktrees": new TypeError("Failed to fetch"),
    });
    render(<WorktreesPanel />);

    await userEvent.click(await screen.findByRole("button", { name: "Remove worktree feature" }));
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Failed to fetch");
    expect(screen.queryByRole("button", { name: "Force remove" })).toBeNull();
    expect(screen.getByRole("button", { name: "Remove" })).toBeEnabled();
  });

  it("forgets a repository after confirmation, clearing an active worktree inside it", async () => {
    let repos = [repo([MAIN, FEATURE])];
    const fake = daemon({
      "GET /api/worktrees": () => ({ body: repos }),
      "DELETE /api/worktrees/repos/r1": () => {
        repos = [];
        return { status: 204 };
      },
    });
    useShell.setState({ activeWorktree: "/code/app-feature" });
    render(<WorktreesPanel />);

    await userEvent.click(await screen.findByRole("button", { name: "Remove repository app" }));
    expect(fake.to("DELETE", "/api/worktrees/repos/r1")).toHaveLength(0);
    const confirm = within(screen.getByRole("group", { name: /Nothing on disk is deleted/ }));
    await userEvent.click(confirm.getByRole("button", { name: "Remove" }));

    expect(await screen.findByText(/No repositories yet/)).toBeInTheDocument();
    expect(fake.to("DELETE", "/api/worktrees/repos/r1")).toHaveLength(1);
    expect(useShell.getState().activeWorktree).toBeNull();
  });

  it("reloads when the daemon reports a worktrees change", async () => {
    let worktrees = [MAIN];
    const fake = daemon({ "GET /api/worktrees": () => ({ body: [repo(worktrees)] }) });
    render(<WorktreesPanel />);
    await screen.findByRole("button", { name: "main" });
    const before = fake.to("GET", "/api/worktrees").length;

    // Someone ran `git worktree add` from a terminal, or another client did.
    worktrees = [MAIN, FEATURE];
    act(() => emit("worktrees", "changed", { repo: "/code/app" }));

    expect(await screen.findByRole("button", { name: "feature" })).toBeInTheDocument();
    expect(fake.to("GET", "/api/worktrees")).toHaveLength(before + 1);
  });

  it("badges worktrees with their running agents and follows agents events", async () => {
    let sessions = [
      { id: "a1", worktree: "/code/app-feature", status: "running" },
      { id: "a2", worktree: "/code/app-feature/", status: "running" },
      { id: "a3", worktree: "/code/app-feature", status: "finished" },
      { id: "a4", worktree: "/code/app", status: "failed" },
      { id: "a5", worktree: "/somewhere/else", status: "running" },
    ];
    daemon({
      "GET /api/worktrees": { body: [repo([MAIN, FEATURE])] },
      "GET /api/agents/sessions": () => ({ body: sessions }),
    });
    render(<WorktreesPanel />);

    expect(await screen.findByText("2 agents running")).toBeInTheDocument();
    const rows = within(screen.getByRole("list", { name: "Worktrees of app" }));
    const [main, feature] = rows.getAllByRole("listitem") as [HTMLElement, HTMLElement];
    expect(within(feature).getByText("2 agents running")).toBeInTheDocument();
    expect(within(main).queryByText(/running/)).toBeNull();

    sessions = [{ id: "a6", worktree: "/code/app", status: "running" }];
    act(() => emit("agents", "started", { id: "a6" }));

    expect(await within(main).findByText("1 agent running")).toBeInTheDocument();
    expect(within(feature).queryByText(/running/)).toBeNull();
  });

  it.each([
    ["is missing (404)", undefined],
    ["is not built yet (501)", { status: 501, body: { code: "not_implemented", message: "x" } }],
    ["is unreachable", new TypeError("Failed to fetch")],
    ["answers nonsense", { body: { not: "a list" } }],
  ] as [string, Reply | undefined][])(
    "shows no badges and no error when the agents endpoint %s",
    async (_name, reply) => {
      const fake = daemon({
        "GET /api/worktrees": { body: [repo([MAIN, FEATURE])] },
        ...(reply ? { "GET /api/agents/sessions": reply } : {}),
      });
      render(<WorktreesPanel />);

      await screen.findByRole("button", { name: "feature" });
      await waitFor(() => expect(fake.to("GET", "/api/agents/sessions")).toHaveLength(1));
      expect(screen.queryByText(/running/)).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
    },
  );

  it("stops listening when it is unmounted", async () => {
    daemon({ "GET /api/worktrees": { body: [repo([MAIN])] } });
    const { unmount } = render(<WorktreesPanel />);
    await screen.findByRole("button", { name: "main" });
    expect(handlers.get("worktrees")?.size).toBe(1);
    expect(handlers.get("agents")?.size).toBe(1);

    unmount();
    expect(handlers.get("worktrees")?.size).toBe(0);
    expect(handlers.get("agents")?.size).toBe(0);
  });
});

describe("worktreeLabel", () => {
  it("prefers the branch, then the short commit, then the directory name", () => {
    expect(worktreeLabel(MAIN)).toBe("main");
    expect(worktreeLabel(DETACHED)).toBe("abcdef0");
    expect(worktreeLabel(worktree({ branch: null, head: null, path: "/code/thing/" }))).toBe(
      "thing",
    );
  });
});

describe("Worktrees commands", () => {
  const OTHER: RepoWorktrees = {
    repo: { id: "r2", path: "/code/site", name: "site" },
    worktrees: [worktree({ repo: "r2", path: "/code/site", main: true })],
    error: null,
  };

  it("offers no new worktree without a repository, and focuses the path field to add one", async () => {
    daemon({ "GET /api/worktrees": { body: [] } });
    useShell.setState({ sidebarHidden: true });
    render(<WorktreesPanel />);
    await screen.findByText(/No repositories yet/);

    expect(commandIds()).not.toContain("worktrees.new");
    const add = listCommands().find((command) => command.id === "worktrees.addRepo");
    expect(add).toMatchObject({ title: "Add repository", group: "Worktrees", shortcut: "Mod+O" });

    await run("worktrees.addRepo");
    expect(screen.getByLabelText("Repository path")).toHaveFocus();
    // A hidden sidebar is inert: the field could not have taken the keyboard.
    expect(useShell.getState().sidebarHidden).toBe(false);
  });

  it("opens the new-worktree form of the active worktree's repository", async () => {
    daemon({ "GET /api/worktrees": { body: [repo([MAIN, FEATURE]), OTHER] } });
    useShell.setState({ activeWorktree: "/code/site" });
    render(<WorktreesPanel />);
    await screen.findByRole("list", { name: "Worktrees of site" });

    expect(listCommands().find((command) => command.id === "worktrees.new")).toMatchObject({
      title: "New worktree",
      shortcut: "Mod+N",
    });
    await run("worktrees.new");
    const form = screen.getByRole("form", { name: "New worktree in site" });
    expect(within(form).getByLabelText("Branch")).toHaveFocus();

    // Asking again while it is open gives the keyboard back to it.
    await userEvent.click(screen.getByLabelText("Repository path"));
    await run("worktrees.new");
    expect(within(form).getByLabelText("Branch")).toHaveFocus();

    // With several repositories each one has its own command.
    await run("worktrees.new.r1");
    expect(screen.getByRole("form", { name: "New worktree in app" })).toBeInTheDocument();
  });

  it("uses the first repository when no worktree is selected", async () => {
    daemon({ "GET /api/worktrees": { body: [repo([MAIN])] } });
    render(<WorktreesPanel />);
    await screen.findByRole("button", { name: "main" });

    // One repository: no per-repository duplicates.
    expect(commandIds()).not.toContain("worktrees.new.r1");
    await run("worktrees.new");
    expect(screen.getByRole("form", { name: "New worktree in app" })).toBeInTheDocument();
  });

  it("switches to any worktree that can be opened, except the current one", async () => {
    const gone = worktree({ path: "/code/app-gone", branch: "gone", prunable: true });
    daemon({ "GET /api/worktrees": { body: [repo([MAIN, FEATURE, gone])] } });
    useShell.setState({ activeWorktree: "/code/app" });
    render(<WorktreesPanel />);
    await screen.findByRole("button", { name: "feature" });

    const switches = listCommands().filter((command) => command.id.startsWith("worktrees.switch."));
    expect(switches.map((command) => command.title)).toEqual(["Switch to worktree: app / feature"]);
    expect(switches[0]?.shortcut).toBeUndefined();

    await run("worktrees.switch./code/app-feature");
    expect(useShell.getState().activeWorktree).toBe("/code/app-feature");
    expect(commandIds()).toContain("worktrees.switch./code/app");
  });

  it("removes the current worktree only through the row's confirmation", async () => {
    const fake = daemon({
      "GET /api/worktrees": { body: [repo([MAIN, FEATURE])] },
      "DELETE /api/worktrees": { status: 204 },
    });
    useShell.setState({ activeWorktree: "/code/app" });
    render(<WorktreesPanel />);
    await screen.findByRole("button", { name: "feature" });
    // The main worktree cannot be removed.
    expect(commandIds()).not.toContain("worktrees.remove");

    act(() => useShell.getState().setActiveWorktree("/code/app-feature"));
    await run("worktrees.remove");
    expect(screen.getByRole("group", { name: /Remove worktree feature\?/ })).toBeInTheDocument();
    expect(fake.to("DELETE", "/api/worktrees")).toHaveLength(0);

    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(fake.to("DELETE", "/api/worktrees")).toHaveLength(1));
    expect(useShell.getState().activeWorktree).toBeNull();
  });

  it("asks before removing a repository, and reloads on refresh", async () => {
    const fake = daemon({ "GET /api/worktrees": { body: [repo([MAIN])] } });
    render(<WorktreesPanel />);
    await screen.findByRole("button", { name: "main" });

    await run("worktrees.removeRepo.r1");
    expect(screen.getByRole("group", { name: /Remove app from this list\?/ })).toBeInTheDocument();
    expect(fake.to("DELETE", "/api/worktrees/repos/r1")).toHaveLength(0);

    const before = fake.to("GET", "/api/worktrees").length;
    await run("worktrees.refresh");
    await waitFor(() => expect(fake.to("GET", "/api/worktrees")).toHaveLength(before + 1));
  });

  it("takes its commands away when it is unmounted", async () => {
    daemon({ "GET /api/worktrees": { body: [repo([MAIN])] } });
    const { unmount } = render(<WorktreesPanel />);
    await screen.findByRole("button", { name: "main" });
    unmount();
    expect(commandIds().filter((id) => id.startsWith("worktrees."))).toEqual([]);
  });
});
