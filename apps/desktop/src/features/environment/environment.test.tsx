import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useOverlays } from "../../app/overlays";
import { EnvTray } from "../../app/shell/EnvTray";
import { everyTab, resetWorkspace, useWorkspace } from "../../app/workspace/store";
import { setDaemon } from "../../lib/daemon";
import type { DaemonEvent } from "../../lib/events";
import type { ChatSession } from "../agents/chat";
import { useSubagentView } from "../agents/subagent";
import type { Session } from "../agents/types";
import { terminalAgent } from "../attention/testing";
import { useReviewAgainst } from "../editor/open";
import { diffLines, PEEK_LINES } from "./ChangesTab";
import type { Changes, FileChange } from "./changes";
import { agentRows, BUSY_POLL_MS, busyCount, QUIET_POLL_MS, resetEnv } from "./data";
import { fileLook, openFile } from "./FilesTab";

const handlers = new Set<(event: DaemonEvent) => void>();

// The real stream opens a WebSocket; tests never touch the network.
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

interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
}

const calls: Call[] = [];
let routes: Record<string, (call: Call) => unknown> = {};

function file(path: string, more: Partial<FileChange> = {}): FileChange {
  return { path, old_path: null, status: "modified", added: 1, removed: 0, binary: false, ...more };
}

function changesOf(files: FileChange[]): Changes {
  return {
    worktree: "/code/app",
    files,
    totals: {
      files: files.length,
      added: files.reduce((sum, each) => sum + each.added, 0),
      removed: files.reduce((sum, each) => sum + each.removed, 0),
    },
    truncated: false,
  };
}

function chat(more: Partial<ChatSession> = {}): ChatSession {
  return {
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
    started_at_ms: 1,
    updated_at_ms: 1,
    seq: 1,
    ...more,
  };
}

const entry = (path: string, kind: "file" | "dir" = "file") => ({
  name: path.slice(path.lastIndexOf("/") + 1),
  path,
  kind,
  size: 1,
  symlink: false,
});

const TREE: Record<string, ReturnType<typeof entry>[]> = {
  "": [entry("app", "dir"), entry("package.json"), entry("README.md")],
  app: [entry("app/page.tsx"), entry("app/new.tsx")],
};

beforeEach(() => {
  handlers.clear();
  calls.length = 0;
  resetWorkspace();
  useSubagentView.setState({ open: {} });
  resetEnv();
  setDaemon({ url: "http://host:1", token: "secret" });
  routes = {
    "GET /api/fs/tree": (call) => ({
      path: call.query.path ?? "",
      entries: TREE[call.query.path ?? ""] ?? [],
      truncated: false,
    }),
    "GET /api/changes": () => changesOf([]),
    "GET /api/agents/chats": () => [],
    "GET /api/agents/sessions": () => [],
    "GET /api/agents/providers": () => [{ id: "claude", name: "Claude Code" }],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const call: Call = {
        method: init?.method ?? "GET",
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      };
      calls.push(call);
      const route = routes[`${call.method} ${call.path}`];
      if (!route) return new Response(JSON.stringify({ code: "not_found" }), { status: 404 });
      return new Response(JSON.stringify(route(call) ?? null), { status: 200 });
    }),
  );
  useWorkspace.setState({
    repo: { id: "r1", name: "app", path: "/code/app" },
    workspaces: [
      {
        id: "/code/app",
        path: "/code/app",
        branch: "main",
        name: "main",
        worktrees: [],
        harness: null,
        status: "idle",
        main: true,
      },
      {
        id: "/code/app-feature",
        path: "/code/app-feature",
        branch: "feat/login",
        name: "feat/login",
        worktrees: [],
        harness: null,
        status: "idle",
        main: false,
      },
    ],
    workspaceId: "/code/app",
  });
});

const tray = () => within(screen.getByRole("complementary", { name: "Environment" }));
const page = (id: string) => within(document.getElementById(`env-page-${id}`) as HTMLElement);

describe("Environment tray", () => {
  it("shows one tab at a time and keeps the others out of reach", async () => {
    render(<EnvTray shown />);
    expect(tray().getByRole("tab", { name: "Files" })).toHaveAttribute("aria-selected", "true");
    expect(document.getElementById("env-page-files")).toHaveClass("is-on");
    expect(document.getElementById("env-page-changes")).toHaveAttribute("inert");

    await userEvent.click(tray().getByRole("tab", { name: "Changes" }));
    expect(useWorkspace.getState().trayTab).toBe("changes");
    expect(document.getElementById("env-page-changes")).toHaveClass("is-on");
    // The new page comes in from its own side, the old one leaves the other way.
    expect(document.getElementById("env-page-changes")).toHaveAttribute("data-enter");
    expect(document.getElementById("env-page-changes")?.style.getPropertyValue("--env-shift")).toBe(
      "10px",
    );
    expect(document.getElementById("env-page-files")?.style.getPropertyValue("--env-shift")).toBe(
      "-10px",
    );
    expect(document.getElementById("env-page-files")).toHaveAttribute("inert");
  });

  it("moves between tabs with the arrow keys", async () => {
    render(<EnvTray shown />);
    tray().getByRole("tab", { name: "Files" }).focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(tray().getByRole("tab", { name: "Agents" })).toHaveFocus();
    expect(useWorkspace.getState().trayTab).toBe("agents");
    await userEvent.keyboard("{ArrowLeft}{ArrowLeft}");
    expect(useWorkspace.getState().trayTab).toBe("changes");
  });

  it("asks for nothing about the worktree's changes while it is off screen", async () => {
    render(<EnvTray shown={false} />);
    await waitFor(() => expect(calls.some((call) => call.path === "/api/agents/chats")).toBe(true));
    expect(calls.some((call) => call.path === "/api/changes")).toBe(false);
    expect(calls.some((call) => call.path === "/api/fs/tree")).toBe(false);
    expect(screen.queryByRole("complementary", { name: "Environment" })).not.toBeInTheDocument();
  });
});

describe("Files", () => {
  it("lists the workspace's files and a folder's once it is opened", async () => {
    render(<EnvTray shown />);
    const files = page("files");
    const folder = await files.findByRole("button", { name: "app" });
    expect(folder).toHaveAttribute("aria-expanded", "false");
    expect(files.getByRole("button", { name: "package.json" })).toBeInTheDocument();
    expect(calls.filter((call) => call.path === "/api/fs/tree")).toHaveLength(1);
    expect(calls.find((call) => call.path === "/api/fs/tree")?.query.root).toBe("/code/app");

    await userEvent.click(folder);
    expect(folder).toHaveAttribute("aria-expanded", "true");
    expect(await files.findByRole("button", { name: "page.tsx" })).toBeInTheDocument();
    expect(calls.filter((call) => call.path === "/api/fs/tree").at(-1)?.query.path).toBe("app");

    // Closing folds what is there: the rows stay, out of reach.
    await userEvent.click(folder);
    expect(folder).toHaveAttribute("aria-expanded", "false");
    expect(folder.parentElement?.querySelector(".env-kids")).toHaveAttribute("inert");
  });

  it("adds files dropped on a folder, and at the top of an empty worktree", async () => {
    const drop = {
      dataTransfer: { types: ["Files"], files: [new File(["x"], "a.png")], items: [] },
    };
    routes["POST /api/fs/add"] = (call) => ({ path: call.query.path, size: 1, modified_ms: 1 });
    const { unmount } = render(<EnvTray shown />);
    fireEvent.drop(await page("files").findByRole("button", { name: "app" }), drop);
    expect(await page("files").findByRole("button", { name: "page.tsx" })).toBeInTheDocument();
    const added = () => calls.filter((call) => call.path === "/api/fs/add").at(-1)?.query;
    expect(added()).toEqual({ root: "/code/app", path: "app/a.png" });
    unmount();

    routes["GET /api/fs/tree"] = () => ({ path: "", entries: [], truncated: false });
    render(<EnvTray shown />);
    fireEvent.drop(await page("files").findByText("No files"), drop);
    await waitFor(() => expect(added()).toEqual({ root: "/code/app", path: "a.png" }));
  });

  it("marks what is uncommitted: files, and the folders that hold them", async () => {
    routes["GET /api/changes"] = () =>
      changesOf([file("app/page.tsx"), file("app/new.tsx", { status: "untracked" })]);
    render(<EnvTray shown />);
    const files = page("files");
    const folder = await files.findByRole("button", { name: "app" });
    await waitFor(() => expect(folder.querySelector(".env-dot")).toHaveClass("is-on"));
    expect(
      files.getByRole("button", { name: "README.md" }).querySelector(".env-dot"),
    ).not.toHaveClass("is-on");

    await userEvent.click(folder);
    const edited = await files.findByRole("button", { name: "page.tsx, modified" });
    expect(edited.querySelector(".env-dot")).toHaveClass("is-on");
    expect(edited.querySelector(".env-dot")).not.toHaveClass("is-new");
    const added = files.getByRole("button", { name: "new.tsx, untracked" });
    expect(added.querySelector(".env-dot")).toHaveClass("is-on", "is-new");
  });

  it("opens a file in an editor tab named by its path, and tells the editor", async () => {
    const opened: string[] = [];
    const onOpen = (event: Event) => opened.push((event as CustomEvent).detail.path);
    window.addEventListener("workspace:open-file", onOpen);
    render(<EnvTray shown />);
    const files = page("files");
    await userEvent.click(await files.findByRole("button", { name: "README.md" }));

    const state = useWorkspace.getState();
    const tab = state.panes.flatMap((pane) => pane.tabs).find((each) => each.kind === "editor");
    expect(tab).toMatchObject({ kind: "editor", ref: "README.md" });
    await waitFor(() => expect(opened).toEqual(["/code/app/README.md"]));
    expect(files.getByRole("button", { name: "README.md" })).toHaveAttribute(
      "aria-current",
      "true",
    );

    // The same file again jumps to its tab.
    await userEvent.click(files.getByRole("button", { name: "README.md" }));
    const editors = useWorkspace
      .getState()
      .panes.flatMap((pane) => pane.tabs)
      .filter((each) => each.kind === "editor");
    expect(editors).toHaveLength(1);
    window.removeEventListener("workspace:open-file", onOpen);
  });

  it("says why a folder could not be listed, and when it was not listed whole", async () => {
    const list = routes["GET /api/fs/tree"] as (call: Call) => object;
    routes["GET /api/fs/tree"] = (call) => {
      if (call.query.path === "app") throw new Error("permission denied");
      return { ...list(call), truncated: true };
    };
    render(<EnvTray shown />);
    const files = page("files");
    await userEvent.click(await files.findByRole("button", { name: "app" }));
    expect(await files.findByRole("alert")).toHaveTextContent("permission denied");
    expect(files.getByRole("button", { name: "README.md" })).toBeInTheDocument();
    expect(files.getByText("More files not shown")).toBeInTheDocument();
  });

  it("tries a folder that could not be listed again when it is opened again", async () => {
    const list = routes["GET /api/fs/tree"] as (call: Call) => object;
    routes["GET /api/fs/tree"] = (call) => {
      if (call.query.path === "app") throw new Error("permission denied");
      return list(call);
    };
    render(<EnvTray shown />);
    const files = page("files");
    const folder = await files.findByRole("button", { name: "app" });
    await userEvent.click(folder);
    await files.findByRole("alert");

    routes["GET /api/fs/tree"] = list;
    await userEvent.click(folder);
    await userEvent.click(folder);
    expect(await files.findByRole("button", { name: "page.tsx" })).toBeInTheDocument();
    expect(files.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("says so when the workspace is empty", async () => {
    routes["GET /api/fs/tree"] = () => ({ path: "", entries: [], truncated: false });
    render(<EnvTray shown />);
    expect(await page("files").findByText("No files")).toBeInTheDocument();
  });

  it("closes the Environment menu when a file opens, and not for a folder", async () => {
    render(<EnvTray shown menu />);
    act(() => useWorkspace.getState().setTrayMenuOpen(true));
    const files = page("files");
    await userEvent.click(await files.findByRole("button", { name: "app" }));
    expect(useWorkspace.getState().trayMenuOpen).toBe(true);
    await userEvent.click(files.getByRole("button", { name: "README.md" }));
    expect(useWorkspace.getState().trayMenuOpen).toBe(false);
  });

  it("opens a diagram as a drawing, not as its JSON", () => {
    act(() => openFile("/code/app", "diagrams/flow.excalidraw"));
    const tabs = () => useWorkspace.getState().panes.flatMap((pane) => pane.tabs);
    expect(tabs().find((each) => each.kind === "draw")).toMatchObject({
      ref: "diagrams/flow.excalidraw",
    });
    expect(tabs().some((each) => each.kind === "editor")).toBe(false);

    // Only what the Diagrams tab lists: the same extension elsewhere is a file.
    act(() => openFile("/code/app", "docs/old.excalidraw"));
    expect(tabs().find((each) => each.kind === "editor")).toMatchObject({
      ref: "docs/old.excalidraw",
    });
  });

  it("lists the tree again when files appear, and starts closed in another workspace", async () => {
    render(<EnvTray shown />);
    const files = page("files");
    await files.findByRole("button", { name: "README.md" });
    TREE[""] = [...(TREE[""] ?? []), entry("notes.txt")];
    routes["GET /api/changes"] = () => changesOf([file("notes.txt", { status: "untracked" })]);
    emit("worktrees", "changed", { repo: "r1" });
    expect(await files.findByRole("button", { name: "notes.txt, untracked" })).toBeInTheDocument();
    TREE[""] = TREE[""].slice(0, 3);

    act(() => useWorkspace.getState().selectWorkspace("/code/app-feature"));
    await waitFor(() =>
      expect(calls.filter((call) => call.path === "/api/fs/tree").at(-1)?.query.root).toBe(
        "/code/app-feature",
      ),
    );
  });
});

describe("Changes", () => {
  beforeEach(() => {
    useWorkspace.setState({ trayTab: "changes" });
    routes["GET /api/changes"] = () =>
      changesOf([
        file("app/checkout/page.tsx", { added: 12, removed: 3 }),
        file("logo.png", { binary: true, added: 0, removed: 0, status: "untracked" }),
      ]);
    routes["GET /api/changes/diff"] = (call) => ({
      path: call.query.path,
      diff:
        "diff --git a/app/checkout/page.tsx b/app/checkout/page.tsx\nindex 1..2 100644\n" +
        "--- a/app/checkout/page.tsx\n+++ b/app/checkout/page.tsx\n@@ -1,3 +1,3 @@ export\n" +
        " keep\n-old line\n+new line\n",
      binary: call.query.path === "logo.png",
      truncated: false,
    });
  });

  it("says how much changed, with one row per file", async () => {
    render(<EnvTray shown />);
    const changes = page("changes");
    expect(await changes.findByText("2 files changed")).toBeInTheDocument();
    // Once in the total, once on the row.
    expect(changes.getAllByText("+12")).toHaveLength(2);
    expect(changes.getAllByText("\u22123")).toHaveLength(2);
    const row = changes.getByRole("button", { name: /page\.tsx/ });
    expect(row).toHaveTextContent("app/checkout");
    expect(changes.getByRole("button", { name: /logo\.png/ })).toHaveTextContent("binary");
    expect(calls.find((call) => call.path === "/api/changes")?.query.worktree).toBe("/code/app");
  });

  it("shows a file's diff under its row", async () => {
    render(<EnvTray shown />);
    const changes = page("changes");
    const row = await changes.findByRole("button", { name: /page\.tsx/ });
    expect(row).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(row);
    expect(row).toHaveAttribute("aria-expanded", "true");
    const diff = within(
      await changes.findByRole("group", { name: "Diff of app/checkout/page.tsx" }),
    );
    expect(await diff.findByText("+ new line")).toHaveClass("env-line", "is-add");
    expect(diff.getByText("- old line")).toHaveClass("is-del");
    expect(diff.queryByText(/diff --git/)).not.toBeInTheDocument();
    expect(calls.find((call) => call.path === "/api/changes/diff")?.query).toMatchObject({
      worktree: "/code/app",
      path: "app/checkout/page.tsx",
    });
  });

  describe("a diff with no lines to show", () => {
    const answer = (more: Record<string, unknown>) => {
      routes["GET /api/changes/diff"] = (call) => ({
        path: call.query.path,
        diff: "",
        binary: false,
        truncated: false,
        ...more,
      });
    };
    async function peek(name: RegExp) {
      render(<EnvTray shown />);
      const changes = page("changes");
      await userEvent.click(await changes.findByRole("button", { name }));
      return changes;
    }

    it("says the file is binary", async () => {
      answer({ binary: true });
      expect(await (await peek(/logo\.png/)).findByText("Binary file")).toBeInTheDocument();
    });

    it("says nothing in the text changed, as for a file whose mode did", async () => {
      answer({});
      expect(await (await peek(/page\.tsx/)).findByText("No text changes")).toBeInTheDocument();
    });

    it("says why the diff could not be read", async () => {
      routes["GET /api/changes/diff"] = () => {
        throw new Error("the daemon went away");
      };
      expect(await (await peek(/page\.tsx/)).findByText("the daemon went away")).toBeVisible();
    });
  });

  it("says when a diff was cut, by the tray or by the daemon", async () => {
    const lines = (count: number) =>
      `@@ -0,0 +1,${count} @@\n${Array.from({ length: count }, (_, at) => `+line ${at}\n`).join("")}`;
    routes["GET /api/changes/diff"] = (call) => ({
      path: call.query.path,
      diff: lines(call.query.path === "logo.png" ? 2 : PEEK_LINES + 9),
      binary: false,
      truncated: call.query.path === "logo.png",
    });
    render(<EnvTray shown />);
    const changes = page("changes");
    await userEvent.click(await changes.findByRole("button", { name: /page\.tsx/ }));
    // The hunk's header is one of the lines shown.
    expect(await changes.findByText("10 more lines")).toBeInTheDocument();
    await userEvent.click(changes.getByRole("button", { name: /logo\.png/ }));
    expect(await changes.findByText("More not shown")).toBeInTheDocument();
  });

  it("names a moved file's old place, and says when there are more files than listed", async () => {
    routes["GET /api/changes"] = () => ({
      ...changesOf([file("app/cart.tsx", { status: "renamed", old_path: "app/basket.tsx" })]),
      truncated: true,
    });
    render(<EnvTray shown />);
    const changes = page("changes");
    expect(await changes.findByRole("button", { name: /cart\.tsx/ })).toHaveAttribute(
      "title",
      "app/basket.tsx → app/cart.tsx",
    );
    expect(document.querySelector(".env-total")).toHaveTextContent("1+ file changed");
  });

  describe("asking on its own", () => {
    const asked = () => calls.filter((call) => call.path === "/api/changes").length;
    const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("asks now and then, and more often while an agent works here", async () => {
      const view = render(<EnvTray shown />);
      await wait(0);
      expect(asked()).toBe(1);
      await wait(QUIET_POLL_MS - 1);
      expect(asked()).toBe(1);
      await wait(1);
      expect(asked()).toBe(2);

      emit("agent_chat", "session", chat({ status: "working", seq: 9 }));
      await wait(1000);
      expect(asked()).toBe(3);
      await wait(BUSY_POLL_MS);
      expect(asked()).toBe(4);

      view.unmount();
      await wait(QUIET_POLL_MS * 2);
      expect(asked()).toBe(4);
    });

    it("keeps what it shows when the daemon cannot say, or says something else", async () => {
      render(<EnvTray shown />);
      await wait(0);
      const changes = page("changes");
      expect(changes.getByText("2 files changed")).toBeInTheDocument();
      for (const reply of [
        () => {
          throw new Error("gone");
        },
        () => ({ hello: "from a proxy" }),
      ]) {
        const before = asked();
        routes["GET /api/changes"] = reply;
        emit("terminal", "exited", { id: "t1" });
        await wait(1000);
        expect(asked()).toBe(before + 1);
        expect(changes.getByText("2 files changed")).toBeInTheDocument();
      }
    });

    it("does not ask while the window is hidden, and does at once when it is back", async () => {
      const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      render(<EnvTray shown />);
      await wait(0);
      const before = asked();
      await wait(QUIET_POLL_MS * 2);
      window.dispatchEvent(new Event("focus"));
      await wait(1000);
      expect(asked()).toBe(before);

      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
      await wait(1000);
      // Both arrive together: one question.
      expect(asked()).toBe(before + 1);
    });
  });

  it("opens the review of the worktree in a tab with Review changes, once", async () => {
    render(<EnvTray shown />);
    const changes = page("changes");
    const review = await changes.findByRole("button", { name: "Review changes" });
    const reviews = () =>
      useWorkspace
        .getState()
        .panes.flatMap((pane) => pane.tabs.map((tab) => ({ tab, pane })))
        .filter(({ tab }) => tab.kind === "editor");
    await userEvent.click(review);
    expect(reviews().map(({ tab }) => tab.ref)).toEqual(["review:/code/app"]);
    expect(reviews()[0]?.pane.active).toBe(reviews()[0]?.tab.id);
    // The tray's rows stay as they were: the diffs are in the tab.
    expect(changes.getByRole("button", { name: /page\.tsx/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(review).not.toHaveAttribute("aria-pressed");

    // Again, with another tab in front: the same tab comes back, not a second one.
    act(() => useWorkspace.getState().openTab("term", { fresh: true }));
    await userEvent.click(review);
    expect(reviews()).toHaveLength(1);
    expect(reviews()[0]?.pane.active).toBe(reviews()[0]?.tab.id);

    // Another workspace has a review of its own.
    act(() => useWorkspace.getState().selectWorkspace("/code/app-feature"));
    await userEvent.click(await changes.findByRole("button", { name: "Review changes" }));
    // In its own stage; the first workspace's review waits in its.
    expect(reviews().map(({ tab }) => tab.ref)).toEqual(["review:/code/app-feature"]);
    expect(
      everyTab(useWorkspace.getState())
        .filter((tab) => tab.kind === "editor")
        .map((tab) => tab.ref),
    ).toEqual(["review:/code/app-feature", "review:/code/app"]);
  });

  it("closes the Environment menu once the review is open, and not for a peek", async () => {
    render(<EnvTray shown menu />);
    act(() => useWorkspace.getState().setTrayMenuOpen(true));
    const changes = page("changes");
    await userEvent.click(await changes.findByRole("button", { name: /page\.tsx/ }));
    expect(useWorkspace.getState().trayMenuOpen).toBe(true);
    await userEvent.click(changes.getByRole("button", { name: "Review changes" }));
    expect(useWorkspace.getState().trayMenuOpen).toBe(false);
  });

  it("offers the branch when nothing is uncommitted, but not in the repository's own checkout", async () => {
    routes["GET /api/changes"] = () => changesOf([]);
    render(<EnvTray shown />);
    const changes = page("changes");
    await changes.findByText("No changes");
    expect(changes.queryByRole("button", { name: "Review branch" })).toBeNull();

    act(() => useWorkspace.getState().selectWorkspace("/code/app-feature"));
    await userEvent.click(await changes.findByRole("button", { name: "Review branch" }));
    expect(useReviewAgainst.getState()["/code/app-feature"]).toBe("branch");
    expect(
      useWorkspace.getState().panes.flatMap((pane) => pane.tabs.map((tab) => tab.ref)),
    ).toContain("review:/code/app-feature");
  });

  it("asks again when an agent's turn ends, and lets a row that is gone fold away", async () => {
    render(<EnvTray shown />);
    const changes = page("changes");
    await changes.findByText("2 files changed");
    routes["GET /api/changes"] = () =>
      changesOf([file("app/checkout/page.tsx", { added: 20, removed: 3 })]);
    emit("agent_chat", "session", chat({ status: "done", seq: 9 }));
    expect(await changes.findByText("1 file changed")).toBeInTheDocument();
    expect(changes.getAllByText("+20").length).toBeGreaterThan(0);
    // Still drawn, folded shut, while it leaves; then dropped.
    const gone = changes.getByText("logo.png").closest(".env-cwrap");
    expect(gone).toHaveAttribute("inert");
    await waitFor(() => expect(changes.queryByText("logo.png")).not.toBeInTheDocument());
  });

  it("asks again for a chat whose home is this worktree, however the path is spelled", async () => {
    render(<EnvTray shown />);
    const changes = page("changes");
    await changes.findByText("2 files changed");
    routes["GET /api/changes"] = () => changesOf([file("app/page.tsx")]);
    // Started elsewhere, working here; the daemon ends the path with a slash.
    emit("agent_chat", "session", {
      ...chat({ worktree: "/code/other", seq: 9 }),
      home: "/code/app/",
    });
    expect(await changes.findByText("1 file changed")).toBeInTheDocument();
  });

  it("says so when nothing changed", async () => {
    routes["GET /api/changes"] = () => changesOf([]);
    render(<EnvTray shown />);
    expect(await page("changes").findByText("No changes")).toBeInTheDocument();
    expect(
      page("changes").getByRole("button", { name: "Review changes", hidden: true }),
    ).toBeInTheDocument();
  });
});

describe("Agents", () => {
  beforeEach(() => {
    useWorkspace.setState({ trayTab: "agents" });
  });

  it("closes the Environment menu when an agent is shown or started", async () => {
    routes["GET /api/agents/chats"] = () => [chat({ title: "Fix login" })];
    const { container } = render(<EnvTray shown menu />);
    const menu = () => useWorkspace.getState().trayMenuOpen;
    act(() => useWorkspace.getState().setTrayMenuOpen(true));
    await waitFor(() => expect(container.querySelector(".env-amain")).not.toBeNull());
    await userEvent.click(container.querySelector(".env-amain") as HTMLElement);
    expect(menu()).toBe(false);
    act(() => useWorkspace.getState().setTrayMenuOpen(true));
    await userEvent.click(page("agents").getByRole("button", { name: "New agent" }));
    expect(menu()).toBe(false);
  });

  it("lists the workspace's agents with their sub-agents, and counts the busy ones", async () => {
    routes["GET /api/agents/chats"] = () => [
      chat({
        subagents: [
          { item_id: "i1", name: "Explore", description: null, status: "done" },
          { item_id: "i2", name: "test-runner", description: null, status: "running" },
        ],
      }),
      chat({ id: "c2", worktree: "/code/app-feature" }),
    ];
    routes["GET /api/agents/sessions"] = () => [
      {
        id: "s1",
        provider: "codex",
        worktree: "/code/app",
        terminal_id: "t1",
        title: "",
        status: "running",
        exit_code: null,
        started_at_ms: 1,
      },
      {
        // Ended, and no tab shows it: history, not listed.
        id: "s0",
        provider: "gemini",
        worktree: "/code/app",
        terminal_id: "t0",
        title: "",
        status: "finished",
        exit_code: 0,
        started_at_ms: 0,
      },
    ];
    render(<EnvTray shown />);
    const agents = page("agents");
    expect(await agents.findByRole("button", { name: "Claude Code, working" })).toBeInTheDocument();
    const subs = within(agents.getByRole("list", { name: "Sub-agents of Claude Code" }));
    expect(subs.getByText("Explore").closest(".env-sub")).toHaveAttribute("data-status", "done");
    expect(subs.getByText("test-runner").closest(".env-sub")).toHaveAttribute(
      "data-status",
      "working",
    );
    // The terminal agent is a plain row; the other workspace's chat is not here.
    expect(agents.getByRole("button", { name: "codex, working" })).toBeInTheDocument();
    expect(agents.queryByRole("button", { name: /gemini/ })).toBeNull();
    expect(agents.getAllByRole("button", { name: /^(?!Close ).*Claude Code/ })).toHaveLength(2);
    expect(tray().getByRole("tab", { name: "Agents2" })).toBeInTheDocument();

    // A sub-agent is a button: it shows the sub-agent in the agent's tab.
    await userEvent.click(subs.getByRole("button", { name: "test-runner, working" }));
    expect(useSubagentView.getState().open).toEqual({ c1: "i2" });
    const state = useWorkspace.getState();
    expect(state.panes.flatMap((pane) => pane.tabs).some((tab) => tab.ref === "c1")).toBe(true);
    expect(subs.getByRole("button", { name: "test-runner, working" })).toHaveAttribute(
      "aria-current",
      "true",
    );

    await userEvent.click(agents.getByRole("button", { name: "Sub-agents of Claude Code" }));
    expect(agents.getByRole("button", { name: "Sub-agents of Claude Code" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("lets a waiting agent be answered in place", async () => {
    routes["GET /api/agents/chats"] = () => [
      chat({
        status: "needs",
        pending: [
          {
            request_id: "r1",
            item_id: "i9",
            tool: "Bash",
            kind: "command",
            target: "npm test",
            at_ms: 1,
          },
        ],
      }),
    ];
    routes["POST /api/agents/chats/c1/permissions/r1"] = () => null;
    render(<EnvTray shown />);
    const agents = page("agents");
    expect(await agents.findByRole("button", { name: "Claude Code, needs you" })).toHaveTextContent(
      "Needs you",
    );
    expect(agents.getByText("npm test")).toBeInTheDocument();
    await userEvent.click(agents.getByRole("button", { name: "Allow Claude Code: npm test" }));
    await waitFor(() =>
      expect(calls.find((call) => call.method === "POST")).toMatchObject({
        path: "/api/agents/chats/c1/permissions/r1",
        body: { decision: "allow" },
      }),
    );

    // The daemon says it went on working: the request folds away.
    emit("agent_chat", "session", chat({ status: "working", seq: 5 }));
    expect(agents.getByRole("button", { name: "Claude Code, working" })).toBeInTheDocument();
    expect(agents.getByText("npm test").closest(".env-ask")).toHaveAttribute("inert");
    expect(tray().getByRole("tab", { name: "Agents1" })).toBeInTheDocument();
  });

  it("denies too", async () => {
    routes["GET /api/agents/chats"] = () => [
      chat({
        status: "needs",
        pending: [
          { request_id: "r2", item_id: "i9", tool: "Write", kind: "other", target: null, at_ms: 1 },
        ],
      }),
    ];
    routes["POST /api/agents/chats/c1/permissions/r2"] = () => null;
    render(<EnvTray shown />);
    await userEvent.click(
      await page("agents").findByRole("button", { name: "Deny Claude Code: Write" }),
    );
    await waitFor(() =>
      expect(calls.find((call) => call.method === "POST")?.body).toEqual({ decision: "deny" }),
    );
  });

  it("says so when an answer did not reach the agent, but not when it was answered elsewhere", async () => {
    useOverlays.setState({ toasts: [] });
    routes["GET /api/agents/chats"] = () => [
      chat({
        status: "needs",
        pending: [
          {
            request_id: "r3",
            item_id: "i9",
            tool: "Bash",
            kind: "command",
            target: "ls",
            at_ms: 1,
          },
        ],
      }),
    ];
    const toasts = () => useOverlays.getState().toasts.map((toast) => toast.text);
    const answers = () => calls.filter((call) => call.method === "POST").length;
    render(<EnvTray shown />);
    const allow = await page("agents").findByRole("button", { name: "Allow Claude Code: ls" });

    // No route: the fake daemon answers not_found, as for a request that is gone.
    await userEvent.click(allow);
    await waitFor(() => expect(allow).toBeEnabled());
    expect(answers()).toBe(1);
    expect(toasts()).toEqual([]);

    routes["POST /api/agents/chats/c1/permissions/r3"] = () => {
      throw new Error("the daemon went away");
    };
    await userEvent.click(allow);
    await waitFor(() => expect(toasts()).toEqual(["the daemon went away"]));
    // It can be tried again.
    await waitFor(() => expect(allow).toBeEnabled());
  });

  it("shows the chat instead of Allow when it cannot show all that is asked", async () => {
    const request = { request_id: "r4", item_id: "i9", at_ms: 1 };
    routes["GET /api/agents/chats"] = () => [
      chat({
        status: "needs",
        pending: [
          {
            ...request,
            tool: "Bash",
            kind: "command",
            target: "echo a",
            detail: { type: "command", text: "echo a; rm x" },
          },
        ],
      }),
    ];
    render(<EnvTray shown />);
    act(() => {
      useWorkspace.getState().openTab("term");
    });
    const agents = page("agents");
    const show = await agents.findByRole("button", {
      name: "Show Claude Code's request in its chat",
    });
    expect(agents.queryByRole("button", { name: /^Allow/ })).toBeNull();
    expect(agents.getByRole("button", { name: "Deny Claude Code: echo a" })).toBeInTheDocument();
    expect(agents.getByText(/There is more to it/)).toBeInTheDocument();
    await userEvent.click(show);
    const pane = useWorkspace.getState().panes[0];
    expect(pane?.tabs.find((tab) => tab.id === pane.active)?.kind).toBe("agent");
  });

  it("shows the agent's tab on a click", async () => {
    routes["GET /api/agents/chats"] = () => [chat()];
    render(<EnvTray shown />);
    act(() => {
      useWorkspace.getState().openTab("term");
    });
    const before = useWorkspace.getState();
    const agentTab = before.panes.flatMap((pane) => pane.tabs).find((tab) => tab.kind === "agent");
    expect(before.panes[0]?.active).not.toBe(agentTab?.id);

    await userEvent.click(
      await page("agents").findByRole("button", { name: /^(?!Close ).*Claude Code/ }),
    );
    const after = useWorkspace.getState();
    expect(after.panes[0]?.active).toBe(agentTab?.id);
    expect(
      after.panes.flatMap((pane) => pane.tabs).filter((tab) => tab.kind === "agent"),
    ).toHaveLength(1);
  });

  it("opens a chat that no tab shows in a tab of its own", async () => {
    routes["GET /api/agents/chats"] = () => [
      chat({ title: "First" }),
      chat({ id: "c2", title: "Second" }),
    ];
    render(<EnvTray shown />);
    const agents = () =>
      useWorkspace
        .getState()
        .panes.flatMap((pane) => pane.tabs)
        .filter((tab) => tab.kind === "agent");
    act(() => useWorkspace.getState().updateTab(agents()[0]?.id ?? "", { ref: "c1" }));

    const rows = await page("agents").findAllByRole("button", { name: /^(?!Close ).*Claude Code/ });
    await userEvent.click(rows[1] as HTMLElement);
    expect(agents().map((tab) => tab.ref)).toEqual(["c1", "c2"]);
    const state = useWorkspace.getState();
    expect(state.panes[0]?.active).toBe(agents()[1]?.id);

    // Its row again is the same tab; the first one's row goes back to the first.
    await userEvent.click(rows[0] as HTMLElement);
    expect(agents()).toHaveLength(2);
    expect(useWorkspace.getState().panes[0]?.active).toBe(agents()[0]?.id);
  });

  it("says so when the workspace has no agent", async () => {
    render(<EnvTray shown />);
    expect(await page("agents").findByText("No agents")).toBeInTheDocument();
    expect(tray().getByRole("tab", { name: "Agents" })).toBeInTheDocument();
  });
});

describe("helpers", () => {
  it("keeps a diff's hunks and drops git's header", () => {
    const { lines, more } = diffLines(
      "diff --git a/x b/x\nnew file mode 100644\n--- /dev/null\n+++ b/x\n@@ -0,0 +1,3 @@\n+one\n+two\n+three\n\\ No newline at end of file\n",
      2,
    );
    expect(lines).toEqual([
      { sign: "@", text: "-0,0 +1,3" },
      { sign: "+", text: "one" },
    ]);
    expect(more).toBe(2);
    expect(diffLines("")).toEqual({ lines: [], more: 0 });
  });

  it("counts a chat as working while its sub-agent goes on after the turn", () => {
    const row = (status: ChatSession["status"]) =>
      agentRows(
        {
          chats: [chat({ status, still_working: true, worktree: "/code/app" })],
          sessions: [],
          providers: {},
        },
        { path: "/code/app" },
      );
    expect(row("done")[0]?.status).toBe("working");
    expect(busyCount(row("done"))).toBe(1);
    expect(row("needs")[0]?.status).toBe("needs");
  });

  it("turns chats and terminal sessions into rows", () => {
    const rows = agentRows(
      {
        chats: [
          chat({ status: "needs", worktree: "/code/app/" }),
          chat({ id: "x", worktree: "/else" }),
        ],
        sessions: [
          {
            id: "s1",
            provider: "codex",
            worktree: "/code/app",
            terminal_id: "t",
            title: "",
            status: "running",
            exit_code: null,
            started_at_ms: 1,
          },
        ],
        providers: { claude: "Claude Code" },
      },
      { path: "/code/app" },
    );
    expect(rows.map((row) => [row.key, row.name, row.status])).toEqual([
      ["chat:c1", "Claude Code", "needs"],
      ["term:s1", "codex", "working"],
    ]);
    expect(busyCount(rows)).toBe(2);
  });

  it("gives a terminal agent the status it reports itself", () => {
    const statusOf = (session: Session) =>
      agentRows({ chats: [], sessions: [session], providers: {} }, { path: "/code/app-login" })[0]
        ?.status;
    expect(statusOf(terminalAgent())).toBe("working");
    for (const state of ["needs", "idle", "done", "failed"] as const) {
      expect(statusOf(terminalAgent({ state }))).toBe(state);
    }
  });

  it("lists only the agents of now: an ended one only while a tab shows it", () => {
    const state = {
      chats: [
        chat({ id: "live", status: "idle" }),
        chat({ id: "old", status: "done", running: false }),
        chat({ id: "asleep", status: "done", running: false, asleep: true }),
        chat({ id: "shown", status: "failed", running: false }),
      ],
      sessions: [
        {
          id: "s-old",
          provider: "codex",
          worktree: "/code/app",
          terminal_id: "t",
          title: "",
          status: "finished" as const,
          exit_code: 0,
          started_at_ms: 1,
        },
      ],
      providers: {},
    };
    const keys = (open?: Set<string>) =>
      agentRows(state, { path: "/code/app" }, open)
        .map((row) => row.key)
        .sort();
    expect(keys()).toEqual(["chat:asleep", "chat:live"]);
    expect(keys(new Set(["shown", "s-old"]))).toEqual([
      "chat:asleep",
      "chat:live",
      "chat:shown",
      "term:s-old",
    ]);
  });

  it("names a chat by its title, and lists the chat started last first", () => {
    const rows = agentRows(
      {
        chats: [
          chat({ id: "old", title: "Fix the redirect", started_at_ms: 10, updated_at_ms: 99 }),
          chat({ id: "new", title: "Add the login page", started_at_ms: 20 }),
          // A title that only repeats the harness says nothing.
          chat({ id: "bare", title: "Claude Code", started_at_ms: 5 }),
        ],
        sessions: [],
        providers: { claude: "Claude Code" },
      },
      { path: "/code/app" },
    );
    expect(rows.map((row) => [row.id, row.name, row.title])).toEqual([
      ["new", "Claude Code", "Add the login page"],
      ["old", "Claude Code", "Fix the redirect"],
      ["bare", "Claude Code", null],
    ]);
  });

  it("lists an agent in the one worktree it belongs to, not in those it created", () => {
    const state = {
      chats: [chat({ worktree: "/code/app", spawned: ["/code/app-cart/"] })],
      sessions: [
        {
          id: "s1",
          provider: "codex",
          worktree: "/code/app",
          terminal_id: "t",
          title: "",
          status: "running" as const,
          exit_code: null,
          started_at_ms: 1,
          spawned: ["/code/app-cart"],
        },
      ],
      providers: {},
    };
    const keys = (path: string) => agentRows(state, { path }).map((row) => row.key);
    expect(keys("/code/app")).toEqual(["chat:c1", "term:s1"]);
    expect(keys("/code/app-cart")).toEqual([]);
    expect(keys("/code/app-login")).toEqual([]);
    expect(agentRows(state, { path: "/code/app" })[1]).toMatchObject({ provider: "codex" });
    // A chat the daemon gives a home is that worktree's, and only its.
    const moved = { ...state, chats: [{ ...state.chats[0], home: "/code/app-cart/" }] };
    expect(
      agentRows(moved as typeof state, { path: "/code/app-cart" }).map((row) => row.key),
    ).toEqual(["chat:c1"]);
    expect(agentRows(moved as typeof state, { path: "/code/app" }).map((row) => row.key)).toEqual([
      "term:s1",
    ]);
    // So is a terminal agent that made a worktree for itself.
    const both = {
      ...moved,
      sessions: state.sessions.map((session) => ({ ...session, home: "/code/app-cart" })),
    } as typeof state;
    expect(agentRows(both, { path: "/code/app-cart" }).map((row) => row.key)).toEqual([
      "chat:c1",
      "term:s1",
    ]);
    expect(agentRows(both, { path: "/code/app" })).toEqual([]);
  });

  it("picks an icon by the file's extension", () => {
    expect(fileLook("app/page.tsx")[1]).toBe("var(--info)");
    expect(fileLook("package.json")[1]).toBe("var(--warn)");
    expect(fileLook(".gitignore")[1]).toBe("var(--text-muted)");
  });
});
