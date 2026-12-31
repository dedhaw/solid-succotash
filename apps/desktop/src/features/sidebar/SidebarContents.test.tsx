import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatShortcut, runCommand } from "../../app/commands";
import { useOverlays } from "../../app/overlays";
import { Overlays } from "../../app/overlays/Overlays";
import { useShell } from "../../app/store";
import {
  resetWorkspace,
  setCloseGuard,
  useWorkspace,
  type Workspace,
} from "../../app/workspace/store";
import { resetDaemon, setDaemon } from "../../lib/daemon";
import * as native from "../../lib/native";
import { resetAgentData, useAgentData } from "../agents/agentData";
import type { Session } from "../agents/types";
import type { RepoWorktrees, Worktree } from "../worktrees/api";
import { ROW_MS } from "./rows";
import { SidebarContents, subtitle } from "./SidebarContents";

vi.mock("../../lib/native", async (original) => ({
  ...(await original<typeof import("../../lib/native")>()),
  canReveal: vi.fn(() => false),
  fileManagerName: () => "Finder",
  revealInFileManager: vi.fn(async () => {}),
}));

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

const MAIN = worktree("/code/app", "main", true);
const LOGIN = worktree("/code/app-login", "feat/login");
const CART = worktree("/code/app-cart", "fix/cart");

const listing = (...worktrees: Worktree[]): RepoWorktrees[] => [
  { repo: { id: "r1", path: "/code/app", name: "app" }, worktrees, error: null },
];

const session = (path: string, status: Session["status"], at: number): Session => ({
  id: `s${at}`,
  provider: "claude",
  worktree: path,
  terminal_id: `t${at}`,
  title: "",
  status,
  exit_code: status === "running" ? null : 0,
  started_at_ms: at,
});

type Route = (url: URL, init?: RequestInit) => Response | undefined;

/** Answers daemon requests; anything a test does not route is an empty list. */
function daemon(route: Route = () => undefined) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
      return route(url, init) ?? new Response("[]", { status: 200 });
    }),
  );
  return calls;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const store = () => useWorkspace.getState();

function open(worktrees: Worktree[] = [MAIN, LOGIN], sessions: Session[] = []) {
  store().syncDaemon(listing(...worktrees), sessions);
  store().openRepo("r1");
}

beforeEach(() => {
  setDaemon({ url: "http://daemon.test" });
  daemon();
  useShell.setState({ activeWorktree: null, welcomeDismissed: false });
  resetWorkspace();
  resetAgentData();
  vi.mocked(native.canReveal).mockReturnValue(false);
});

afterEach(() => {
  vi.useRealTimers();
  useOverlays.setState({ toasts: [], confirm: null });
  resetDaemon();
});

const rows = (name: string) =>
  within(screen.getByRole("region", { name })).queryAllByRole("listitem");

describe("subtitle", () => {
  const workspace = (over: Partial<Workspace>): Workspace => ({
    id: "/w",
    branch: "feat/x",
    path: "/w",
    harness: "claude",
    status: "idle",
    main: false,
    ...over,
  });

  it("says who is doing what, and for how long while working", () => {
    const now = 10 * 60_000;
    expect(subtitle(workspace({ main: true }), "Claude Code", now)).toBe("your checkout");
    expect(subtitle(workspace({ status: "needs" }), "Codex", now)).toBe("Codex · needs you");
    expect(subtitle(workspace({ status: "done" }), "opencode", now)).toBe("opencode · done");
    expect(subtitle(workspace({ status: "working", since: 8 * 60_000 }), "Claude Code", now)).toBe(
      "Claude Code · working 2m",
    );
    expect(subtitle(workspace({ status: "working", since: now - 5_000 }), "Claude Code", now)).toBe(
      "Claude Code · working",
    );
    expect(
      subtitle(workspace({ status: "working", since: -55 * 60_000 }), "Claude Code", now),
    ).toBe("Claude Code · working 1h 5m");
    expect(subtitle(workspace({ harness: null }), null, now)).toBe("idle");
  });
});

describe("Workspaces", () => {
  it("lists one row per worktree, main first, and selects on click", async () => {
    open();
    render(<SidebarContents />);
    const [main, login] = rows("Workspaces");
    expect(main).toHaveTextContent("main");
    expect(main).toHaveTextContent("your checkout");
    expect(login).toHaveTextContent("feat/login");
    expect(within(main as HTMLElement).getByRole("button", { name: /^main/ })).toHaveAttribute(
      "aria-current",
      "true",
    );

    await userEvent.click(screen.getByRole("button", { name: /^feat\/login/ }));
    expect(store().workspaceId).toBe("/code/app-login");
    expect(screen.getByRole("button", { name: /^feat\/login/ })).toHaveAttribute(
      "aria-current",
      "true",
    );
    expect(document.querySelector(".sb-hl")).toHaveClass("sb-on");
  });

  it("shows the harness by name with its status and a status dot", async () => {
    daemon((url) =>
      url.pathname === "/api/agents/providers"
        ? json([{ id: "claude", name: "Claude Code" }])
        : undefined,
    );
    open([MAIN, LOGIN], [session("/code/app-login", "running", Date.now() - 2 * 60_000 - 500)]);
    render(<SidebarContents />);
    const login = rows("Workspaces")[1] as HTMLElement;
    await waitFor(() => expect(login).toHaveTextContent("Claude Code · working 2m"));
    expect(login.querySelector(".sb-dot")).toHaveAttribute("data-status", "working");
  });

  it("marks a workspace an agent opened, and says which agent", async () => {
    daemon((url) =>
      url.pathname === "/api/agents/providers"
        ? json([{ id: "claude", name: "Claude Code" }])
        : undefined,
    );
    open(
      [MAIN, LOGIN, CART],
      [{ ...session("/code/app", "running", Date.now()), spawned: ["/code/app-cart"] }],
    );
    render(<SidebarContents />);
    const [main, login, cart] = rows("Workspaces") as HTMLElement[];
    await waitFor(() => expect(cart).toHaveTextContent("fix/cart, opened by Claude Code"));
    // The agent is listed where it belongs: the workspace it opened does not say it works there.
    expect(main).toHaveTextContent("Claude Code · working");
    expect(cart).not.toHaveTextContent("working");
    expect(cart?.querySelector(".sb-ico-opened")).not.toBeNull();
    expect(login).not.toHaveTextContent("opened by");
    expect(login?.querySelector(".sb-ico-opened")).toBeNull();
    // Nothing was selected for the user.
    expect(store().workspaceId).toBe("/code/app");
  });

  it("offers Reveal only where the folder is on this computer, and never Close on main", async () => {
    open();
    const view = render(<SidebarContents />);
    expect(screen.queryByRole("button", { name: /Reveal/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Close workspace main" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close workspace feat/login" })).toBeInTheDocument();

    vi.mocked(native.canReveal).mockReturnValue(true);
    view.unmount();
    render(<SidebarContents />);
    await userEvent.click(screen.getByRole("button", { name: "Reveal feat/login in Finder" }));
    expect(native.revealInFileManager).toHaveBeenCalledWith("/code/app-login");
    expect(screen.getByRole("button", { name: "Reveal main in Finder" })).toBeInTheDocument();
  });

  it("closes a workspace after a confirm: the worktree is deleted and its row collapses", async () => {
    let removed = false;
    const calls = daemon((url, init) => {
      if (url.pathname !== "/api/worktrees") return undefined;
      if (init?.method === "DELETE") {
        removed = true;
        return new Response(null, { status: 204 });
      }
      return json(listing(...(removed ? [MAIN] : [MAIN, LOGIN])));
    });
    open();
    store().selectWorkspace("/code/app-login");
    render(
      <>
        <SidebarContents />
        <Overlays />
      </>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Close workspace feat/login" }));
    const dialog = screen.getByRole("alertdialog", { name: "Close feat/login?" });
    expect(dialog).toHaveTextContent("/code/app-login");
    await userEvent.click(screen.getByRole("button", { name: "Close and delete folder" }));

    await waitFor(() => expect(store().workspaces).toHaveLength(1));
    expect(calls).toContain("DELETE /api/worktrees?repo=r1&path=%2Fcode%2Fapp-login&force=false");
    expect(store().workspaceId).toBe("/code/app");
    expect(screen.getByText("Deleted /code/app-login")).toBeInTheDocument();
    // The row stays while it collapses, out of reach, then goes.
    const leaving = document.querySelector(".sb-leaving");
    expect(leaving).toHaveTextContent("feat/login");
    expect(rows("Workspaces")).toHaveLength(1);
    await waitFor(() => expect(document.querySelector(".sb-leaving")).toBeNull(), {
      timeout: ROW_MS + 1000,
    });
    expect(screen.queryByText("feat/login")).not.toBeInTheDocument();
  });

  it("says so before closing a workspace an agent is still running in", async () => {
    const calls = daemon((url) => {
      if (url.pathname !== "/api/agents/chats") return undefined;
      return json([
        { id: "c1", worktree: "/code/app", home: "/code/app-login", status: "idle", running: true },
      ]);
    });
    open();
    render(
      <>
        <SidebarContents />
        <Overlays />
      </>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Close workspace feat/login" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Close feat/login?" });
    expect(dialog).toHaveTextContent(
      "1 agent is still running in it and will be left without a directory.",
    );
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(calls.filter((call) => call.startsWith("DELETE"))).toHaveLength(0);
  });

  it("closing the selected workspace shows the one used before it, never the welcome screen", async () => {
    let gone = false;
    let answer: (() => void) | null = null;
    daemon((url, init) => {
      if (url.pathname !== "/api/worktrees") return undefined;
      if (init?.method === "DELETE") {
        gone = true;
        return new Response(null, { status: 204 });
      }
      return json(listing(...(gone ? [MAIN, LOGIN] : [MAIN, LOGIN, CART])));
    });
    open([MAIN, LOGIN, CART]);
    store().selectWorkspace("/code/app-login");
    store().selectWorkspace("/code/app-cart");
    useShell.getState().dismissWelcome();
    // The list that follows the removal is slow: the switch does not wait for it.
    const fetched = vi.mocked(fetch).getMockImplementation();
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (gone && (init?.method ?? "GET") === "GET") {
        await new Promise<void>((resolve) => {
          answer = resolve;
        });
      }
      return (fetched as typeof fetch)(input, init);
    });
    render(
      <>
        <SidebarContents />
        <Overlays />
      </>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Close workspace fix/cart" }));
    await userEvent.click(screen.getByRole("button", { name: "Close and delete folder" }));
    await waitFor(() => expect(store().workspaceId).toBe("/code/app-login"));
    expect(store().workspaces).toHaveLength(3);
    expect(store().repo?.id).toBe("r1");
    expect(useShell.getState().activeWorktree).toBe("/code/app-login");

    await act(async () => answer?.());
    await waitFor(() => expect(store().workspaces).toHaveLength(2));
    expect(store().workspaceId).toBe("/code/app-login");
    expect(store().repo?.id).toBe("r1");
  });

  it("closing a workspace that is not selected leaves the selection alone", async () => {
    let gone = false;
    daemon((url, init) => {
      if (url.pathname !== "/api/worktrees") return undefined;
      if (init?.method === "DELETE") gone = true;
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      return json(listing(...(gone ? [MAIN, CART] : [MAIN, LOGIN, CART])));
    });
    open([MAIN, LOGIN, CART]);
    store().selectWorkspace("/code/app-cart");
    render(
      <>
        <SidebarContents />
        <Overlays />
      </>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Close workspace feat/login" }));
    await userEvent.click(screen.getByRole("button", { name: "Close and delete folder" }));
    await waitFor(() => expect(store().workspaces).toHaveLength(2));
    expect(store().workspaceId).toBe("/code/app-cart");
  });

  it("asks again before forcing when git refuses a worktree with changes", async () => {
    const calls = daemon((url, init) => {
      if (url.pathname !== "/api/worktrees" || init?.method !== "DELETE") return undefined;
      return url.searchParams.get("force") === "true"
        ? new Response(null, { status: 204 })
        : json({ code: "invalid", message: "feat/login has uncommitted changes" }, 400);
    });
    open();
    render(
      <>
        <SidebarContents />
        <Overlays />
      </>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Close workspace feat/login" }));
    await userEvent.click(screen.getByRole("button", { name: "Close and delete folder" }));
    const again = await screen.findByRole("alertdialog", { name: "Delete feat/login anyway?" });
    expect(again).toHaveTextContent("feat/login has uncommitted changes");
    expect(calls.filter((call) => call.startsWith("DELETE"))).toHaveLength(1);

    await userEvent.click(screen.getByRole("button", { name: "Delete anyway" }));
    await waitFor(() =>
      expect(calls).toContain("DELETE /api/worktrees?repo=r1&path=%2Fcode%2Fapp-login&force=true"),
    );
  });

  it("leaves the worktree alone when the confirm is cancelled", async () => {
    const calls = daemon();
    open();
    render(
      <>
        <SidebarContents />
        <Overlays />
      </>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Close workspace feat/login" }));
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(calls.some((call) => call.startsWith("DELETE"))).toBe(false);
  });

  it("grows a new row in, and does not animate the rows it starts with", () => {
    open();
    render(<SidebarContents />);
    expect(document.querySelector(".sb-entering")).toBeNull();
    act(() => store().syncDaemon(listing(MAIN, LOGIN, CART), null));
    const added = rows("Workspaces")[2] as HTMLElement;
    expect(added).toHaveTextContent("fix/cart");
    expect(added).toHaveClass("sb-entering");
    expect(rows("Workspaces")[0]).not.toHaveClass("sb-entering");
  });
});

describe("New workspace", () => {
  it("is a command that asks for a branch, creates its worktree and selects it", async () => {
    let created = false;
    const calls = daemon((url, init) => {
      if (url.pathname !== "/api/worktrees") return undefined;
      if (init?.method === "POST") {
        created = true;
        expect(JSON.parse(String(init.body))).toEqual({ repo: "r1", branch: "fix/cart" });
        return json(CART);
      }
      return json(listing(...(created ? [MAIN, LOGIN, CART] : [MAIN, LOGIN])));
    });
    open();
    render(<SidebarContents />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    act(() => {
      expect(runCommand("workspace.new")).toBe(true);
    });
    const dialog = await screen.findByRole("dialog", { name: "New workspace" });
    const field = within(dialog).getByRole("textbox", { name: "Branch name" });
    // The field takes the focus in an effect: under a loaded run that can be a turn later.
    await waitFor(() => expect(field).toHaveFocus());
    await userEvent.type(field, "fix/cart{Enter}");

    await waitFor(() => expect(store().workspaceId).toBe("/code/app-cart"));
    expect(calls).toContain("POST /api/worktrees");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(rows("Workspaces")).toHaveLength(3);
  });

  it("shows why it failed and closes on Escape", async () => {
    daemon((url, init) =>
      url.pathname === "/api/worktrees" && init?.method === "POST"
        ? json({ code: "invalid", message: "a branch named main is already checked out" }, 400)
        : undefined,
    );
    open();
    render(<SidebarContents />);
    act(() => void runCommand("workspace.new"));
    const field = await screen.findByRole("textbox", { name: "Branch name" });
    await userEvent.type(field, "main{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent("already checked out");
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("is not offered without a repository", () => {
    render(<SidebarContents />);
    expect(runCommand("workspace.new")).toBe(false);
  });
});

describe("A workspace with no worktree yet", () => {
  const chatSession = (over: Record<string, unknown> = {}) => ({
    id: "c1",
    provider: "claude",
    worktree: "/code/app",
    title: "",
    status: "working",
    running: true,
    model: null,
    cost_usd: null,
    pending: [],
    subagents: [],
    spawned: [],
    started_at_ms: 10,
    updated_at_ms: 10,
    seq: 1,
    ...over,
  });

  it("is added with +: a row with a name field, selected, and nothing asked of the daemon", async () => {
    const calls = daemon();
    open();
    render(<SidebarContents />);
    await userEvent.click(screen.getByRole("button", { name: "New workspace" }));

    const [, , draft] = rows("Workspaces");
    expect(rows("Workspaces")).toHaveLength(3);
    const name = within(draft as HTMLElement).getByRole("textbox", { name: "Workspace name" });
    expect(name).toHaveValue("");
    expect(draft).toHaveTextContent("no worktree yet");
    expect(store().workspaceId).toBe("draft:1");
    expect(
      within(draft as HTMLElement)
        .getByText("no worktree yet")
        .closest(".sb-row"),
    ).toHaveClass("sb-sel");
    // The chat bar is where the next keys go, not the name.
    expect(name).not.toHaveFocus();
    expect(calls.filter((call) => !call.startsWith("GET"))).toEqual([]);
  });

  it("is also a command, and neither is there without a listed repository", async () => {
    render(<SidebarContents />);
    expect(screen.getByRole("button", { name: "New workspace" })).toBeDisabled();
    expect(runCommand("workspace.draft")).toBe(false);
    act(() => open());
    expect(runCommand("workspace.draft")).toBe(true);
    await waitFor(() => expect(rows("Workspaces")).toHaveLength(3));
  });

  it("named: the worktree is created for that branch and the row becomes that workspace", async () => {
    let made = false;
    const calls = daemon((url, init) => {
      if (url.pathname !== "/api/worktrees") return undefined;
      if (init?.method === "POST") {
        expect(JSON.parse(String(init.body))).toEqual({ repo: "r1", branch: "fix-the-cart" });
        made = true;
        return json(worktree("/code/app-fix-the-cart", "fix-the-cart"));
      }
      return json(
        listing(
          ...(made
            ? [MAIN, LOGIN, worktree("/code/app-fix-the-cart", "fix-the-cart")]
            : [MAIN, LOGIN]),
        ),
      );
    });
    open();
    render(<SidebarContents />);
    await userEvent.click(screen.getByRole("button", { name: "New workspace" }));
    await userEvent.type(
      screen.getByRole("textbox", { name: "Workspace name" }),
      " fix the cart{Enter}",
    );

    await waitFor(() => expect(store().workspaceId).toBe("/code/app-fix-the-cart"));
    expect(store().workspaces.map((workspace) => workspace.branch)).toEqual([
      "main",
      "feat/login",
      "fix-the-cart",
    ]);
    expect(useShell.getState().activeWorktree).toBe("/code/app-fix-the-cart");
    expect(calls.filter((call) => call.startsWith("POST"))).toEqual(["POST /api/worktrees"]);
    await waitFor(() =>
      expect(screen.queryByRole("textbox", { name: "Workspace name" })).not.toBeInTheDocument(),
    );
  });

  it("named after its agent began: the chat is handed the worktree and goes along", async () => {
    let made = false;
    const calls = daemon((url, init) => {
      if (url.pathname === "/api/agents/chats/c1/worktrees") {
        expect(JSON.parse(String(init?.body))).toEqual({ path: "/code/app-cart" });
        return json(chatSession({ spawned: ["/code/app-cart"], seq: 2 }));
      }
      if (url.pathname !== "/api/worktrees") return undefined;
      if (init?.method === "POST") {
        made = true;
        return json(CART);
      }
      return json(listing(...(made ? [MAIN, LOGIN, CART] : [MAIN, LOGIN])));
    });
    open();
    render(<SidebarContents />);
    act(() => {
      store().newDraft();
      store().noteDraftChat("draft:1", "c1");
      useAgentData.setState({ chats: [chatSession()] as never });
    });
    await userEvent.type(screen.getByRole("textbox", { name: "Workspace name" }), "fix/cart");
    // Leaving the field names it too.
    await userEvent.tab();

    await waitFor(() => expect(store().workspaceId).toBe("/code/app-cart"));
    expect(calls.filter((call) => call.startsWith("POST"))).toEqual([
      "POST /api/worktrees",
      "POST /api/agents/chats/c1/worktrees",
    ]);
    expect(useAgentData.getState().chats?.[0]).toMatchObject({ spawned: ["/code/app-cart"] });
  });

  it("says why a name was refused and stays a draft", async () => {
    daemon((url, init) =>
      url.pathname === "/api/worktrees" && init?.method === "POST"
        ? json({ code: "invalid", message: "'a..b' is not a valid branch name" }, 400)
        : url.pathname === "/api/worktrees"
          ? json(listing(MAIN, LOGIN))
          : undefined,
    );
    open();
    render(<SidebarContents />);
    await userEvent.click(screen.getByRole("button", { name: "New workspace" }));
    const name = screen.getByRole("textbox", { name: "Workspace name" });
    await userEvent.type(name, "a..b{Enter}");

    expect(await screen.findByRole("alert")).toHaveTextContent("not a valid branch name");
    expect(store().workspaceId).toBe("draft:1");
    expect(name).toHaveValue("a..b");
    expect(name).toBeEnabled();
    // Escape clears the name; an empty name creates nothing.
    await userEvent.type(name, "{Escape}");
    expect(name).toHaveValue("");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("discarded: the row goes, nothing is deleted, and the workspace before it shows", async () => {
    const calls = daemon();
    open();
    render(<SidebarContents />);
    act(() => store().selectWorkspace("/code/app-login"));
    await userEvent.click(screen.getByRole("button", { name: "New workspace" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Workspace name" }), "half a na");
    await userEvent.click(screen.getByRole("button", { name: "Discard the new workspace" }));

    expect(store().workspaces.some((workspace) => workspace.draft)).toBe(false);
    expect(store().workspaceId).toBe("/code/app-login");
    expect(useOverlays.getState().confirm).toBeNull();
    // Not named on the way out either.
    expect(calls.filter((call) => !call.startsWith("GET"))).toEqual([]);
  });

  it("says what its agent is doing once one was asked", () => {
    const draft: Workspace = {
      id: "draft:1",
      branch: "New workspace",
      path: "/code/app",
      harness: null,
      status: "idle",
      main: false,
      draft: { chats: [] },
    };
    expect(subtitle(draft, null, 0)).toBe("no worktree yet");
    expect(subtitle({ ...draft, harness: "claude", status: "working" }, "Claude Code", 0)).toBe(
      "Claude Code · working",
    );
  });
});

describe("Agents", () => {
  const rowButtons = () =>
    rows("Agents").map((row) => (row as HTMLElement).querySelector("button.sb-row") as HTMLElement);

  it("lists the open agent tabs by harness, and shows one on click", async () => {
    open();
    render(<SidebarContents />);
    // A window starts with one agent tab.
    expect(rows("Agents")).toHaveLength(1);

    act(() => store().openTab("agent", { ws: "/code/app-login", fresh: true }));
    act(() => store().openTab("term"));
    // The harness picked for the first tab.
    const firstTab = store().panes[0]?.tabs[0];
    act(() => useAgentData.setState({ picked: { [firstTab?.id ?? ""]: "claude" } }));
    const [first, second] = rowButtons();
    if (!first || !second || rowButtons().length !== 2) throw new Error("two agent rows expected");
    expect(first).toHaveTextContent("Claude Code");
    // The harness and its status dot only: the tab's menu button is not in a row.
    expect(first.querySelector(".st-dot")).not.toBeNull();
    expect(within(first).queryByRole("button")).toBeNull();
    expect(first).not.toHaveAttribute("aria-current");

    await userEvent.click(second);
    const pane = store().panes[0];
    expect(pane?.active).toBe(pane?.tabs[1]?.id);
    expect(second).toHaveAttribute("aria-current", "true");
    expect(second).toHaveClass("sb-active");
    // In front, the tab itself has a harness menu button; its row still has none.
    expect(within(second).queryByRole("button")).toBeNull();

    await userEvent.click(first);
    expect(store().panes[0]?.active).toBe(store().panes[0]?.tabs[0]?.id);
    expect(first).toHaveAttribute("aria-current", "true");
  });

  it("open another agent tab for the selected workspace with +, every time", async () => {
    open();
    render(<SidebarContents />);
    store().selectWorkspace("/code/app-login");
    const add = screen.getByRole("button", { name: "New agent" });
    expect(add).toHaveAttribute("title", `New agent (${formatShortcut("Mod+N")})`);

    await userEvent.click(add);
    expect(rows("Agents")).toHaveLength(2);
    const tabs = () => store().panes.flatMap((pane) => pane.tabs);
    expect(tabs().map((tab) => [tab.kind, tab.ws ?? null])).toEqual([
      ["agent", null],
      ["agent", "/code/app-login"],
    ]);
    // The new one is in front, and its row is lit.
    expect(store().panes[0]?.active).toBe(tabs()[1]?.id);
    expect((rows("Agents")[1] as HTMLElement).querySelector("button.sb-row")).toHaveAttribute(
      "aria-current",
      "true",
    );

    await userEvent.click(add);
    expect(rows("Agents")).toHaveLength(3);
    expect(new Set(tabs().map((tab) => tab.id)).size).toBe(3);
  });

  it("comes after Workspaces and before Terminals", () => {
    open();
    render(<SidebarContents />);
    expect(
      screen.getAllByRole("region").map((region) => region.getAttribute("aria-label")),
    ).toEqual(["Workspaces", "Agents", "Terminals", "Browsers", "Editors", "Drawings"]);
  });
});

describe("Terminals and Browsers", () => {
  it("list the open tabs, light the one in front, and focus a tab on click", async () => {
    open();
    render(<SidebarContents />);
    expect(rows("Terminals")).toHaveLength(0);

    act(() => store().openTab("term"));
    act(() => store().openTab("browser"));
    const terminal = within(screen.getByRole("region", { name: "Terminals" })).getByRole("button", {
      name: "Terminal",
    });
    // An empty browser tab is called "New tab" (features/browser/tab.tsx).
    const browser = within(screen.getByRole("region", { name: "Browsers" })).getByRole("button", {
      name: "New tab",
    });
    expect(browser).toHaveAttribute("aria-current", "true");
    expect(terminal).not.toHaveAttribute("aria-current");

    await userEvent.click(terminal);
    expect(terminal).toHaveAttribute("aria-current", "true");
    expect(terminal).toHaveClass("sb-active");
    expect(browser).not.toHaveAttribute("aria-current");
  });

  it("show the title and the quieter second line a tab's feature gave it", () => {
    open();
    render(<SidebarContents />);
    act(() => store().openTab("term", { fresh: true }));
    const tab = store().panes[0]?.tabs.find((candidate) => candidate.kind === "term");
    act(() => store().updateTab(tab?.id ?? "", { title: "Terminal 2", sub: "zsh" }));
    const [row] = rows("Terminals");
    expect((row as HTMLElement).querySelector("button.sb-row")).toHaveTextContent("Terminal 2");
    expect((row as HTMLElement).querySelector(".sb-sub")).toHaveTextContent("zsh");
  });

  it("open another tab with +, and drop the row when its tab closes", async () => {
    open();
    render(<SidebarContents />);
    await userEvent.click(screen.getByRole("button", { name: "New terminal" }));
    await userEvent.click(screen.getByRole("button", { name: "New terminal" }));
    expect(rows("Terminals")).toHaveLength(2);
    await userEvent.click(screen.getByRole("button", { name: "New browser tab" }));
    expect(rows("Browsers")).toHaveLength(1);

    const pane = store().panes[0];
    const first = pane?.tabs.find((tab) => tab.kind === "term");
    act(() => store().closeTab(pane?.id ?? "", first?.id ?? ""));
    expect(rows("Terminals")).toHaveLength(1);
    await waitFor(() => expect(document.querySelector(".sb-leaving")).toBeNull(), {
      timeout: ROW_MS + 1000,
    });
  });
});

describe("The open tabs belong to the selected workspace", () => {
  const rowOf = (region: string, at = 0) =>
    (rows(region)[at] as HTMLElement | undefined)?.querySelector<HTMLElement>("button.sb-row") ??
    null;
  const firstTab = (kind: string) =>
    store()
      .panes.flatMap((pane) => pane.tabs)
      .find((tab) => tab.kind === kind);

  it("lists only what is open in the selected workspace, and finds it again on the way back", async () => {
    open();
    render(<SidebarContents />);
    act(() => store().openTab("term", { fresh: true }));
    act(() => store().updateTab(firstTab("term")?.id ?? "", { title: "npm run dev" }));
    expect(rows("Terminals")).toHaveLength(1);

    act(() => store().selectWorkspace("/code/app-login"));
    // Swapped at once: no row of the other workspace collapses, none grows in.
    expect(rows("Terminals")).toHaveLength(0);
    expect(document.querySelector(".sb-leaving, .sb-entering")).toBeNull();
    expect(rows("Agents")[0]).toHaveClass("sb-instant");
    // A workspace with nothing open shows the default: one agent.
    expect(rows("Agents")).toHaveLength(1);

    act(() => store().selectWorkspace("/code/app"));
    expect(rowOf("Terminals")).toHaveTextContent("npm run dev");
    expect(document.querySelector(".sb-leaving, .sb-entering")).toBeNull();
    // A tab opened afterwards still grows in, and a closed one still collapses.
    act(() => store().openTab("term", { fresh: true }));
    expect(document.querySelector(".sb-entering")).not.toBeNull();
  });

  it("lists editors and drawings too, each opened with its +", async () => {
    open();
    render(<SidebarContents />);
    expect(rows("Editors")).toHaveLength(0);
    expect(rows("Drawings")).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: "New editor tab" }));
    await userEvent.click(screen.getByRole("button", { name: "New drawing" }));
    expect(rows("Editors")).toHaveLength(1);
    expect(rows("Drawings")).toHaveLength(1);
    act(() =>
      store().updateTab(firstTab("draw")?.id ?? "", { ref: "diagrams/login flow.excalidraw" }),
    );
    expect(rowOf("Drawings")).toHaveTextContent("login flow");
  });

  it("closes a tab with the row's x, and a close guard can keep it", async () => {
    open();
    render(<SidebarContents />);
    act(() => store().openTab("term", { fresh: true }));
    act(() => store().updateTab(firstTab("term")?.id ?? "", { title: "vim" }));
    const kept = vi.fn(() => false);
    setCloseGuard("term", kept);
    try {
      await userEvent.click(screen.getByRole("button", { name: "Close vim" }));
      expect(kept).toHaveBeenCalledTimes(1);
      expect(firstTab("term")).toBeDefined();
      setCloseGuard("term", null);
      await userEvent.click(screen.getByRole("button", { name: "Close vim" }));
      expect(firstTab("term")).toBeUndefined();
    } finally {
      setCloseGuard("term", null);
    }
  });

  it("marks a tab with unsaved changes", () => {
    open();
    render(<SidebarContents />);
    act(() => store().openTab("term", { fresh: true }));
    act(() => store().updateTab(firstTab("term")?.id ?? "", { title: "notes" }));
    act(() => store().setTabDirty(firstTab("term")?.id ?? "", true));
    expect(rowOf("Terminals")?.querySelector(".sb-unsaved")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Close notes (unsaved changes)" })).toBeDefined();
  });

  it("renames on double-click: Enter keeps the name, which wins over the tab's own", async () => {
    open();
    render(<SidebarContents />);
    act(() => store().openTab("term", { fresh: true }));
    act(() => store().updateTab(firstTab("term")?.id ?? "", { title: "zsh", sub: "app" }));
    await userEvent.dblClick(rowOf("Terminals") as HTMLElement);
    const field = screen.getByRole("textbox", { name: /^Name for / });
    expect(field).toHaveValue("zsh");
    expect(field).toHaveFocus();
    await userEvent.clear(field);
    await userEvent.type(field, "  dev server {Enter}");
    expect(firstTab("term")?.name).toBe("dev server");
    expect(screen.queryByRole("textbox", { name: /^Name for / })).toBeNull();
    expect(rowOf("Terminals")).toHaveTextContent("dev server");
    // The keyboard is back on the row.
    expect(rowOf("Terminals")).toHaveFocus();
    // The tab renaming itself does not change what the row says.
    act(() => store().updateTab(firstTab("term")?.id ?? "", { title: "vim" }));
    expect(rowOf("Terminals")).toHaveTextContent("dev server");
  });

  it("F2 renames too; Escape leaves the name alone and an empty name goes back to the automatic one", async () => {
    open();
    render(<SidebarContents />);
    act(() => store().openTab("term", { fresh: true }));
    const id = firstTab("term")?.id ?? "";
    act(() => store().updateTab(id, { title: "zsh" }));
    act(() => store().renameTab(id, "mine"));

    (rowOf("Terminals") as HTMLElement).focus();
    await userEvent.keyboard("{F2}");
    await userEvent.type(screen.getByRole("textbox", { name: /^Name for / }), "x{Escape}");
    expect(firstTab("term")?.name).toBe("mine");

    await userEvent.keyboard("{F2}");
    const field = screen.getByRole("textbox", { name: /^Name for / });
    await userEvent.clear(field);
    await userEvent.keyboard("{Enter}");
    expect(firstTab("term")?.name).toBeUndefined();
    expect(rowOf("Terminals")).toHaveTextContent("zsh");
  });

  it("a typed name wins over an agent's harness name, and leaving the field keeps it", async () => {
    open();
    render(<SidebarContents />);
    await userEvent.dblClick(rowOf("Agents") as HTMLElement);
    const field = screen.getByRole("textbox", { name: /^Name for / });
    await userEvent.type(field, "reviewer");
    act(() => field.blur());
    expect(firstTab("agent")?.name).toBe("reviewer");
    expect(rowOf("Agents")).toHaveTextContent("reviewer");
  });

  it("a renamed agent keeps its status dot, and its field offers the harness name", async () => {
    open();
    render(<SidebarContents />);
    act(() => store().renameTab(firstTab("agent")?.id ?? "", "reviewer"));
    expect(rowOf("Agents")).toHaveTextContent("reviewer");
    expect(rowOf("Agents")?.querySelector(".st-dot")).not.toBeNull();
    await userEvent.dblClick(rowOf("Agents") as HTMLElement);
    const field = screen.getByRole("textbox", { name: "Name for reviewer" });
    expect(field.getAttribute("placeholder")).not.toBe("Agent");
    // No close button to press by mistake while a name is typed.
    expect(
      within(screen.getByRole("region", { name: "Agents" })).queryByRole("button", {
        name: /^Close /,
      }),
    ).toBeNull();
  });

  it("selecting another workspace while a name is typed keeps it, and no field comes back", async () => {
    open();
    render(<SidebarContents />);
    act(() => store().openTab("term", { fresh: true }));
    const id = firstTab("term")?.id ?? "";
    act(() => store().updateTab(id, { title: "zsh" }));
    await userEvent.dblClick(rowOf("Terminals") as HTMLElement);
    await userEvent.type(screen.getByRole("textbox", { name: "Name for zsh" }), "x");
    act(() => store().selectWorkspace("/code/app-login"));
    expect(screen.queryByRole("textbox", { name: /^Name for / })).toBeNull();
    act(() => store().selectWorkspace("/code/app"));
    expect(screen.queryByRole("textbox", { name: /^Name for / })).toBeNull();
    expect(firstTab("term")?.name).toBe("zshx");
  });

  it("does not take the Enter that picks a word, nor a blur to another app, as done", async () => {
    open();
    render(<SidebarContents />);
    act(() => store().openTab("term", { fresh: true }));
    act(() => store().updateTab(firstTab("term")?.id ?? "", { title: "zsh" }));
    await userEvent.dblClick(rowOf("Terminals") as HTMLElement);
    const field = screen.getByRole("textbox", { name: "Name for zsh" });
    await userEvent.type(field, "x");
    fireEvent.keyDown(field, { key: "Enter", keyCode: 229 });
    expect(screen.getByRole("textbox", { name: "Name for zsh" })).toBeInTheDocument();
    const focused = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    fireEvent.blur(field);
    expect(screen.getByRole("textbox", { name: "Name for zsh" })).toBeInTheDocument();
    expect(firstTab("term")?.name).toBeUndefined();
    focused.mockRestore();
    fireEvent.keyDown(field, { key: "Enter" });
    expect(firstTab("term")?.name).toBe("zshx");
  });

  it("closing a row with the keyboard moves on to the next row, the one before, then the +", async () => {
    open();
    render(<SidebarContents />);
    for (const title of ["one", "two", "three"]) {
      act(() => store().openTab("term", { fresh: true }));
      const tabs = store()
        .panes.flatMap((pane) => pane.tabs)
        .filter((tab) => tab.kind === "term");
      act(() => store().updateTab(tabs[tabs.length - 1]?.id ?? "", { title }));
    }
    const close = (name: string) => {
      screen.getByRole("button", { name: `Close ${name}` }).focus();
      return userEvent.keyboard("{Enter}");
    };
    const named = (name: string) =>
      rows("Terminals")
        .map((row) => (row as HTMLElement).querySelector<HTMLElement>("button.sb-row"))
        .find((button) => button?.textContent === name);
    await close("two");
    expect(named("three")).toHaveFocus();
    await close("three");
    expect(named("one")).toHaveFocus();
    await close("one");
    expect(screen.getByRole("button", { name: "New terminal" })).toHaveFocus();
  });

  it("does not pin the automatic name the field started with when it changed meanwhile", async () => {
    open();
    render(<SidebarContents />);
    act(() => store().openTab("term", { fresh: true }));
    const id = firstTab("term")?.id ?? "";
    act(() => store().updateTab(id, { title: "npm run dev" }));
    await userEvent.dblClick(rowOf("Terminals") as HTMLElement);
    const field = screen.getByRole("textbox", { name: /^Name for / });
    // The command ended while the field was open.
    act(() => store().updateTab(id, { title: "app" }));
    await userEvent.type(field, "x{Backspace}");
    act(() => field.blur());
    expect(firstTab("term")?.name).toBeUndefined();
    expect(rowOf("Terminals")).toHaveTextContent("app");
  });
});
