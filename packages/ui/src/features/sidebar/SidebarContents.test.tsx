import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatShortcut, listCommands, runCommand } from "../../app/commands";
import { useOverlays } from "../../app/overlays";
import { Overlays } from "../../app/overlays/Overlays";
import { useShell } from "../../app/store";
import { focusedTab } from "../../app/workspace/model";
import {
  resetWorkspace,
  selectWorktree,
  setCloseGuard,
  useWorkspace,
  type Workspace,
} from "../../app/workspace/store";
import { resetDaemon, setDaemon } from "../../lib/daemon";
import * as native from "../../lib/native";
import { resetAgentData, useAgentData } from "../agents/agentData";
import type { Session } from "../agents/types";
import { NARROW_QUERY, useDrawerStore } from "../mobile/drawer";
import type { PullRequest, RepoPulls, RepoWorktrees, Worktree } from "../worktrees/api";
import { closeFeedback, useFeedback } from "../worktrees/feedback";
import { resetPulls } from "../worktrees/pulls";
import { ROW_MS } from "./rows";
import { rowsEnd, SidebarContents, scrollHints, subtitle } from "./SidebarContents";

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

type Route = (url: URL, init?: RequestInit) => Response | Promise<Response> | undefined;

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
  resetPulls();
  closeFeedback();
  vi.mocked(native.canReveal).mockReturnValue(false);
});

afterEach(() => {
  vi.useRealTimers();
  useOverlays.setState({ toasts: [], confirm: null });
  resetDaemon();
});

const rows = (name: string) =>
  within(screen.getByRole("region", { name })).queryAllByRole("listitem");

afterEach(() => vi.unstubAllGlobals());

/** A narrow screen: no Environment tray, so the sidebar's drawer lists the agents. */
function narrowScreen() {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === NARROW_QUERY,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

describe("subtitle", () => {
  const workspace = (over: Partial<Workspace>): Workspace => ({
    id: "/w",
    branch: "feat/x",
    name: "feat/x",
    worktrees: [],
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
    // What it waits for, when its commands say.
    const waits = workspace({ status: "working", since: now - 3 * 60_000, waits: "checks" });
    expect(subtitle(waits, "Codex", now)).toBe("Codex · waiting on checks 3m");
    expect(subtitle({ ...waits, waits: "merging", since: null }, "Codex", now)).toBe(
      "Codex · merging",
    );
    expect(subtitle({ ...waits, status: "needs" }, "Codex", now)).toBe("Codex · needs you");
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

  describe("harness names", () => {
    const working = () => [session("/code/app-login", "running", Date.now())];
    const subline = () => (rows("Workspaces")[1] as HTMLElement).querySelector(".sb-sub");

    /** A stream the test opens by hand, as the daemon coming (back) does. */
    function stream() {
      const sockets: { onopen: (() => void) | null }[] = [];
      vi.stubGlobal(
        "WebSocket",
        class {
          onopen: (() => void) | null = null;
          onmessage = null;
          onclose = null;
          onerror = null;
          constructor() {
            sockets.push(this);
          }
          close() {}
        },
      );
      return { open: () => act(() => sockets.at(-1)?.onopen?.()) };
    }

    it("asks again when the stream opens, after a first request that failed", async () => {
      const events = stream();
      let up = false;
      const calls = daemon((url) => {
        if (url.pathname !== "/api/agents/providers") return undefined;
        return up
          ? json([{ id: "claude", name: "Claude Code" }])
          : json({ code: "unavailable", message: "starting" }, 503);
      });
      open([MAIN, LOGIN], working());
      render(<SidebarContents />);
      await waitFor(() => expect(calls).toContain("GET /api/agents/providers"));
      await waitFor(() => expect(subline()).toHaveTextContent("claude · working"));

      // The daemon is up: its stream opens.
      up = true;
      events.open();
      await waitFor(() => expect(subline()).toHaveTextContent("Claude Code · working"));
    });

    it("drops the last daemon's names when the daemon changes, and ignores its late answer", async () => {
      const events = stream();
      // Each request for the providers waits for the test to answer it.
      const waiting: { origin: string; answer: (names: Record<string, string>) => void }[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn((input: RequestInfo | URL) => {
          const url = new URL(String(input));
          if (url.pathname !== "/api/agents/providers") {
            return Promise.resolve(new Response("[]", { status: 200 }));
          }
          return new Promise<Response>((resolve) => {
            waiting.push({
              origin: url.origin,
              answer: (names) =>
                resolve(json(Object.entries(names).map(([id, name]) => ({ id, name })))),
            });
          });
        }),
      );
      const answer = (at: number, names: Record<string, string>) =>
        act(async () => {
          waiting[at]?.answer(names);
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
      open([MAIN, LOGIN], working());
      render(<SidebarContents />);
      await waitFor(() => expect(waiting).toHaveLength(1));
      await answer(0, { claude: "Claude Code" });
      expect(subline()).toHaveTextContent("Claude Code · working");

      // The stream reopening asks the first daemon once more; then the window moves.
      events.open();
      await waitFor(() => expect(waiting).toHaveLength(2));
      act(() => setDaemon({ url: "http://other.test" }));
      await waitFor(() => expect(waiting).toHaveLength(3));
      expect(waiting.map((request) => request.origin)).toEqual([
        "http://daemon.test",
        "http://daemon.test",
        "http://other.test",
      ]);
      // At once, before the other daemon has said anything: its id, not the old name.
      expect(subline()).toHaveTextContent("claude · working");

      // The other daemon answers; an answer from before the change comes after it.
      await answer(2, { claude: "Claude (other machine)" });
      expect(subline()).toHaveTextContent("Claude (other machine) · working");
      await answer(1, { claude: "Stale" });
      expect(subline()).toHaveTextContent("Claude (other machine) · working");
    });
  });

  it("says which folder could not be shown, and why", async () => {
    vi.mocked(native.canReveal).mockReturnValue(true);
    open();
    render(<SidebarContents />);
    const reveal = screen.getByRole("button", { name: "Reveal feat/login in Finder" });
    const toasts = () => useOverlays.getState().toasts.map((toast) => toast.text);

    // The folder is gone: not a failure of Finder.
    vi.mocked(native.revealInFileManager).mockRejectedValueOnce(
      new Error("not a folder: /code/app-login"),
    );
    await userEvent.click(reveal);
    expect(toasts()).toEqual(["Could not show /code/app-login: not a folder: /code/app-login"]);

    // Not in the desktop app (any more): that says all of it.
    useOverlays.setState({ toasts: [] });
    vi.mocked(native.revealInFileManager).mockRejectedValueOnce(
      new native.NativeUnavailableError("Showing a folder"),
    );
    await userEvent.click(reveal);
    expect(toasts()).toEqual([
      "Showing a folder is only available in the desktop app, connected to this computer",
    ]);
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

  it("says so when a worktree could not be closed, and keeps its row", async () => {
    daemon((url, init) =>
      url.pathname === "/api/worktrees" && init?.method === "DELETE"
        ? json({ code: "internal", message: "disk on fire" }, 500)
        : undefined,
    );
    open();
    store().selectWorkspace("/code/app-login");
    render(
      <>
        <SidebarContents />
        <Overlays />
      </>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Close workspace feat/login" }));
    await userEvent.click(screen.getByRole("button", { name: "Close and delete folder" }));
    expect(await screen.findByText("Could not close feat/login: disk on fire")).toBeInTheDocument();
    // Not git saying no: nothing to force, and the workspace is still there.
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(store().workspaceId).toBe("/code/app-login");
    expect(rows("Workspaces")).toHaveLength(2);
  });

  it("keeps a row whose worktree came back, and collapses it in full if it goes again", async () => {
    vi.useFakeTimers();
    open();
    render(<SidebarContents />);
    act(() => store().syncDaemon(listing(MAIN), null));
    expect(document.querySelector(".sb-leaving")).toHaveTextContent("feat/login");
    act(() => store().syncDaemon(listing(MAIN, LOGIN), null));
    expect(document.querySelector(".sb-leaving")).toBeNull();
    expect(rows("Workspaces")).toHaveLength(2);

    // Gone again at half time: it has its whole collapse, not what was left of the first.
    act(() => vi.advanceTimersByTime(ROW_MS / 2));
    act(() => store().syncDaemon(listing(MAIN), null));
    act(() => vi.advanceTimersByTime(ROW_MS / 2 + 1));
    expect(document.querySelector(".sb-leaving")).toHaveTextContent("feat/login");
    act(() => vi.advanceTimersByTime(ROW_MS / 2));
    expect(document.querySelector(".sb-leaving")).toBeNull();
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

describe("More workspaces than the list shows", () => {
  it("says which way rows are out of sight", () => {
    const box = { clientHeight: 300, scrollHeight: 300 };
    expect(scrollHints({ ...box, scrollTop: 0 })).toEqual({ above: false, below: false });
    const long = { clientHeight: 300, scrollHeight: 900 };
    expect(scrollHints({ ...long, scrollTop: 0 })).toEqual({ above: false, below: true });
    expect(scrollHints({ ...long, scrollTop: 250 })).toEqual({ above: true, below: true });
    expect(scrollHints({ ...long, scrollTop: 600 })).toEqual({ above: true, below: false });
    // Rounded sizes: a pixel short of the end is the end.
    expect(scrollHints({ ...long, scrollTop: 599 })).toEqual({ above: true, below: false });
  });

  it("marks the list while it has more below or above, and not at its end", () => {
    open();
    render(<SidebarContents />);
    const list = document.querySelector(".sb-ws-list") as HTMLElement;
    const wrap = list.parentElement as HTMLElement;
    // Everything fits (jsdom lays nothing out: every size is 0).
    expect(wrap).not.toHaveAttribute("data-more-below");
    expect(wrap).not.toHaveAttribute("data-more-above");

    // Where the last row ends is how tall the rows are together.
    const last = list.lastElementChild as HTMLElement;
    const rowsAre = (value: number) =>
      Object.defineProperty(last, "offsetHeight", { configurable: true, value });
    Object.defineProperty(list, "clientHeight", { configurable: true, value: 300 });
    rowsAre(900);
    fireEvent.scroll(list, { target: { scrollTop: 0 } });
    expect(wrap).toHaveAttribute("data-more-below");
    expect(wrap).not.toHaveAttribute("data-more-above");
    // What the section may not shrink under: all its rows.
    const section = screen.getByRole("region", { name: "Workspaces" });
    expect(section.style.getPropertyValue("--sb-ws-need")).toBe("901px");
    // The section's own height has no say in it: it is set from this number,
    // so counting it would leave a gap that grows and never closes.
    Object.defineProperty(section, "offsetHeight", { configurable: true, value: 1200 });
    rowsAre(400);
    fireEvent.scroll(list);
    expect(section.style.getPropertyValue("--sb-ws-need")).toBe("401px");
    rowsAre(900);

    fireEvent.scroll(list, { target: { scrollTop: 600 } });
    expect(wrap).toHaveAttribute("data-more-above");
    expect(wrap).not.toHaveAttribute("data-more-below");
  });

  it("counts rows by where they are laid out: the gap under the last one too", () => {
    const list = document.createElement("ul");
    list.innerHTML = '<li class="sb-hl"></li>';
    // No rows: the highlight is not one.
    expect(rowsEnd(list)).toBe(0);
    const row = list.appendChild(document.createElement("li"));
    Object.defineProperty(row, "offsetTop", { value: 51 });
    Object.defineProperty(row, "offsetHeight", { value: 48 });
    expect(rowsEnd(list)).toBe(99);
    row.style.marginBottom = "3px";
    document.body.append(list);
    expect(rowsEnd(list)).toBe(102);
    list.remove();
  });

  it("does not say there is more while a row that fits is only drawn lower", () => {
    // The row of the only workspace, with its second line, as the tray opens:
    // it rises into place from 8px lower, and the list's scrollHeight counts
    // where it is drawn. Nothing measures again once it is there, so a "more
    // below" set now would stay: a fade and a chevron over the second line.
    open();
    render(<SidebarContents />);
    const list = document.querySelector(".sb-ws-list") as HTMLElement;
    const wrap = list.parentElement as HTMLElement;
    const last = list.lastElementChild as HTMLElement;
    Object.defineProperty(last, "offsetHeight", { configurable: true, value: 51 });
    Object.defineProperty(list, "clientHeight", { configurable: true, value: 54 });
    Object.defineProperty(list, "scrollHeight", { configurable: true, value: 59 });
    fireEvent.scroll(list, { target: { scrollTop: 0 } });
    expect(wrap).not.toHaveAttribute("data-more-below");
    const section = screen.getByRole("region", { name: "Workspaces" });
    expect(section.style.getPropertyValue("--sb-ws-need")).toBe("52px");
  });

  it("the highlight is not left past the rows when no workspace is selected", () => {
    open();
    render(<SidebarContents />);
    const bar = document.querySelector(".sb-hl") as HTMLElement;
    const selected = document.querySelector(".sb-ws:has([aria-current])") as HTMLElement;
    Object.defineProperty(selected, "offsetTop", { configurable: true, value: 51 });
    Object.defineProperty(selected, "offsetHeight", { configurable: true, value: 48 });
    act(() => window.dispatchEvent(new Event("resize")));
    expect(bar.style.transform).toBe("translateY(51px)");
    expect(bar.style.height).toBe("48px");

    // Where it was would be something for the list to scroll to.
    act(() => useWorkspace.setState({ workspaceId: null }));
    expect(bar).not.toHaveClass("sb-on");
    expect(bar.style.transform).toBe("");
    expect(bar.style.height).toBe("");
  });

  it("the lists below it are marked empty until they hold a tab", () => {
    open();
    render(<SidebarContents />);
    const head = (name: string) =>
      screen.getByRole("region", { name }).querySelector(".sb-head") as HTMLElement;
    expect(head("Terminals")).toHaveClass("sb-head-empty");
    act(() => store().openTab("term", { fresh: true }));
    expect(head("Terminals")).not.toHaveClass("sb-head-empty");
    expect(head("Browsers")).toHaveClass("sb-head-empty");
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

  it("selects the workspace later when the daemon's list does not have it yet", async () => {
    daemon((url, init) => {
      if (url.pathname !== "/api/worktrees") return undefined;
      return init?.method === "POST" ? json(CART) : json(listing(MAIN, LOGIN));
    });
    open();
    render(<SidebarContents />);
    act(() => void runCommand("workspace.new"));
    await userEvent.type(
      await screen.findByRole("textbox", { name: "Branch name" }),
      "fix/cart{Enter}",
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(store().workspaceId).toBe("/code/app");

    act(() => store().syncDaemon(listing(MAIN, LOGIN, CART), null));
    expect(store().workspaceId).toBe("/code/app-cart");
    // Once: it does not hold on to the selection after that.
    act(() => store().selectWorkspace("/code/app-login"));
    act(() => store().syncDaemon(listing(MAIN, LOGIN, CART), null));
    expect(store().workspaceId).toBe("/code/app-login");
  });

  it("closes on a press outside the field, not on one inside it", async () => {
    open();
    render(<SidebarContents />);
    act(() => void runCommand("workspace.new"));
    const field = await screen.findByRole("textbox", { name: "Branch name" });
    fireEvent.pointerDown(field);
    const dialog = screen.getByRole("dialog", { name: "New workspace" });
    fireEvent.pointerDown(dialog.parentElement as HTMLElement);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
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

  it("says so when the daemon never lists the worktree it made, and stays a draft", async () => {
    vi.useFakeTimers();
    daemon((url, init) => {
      if (url.pathname !== "/api/worktrees") return undefined;
      return init?.method === "POST" ? json(CART) : json(listing(MAIN, LOGIN));
    });
    open();
    render(<SidebarContents />);
    act(() => void store().newDraft());
    const name = screen.getByRole("textbox", { name: "Workspace name" });
    fireEvent.change(name, { target: { value: "fix/cart" } });
    fireEvent.keyDown(name, { key: "Enter" });
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "fix/cart was created at /code/app-cart, but the daemon does not list it yet.",
    );
    expect(store().workspaceId).toBe("draft:1");
  });

  it("does not take the Enter that picks a word for the end of the name", async () => {
    const calls = daemon();
    open();
    render(<SidebarContents />);
    act(() => void store().newDraft());
    const name = screen.getByRole("textbox", { name: "Workspace name" });
    fireEvent.change(name, { target: { value: "修正" } });
    fireEvent.keyDown(name, { key: "Enter", isComposing: true });
    fireEvent.keyDown(name, { key: "Enter", keyCode: 229 });
    expect(calls.filter((call) => call.startsWith("POST"))).toEqual([]);
    expect(name).toHaveValue("修正");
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
      name: "New workspace",
      worktrees: [],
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

describe("Agents (on a narrow screen)", () => {
  beforeEach(narrowScreen);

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
    ).toEqual(["Workspaces", "Agents", "Terminals"]);
  });

  it("keep a tab of another kind in reach, and offer no more of them", async () => {
    open();
    act(() => store().openTab("editor", { ref: "/code/app\nnotes.txt" }));
    act(() => store().openTab("term"));
    render(<SidebarContents />);
    expect(rows("Editor")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "New editor tab" })).toBeNull();
    await userEvent.click(
      (rows("Editor")[0] as HTMLElement).querySelector("button.sb-row") as HTMLElement,
    );
    expect(focusedTab(store())?.kind).toBe("editor");
  });
});

it("lists no agents in a wide window: they are in the Environment tray", () => {
  open();
  render(<SidebarContents />);
  expect(screen.getAllByRole("region").map((region) => region.getAttribute("aria-label"))).toEqual([
    "Workspaces",
    "Terminals",
    "Browsers",
    "Editor",
    "Drawings",
  ]);
  expect(screen.queryByRole("button", { name: "New agent" })).toBeNull();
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

  it("close the phone's drawer, also for the tab that is in front already", async () => {
    open();
    act(() => store().openTab("term"));
    useDrawerStore.setState({ open: true });
    render(<SidebarContents />);
    const terminal = within(screen.getByRole("region", { name: "Terminals" })).getByRole("button", {
      name: "Terminal",
    });
    expect(terminal).toHaveAttribute("aria-current", "true");

    await userEvent.click(terminal);
    expect(useDrawerStore.getState().open).toBe(false);
  });

  it("leave the welcome screen, which is over the tabs without a repository", async () => {
    act(() => store().openTab("term"));
    render(<SidebarContents />);
    expect(useShell.getState().welcomeDismissed).toBe(false);

    await userEvent.click(
      within(screen.getByRole("region", { name: "Terminals" })).getByRole("button", {
        name: "Terminal",
      }),
    );
    expect(useShell.getState().welcomeDismissed).toBe(true);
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
    narrowScreen();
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
    expect(rows("Editor")).toHaveLength(0);
    expect(rows("Drawings")).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: "New editor tab" }));
    await userEvent.click(screen.getByRole("button", { name: "New drawing" }));
    expect(rows("Editor")).toHaveLength(1);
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
    narrowScreen();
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
    narrowScreen();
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

describe("Pull requests", () => {
  const pull = (over: Partial<PullRequest> = {}): PullRequest => ({
    number: 108,
    title: "Sign in with a passkey",
    url: "https://github.com/acme/app/pull/108",
    state: "open",
    draft: false,
    checks: "passing",
    auto_merge: false,
    conflicts: false,
    review: null,
    ...over,
  });

  /** A daemon that knows these pull requests, by worktree path. */
  const withPulls = (pulls: Record<string, PullRequest>, unavailable: string | null = null) =>
    daemon((url) => {
      if (url.pathname !== "/api/worktrees/pulls") return undefined;
      const answer: RepoPulls[] = [
        {
          repo: "r1",
          pulls: Object.entries(pulls).map(([path, value]) => ({
            path,
            branch: "feat/login",
            pull: value,
          })),
          unavailable,
        },
      ];
      return json(answer);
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

  /** Waits until every answer the fake daemon has given was read and acted on. */
  const handled = () =>
    act(async () => {
      await Promise.all(vi.mocked(fetch).mock.results.map((result) => result.value));
      // Reading the body and what follows it take a few turns more.
      for (let turn = 0; turn < 3; turn++) await new Promise((resolve) => setTimeout(resolve, 0));
    });

  it("shows the pull request of a workspace's branch on its row, in one request for all rows", async () => {
    const calls = withPulls({ "/code/app-login": pull() });
    open([MAIN, LOGIN, CART]);
    render(<SidebarContents />);
    const [main, login, cart] = rows("Workspaces") as HTMLElement[];
    const badge = await within(login as HTMLElement).findByText("#108");
    expect(badge.closest(".wt-pr")).toHaveAttribute("data-tone", "ok");
    // It is part of the row, which is a button: not one itself.
    const row = within(login as HTMLElement).getByRole("button", { name: /^feat\/login/ });
    expect(row).toContainElement(badge);
    expect(badge.closest("a, [role=link]")).toBeNull();
    // Said once: the row's name stays its branch and status, and the pull
    // request is in its description, which is also the tooltip.
    expect(row).toHaveAccessibleName(/^feat\/login\s*idle/);
    expect(row).not.toHaveAccessibleName(/pull request|#108|passkey/i);
    expect(row).toHaveAccessibleDescription(
      "/code/app-login\nPull request #108 Sign in with a passkey — checks passing",
    );
    expect(row).toHaveAttribute(
      "title",
      "/code/app-login\nPull request #108 Sign in with a passkey — checks passing",
    );
    expect(badge.closest(".wt-pr")).toHaveAttribute("aria-hidden", "true");
    // The subtitle is still there, before it.
    expect(login?.querySelector(".sb-subline .sb-sub")).toHaveTextContent("idle");

    expect(main).not.toHaveTextContent("#");
    expect(cart).not.toHaveTextContent("#");
    expect(main?.querySelector("button")).toHaveAttribute("title", "/code/app");
    expect(calls.filter((call) => call.startsWith("GET /api/worktrees/pulls"))).toEqual([
      "GET /api/worktrees/pulls",
    ]);
  });

  it("colours the badge by how the pull request is going", async () => {
    withPulls({
      "/code/app": pull({ number: 1, state: "merged" }),
      "/code/app-login": pull({ number: 2, checks: "failing" }),
      "/code/app-cart": pull({ number: 3, draft: true }),
    });
    open([MAIN, LOGIN, CART]);
    render(<SidebarContents />);
    const tone = async (label: string) =>
      (await screen.findByText(label)).closest(".wt-pr")?.getAttribute("data-tone");
    expect(await tone("#1")).toBe("merged");
    expect(await tone("#2")).toBe("danger");
    expect(await tone("#3")).toBe("muted");
    expect(screen.getByRole("button", { name: /^feat\/login/ })).toHaveAccessibleDescription(
      /Pull request #2 Sign in with a passkey — checks failing$/,
    );
  });

  it("says an open pull request set to merge by itself is that, not merging", async () => {
    withPulls({ "/code/app-login": pull({ auto_merge: true, review: "review_required" }) });
    open();
    render(<SidebarContents />);
    const badge = (await screen.findByText("#108")).closest(".wt-pr") as HTMLElement;
    expect(badge).toHaveAttribute("data-tone", "busy");
    // The mark of an open pull request, not of a merge.
    expect(badge.querySelector("svg")).toHaveClass("lucide-git-pull-request");
    expect(badge.querySelector("svg")).not.toHaveClass("lucide-git-merge");
    expect(screen.getByRole("button", { name: /^feat\/login/ })).toHaveAttribute(
      "title",
      "/code/app-login\nPull request #108 Sign in with a passkey — auto-merge on",
    );
    expect(screen.getByRole("button", { name: "Pull request #108 of feat/login" })).toHaveAttribute(
      "title",
      "Pull request #108 (auto-merge on)",
    );
  });

  it("shows the badge and offers nothing to open when the address is not a web page", async () => {
    withPulls({
      "/code/app": pull({ number: 7, url: "javascript:alert(1)" }),
      "/code/app-login": pull({ number: 8, url: "not an address" }),
    });
    const urls = opened();
    open();
    render(<SidebarContents />);
    const [main, login] = rows("Workspaces") as HTMLElement[];
    await within(main as HTMLElement).findByText("#7");
    expect(login).toHaveTextContent("#8");
    expect(screen.queryByRole("button", { name: /^Open pull request/ })).toBeNull();
    // Main has no other action: nothing slides over its row.
    expect(main?.querySelector(".sb-ws-main")).not.toHaveClass("sb-acted");
    expect(login?.querySelector(".sb-ws-main")).not.toHaveClass("sb-acts-3");

    expect(runCommand("workspace.openPull")).toBe(false);
    act(() => store().selectWorkspace("/code/app-login"));
    expect(listCommands().some((command) => command.id === "workspace.openPull")).toBe(false);
    expect(urls).toEqual([]);
  });

  it("leaves out what is not a pull request and draws the rest", async () => {
    daemon((url) =>
      url.pathname === "/api/worktrees/pulls"
        ? json([
            {
              repo: "r1",
              unavailable: null,
              pulls: [
                { path: "/code/app", branch: "main", pull: { ...pull(), title: null } },
                { path: "/code/app-cart", branch: "fix/cart", pull: { number: "3" } },
                { path: "/code/app-login", branch: "feat/login", pull: pull({ title: "" }) },
              ],
            },
          ])
        : undefined,
    );
    open([MAIN, LOGIN, CART]);
    render(<SidebarContents />);
    const [main, login, cart] = rows("Workspaces") as HTMLElement[];
    await within(login as HTMLElement).findByText("#108");
    expect(within(login as HTMLElement).getByRole("button", { name: /^feat/ })).toHaveAttribute(
      "title",
      "/code/app-login\nPull request #108 — checks passing",
    );
    expect(main?.querySelector(".wt-pr")).toBeNull();
    expect(cart?.querySelector(".wt-pr")).toBeNull();
    act(() => store().selectWorkspace("/code/app-login"));
    expect(listCommands().find((command) => command.id === "workspace.openPull")?.title).toBe(
      "Open pull request #108",
    );
  });

  it("opens the pull request from the row's hover action, on main too", async () => {
    withPulls({ "/code/app": pull({ number: 7, url: "https://github.com/acme/app/pull/7" }) });
    const urls = opened();
    open();
    render(<SidebarContents />);
    const [main, login] = rows("Workspaces") as HTMLElement[];
    // Main has no Close and, here, no Reveal: the pull request alone brings the actions.
    expect(main?.querySelector(".sb-ws-main")).not.toHaveClass("sb-acted");
    const action = await screen.findByRole("button", { name: "Pull request #7 of main" });
    expect(main?.querySelector(".sb-ws-main")).toHaveClass("sb-acted");
    expect(main).toContainElement(action);
    expect(action).toHaveAttribute("title", "Pull request #7 (checks passing)");
    expect(within(login as HTMLElement).queryByRole("button", { name: /pull request/ })).toBeNull();

    await userEvent.click(action);
    await userEvent.click(screen.getByRole("menuitem", { name: "Open on GitHub" }));
    expect(urls).toEqual(["https://github.com/acme/app/pull/7"]);
    expect(useShell.getState().activeMain).toBe("browser");
    // Opening it does not select the workspace's row or anything else.
    expect(store().workspaceId).toBe("/code/app");
  });

  it("offers to fix failing checks and address comments while a pull request is open", async () => {
    withPulls({
      "/code/app": pull({ number: 7, state: "merged" }),
      "/code/app-login": pull({ checks: "failing" }),
    });
    const urls = opened();
    open();
    render(<SidebarContents />);
    await userEvent.click(
      await screen.findByRole("button", { name: "Pull request #108 of feat/login" }),
    );
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Open on GitHub",
      "Fix failing checks…",
      "Address comments…",
    ]);
    await userEvent.click(screen.getByRole("menuitem", { name: "Fix failing checks…" }));
    expect(useFeedback.getState().asked).toMatchObject({
      worktree: "/code/app-login",
      kind: "checks",
      pull: { number: 108 },
    });
    // One that is merged opens at once, and has no commands but that.
    await userEvent.click(screen.getByRole("button", { name: "Open pull request #7 of main" }));
    expect(urls).toHaveLength(1);
    expect(runCommand("workspace.fixChecks")).toBe(false);
    expect(runCommand("workspace.addressComments")).toBe(false);

    act(() => store().selectWorkspace("/code/app-login"));
    await act(async () => {
      expect(runCommand("workspace.addressComments")).toBe(true);
    });
    expect(useFeedback.getState().asked?.kind).toBe("comments");
  });

  it('offers "Open pull request" for the selected workspace while it has one', async () => {
    withPulls({ "/code/app-login": pull() });
    const urls = opened();
    open();
    render(<SidebarContents />);
    await screen.findByText("#108");
    // Main is selected and has none.
    expect(runCommand("workspace.openPull")).toBe(false);

    act(() => store().selectWorkspace("/code/app-login"));
    expect(listCommands().find((command) => command.id === "workspace.openPull")?.title).toBe(
      "Open pull request #108: Sign in with a passkey",
    );
    await act(async () => {
      expect(runCommand("workspace.openPull")).toBe(true);
    });
    expect(urls).toEqual(["https://github.com/acme/app/pull/108"]);
  });

  it("shows nothing on a workspace that has no worktree yet", async () => {
    // A draft stands on the main worktree's path, whose branch has a pull request.
    withPulls({ "/code/app": pull({ number: 7 }) });
    open();
    render(<SidebarContents />);
    await screen.findByText("#7");
    act(() => void store().newDraft());
    const [main, , draft] = rows("Workspaces") as HTMLElement[];
    expect(main).toHaveTextContent("#7");
    expect(draft).not.toHaveTextContent("#7");
    expect(within(draft as HTMLElement).queryByRole("button", { name: /pull request/ })).toBeNull();
    // The draft is selected: there is no pull request to open.
    expect(runCommand("workspace.openPull")).toBe(false);
  });

  it("shows nothing, and says nothing, when GitHub cannot be asked or the daemon is older", async () => {
    const calls = withPulls({}, "gh is not installed");
    open();
    const view = render(
      <>
        <SidebarContents />
        <Overlays />
      </>,
    );
    await waitFor(() => expect(calls).toContain("GET /api/worktrees/pulls"));
    await handled();
    expect(document.querySelector(".wt-pr")).toBeNull();
    expect(useOverlays.getState().toasts).toHaveLength(0);
    expect(screen.queryByRole("alert")).toBeNull();
    view.unmount();

    resetPulls();
    const older = daemon((url) =>
      url.pathname === "/api/worktrees/pulls"
        ? json({ code: "not_found", message: "no such route" }, 404)
        : undefined,
    );
    render(
      <>
        <SidebarContents />
        <Overlays />
      </>,
    );
    await waitFor(() => expect(older).toContain("GET /api/worktrees/pulls"));
    await handled();
    expect(document.querySelector(".wt-pr")).toBeNull();
    expect(screen.queryByRole("button", { name: /pull request/ })).toBeNull();
    expect(useOverlays.getState().toasts).toHaveLength(0);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("A workspace that holds several worktrees", () => {
  const MAIN_G: Worktree = { ...MAIN, workspace: "main:r1" };
  const AUTH: Worktree = { ...worktree("/code/app-auth", "auth-rework"), workspace: "ws_a" };
  const SWARM: Worktree = { ...worktree("/code/app-swarm", "swarm-1"), workspace: "ws_a" };
  const SOLO: Worktree = { ...worktree("/code/app-solo", "solo"), workspace: "ws_b" };

  /** The repository as a daemon that keeps groups lists it. */
  const grouped = (
    a: Worktree[] = [AUTH, SWARM],
    b: Worktree[] = [SOLO],
    name: string | null = null,
  ): RepoWorktrees[] => [
    {
      repo: { id: "r1", path: "/code/app", name: "app" },
      worktrees: [MAIN_G, ...a, ...b].map((each) => ({
        ...each,
        workspace: a.includes(each) ? "ws_a" : b.includes(each) ? "ws_b" : "main:r1",
      })),
      error: null,
      workspaces: [
        { id: "main:r1", name: null, worktrees: ["/code/app"], created_ms: 1 },
        ...(a.length ? [{ id: "ws_a", name, worktrees: a.map((w) => w.path), created_ms: 2 }] : []),
        ...(b.length
          ? [{ id: "ws_b", name: null, worktrees: b.map((w) => w.path), created_ms: 3 }]
          : []),
      ],
    },
  ];

  function openGrouped(list = grouped()) {
    store().syncDaemon(list, []);
    store().openRepo("r1");
  }

  const nested = (workspace: string) =>
    within(screen.getByRole("list", { name: `Worktrees of ${workspace}` })).getAllByRole(
      "listitem",
    );

  const withOverlays = () =>
    render(
      <>
        <SidebarContents />
        <Overlays />
      </>,
    );

  /** The workspace's own row, not the nested row of the worktree it shares its branch with. */
  const workspaceButton = (name: string) => {
    const found = screen
      .getAllByRole("button", { name: new RegExp(`^${name}`) })
      .find((button) => button.classList.contains("sb-row-ws"));
    if (!found) throw new Error(`no workspace row ${name}`);
    return found;
  };

  const bodyOf = (init?: RequestInit) => JSON.parse(String(init?.body ?? "null"));

  it("lists its worktrees under its row; a press makes one current and selects the workspace", async () => {
    openGrouped();
    render(<SidebarContents />);
    // Main, the two-worktree workspace, and the one-worktree one, which nests nothing.
    expect(workspaceButton("auth-rework")).toBeInTheDocument();
    expect(nested("auth-rework")).toHaveLength(2);
    expect(screen.queryByRole("list", { name: "Worktrees of solo" })).toBeNull();
    expect(screen.queryByRole("list", { name: "Worktrees of main" })).toBeNull();

    const [auth, swarm] = nested("auth-rework") as HTMLElement[];
    expect(
      within(auth as HTMLElement).getByRole("button", { name: /^auth-rework/ }),
    ).toHaveAttribute("aria-current", "true");
    await userEvent.click(within(swarm as HTMLElement).getByRole("button", { name: /^swarm-1/ }));
    expect(store().workspaceId).toBe("ws_a");
    expect(useShell.getState().activeWorktree).toBe("/code/app-swarm");
    expect(within(swarm as HTMLElement).getByRole("button", { name: /^swarm-1/ })).toHaveAttribute(
      "aria-current",
      "true",
    );
    expect(
      within(auth as HTMLElement).getByRole("button", { name: /^auth-rework/ }),
    ).not.toHaveAttribute("aria-current");
  });

  it("draws each nested worktree's pull request on its own row", async () => {
    daemon((url) =>
      url.pathname === "/api/worktrees/pulls"
        ? json([
            {
              repo: "r1",
              pulls: [
                {
                  path: "/code/app-swarm",
                  branch: "swarm-1",
                  pull: {
                    number: 41,
                    title: "Swarm",
                    url: "https://github.com/acme/app/pull/41",
                    state: "open",
                    draft: false,
                    checks: "passing",
                    auto_merge: false,
                    conflicts: false,
                    review: null,
                  },
                },
              ],
              unavailable: null,
            },
          ] satisfies RepoPulls[])
        : undefined,
    );
    openGrouped();
    render(<SidebarContents />);
    const swarm = nested("auth-rework")[1] as HTMLElement;
    expect(await within(swarm).findByText("#41")).toBeInTheDocument();
    expect(within(swarm).getByRole("button", { name: /^swarm-1/ })).toHaveAttribute(
      "title",
      expect.stringContaining("Pull request #41"),
    );
  });

  it("adds a worktree to a workspace from its row, and makes it the current one", async () => {
    const NEW: Worktree = worktree("/code/app-solo-2", "solo-2");
    let created = false;
    let asked: unknown = null;
    const calls = daemon((url, init) => {
      if (url.pathname !== "/api/worktrees") return undefined;
      if (init?.method === "POST") {
        created = true;
        asked = bodyOf(init);
        return json({ ...NEW, workspace: "ws_b" }, 201);
      }
      return json(grouped([AUTH, SWARM], created ? [SOLO, NEW] : [SOLO]));
    });
    openGrouped();
    render(<SidebarContents />);
    // Not on main: nothing joins main's workspace.
    expect(screen.queryByRole("button", { name: "Add a worktree to main" })).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Add a worktree to solo" }));
    const field = screen.getByRole("textbox", { name: "New worktree in solo" });
    expect(field).toHaveFocus();
    await userEvent.type(field, "solo 2{Enter}");

    await waitFor(() => expect(store().workspaceId).toBe("ws_b"));
    expect(asked).toEqual({ repo: "r1", branch: "solo-2", workspace: "ws_b" });
    expect(calls).toContain("POST /api/worktrees");
    expect(useShell.getState().activeWorktree).toBe("/code/app-solo-2");
    await waitFor(() =>
      expect(screen.queryByRole("textbox", { name: "New worktree in solo" })).toBeNull(),
    );
    expect(nested("solo")).toHaveLength(2);
  });

  it("says why a worktree could not be added and keeps the field; Escape leaves it", async () => {
    let refuse = () => {};
    daemon((url, init) =>
      url.pathname === "/api/worktrees" && init?.method === "POST"
        ? new Promise<Response>((resolve) => {
            refuse = () =>
              resolve(
                json({ code: "invalid", message: "branch solo is checked out already" }, 400),
              );
          })
        : undefined,
    );
    openGrouped();
    render(<SidebarContents />);
    await userEvent.click(screen.getByRole("button", { name: "Add a worktree to solo" }));
    await userEvent.type(
      screen.getByRole("textbox", { name: "New worktree in solo" }),
      "solo{Enter}",
    );
    // Drawn as busy first, as with any daemon that takes a moment.
    expect(await screen.findByText("Creating the worktree…")).toBeInTheDocument();
    await act(async () => refuse());
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "branch solo is checked out already",
    );
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("textbox", { name: "New worktree in solo" })).toBeNull();
    expect(screen.getByRole("button", { name: /^solo/ })).toHaveFocus();
  });

  it("moves a nested worktree to another workspace, or to one of its own", async () => {
    const moves: unknown[] = [];
    daemon((url, init) => {
      // The list stays as it was: the row is there for the second move.
      if (url.pathname === "/api/worktrees") return json(grouped());
      if (url.pathname !== "/api/workspaces/move") return undefined;
      moves.push(bodyOf(init));
      return json({ id: "ws_b", name: null, worktrees: [], created_ms: 3 });
    });
    openGrouped();
    withOverlays();

    const swarm = nested("auth-rework")[1] as HTMLElement;
    await userEvent.click(
      within(swarm).getByRole("button", { name: "Move swarm-1 to another workspace" }),
    );
    const menu = screen.getByRole("menu", { name: "Move swarm-1 to" });
    // The other workspaces and one of its own; never main, never its own.
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["solo", "Own workspace"]);
    expect(within(menu).getAllByRole("menuitem")[0]).toHaveFocus();
    await userEvent.click(within(menu).getByRole("menuitem", { name: "solo" }));
    await waitFor(() =>
      expect(moves).toEqual([{ repo: "r1", path: "/code/app-swarm", workspace: "ws_b" }]),
    );
    expect(screen.queryByRole("menu")).toBeNull();

    await userEvent.click(
      within(swarm).getByRole("button", { name: "Move swarm-1 to another workspace" }),
    );
    await userEvent.click(screen.getByRole("menuitem", { name: "Own workspace" }));
    await waitFor(() => expect(moves).toHaveLength(2));
    expect(moves[1]).toEqual({ repo: "r1", path: "/code/app-swarm", workspace: null });
  });

  it("closes the Move menu on Escape and on a press outside, moving nothing", async () => {
    const calls = daemon();
    openGrouped();
    render(<SidebarContents />);
    const button = screen.getByRole("button", { name: "Move swarm-1 to another workspace" });
    await userEvent.click(button);
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(button).toHaveFocus();
    await userEvent.click(button);
    await userEvent.click(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(calls.some((call) => call.includes("/api/workspaces"))).toBe(false);
  });

  it("says why a move failed", async () => {
    daemon((url) =>
      url.pathname === "/api/workspaces/move"
        ? json({ code: "not_found", message: "no such workspace" }, 404)
        : undefined,
    );
    openGrouped();
    withOverlays();
    await userEvent.click(
      screen.getByRole("button", { name: "Move swarm-1 to another workspace" }),
    );
    await userEvent.click(screen.getByRole("menuitem", { name: "solo" }));
    expect(
      await screen.findByText(/^Could not move swarm-1: no such workspace/),
    ).toBeInTheDocument();
  });

  it("removes one nested worktree after a confirm, leaving the rest of the workspace", async () => {
    let removed = false;
    const calls = daemon((url, init) => {
      if (url.pathname !== "/api/worktrees") return undefined;
      if (init?.method === "DELETE") {
        removed = true;
        return new Response(null, { status: 204 });
      }
      return json(grouped(removed ? [AUTH] : [AUTH, SWARM]));
    });
    openGrouped();
    selectWorktree("/code/app-swarm");
    withOverlays();
    await userEvent.click(screen.getByRole("button", { name: "Remove worktree swarm-1" }));
    const dialog = screen.getByRole("alertdialog", { name: "Remove swarm-1?" });
    expect(dialog).toHaveTextContent("/code/app-swarm");
    await userEvent.click(screen.getByRole("button", { name: "Remove and delete folder" }));
    await waitFor(() =>
      expect(store().workspaces.find((each) => each.id === "ws_a")?.worktrees).toHaveLength(1),
    );
    expect(calls.filter((call) => call.startsWith("DELETE"))).toEqual([
      "DELETE /api/worktrees?repo=r1&path=%2Fcode%2Fapp-swarm&force=false",
    ]);
    // Still in the workspace, now on the worktree that is left.
    expect(store().workspaceId).toBe("ws_a");
    expect(useShell.getState().activeWorktree).toBe("/code/app-auth");
    expect(screen.getByText("Deleted /code/app-swarm")).toBeInTheDocument();
  });

  it("closing it deletes every worktree after one confirm that lists them, with one ask to force", async () => {
    let gone = false;
    const calls = daemon((url, init) => {
      if (url.pathname !== "/api/worktrees") return undefined;
      if (init?.method === "DELETE") {
        if (
          url.searchParams.get("path") === "/code/app-swarm" &&
          url.searchParams.get("force") !== "true"
        ) {
          return json({ code: "invalid", message: "swarm-1 has uncommitted changes" }, 400);
        }
        gone = true;
        return new Response(null, { status: 204 });
      }
      return json(gone ? grouped([]) : grouped());
    });
    openGrouped();
    store().selectWorkspace("ws_a");
    withOverlays();

    await userEvent.click(screen.getByRole("button", { name: "Close workspace auth-rework" }));
    const dialog = screen.getByRole("alertdialog", { name: "Close auth-rework?" });
    expect(dialog).toHaveTextContent("/code/app-auth");
    expect(dialog).toHaveTextContent("/code/app-swarm");
    await userEvent.click(screen.getByRole("button", { name: "Close and delete folders" }));

    const again = await screen.findByRole("alertdialog", { name: "Delete swarm-1 anyway?" });
    expect(again).toHaveTextContent("swarm-1 has uncommitted changes");
    await userEvent.click(screen.getByRole("button", { name: "Delete anyway" }));

    await waitFor(() => expect(store().workspaces.some((each) => each.id === "ws_a")).toBe(false));
    expect(calls.filter((call) => call.startsWith("DELETE"))).toEqual([
      "DELETE /api/worktrees?repo=r1&path=%2Fcode%2Fapp-auth&force=false",
      "DELETE /api/worktrees?repo=r1&path=%2Fcode%2Fapp-swarm&force=false",
      "DELETE /api/worktrees?repo=r1&path=%2Fcode%2Fapp-swarm&force=true",
    ]);
    expect(useOverlays.getState().toasts.map((toast) => toast.text)).toEqual([
      "Deleted 2 worktrees of auth-rework",
    ]);
    expect(store().workspaceId).toBe("main:r1");
  });

  it("closing it keeps what git refused when forcing is declined, and says what was deleted", async () => {
    const calls = daemon((url, init) => {
      if (url.pathname !== "/api/worktrees" || init?.method !== "DELETE") return undefined;
      return url.searchParams.get("path") === "/code/app-swarm"
        ? json({ code: "invalid", message: "swarm-1 has uncommitted changes" }, 400)
        : new Response(null, { status: 204 });
    });
    openGrouped();
    withOverlays();
    await userEvent.click(screen.getByRole("button", { name: "Close workspace auth-rework" }));
    await userEvent.click(screen.getByRole("button", { name: "Close and delete folders" }));
    await screen.findByRole("alertdialog", { name: "Delete swarm-1 anyway?" });
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(useOverlays.getState().toasts.map((toast) => toast.text)).toEqual([
        "Deleted /code/app-auth",
      ]),
    );
    expect(calls.filter((call) => call.includes("force=true"))).toHaveLength(0);
  });

  it("renames on double-click: Enter keeps the name; F2 and an empty name go back to the branch", async () => {
    const names: unknown[] = [];
    let named: string | null = null;
    const calls = daemon((url, init) => {
      if (url.pathname === "/api/workspaces/ws_a" && init?.method === "PATCH") {
        const body = bodyOf(init) as { name: string | null };
        names.push(body);
        named = body.name;
        return json({ id: "ws_a", name: named, worktrees: [], created_ms: 2 });
      }
      if (url.pathname === "/api/worktrees") return json(grouped(undefined, undefined, named));
      return undefined;
    });
    openGrouped();
    render(<SidebarContents />);

    await userEvent.dblClick(workspaceButton("auth-rework"));
    const field = screen.getByRole("textbox", { name: "Name for workspace auth-rework" });
    expect(field).toHaveValue("auth-rework");
    await userEvent.clear(field);
    await userEvent.type(field, "Auth rework{Enter}");
    await waitFor(() => expect(workspaceButton("Auth rework")).toHaveFocus());
    expect(names).toEqual([{ name: "Auth rework" }]);
    expect(store().workspaces.find((each) => each.id === "ws_a")?.name).toBe("Auth rework");

    fireEvent.keyDown(workspaceButton("Auth rework"), { key: "F2" });
    await userEvent.clear(screen.getByRole("textbox", { name: "Name for workspace Auth rework" }));
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(names).toHaveLength(2));
    expect(names[1]).toEqual({ name: null });

    // Escape: nothing is asked of the daemon.
    const before = calls.length;
    await waitFor(() => expect(workspaceButton("auth-rework")).toBeInTheDocument());
    await userEvent.dblClick(workspaceButton("auth-rework"));
    await userEvent.type(screen.getByRole("textbox", { name: /^Name for workspace/ }), "x{Escape}");
    expect(screen.queryByRole("textbox", { name: /^Name for workspace/ })).toBeNull();
    expect(calls.slice(before).some((call) => call.startsWith("PATCH"))).toBe(false);
  });

  it("an older daemon keeps no groups: no Add, Move or rename, and Close deletes the one worktree", async () => {
    open([MAIN, LOGIN, CART]);
    render(<SidebarContents />);
    expect(screen.queryByRole("button", { name: /^Add a worktree/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Move / })).toBeNull();
    await userEvent.dblClick(screen.getByRole("button", { name: /^feat\/login/ }));
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.keyDown(screen.getByRole("button", { name: /^feat\/login/ }), { key: "F2" });
    expect(screen.queryByRole("textbox")).toBeNull();
  });
});
