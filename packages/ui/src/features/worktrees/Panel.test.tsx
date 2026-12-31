import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listCommands, runCommand } from "../../app/commands";
import { useOverlays } from "../../app/overlays";
import { useShell } from "../../app/store";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import { getDaemon, setDaemon } from "../../lib/daemon";
import type { DaemonEvent } from "../../lib/events";
import type { PullRequest, RepoWorktrees, Worktree } from "./api";
import feature from "./index";
import { WorktreesPanel, worktreeLabel } from "./Panel";
import { resetPulls } from "./pulls";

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
  resetWorkspace();
  resetPulls();
});

const commandIds = () => listCommands().map((command) => command.id);

/** Runs a command the way the palette does, and waits for what it sets off. */
async function run(id: string) {
  await act(async () => {
    expect(runCommand(id)).toBe(true);
  });
}

describe("Worktrees panel: workspaces", () => {
  const OTHER = worktree({ path: "/code/app-other", branch: "other" });
  const SWARM = worktree({ path: "/code/app-swarm", branch: "swarm" });
  /** As a daemon that keeps workspaces lists it: feature and swarm share one. */
  const grouped = (): RepoWorktrees => ({
    ...repo([
      { ...MAIN, workspace: "main:r1" },
      { ...FEATURE, workspace: "ws_a" },
      { ...SWARM, workspace: "ws_a" },
      { ...OTHER, workspace: "ws_b" },
    ]),
    workspaces: [
      { id: "main:r1", name: null, worktrees: ["/code/app"], created_ms: 1 },
      {
        id: "ws_a",
        name: "Auth",
        worktrees: ["/code/app-feature", "/code/app-swarm"],
        created_ms: 2,
      },
      { id: "ws_b", name: null, worktrees: ["/code/app-other"], created_ms: 3 },
    ],
  });

  it("says which workspace each worktree is in, and moves one to another or to its own", async () => {
    const fake = daemon({
      "GET /api/worktrees": { body: [grouped()] },
      "POST /api/workspaces/move": {
        body: { id: "ws_b", name: null, worktrees: [], created_ms: 3 },
      },
    });
    render(<WorktreesPanel />);
    const swarm = (await screen.findByRole("button", { name: "swarm" })).closest(
      "li",
    ) as HTMLElement;
    expect(swarm).toHaveTextContent("In the workspace Auth");
    const other = screen.getByRole("button", { name: "other" }).closest("li") as HTMLElement;
    // Unnamed: called by its first worktree's branch.
    expect(other).toHaveTextContent("In the workspace other");

    // Main cannot move, and is not somewhere to move to.
    const main = screen.getByRole("button", { name: "main" }).closest("li") as HTMLElement;
    expect(within(main).queryByRole("combobox")).toBeNull();
    const menu = within(swarm).getByRole("combobox", { name: "Move swarm to a workspace" });
    expect(
      within(menu)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["Move to…", "other", "Own workspace"]);
    // Alone in its workspace: there is no "own" one to move to.
    expect(
      within(within(other).getByRole("combobox"))
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["Move to…", "Auth"]);

    await userEvent.selectOptions(menu, "ws_b");
    await waitFor(() => expect(fake.to("POST", "/api/workspaces/move")).toHaveLength(1));
    expect(fake.to("POST", "/api/workspaces/move")[0]?.body).toEqual({
      repo: "r1",
      path: "/code/app-swarm",
      workspace: "ws_b",
    });
    // The menu takes no second choice while the first move is running.
    await waitFor(() => expect(menu).toBeEnabled());
    await userEvent.selectOptions(
      within(swarm).getByRole("combobox", { name: "Move swarm to a workspace" }),
      "Own workspace",
    );
    await waitFor(() => expect(fake.to("POST", "/api/workspaces/move")).toHaveLength(2));
    expect(fake.to("POST", "/api/workspaces/move")[1]?.body).toMatchObject({ workspace: null });
  });

  it("says why a move failed", async () => {
    daemon({
      "GET /api/worktrees": { body: [grouped()] },
      "POST /api/workspaces/move": invalid("invalid request: cannot move into main"),
    });
    render(<WorktreesPanel />);
    const swarm = (await screen.findByRole("button", { name: "swarm" })).closest(
      "li",
    ) as HTMLElement;
    await userEvent.selectOptions(within(swarm).getByRole("combobox"), "ws_b");
    await waitFor(() =>
      expect(useOverlays.getState().toasts.map((toast) => toast.text)).toContain(
        "Could not move swarm: cannot move into main",
      ),
    );
  });

  it("shows no workspace and no Move on an older daemon", async () => {
    daemon({ "GET /api/worktrees": { body: [repo([MAIN, FEATURE])] } });
    render(<WorktreesPanel />);
    await screen.findByRole("button", { name: "feature" });
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByText(/In the workspace/)).toBeNull();
  });
});

describe("Worktrees panel", () => {
  it("is registered as a settings page", async () => {
    daemon({ "GET /api/worktrees": { body: [repo([MAIN])] } });
    expect(feature).toMatchObject({ id: "worktrees", area: "settings" });
    // The page is the panel under its heading.
    const Page = (feature as { Panel: ComponentType }).Panel;
    render(<Page />);
    expect(screen.getByRole("heading", { name: "Worktrees", level: 2 })).toBeInTheDocument();
    expect(await screen.findByRole("list", { name: "Worktrees of app" })).toBeInTheDocument();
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

  it("knows the active worktree by its path, give or take a trailing slash", async () => {
    const OTHER: RepoWorktrees = {
      repo: { id: "r2", path: "/code/site", name: "site" },
      worktrees: [worktree({ repo: "r2", path: "/code/site", main: true })],
      error: null,
    };
    daemon({ "GET /api/worktrees": { body: [OTHER, repo([MAIN, FEATURE])] } });
    // As the shell may hold it; the daemon lists "/code/app-feature".
    useShell.setState({ activeWorktree: "/code/app-feature/" });
    render(<WorktreesPanel />);

    // The row is marked,
    const feature = await screen.findByRole("button", { name: "feature" });
    expect(feature).toHaveAttribute("aria-current", "true");
    expect(feature.closest(".wt-row")).toHaveClass("wt-active");
    // there is no command to go where you are,
    const switches = commandIds().filter((id) => id.startsWith("worktrees.switch."));
    expect(switches).toEqual(["worktrees.switch./code/site", "worktrees.switch./code/app"]);
    // a new worktree goes in its repository, not in the first one,
    await run("worktrees.new");
    expect(screen.getByRole("form", { name: "New worktree in app" })).toBeInTheDocument();
    // and it is the one "Remove current worktree" means.
    await run("worktrees.remove");
    expect(
      within(feature.closest("li") as HTMLElement).getByText(/^Remove worktree feature\?/),
    ).toBeInTheDocument();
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

  describe("the chats of a removed worktree", () => {
    const chat = (id: string, home: string) => ({ id, worktree: "/code/app", home });
    function withChats(refuse = false) {
      let worktrees = [MAIN, worktree({ path: "/code/app-clean", branch: "clean" })];
      return daemon({
        "GET /api/worktrees": () => ({ body: [repo(worktrees)] }),
        "GET /api/agents/chats": {
          body: [
            chat("a", "/code/app-clean"),
            chat("b", "/code/app"),
            chat("c", "/code/app-clean"),
          ],
        },
        "GET /api/agents/chat-cleanup": {
          body: { unused: [], worktree_gone: [], running_commands: ["b", "c"] },
        },
        "DELETE /api/agents/chats/a": { status: 204 },
        "DELETE /api/agents/chats/c": { status: 204 },
        "DELETE /api/worktrees": () => {
          if (refuse) return invalid("the worktree has uncommitted changes");
          worktrees = [MAIN];
          return { status: 204 };
        },
      });
    }
    const deleted = (fake: ReturnType<typeof daemon>) =>
      fake.calls
        .filter((call) => call.method === "DELETE" && call.path.startsWith("/api/agents"))
        .map((call) => call.path);
    const ask = async () => {
      render(<WorktreesPanel />);
      await userEvent.click(await screen.findByRole("button", { name: "Remove worktree clean" }));
      return screen.findByRole("checkbox", { name: "Also delete its 2 chats, for good" });
    };

    it("are kept unless the box is ticked", async () => {
      const fake = withChats();
      expect(await ask()).not.toBeChecked();
      await userEvent.click(screen.getByRole("button", { name: "Remove" }));
      await waitFor(() => expect(screen.queryByRole("button", { name: "clean" })).toBeNull());
      expect(deleted(fake)).toEqual([]);
    });

    it("go with it when the box is ticked, and no others", async () => {
      const fake = withChats();
      const box = await ask();
      expect(screen.queryByText(/shell command/)).toBeNull();
      await userEvent.click(box);
      expect(
        screen.getByText(/A shell command is still running in one of them/),
      ).toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Remove" }));
      await waitFor(() =>
        expect(deleted(fake)).toEqual(["/api/agents/chats/a", "/api/agents/chats/c"]),
      );
    });

    it("stay when the worktree could not be removed, and a cancelled choice is forgotten", async () => {
      const fake = withChats(true);
      await userEvent.click(await ask());
      await userEvent.click(screen.getByRole("button", { name: "Remove" }));
      await screen.findByRole("alert");
      expect(deleted(fake)).toEqual([]);
      await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await userEvent.click(screen.getByRole("button", { name: "Remove worktree clean" }));
      expect(await screen.findByRole("checkbox")).not.toBeChecked();
    });
  });

  it("removing the worktree on screen shows the workspace used before it, not the welcome screen", async () => {
    const clean = worktree({ path: "/code/app-clean", branch: "clean" });
    let worktrees = [MAIN, FEATURE, clean];
    daemon({
      "GET /api/worktrees": () => ({ body: [repo(worktrees)] }),
      "DELETE /api/worktrees": () => {
        worktrees = [MAIN, FEATURE];
        return { status: 204 };
      },
    });
    // The window has the repository open, as the shell around this panel does.
    useWorkspace.getState().syncDaemon([repo(worktrees)], []);
    useWorkspace.getState().openRepo("r1");
    useWorkspace.getState().selectWorkspace(FEATURE.path);
    useWorkspace.getState().selectWorkspace(clean.path);
    render(<WorktreesPanel />);

    await userEvent.click(await screen.findByRole("button", { name: "Remove worktree clean" }));
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "clean" })).toBeNull());
    expect(useShell.getState().activeWorktree).toBe(FEATURE.path);
    expect(useWorkspace.getState().repo?.id).toBe("r1");
  });

  it("removing the repository on screen shows another open one, else the welcome screen", async () => {
    const SITE: RepoWorktrees = {
      repo: { id: "r2", path: "/code/site", name: "site" },
      worktrees: [worktree({ repo: "r2", path: "/code/site", main: true })],
      error: null,
    };
    let repos = [repo([MAIN, FEATURE]), SITE];
    daemon({
      "GET /api/worktrees": () => ({ body: repos }),
      "DELETE /api/worktrees/repos/r1": () => {
        repos = [SITE];
        return { status: 204 };
      },
      "DELETE /api/worktrees/repos/r2": () => {
        repos = [];
        return { status: 204 };
      },
    });
    useWorkspace.getState().syncDaemon(repos, []);
    useWorkspace.getState().openRepo("r2");
    useWorkspace.getState().openRepo("r1");
    useWorkspace.getState().selectWorkspace(FEATURE.path);
    render(<WorktreesPanel />);
    await screen.findByRole("button", { name: "feature" });

    await run("worktrees.removeRepo.r1");
    await userEvent.click(
      within(screen.getByRole("group", { name: /Remove app from this list\?/ })).getByRole(
        "button",
        { name: "Remove" },
      ),
    );
    await waitFor(() => expect(useShell.getState().activeWorktree).toBe("/code/site"));
    expect(useWorkspace.getState().openRepos).toEqual(["/code/site"]);

    await waitFor(() => expect(screen.queryByRole("button", { name: "feature" })).toBeNull());
    await run("worktrees.removeRepo.r2");
    await userEvent.click(
      within(screen.getByRole("group", { name: /Remove site from this list\?/ })).getByRole(
        "button",
        { name: "Remove" },
      ),
    );
    await waitFor(() => expect(useShell.getState().activeWorktree).toBeNull());
    expect(useWorkspace.getState().repo).toBeNull();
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
    expect(await screen.findByRole("alert")).toHaveTextContent("Can't reach the daemon");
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

  it("says why a repository could not be forgotten, and keeps it", async () => {
    daemon({
      "GET /api/worktrees": { body: [repo([MAIN])] },
      "DELETE /api/worktrees/repos/r1": {
        status: 500,
        body: { code: "internal", message: "disk on fire" },
      },
    });
    useShell.setState({ activeWorktree: MAIN.path });
    render(<WorktreesPanel />);
    await userEvent.click(await screen.findByRole("button", { name: "Remove repository app" }));
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("disk on fire");
    expect(useShell.getState().activeWorktree).toBe(MAIN.path);

    // Cancelling takes the message away; asking again starts clean.
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Remove repository app" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove" })).toBeEnabled();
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

  describe("keeping up with changes made elsewhere", () => {
    /** A daemon whose worktree list the test can change, as git would. */
    function changing() {
      const state = { worktrees: [MAIN] };
      const fake = daemon({ "GET /api/worktrees": () => ({ body: [repo(state.worktrees)] }) });
      return { state, lists: () => fake.to("GET", "/api/worktrees").length };
    }

    it.each([
      ["an agent finishes", () => emit("agents", "finished", { id: "a1" })],
      ["a terminal's process exits", () => emit("terminal", "exited", { id: "t1" })],
      ["the event stream reconnects", () => emit("connection", "open")],
      ["the window gets the focus back", () => window.dispatchEvent(new Event("focus"))],
      [
        "the page becomes visible again",
        () => document.dispatchEvent(new Event("visibilitychange")),
      ],
    ] as [string, () => void][])("reloads the list when %s", async (_name, happen) => {
      const { state, lists } = changing();
      render(<WorktreesPanel />);
      await screen.findByRole("button", { name: "main" });
      const before = lists();

      // Meanwhile an agent edited files and `git worktree add` ran in a terminal.
      state.worktrees = [worktree({ main: true, dirty: true }), FEATURE];
      act(happen);

      expect(await screen.findByRole("button", { name: "feature" })).toBeInTheDocument();
      const rows = within(screen.getByRole("list", { name: "Worktrees of app" }));
      const [main] = rows.getAllByRole("listitem") as [HTMLElement];
      expect(within(main).getByText("Uncommitted changes")).toBeInTheDocument();
      expect(lists()).toBe(before + 1);
    });

    it("has a refresh button that reloads the list", async () => {
      const { state, lists } = changing();
      render(<WorktreesPanel />);
      await screen.findByRole("button", { name: "main" });
      const before = lists();

      state.worktrees = [MAIN, FEATURE];
      await userEvent.click(screen.getByRole("button", { name: "Refresh worktrees" }));

      expect(await screen.findByRole("button", { name: "feature" })).toBeInTheDocument();
      expect(lists()).toBe(before + 1);
    });

    it("hands a refreshed list to the sidebar, which lists the same worktrees", async () => {
      const { state } = changing();
      resetWorkspace();
      useShell.setState({ daemonStatus: "online" });
      render(<WorktreesPanel />);
      await screen.findByRole("button", { name: "main" });
      // The repository is open: the sidebar lists its one worktree.
      act(() => useShell.getState().setActiveWorktree(MAIN.path));
      expect(useWorkspace.getState().workspaces.map((workspace) => workspace.branch)).toEqual([
        "main",
      ]);

      // `git worktree add` ran in a terminal; the daemon sent no event for it.
      state.worktrees = [MAIN, FEATURE];
      await userEvent.click(screen.getByRole("button", { name: "Refresh worktrees" }));

      await screen.findByRole("button", { name: "feature" });
      expect(useWorkspace.getState().workspaces.map((workspace) => workspace.branch)).toEqual([
        "main",
        "feature",
      ]);
      act(() => useShell.getState().setActiveWorktree(null));
    });

    it("does not reload the list for events that leave git alone", async () => {
      const { lists } = changing();
      render(<WorktreesPanel />);
      await screen.findByRole("button", { name: "main" });
      const before = lists();

      act(() => {
        emit("agents", "started", { id: "a1" });
        emit("terminal", "created", { id: "t1" });
        emit("connection", "closed");
      });
      await act(async () => {});
      expect(lists()).toBe(before);
    });

    it("answers a burst of changes with one more request, not one each", async () => {
      const waiting: (() => void)[] = [];
      let worktrees = [MAIN];
      const fake = daemon({});
      // Replies are held back until the test lets them go.
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string) => {
          const path = new URL(input).pathname;
          if (path !== "/api/worktrees") return new Response("[]");
          fake.calls.push({ method: "GET", path, query: new URLSearchParams(), body: undefined });
          const body = JSON.stringify([repo(worktrees)]);
          await new Promise<void>((resolve) => waiting.push(resolve));
          return new Response(body);
        }),
      );
      const lists = () => fake.to("GET", "/api/worktrees").length;
      render(<WorktreesPanel />);
      await waitFor(() => expect(lists()).toBe(1));

      // All of this happens while the first request is still on its way.
      worktrees = [MAIN, FEATURE];
      act(() => {
        emit("agents", "finished", { id: "a1" });
        emit("agents", "finished", { id: "a2" });
        emit("terminal", "exited", { id: "t1" });
        emit("connection", "open");
        window.dispatchEvent(new Event("focus"));
      });
      expect(lists()).toBe(1);

      // The reply in flight may predate the changes, so one request follows it.
      await act(async () => waiting.shift()?.());
      await waitFor(() => expect(lists()).toBe(2));
      await act(async () => waiting.shift()?.());
      expect(await screen.findByRole("button", { name: "feature" })).toBeInTheDocument();
      await act(async () => {});
      expect(lists()).toBe(2);
    });

    it("does not ask a daemon that is known to be offline when the window is focused", async () => {
      const { lists } = changing();
      render(<WorktreesPanel />);
      await screen.findByRole("button", { name: "main" });
      act(() => useShell.setState({ daemonStatus: "offline" }));
      const before = lists();

      act(() => void window.dispatchEvent(new Event("focus")));
      await act(async () => {});
      expect(lists()).toBe(before);
    });
  });

  describe("the active worktree", () => {
    const original = getDaemon();
    afterEach(() => {
      setDaemon(original);
      localStorage.clear();
    });

    it("gives way to the repository's main worktree when a reload no longer lists it", async () => {
      let worktrees = [MAIN, FEATURE];
      daemon({ "GET /api/worktrees": () => ({ body: [repo(worktrees)] }) });
      useShell.setState({ activeWorktree: FEATURE.path, daemonStatus: "online" });
      render(<WorktreesPanel />);
      await screen.findByRole("button", { name: "feature" });
      expect(useShell.getState().activeWorktree).toBe(FEATURE.path);

      // Removed in another window, or with `git worktree remove` in a terminal.
      worktrees = [MAIN];
      act(() => emit("worktrees", "changed", { repo: "/code/app" }));

      await waitFor(() => expect(screen.queryByRole("button", { name: "feature" })).toBeNull());
      // Not the welcome screen: the repository is still there.
      expect(useShell.getState().activeWorktree).toBe(MAIN.path);
      expect(useWorkspace.getState().repo?.id).toBe("r1");
    });

    it("gives way when its directory is gone, and is cleared when its repository was removed elsewhere", async () => {
      let body: RepoWorktrees[] = [repo([MAIN, FEATURE])];
      daemon({ "GET /api/worktrees": () => ({ body }) });
      useShell.setState({ activeWorktree: FEATURE.path, daemonStatus: "online" });
      render(<WorktreesPanel />);
      await screen.findByRole("button", { name: "feature" });

      body = [repo([MAIN, { ...FEATURE, prunable: true }])];
      act(() => emit("worktrees", "changed"));
      await waitFor(() => expect(useShell.getState().activeWorktree).toBe(MAIN.path));

      body = [repo([MAIN])];
      act(() => emit("worktrees", "changed"));
      await screen.findByRole("button", { name: "main" });
      // No repository is left open: the welcome screen.
      body = [];
      act(() => emit("worktrees", "changed"));
      await waitFor(() => expect(useShell.getState().activeWorktree).toBeNull());
    });

    it("is kept when it is listed, trailing slash or not", async () => {
      daemon({ "GET /api/worktrees": { body: [repo([MAIN, FEATURE])] } });
      useShell.setState({ activeWorktree: `${FEATURE.path}/`, daemonStatus: "online" });
      render(<WorktreesPanel />);
      await screen.findByRole("button", { name: "feature" });
      expect(useShell.getState().activeWorktree).toBe(`${FEATURE.path}/`);
    });

    it("is kept while the list has not loaded, and when loading fails", async () => {
      let reply: Reply = new TypeError("Failed to fetch");
      daemon({ "GET /api/worktrees": () => reply });
      // As restored from storage when the app starts.
      useShell.setState({ activeWorktree: FEATURE.path, daemonStatus: "online" });
      render(<WorktreesPanel />);
      expect(useShell.getState().activeWorktree).toBe(FEATURE.path);

      await screen.findByText(/Could not load worktrees/);
      expect(useShell.getState().activeWorktree).toBe(FEATURE.path);

      reply = { body: [repo([MAIN, FEATURE])] };
      await userEvent.click(screen.getByRole("button", { name: "Retry" }));
      await screen.findByRole("button", { name: "feature" });
      expect(useShell.getState().activeWorktree).toBe(FEATURE.path);
    });

    it("is kept until the app has settled on a daemon", async () => {
      // Before that the reply may come from whatever answers on the default port.
      const fake = daemon({ "GET /api/worktrees": { body: [repo([MAIN])] } });
      useShell.setState({ activeWorktree: FEATURE.path, daemonStatus: "connecting" });
      render(<WorktreesPanel />);
      await screen.findByRole("button", { name: "main" });
      expect(useShell.getState().activeWorktree).toBe(FEATURE.path);

      // Once connected the list is read again, and now it counts.
      act(() => useShell.setState({ daemonStatus: "online" }));
      await waitFor(() => expect(useShell.getState().activeWorktree).toBeNull());
      // The panel's two, and the workspace store asking for itself: a list it
      // is handed cannot tell it that a workspace is gone.
      await waitFor(() => expect(fake.to("GET", "/api/worktrees")).toHaveLength(3));
    });

    it("is kept when its repository cannot be read just now", async () => {
      let body: RepoWorktrees[] = [repo([MAIN, FEATURE])];
      daemon({ "GET /api/worktrees": () => ({ body }) });
      useShell.setState({ activeWorktree: FEATURE.path, daemonStatus: "online" });
      render(<WorktreesPanel />);
      await screen.findByRole("button", { name: "feature" });

      body = [{ ...repo([]), error: "git did not finish in time" }];
      act(() => emit("worktrees", "changed"));
      await screen.findByText(/Could not read this repository/);
      expect(useShell.getState().activeWorktree).toBe(FEATURE.path);
    });

    it("is cleared when the app switches to another daemon", async () => {
      daemon({ "GET /api/worktrees": { body: [repo([MAIN, FEATURE])] } });
      useShell.setState({ activeWorktree: FEATURE.path, daemonStatus: "online" });
      render(<WorktreesPanel />);
      await screen.findByRole("button", { name: "feature" });

      act(() => setDaemon({ url: "http://other-machine.invalid:7433" }));
      expect(useShell.getState().activeWorktree).toBeNull();
      await screen.findByRole("button", { name: "feature" });
    });

    it("leaves the worktree remembered for the daemon the app switches to", async () => {
      const other = "http://other-machine.invalid:7433";
      daemon({ "GET /api/worktrees": { body: [repo([MAIN, FEATURE])] } });
      // The shell store only treats a change as a switch once a daemon is known.
      act(() => setDaemon(original));
      act(() => useShell.setState({ activeWorktree: FEATURE.path, daemonStatus: "online" }));
      render(<WorktreesPanel />);
      await screen.findByRole("button", { name: "feature" });
      localStorage.setItem(
        "workspace.shell",
        JSON.stringify({ worktrees: { [other]: MAIN.path } }),
      );

      act(() => setDaemon({ url: other }));
      expect(useShell.getState().activeWorktree).toBe(MAIN.path);
      await screen.findByRole("button", { name: "feature" });
      expect(useShell.getState().activeWorktree).toBe(MAIN.path);
      expect(JSON.parse(localStorage.getItem("workspace.shell") ?? "{}").worktrees[other]).toBe(
        MAIN.path,
      );
    });

    it("survives the daemon being announced at startup, before any list was shown", async () => {
      const waiting: (() => void)[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          await new Promise<void>((resolve) => waiting.push(resolve));
          return new Response(JSON.stringify([repo([MAIN, FEATURE])]));
        }),
      );
      // The shell store restores the worktree remembered for a daemon when
      // that daemon is announced.
      localStorage.setItem(
        "workspace.shell",
        JSON.stringify({ worktrees: { "http://127.0.0.1:49152": FEATURE.path } }),
      );
      useShell.setState({ activeWorktree: FEATURE.path, daemonStatus: "connecting" });
      render(<WorktreesPanel />);

      // `initDaemon` tells every listener where the embedded daemon is.
      act(() => setDaemon({ url: "http://127.0.0.1:49152" }));
      expect(useShell.getState().activeWorktree).toBe(FEATURE.path);
      await act(async () => {
        for (const resolve of waiting.splice(0)) resolve();
      });
    });
  });

  describe("worktrees made outside the app", () => {
    const OUTSIDE = worktree({ path: "/code/app-outside", branch: "spike", shown: false });
    const OURS = worktree({ path: "/code/app-feature", branch: "feature", shown: true });

    it("are listed, marked, and cannot be opened until they are shown in workspaces", async () => {
      let shown = false;
      const fake = daemon({
        "GET /api/worktrees": () => ({
          body: [repo([{ ...MAIN, shown: true }, OURS, { ...OUTSIDE, shown }])],
        }),
        "POST /api/worktrees/show": () => {
          shown = true;
          return { status: 204 };
        },
      });
      render(<WorktreesPanel />);
      const rows = within(await screen.findByRole("list", { name: "Worktrees of app" }));
      const [main, ours, outside] = rows.getAllByRole("listitem") as HTMLElement[];
      expect(within(outside as HTMLElement).getByText("not in workspaces")).toBeInTheDocument();
      expect(within(outside as HTMLElement).getByRole("button", { name: "spike" })).toBeDisabled();
      expect(within(ours as HTMLElement).queryByText("not in workspaces")).toBeNull();
      // The main worktree is always a workspace: nothing to choose.
      expect(within(main as HTMLElement).queryByRole("button", { name: /workspaces/ })).toBeNull();

      await userEvent.click(screen.getByRole("button", { name: "Show spike in workspaces" }));
      expect(fake.calls.find((call) => call.path === "/api/worktrees/show")?.body).toEqual({
        path: "/code/app-outside",
      });
      await waitFor(() => expect(screen.queryByText("not in workspaces")).toBeNull());
      expect(screen.getByRole("button", { name: "spike" })).toBeEnabled();
      expect(
        screen.getByRole("button", { name: "Hide spike from workspaces" }),
      ).toBeInTheDocument();
    });

    it("hides one from the workspaces, leaving it if it was on screen", async () => {
      let shown = true;
      const fake = daemon({
        "GET /api/worktrees": () => ({
          body: [
            repo([
              { ...MAIN, shown: true },
              { ...OURS, shown },
            ]),
          ],
        }),
        "POST /api/worktrees/hide": () => {
          shown = false;
          return { status: 204 };
        },
      });
      useShell.setState({ activeWorktree: OURS.path });
      render(<WorktreesPanel />);
      await userEvent.click(
        await screen.findByRole("button", { name: "Hide feature from workspaces" }),
      );
      expect(fake.calls.find((call) => call.path === "/api/worktrees/hide")?.body).toEqual({
        path: "/code/app-feature",
      });
      expect(await screen.findByText(/not in workspaces/)).toBeInTheDocument();
      expect(useShell.getState().activeWorktree).not.toBe(OURS.path);
      // Still there to be removed.
      expect(screen.getByRole("button", { name: "Remove worktree feature" })).toBeInTheDocument();
    });

    it("says so when it could not be hidden, and leaves it on screen", async () => {
      useOverlays.setState({ toasts: [] });
      daemon({
        "GET /api/worktrees": { body: [repo([{ ...MAIN, shown: true }, OURS])] },
        "POST /api/worktrees/hide": {
          status: 500,
          body: { code: "internal", message: "disk on fire" },
        },
      });
      useShell.setState({ activeWorktree: OURS.path });
      render(<WorktreesPanel />);
      const hide = await screen.findByRole("button", { name: "Hide feature from workspaces" });
      await userEvent.click(hide);
      await waitFor(() =>
        expect(useOverlays.getState().toasts.map((toast) => toast.text)).toEqual([
          "Could not hide feature: disk on fire",
        ]),
      );
      expect(useShell.getState().activeWorktree).toBe(OURS.path);
      // The message is there a moment before the button is drawn again.
      await waitFor(() => expect(hide).toBeEnabled());
    });

    it("offers nothing on a daemon that does not say which are workspaces", async () => {
      daemon({ "GET /api/worktrees": { body: [repo([MAIN, FEATURE])] } });
      render(<WorktreesPanel />);
      expect(await screen.findByRole("button", { name: "feature" })).toBeEnabled();
      expect(screen.queryByRole("button", { name: /workspaces/ })).toBeNull();
      expect(screen.queryByText("not in workspaces")).toBeNull();
    });
  });

  describe("removing a worktree that is in use", () => {
    it("says how many agents and terminals are running in it", async () => {
      daemon({
        "GET /api/worktrees": { body: [repo([MAIN, FEATURE, DETACHED])] },
        "GET /api/agents/sessions": {
          body: [
            { id: "a1", worktree: FEATURE.path, status: "running", terminal_id: "t1" },
            { id: "a2", worktree: FEATURE.path, status: "finished", terminal_id: "t2" },
          ],
        },
        "GET /api/terminal": {
          body: [
            // The agent's own terminal is the agent, not a second thing.
            { id: "t1", cwd: FEATURE.path, running: true },
            { id: "t2", cwd: FEATURE.path, running: false },
            { id: "t3", cwd: `${FEATURE.path}/src`, running: true },
            { id: "t4", cwd: FEATURE.path, running: true },
            // A sibling whose name merely starts the same way.
            { id: "t5", cwd: `${FEATURE.path}-2`, running: true },
            { id: "t6", cwd: MAIN.path, running: true },
          ],
        },
      });
      render(<WorktreesPanel />);
      await screen.findByText("1 agent running");

      await userEvent.click(screen.getByRole("button", { name: "Remove worktree feature" }));
      expect(
        screen.getByText(
          "1 agent and 2 terminals are still running in it and will be left without a directory.",
        ),
      ).toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

      // Nothing runs in the other one, so nothing is said about it.
      await userEvent.click(screen.getByRole("button", { name: "Remove worktree abcdef0" }));
      expect(screen.queryByText(/still running in it/)).toBeNull();
    });

    it("counts a chat too, from the moment the daemon says it runs", async () => {
      let chats: unknown[] = [];
      daemon({
        "GET /api/worktrees": { body: [repo([MAIN, FEATURE])] },
        "GET /api/agents/chats": () => ({ body: chats }),
      });
      render(<WorktreesPanel />);
      await screen.findByRole("button", { name: "Remove worktree feature" });
      expect(screen.queryByText(/agent running/)).toBeNull();

      chats = [{ id: "c1", worktree: FEATURE.path, status: "working", running: true }];
      act(() => emit("agent_chat", "session", { id: "c1" }));
      expect(await screen.findByText("1 agent running")).toBeInTheDocument();

      await userEvent.click(screen.getByRole("button", { name: "Remove worktree feature" }));
      expect(screen.getByText(/^1 agent is still running in it/)).toBeInTheDocument();
    });

    it("follows terminals as they start and exit", async () => {
      let terminals = [{ id: "t1", cwd: FEATURE.path, running: true }];
      daemon({
        "GET /api/worktrees": { body: [repo([MAIN, FEATURE])] },
        "GET /api/terminal": () => ({ body: terminals }),
      });
      render(<WorktreesPanel />);
      await userEvent.click(await screen.findByRole("button", { name: "Remove worktree feature" }));
      expect(await screen.findByText(/^1 terminal is still running in it/)).toBeInTheDocument();

      terminals = [];
      act(() => emit("terminal", "exited", { id: "t1" }));
      await waitFor(() => expect(screen.queryByText(/still running in it/)).toBeNull());
    });
  });

  describe("pull requests", () => {
    const pull = (over: Partial<PullRequest> = {}): PullRequest => ({
      number: 108,
      title: "Add the feature",
      url: "https://github.com/acme/app/pull/108",
      state: "open",
      draft: false,
      checks: "pending",
      auto_merge: false,
      conflicts: false,
      review: null,
      ...over,
    });
    const pulls = (entries: Record<string, PullRequest>) => ({
      body: [
        {
          repo: "r1",
          pulls: Object.entries(entries).map(([path, value]) => ({
            path,
            branch: "feature",
            pull: value,
          })),
          unavailable: null,
        },
      ],
    });

    /** The addresses other features were asked to show in a browser tab. */
    function opened(): string[] {
      const urls: string[] = [];
      const listener = (event: Event) => urls.push((event as CustomEvent).detail.url);
      window.addEventListener("workspace:open-url", listener);
      listening.push(() => window.removeEventListener("workspace:open-url", listener));
      return urls;
    }
    const listening: (() => void)[] = [];
    afterEach(() => {
      for (const stop of listening.splice(0)) stop();
    });

    it("shows the badge and no button for an address that is not a web page", async () => {
      daemon({
        "GET /api/worktrees": { body: [repo([MAIN, FEATURE])] },
        "GET /api/worktrees/pulls": pulls({
          "/code/app-feature": pull({ url: "javascript:alert(1)" }),
        }),
      });
      const urls = opened();
      useShell.setState({ settings: "worktrees" });
      render(<WorktreesPanel />);

      const badge = (await screen.findByText("#108")).closest(".wt-pr") as HTMLElement;
      expect(badge.closest("button, a")).toBeNull();
      expect(screen.queryByRole("button", { name: /pull request/i })).toBeNull();
      // Still said, to the eye and to a screen reader.
      expect(badge.parentElement).toHaveAttribute(
        "title",
        "Pull request #108 Add the feature — checks running",
      );
      expect(badge.parentElement).toHaveTextContent(
        "Pull request #108 Add the feature — checks running",
      );
      await userEvent.click(badge);
      expect(urls).toEqual([]);
      expect(useShell.getState().settings).toBe("worktrees");
    });

    it("shows a worktree's pull request as a button that opens it and closes the settings", async () => {
      const fake = daemon({
        "GET /api/worktrees": { body: [repo([MAIN, FEATURE, DETACHED])] },
        "GET /api/worktrees/pulls": pulls({ "/code/app-feature": pull() }),
      });
      const urls = opened();
      useShell.setState({ settings: "worktrees" });
      render(<WorktreesPanel />);

      const button = await screen.findByRole("button", {
        name: "Open pull request #108 Add the feature — checks running",
      });
      expect(button).toHaveTextContent("#108");
      // The tooltip says what the press does, as the label does.
      expect(button).toHaveAttribute(
        "title",
        "Open pull request #108 Add the feature — checks running",
      );
      expect(button.querySelector(".wt-pr")).toHaveAttribute("data-tone", "busy");
      expect(button.closest("li")).toContainElement(
        screen.getByRole("button", { name: "feature" }),
      );
      // One request, whatever the number of rows; the others show nothing.
      expect(fake.to("GET", "/api/worktrees/pulls")).toHaveLength(1);
      expect(screen.getAllByRole("button", { name: /^Open pull request/ })).toHaveLength(1);

      await userEvent.click(button);
      expect(urls).toEqual(["https://github.com/acme/app/pull/108"]);
      // The page is in a browser tab, which the settings dialog would cover.
      expect(useShell.getState().settings).toBeNull();
      // Opening it is not selecting the worktree.
      expect(useShell.getState().activeWorktree).toBeNull();
    });

    it("asks GitHub afresh when the list is refreshed by hand", async () => {
      let state: PullRequest["state"] = "open";
      const fake = daemon({
        "GET /api/worktrees": { body: [repo([MAIN, FEATURE])] },
        "GET /api/worktrees/pulls": () => pulls({ "/code/app-feature": pull({ state }) }),
      });
      render(<WorktreesPanel />);
      const badge = await screen.findByText("#108");
      expect(badge.closest(".wt-pr")).toHaveAttribute("data-tone", "busy");

      state = "merged";
      await userEvent.click(screen.getByRole("button", { name: "Refresh worktrees" }));
      await waitFor(() =>
        expect(screen.getByText("#108").closest(".wt-pr")).toHaveAttribute("data-tone", "merged"),
      );
      const asked = fake.to("GET", "/api/worktrees/pulls");
      expect(asked.at(-1)?.query.get("fresh")).toBe("true");
      expect(asked[0]?.query.get("fresh")).toBeNull();
    });

    it("shows nothing and no error on a daemon without pull requests", async () => {
      const fake = daemon({ "GET /api/worktrees": { body: [repo([MAIN, FEATURE])] } });
      render(<WorktreesPanel />);
      await screen.findByRole("button", { name: "feature" });
      await waitFor(() => expect(fake.to("GET", "/api/worktrees/pulls")).toHaveLength(1));
      await act(async () => {});
      expect(screen.queryByRole("button", { name: /pull request/ })).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });

  it("stops listening when it is unmounted", async () => {
    const fake = daemon({ "GET /api/worktrees": { body: [repo([MAIN])] } });
    const { unmount } = render(<WorktreesPanel />);
    await screen.findByRole("button", { name: "main" });
    const topics = ["worktrees", "agents", "terminal", "connection"];
    const listeners = () => topics.map((topic) => handlers.get(topic)?.size);
    // Two each: the panel's own, and the pull requests its rows read (pulls.ts).
    // React adds a row's a moment after it has drawn the row.
    await waitFor(() => expect(listeners()).toEqual([2, 2, 2, 2]));

    unmount();
    expect(listeners()).toEqual([0, 0, 0, 0]);
    // The window is not listened to any more either.
    const before = fake.calls.length;
    window.dispatchEvent(new Event("focus"));
    expect(fake.calls).toHaveLength(before);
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

    const command = listCommands().find((candidate) => candidate.id === "worktrees.new");
    expect(command).toMatchObject({ title: "New worktree" });
    // Mod+N is "New agent tab" (features/agents/Background.tsx).
    expect(command?.shortcut).toBeUndefined();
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
