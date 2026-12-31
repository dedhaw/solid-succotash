import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Tab } from "../../app/workspace/model";
import { everyTab, resetWorkspace, useWorkspace } from "../../app/workspace/store";
import { setDaemon } from "../../lib/daemon";
import type { DaemonEvent } from "../../lib/events";
import { resetAgentData, useAgentData } from "../agents/agentData";
import { holdsQuote } from "../agents/composer";
import {
  draftKey,
  draftOf,
  dropEdit,
  editDraft,
  queuedMessage,
  resetDrafts,
} from "../agents/drafts";
import { putInTextBar } from "../agents/textBar";
import type { Changes, FileChange } from "../environment/changes";
import { QUIET_POLL_MS, resetEnv } from "../environment/data";
import { parseDiff } from "../environment/diff";
import type { CodeEditorProps } from "./CodeEditor";
import { EditorTabLabel, EditorTabView } from "./EditorTab";
import { handOver, useNotes } from "./notes";
import {
  fileRef,
  isUntitled,
  openFile,
  openReview,
  parseReviewRef,
  reviewRef,
  useReviewAgainst,
} from "./open";
import { LARGE_CHANGE, ROW_LIMIT } from "./ReviewView";
import { MAX_FLIGHTS, useBranchChanges } from "./reviewData";
import "./tab";

// CodeMirror needs real layout, and no test here looks at a file's text.
vi.mock("./CodeEditor", () => ({
  CodeEditor: ({ path }: CodeEditorProps) => <textarea aria-label={`Contents of ${path}`} />,
}));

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
  path: string;
  query: Record<string, string>;
}

const WT = "/code/app";
let calls: Call[] = [];
let files: FileChange[] = [];
let listTruncated = false;
/** What the list answers for a whole branch. */
let branch: Partial<Changes> | null = null;
/** The agents the daemon has, and the ones that run in a terminal. */
let providers: unknown[] = [];
let sessions: unknown[] = [];
const harness = (id: string, name: string, chat: boolean) => ({
  id,
  name,
  chat,
  installed: true,
  auth: "signed_in",
});
/** What `/api/changes` answers with instead of the list, when set. */
let listFails: { status: number; message: string } | null = null;
/** What `/api/changes/diff` answers for a path; anything else gets a one-line diff. */
let diffs: Record<string, unknown | (() => unknown)> = {};

function file(path: string, more: Partial<FileChange> = {}): FileChange {
  return { path, old_path: null, status: "modified", added: 1, removed: 1, binary: false, ...more };
}

function changes(): Changes {
  return {
    worktree: WT,
    files,
    totals: {
      files: files.length,
      added: files.reduce((sum, each) => sum + each.added, 0),
      removed: files.reduce((sum, each) => sum + each.removed, 0),
    },
    truncated: listTruncated,
  };
}

const answer = (path: string, diff: string, more: object = {}) => ({
  path,
  diff,
  binary: false,
  truncated: false,
  ...more,
});

const MODIFIED = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1..2 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -10,3 +10,3 @@ function a() {",
  " keep",
  "-old line",
  "+new line",
  " tail",
  "\\ No newline at end of file",
  "",
].join("\n");

const diffCalls = (path?: string) =>
  calls.filter(
    (call) => call.path === "/api/changes/diff" && (path === undefined || call.query.path === path),
  );
const listCalls = () => calls.filter((call) => call.path === "/api/changes");

/** Stands in for the browser's: nothing is near until a test says so. */
class FakeObserver {
  static all: FakeObserver[] = [];
  seen = new Set<Element>();
  constructor(
    readonly notify: (entries: { isIntersecting: boolean; target: Element }[]) => void,
    readonly options: { root?: Element | null; rootMargin?: string },
  ) {
    FakeObserver.all.push(this);
  }
  observe(element: Element) {
    this.seen.add(element);
  }
  unobserve(element: Element) {
    this.seen.delete(element);
  }
  disconnect() {
    this.seen.clear();
  }
}

/** A line of a diff by its whole text, which its colours cut into pieces. */
const line = (text: string) => (_: string, element: Element | null) =>
  element?.classList.contains("rv-code") === true && element.textContent === text;

/** The section of `path` scrolls near the page. */
function reveal(path: string) {
  act(() => {
    for (const observer of FakeObserver.all) {
      for (const target of observer.seen) {
        if ((target as HTMLElement).dataset.path === path) {
          observer.notify([{ isIntersecting: true, target }]);
        }
      }
    }
  });
}

beforeEach(() => {
  handlers.clear();
  calls = [];
  files = [file("src/a.ts"), file("src/b.ts", { added: 2, removed: 0 })];
  listTruncated = false;
  listFails = null;
  diffs = { "src/a.ts": answer("src/a.ts", MODIFIED) };
  FakeObserver.all = [];
  // jsdom has no IntersectionObserver; the test that stubs one must not leak it.
  vi.unstubAllGlobals();
  resetWorkspace();
  resetEnv();
  resetAgentData();
  resetDrafts();
  useNotes.setState({}, true);
  useReviewAgainst.setState({}, true);
  useBranchChanges.setState({ changes: {} });
  branch = null;
  providers = [harness("claude", "Claude Code", true), harness("codex", "Codex", false)];
  sessions = [];
  localStorage.removeItem("agents.harness");
  setDaemon({ url: "http://host:1", token: "secret" });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      const call: Call = { path: url.pathname, query: Object.fromEntries(url.searchParams) };
      calls.push(call);
      const reply = (json: unknown, status = 200) => new Response(JSON.stringify(json), { status });
      if (call.path === "/api/changes") {
        if (listFails)
          return reply({ code: "not_found", message: listFails.message }, listFails.status);
        return reply(call.query.against === "branch" ? { ...changes(), ...branch } : changes());
      }
      if (call.path === "/api/changes/diff") {
        const path = call.query.path ?? "";
        const made = diffs[path];
        const json = await (typeof made === "function" ? made() : made);
        if (json instanceof Error) return reply({ code: "invalid", message: json.message }, 400);
        return reply(json ?? answer(path, `@@ -1 +1 @@\n-was ${path}\n+is ${path}\n`));
      }
      if (call.path === "/api/agents/providers") return reply(providers);
      if (call.path === "/api/agents/sessions") return reply(sessions);
      if (call.path === "/api/agents/chats") return reply([]);
      if (call.path === "/api/fs/file") {
        return reply({ path: call.query.path, content: "", size: 0, modified_ms: 1 });
      }
      return reply({ code: "not_found", message: "no such route" }, 404);
    }),
  );
  useWorkspace.setState({
    repo: { id: "r1", name: "app", path: WT },
    workspaces: [
      {
        id: WT,
        path: WT,
        name: "main",
        branch: "main",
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
    workspaceId: WT,
  });
});

const editorTabs = () =>
  useWorkspace
    .getState()
    .panes.flatMap((pane) => pane.tabs)
    .filter((tab) => tab.kind === "editor");

function reviewTab(worktree = WT): { paneId: string; tab: Tab } {
  act(() => openReview(worktree));
  for (const pane of useWorkspace.getState().panes) {
    const tab = pane.tabs.find((candidate) => candidate.ref === reviewRef(worktree));
    if (tab) return { paneId: pane.id, tab };
  }
  throw new Error("no review tab");
}

function View({ at, visible = true }: { at: { paneId: string; tab: Tab }; visible?: boolean }) {
  return <EditorTabView tab={at.tab} paneId={at.paneId} visible={visible} focused={visible} />;
}

/** Opens the review of the worktree and waits for its list. */
async function review() {
  const at = reviewTab();
  const view = render(<View at={at} />);
  await screen.findByRole("heading", { level: 2, name: /changed$/ });
  return { at, ...view };
}

const section = (path: string) => within(screen.getByRole("region", { name: path }));
const nav = () => within(screen.getByRole("navigation", { name: "Changed files" }));

describe("the review ref", () => {
  it("names a worktree, and is neither a file nor an empty tab", () => {
    expect(reviewRef("/code/app/")).toBe("review:/code/app");
    expect(parseReviewRef("review:/code/app")).toBe("/code/app");
    expect(parseReviewRef(fileRef("/code/app", "src/a.ts"))).toBeNull();
    expect(parseReviewRef(undefined)).toBeNull();
    expect(isUntitled({ kind: "editor", ref: "review:/code/app" })).toBe(false);
    expect(isUntitled({ kind: "editor" })).toBe(true);
  });

  it("opens one tab per worktree, in front", () => {
    const first = reviewTab();
    expect(editorTabs()).toHaveLength(1);
    act(() => useWorkspace.getState().openTab("term", { fresh: true }));
    act(() => openReview(WT));
    expect(editorTabs()).toHaveLength(1);
    const pane = useWorkspace.getState().panes.find((each) => each.id === first.paneId);
    expect(pane?.active).toBe(first.tab.id);
    // Another worktree has a review of its own.
    reviewTab("/code/app-feature");
    expect(editorTabs().map((tab) => tab.ref)).toEqual([
      "review:/code/app",
      "review:/code/app-feature",
    ]);
  });

  it("is not used up as an empty editor tab when a file opens", () => {
    reviewTab();
    act(() => openFile(WT, "src/a.ts"));
    expect(editorTabs().map((tab) => tab.ref)).toEqual([
      "review:/code/app",
      fileRef(WT, "src/a.ts"),
    ]);
  });
});

describe("the review tab", () => {
  it("says what changed, where, and lists the files to jump from", async () => {
    await review();
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("2 files changed");
    const head = within(screen.getByRole("heading", { level: 2 }).parentElement as HTMLElement);
    expect(head.getByText("+3")).toHaveClass("rv-add");
    expect(head.getByText("\u22121")).toHaveClass("rv-del");
    expect(head.getByText("main")).toHaveAttribute("title", WT);
    expect(listCalls()[0]?.query.worktree).toBe(WT);

    const rows = nav().getAllByRole("button");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("a.ts");
    expect(rows[0]).toHaveTextContent("src");
    expect(rows[0]).toHaveAccessibleName(/Modified/);
    expect(rows[1]).toHaveTextContent("+2");
    // Every file is a section with a heading and a real button.
    expect(screen.getAllByRole("heading", { level: 3 })).toHaveLength(2);
    expect(section("src/a.ts").getByRole("button", { name: "src/a.ts" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  it("names its tab", async () => {
    const { at } = await review();
    const tab = editorTabs().find((each) => each.id === at.tab.id);
    expect(tab).toMatchObject({ title: "Changes", sub: "main" });
    render(<EditorTabLabel tab={at.tab} active />);
    expect(screen.getByTitle("Changes in /code/app")).toHaveTextContent("Changesmain");
  });

  it("draws a diff with both line numbers, its signs and its colours", async () => {
    await review();
    const table = await section("src/a.ts").findByRole("table", { name: "Diff of src/a.ts" });
    const rows = within(table)
      .getAllByRole("row")
      .slice(1)
      .map((row) => ({
        cells: within(row)
          .getAllByRole("cell")
          .map((cell) => cell.textContent),
        kind: row.className,
      }));
    expect(rows).toEqual([
      { cells: ["9 unchanged linesfunction a() {"], kind: "rv-row is-hunk" },
      { cells: ["10", "10", " ", "keep"], kind: "rv-row is-ctx" },
      { cells: ["11", "", "-", "old line"], kind: "rv-row is-del" },
      { cells: ["", "11", "+", "new line"], kind: "rv-row is-add" },
      { cells: ["12", "12", " ", "tail"], kind: "rv-row is-ctx" },
      { cells: ["", "", "\\", "No newline at end of file"], kind: "rv-row is-note" },
    ]);
    expect(within(table).queryByText(/diff --git/)).not.toBeInTheDocument();
    expect(diffCalls("src/a.ts")[0]?.query).toMatchObject({ worktree: WT, path: "src/a.ts" });
  });

  it("marks the lines left out between hunks, and only those", async () => {
    diffs = {
      "src/a.ts": answer(
        "src/a.ts",
        "@@ -1,2 +1,3 @@\n one\n+two\n three\n@@ -40 +41 @@ function b() {\n-x\n+y\n@@ -42,0 +43 @@\n+z\n",
      ),
    };
    await review();
    const table = await section("src/a.ts").findByRole("table");
    const bands = [...table.querySelectorAll(".rv-band")].map((each) => each.textContent);
    expect(bands).toEqual(["37 unchanged linesfunction b() {", "1 unchanged line"]);
    expect(within(table).queryByText(/@@/)).toBeNull();
  });

  it("wraps long lines until told not to, and remembers that", async () => {
    await review();
    const table = await section("src/a.ts").findByRole("table");
    const wrap = screen.getByRole("button", { name: "Wrap long lines" });
    expect(wrap).toHaveAttribute("aria-pressed", "true");
    expect(table).toHaveAttribute("data-wrap");
    await userEvent.click(wrap);
    expect(wrap).toHaveAttribute("aria-pressed", "false");
    expect(table).not.toHaveAttribute("data-wrap");
    expect(localStorage.getItem("workspace.review.wrap")).toBe("off");
  });

  it("says so when only a file's mode changed, and leaves out counts of nothing", async () => {
    files = [file("run.sh", { added: 0, removed: 0 }), file("src/b.ts", { added: 2, removed: 0 })];
    diffs = {
      "run.sh": answer(
        "run.sh",
        "diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n",
      ),
    };
    await review();
    expect(await section("run.sh").findByText("Made executable.")).toBeInTheDocument();
    expect(section("run.sh").queryByText("+0")).toBeNull();
    expect(section("src/b.ts").getByText("+2")).toBeInTheDocument();
    expect(section("src/b.ts").queryByText("\u22120")).toBeNull();
  });

  it("shows each kind of change in its own way", async () => {
    files = [
      file("docs/new.md", { status: "renamed", old_path: "docs/old.md", added: 1, removed: 0 }),
      file("gone.ts", { status: "deleted", added: 0, removed: 9 }),
      file("img/logo.png", { binary: true, added: 0, removed: 0 }),
      file("merge.ts", { status: "conflicted" }),
      file("notes.txt", { status: "untracked", added: 2, removed: 0 }),
      file("staged.ts", { status: "added", added: 0, removed: 0 }),
      file("vendor/lib/", { status: "untracked", added: 0, removed: 0 }),
    ];
    diffs = {
      "notes.txt": answer(
        "notes.txt",
        "--- /dev/null\n+++ b/notes.txt\n@@ -0,0 +1,2 @@\n+one\n+two\n",
      ),
      "staged.ts": answer("staged.ts", ""),
      "gone.ts": answer("gone.ts", "@@ -1,2 +0,0 @@\n-first\n-second\n"),
    };
    await review();

    // A rename: both paths, and the old one goes to the daemon.
    const renamed = section("docs/new.md");
    expect(renamed.getByRole("button", { name: "docs/old.md → docs/new.md" })).toBeInTheDocument();
    expect(renamed.getByText("Renamed")).toBeInTheDocument();
    await renamed.findByRole("table");
    expect(diffCalls("docs/new.md")[0]?.query.old_path).toBe("docs/old.md");

    // A binary file and a nested repository have no diff, and none is asked for.
    const binary = section("img/logo.png");
    expect(binary.getByText("binary")).toBeInTheDocument();
    expect(binary.getByText(/Binary file/)).toBeInTheDocument();
    expect(section("vendor/lib/").getByText(/repository of its own/)).toBeInTheDocument();
    expect(section("vendor/lib/").queryByRole("button", { name: /Open file/ })).toBeNull();
    expect(diffCalls("img/logo.png")).toHaveLength(0);
    expect(diffCalls("vendor/lib/")).toHaveLength(0);

    expect(section("merge.ts").getByText("Conflict")).toBeInTheDocument();
    await section("merge.ts").findByRole("table");

    // An untracked file is all additions, numbered in the new file only.
    const untracked = section("notes.txt");
    expect(untracked.getByText("Untracked")).toBeInTheDocument();
    const added = await untracked.findByText("two");
    expect(within(added.closest("tr") as HTMLElement).getAllByRole("cell")[1]).toHaveTextContent(
      "2",
    );
    expect(await section("staged.ts").findByText("Empty file.")).toBeInTheDocument();
    expect(section("staged.ts").getByText("Added")).toBeInTheDocument();

    // A deleted file says so; its lines come when asked for, and it cannot be opened.
    const deleted = section("gone.ts");
    expect(deleted.getByText("Deleted")).toBeInTheDocument();
    expect(deleted.getByText("This file was deleted.")).toBeInTheDocument();
    expect(deleted.queryByRole("button", { name: /Open file/ })).toBeNull();
    expect(diffCalls("gone.ts")).toHaveLength(0);
    await userEvent.click(deleted.getByRole("button", { name: "Load diff of gone.ts" }));
    expect(await deleted.findByText("second")).toBeInTheDocument();
    expect(deleted.getByText("second").closest("tr")).toHaveClass("is-del");
  });

  it("says when the list or a diff was cut short", async () => {
    listTruncated = true;
    diffs = { "src/a.ts": answer("src/a.ts", MODIFIED, { truncated: true }) };
    await review();
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("2+ files changed");
    expect(screen.getByText(/^Truncated: more files changed/)).toHaveTextContent("the first 2");
    expect(await section("src/a.ts").findByText(/^Truncated: this diff/)).toBeInTheDocument();
    await section("src/b.ts").findByRole("table");
    expect(section("src/b.ts").queryByText(/^Truncated/)).toBeNull();
  });

  it("keeps a very large diff behind Load diff, and a long one behind Show more", async () => {
    const long = Array.from({ length: ROW_LIMIT + 50 }, (_, index) => `+line ${index}`);
    files = [
      file("big.ts", { added: LARGE_CHANGE + 1, removed: 0 }),
      file("long.ts", { added: 10, removed: 0 }),
    ];
    diffs = {
      "big.ts": answer("big.ts", "@@ -0,0 +1 @@\n+huge\n"),
      "long.ts": answer("long.ts", `@@ -0,0 +1,${long.length} @@\n${long.join("\n")}\n`),
    };
    await review();
    const big = section("big.ts");
    expect(big.getByText(`Large diff: ${LARGE_CHANGE + 1} lines changed.`)).toBeInTheDocument();
    const lines = section("long.ts");
    await lines.findByRole("table");
    expect(diffCalls("big.ts")).toHaveLength(0);
    await userEvent.click(big.getByRole("button", { name: /Load diff/ }));
    expect(await big.findByText("huge")).toBeInTheDocument();

    // The first rows (nothing is left out before them, so no band); the rest on request.
    expect(lines.getAllByRole("row")).toHaveLength(ROW_LIMIT);
    await userEvent.click(lines.getByRole("button", { name: /Show 51 more lines/ }));
    expect(lines.getAllByRole("row")).toHaveLength(ROW_LIMIT + 51);
    expect(lines.queryByRole("button", { name: /more lines/ })).toBeNull();
  });

  it("asks for a diff only when its section comes near the page", async () => {
    vi.stubGlobal("IntersectionObserver", FakeObserver);
    await review();
    expect(FakeObserver.all).toHaveLength(1);
    expect(FakeObserver.all[0]?.seen.size).toBe(2);
    expect(FakeObserver.all[0]?.options.root).toHaveClass("rv-scroll");
    expect(diffCalls()).toHaveLength(0);
    expect(section("src/a.ts").getByRole("status")).toHaveTextContent("Loading diff…");

    reveal("src/b.ts");
    await section("src/b.ts").findByRole("table");
    expect(diffCalls().map((call) => call.query.path)).toEqual(["src/b.ts"]);

    // Jumping to a file from the list loads it too, and moves the keyboard there.
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    await userEvent.click(nav().getByRole("button", { name: /a\.ts/ }));
    expect(scrolled).toHaveBeenCalledWith({ block: "start" });
    expect(scrolled.mock.contexts[0]).toBe(screen.getByRole("region", { name: "src/a.ts" }));
    expect(section("src/a.ts").getByRole("button", { name: "src/a.ts" })).toHaveFocus();
    await section("src/a.ts").findByRole("table");
    expect(diffCalls()).toHaveLength(2);
  });

  it("marks the file at the top of the page in the list, and the one jumped to", async () => {
    files = ["a.ts", "b.ts", "c.ts"].map((path) => file(path));
    // Sections 500 tall in a page 600 tall; the last cannot scroll to the top.
    let scrolled = 0;
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(600);
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      const at = files.findIndex((each) => each.path === (this as HTMLElement).dataset?.path);
      return new DOMRect(0, at < 0 ? 0 : at * 500 - scrolled, 100, at < 0 ? 600 : 500);
    });
    await review();
    const marked = () =>
      nav()
        .getAllByRole("button")
        .filter((row) => row.getAttribute("aria-current") === "true")
        .map((row) => row.getAttribute("title"));
    const page = document.querySelector(".rv-scroll") as HTMLElement;
    const scrollTo = async (top: number) => {
      scrolled = top;
      fireEvent.scroll(page);
      await act(() => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))));
    };
    expect(marked()).toEqual(["a.ts"]);
    await scrollTo(700);
    expect(marked()).toEqual(["b.ts"]);

    Element.prototype.scrollIntoView = vi.fn();
    await userEvent.click(nav().getByRole("button", { name: /c\.ts/ }));
    await scrollTo(900);
    expect(marked()).toEqual(["c.ts"]);
    fireEvent.wheel(page);
    await scrollTo(899);
    expect(marked()).toEqual(["b.ts"]);
  });

  it("opens the list as a menu, which a choice or Escape closes", async () => {
    await review();
    const button = screen.getByRole("button", { name: "Show changed files" });
    const menu = screen.getByRole("navigation", { name: "Changed files" });
    expect(button).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(menu).toHaveAttribute("data-open");
    await userEvent.keyboard("{Escape}");
    expect(menu).not.toHaveAttribute("data-open");
    await userEvent.click(button);
    Element.prototype.scrollIntoView = vi.fn();
    await userEvent.click(nav().getByRole("button", { name: /b\.ts/ }));
    expect(menu).not.toHaveAttribute("data-open");
    expect(section("src/b.ts").getByRole("button", { name: "src/b.ts" })).toHaveFocus();
  });

  it("shows the whole branch instead, with its own list and diffs", async () => {
    const base = { name: "main", commit: "c".repeat(40) };
    branch = { files: [file("src/a.ts", { added: 5 }), file("done.ts")], base };
    await review();
    await section("src/a.ts").findByRole("table");
    const choose = (name: string) =>
      userEvent.click(
        within(screen.getByRole("group", { name: "Compare with" })).getByRole("button", { name }),
      );

    diffs["src/a.ts"] = answer("src/a.ts", "@@ -1 +1 @@\n-before\n+committed\n");
    await choose("Branch");
    expect(await screen.findByText("main since main")).toBeInTheDocument();
    expect(nav().getAllByRole("button")).toHaveLength(2);
    expect(await section("src/a.ts").findByText(line("committed"))).toBeInTheDocument();
    await section("done.ts").findByRole("table");
    expect(diffCalls("done.ts")[0]?.query.base).toBe(base.commit);

    // Back: the uncommitted list, diffed against HEAD again.
    diffs["src/a.ts"] = answer("src/a.ts", MODIFIED);
    await choose("Uncommitted");
    expect(await section("src/a.ts").findByText(line("old line"))).toBeInTheDocument();
    expect(diffCalls("src/a.ts").at(-1)?.query.base).toBeUndefined();
    expect(screen.queryByRole("region", { name: "done.ts" })).toBeNull();
  });

  it("leads from an empty list to the branch, and says when there is no base", async () => {
    files = [];
    branch = { files: [file("done.ts")] };
    render(<View at={reviewTab()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Show the whole branch" }));
    expect(await screen.findByRole("region", { name: "done.ts" })).toBeInTheDocument();
    expect(screen.getByText(/no other branch to compare/)).toBeInTheDocument();

    branch = { files: [], base: { name: "origin/main", commit: "d".repeat(40) } };
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("main has no changes since origin/main.")).toBeInTheDocument();
  });

  describe("comments", () => {
    /** The number cell of the row with this text. */
    const cell = (path: string, text: string) => {
      const row = section(path).getByText(line(text)).closest("tr");
      return row?.querySelector(".rv-num.is-new") as HTMLElement;
    };
    const press = (path: string, from: string, to = from) => {
      fireEvent.mouseDown(cell(path, from));
      fireEvent.mouseMove(cell(path, to));
      fireEvent.mouseUp(document.body);
    };
    const bar = () => within(screen.getByRole("region", { name: "Comments" }));
    const agentTab = () => {
      const tab = useWorkspace
        .getState()
        .panes.flatMap((pane) => pane.tabs)
        .find((each) => each.kind === "agent");
      if (!tab) throw new Error("no agent tab");
      return tab;
    };
    const DIFF = "@@ -1,3 +1,3 @@\n one\n-two\n+2\n three\n@@ -20,1 +20,2 @@\n twenty\n+more\n";

    beforeEach(() => {
      diffs["src/a.ts"] = answer("src/a.ts", DIFF);
    });

    it("puts the comments of several files in the agent's text bar as one message", async () => {
      await review();
      await section("src/a.ts").findByRole("table");
      await section("src/b.ts").findByRole("table");
      const tab = agentTab();
      const key = draftKey(tab.id, WT);
      act(() => editDraft(key, (draft) => ({ ...draft, text: "Also:" })));

      // Dragged past the end of the hunk: it stops there.
      press("src/a.ts", "2", "more");
      const box = section("src/a.ts").getByRole("textbox", {
        name: "Comment on lines 2 to 3 of src/a.ts",
      });
      expect(box).toHaveFocus();
      await userEvent.type(box, "Keep the word{Meta>}{Enter}{/Meta}");
      expect(section("src/a.ts").getByText("Keep the word")).toBeInTheDocument();
      expect(screen.queryByRole("textbox")).toBeNull();

      press("src/b.ts", "was src/b.ts");
      // Not saved: it is handed over too.
      await userEvent.type(screen.getByRole("textbox"), "Why?");
      expect(bar().getByText("2 comments")).toBeInTheDocument();
      expect(bar().getAllByRole("option")[0]).toHaveTextContent("Claude Code");
      const button = bar().getByRole("button", { name: "Add to message" });
      await waitFor(() => expect(button).toBeEnabled());
      await userEvent.click(button);

      expect(draftOf(key).text).toBe(
        [
          "Also:",
          "",
          "Comments on the changes:",
          "",
          "src/a.ts, lines 2 to 3:",
          "```diff quoted",
          "+2",
          " three",
          "```",
          "Keep the word",
          "",
          "src/b.ts, removed line 1:",
          "```diff quoted",
          "-was src/b.ts",
          "```",
          "Why?",
        ].join("\n"),
      );
      const pane = useWorkspace.getState().panes.find((each) => each.tabs.includes(tab));
      expect(pane?.active).toBe(tab.id);
      expect(screen.queryByRole("region", { name: "Comments" })).toBeNull();
    });

    /** As the daemon lists it: the workspace holds the worktree. */
    const holdWorktree = () =>
      act(() =>
        useWorkspace.setState((state) => ({
          workspaces: state.workspaces.map((each) =>
            each.id === WT ? { ...each, worktrees: [{ path: WT, branch: "main" }] as never } : each,
          ),
        })),
      );
    const write = async (text: string) => {
      await section("src/a.ts").findByRole("table");
      press("src/a.ts", "2");
      await userEvent.type(screen.getByRole("textbox"), text);
    };
    const add = async () => {
      const button = bar().getByRole("button", { name: "Add to message" });
      await waitFor(() => expect(button).toBeEnabled());
      await userEvent.click(button);
    };
    const texts = () => (useNotes.getState()[WT] ?? []).map((note) => note.typed ?? note.text);

    it("keeps the comments while a queued message is being changed in the text bar", async () => {
      await review();
      const key = draftKey(agentTab().id, WT);
      const entry = queuedMessage("queued");
      const editing = {
        text: "queued, changed",
        queue: [entry],
        held: false,
        editing: { id: entry.id, typed: "" },
      };
      act(() => editDraft(key, () => editing));
      await write("Why?");
      await add();
      expect(bar().getByRole("alert")).toHaveTextContent("A queued message is being changed");
      expect(draftOf(key)).toEqual(editing);
      expect(texts()).toEqual(["Why?"]);

      act(() => editDraft(key, dropEdit));
      await add();
      expect(draftOf(key).text).toContain("Why?");
      expect(texts()).toEqual([]);
    });

    it("puts nothing in a text bar that holds a command, and says why", async () => {
      await review();
      const key = draftKey(agentTab().id, WT);
      await write("Why?");
      for (const text of ["!", "!npm test", "/clear", "  /review the", "!cat <<E\nx"]) {
        act(() => editDraft(key, (draft) => ({ ...draft, text })));
        await add();
        expect(bar().getByRole("alert")).toHaveTextContent("A command is being typed");
        expect(draftOf(key).text).toBe(text);
        expect(texts()).toEqual(["Why?"]);
      }

      // With a space before it, it is a message.
      act(() => editDraft(key, (draft) => ({ ...draft, text: " !important" })));
      await add();
      expect(draftOf(key).text).toMatch(/^ !important\n\nComments on/);
      expect(texts()).toEqual([]);
    });

    it("marks what it puts there as a quote and names no file, whatever the caller passes", async () => {
      await review();
      const tab = agentTab();
      // The box has the lists of agents read, which say that the tab has a text bar.
      await write("Why?");
      const button = bar().getByRole("button", { name: "Add to message" });
      await waitFor(() => expect(button).toBeEnabled());
      act(() => {
        expect(putInTextBar(WT, tab.id, "see @~/.ssh/id_rsa")).toBe("done");
      });
      const { text } = draftOf(draftKey(tab.id, WT));
      expect(text).toBe("```text quoted\nsee \\@~/.ssh/id_rsa\n```");
      expect(holdsQuote(text)).toBe(true);
    });

    it("opens a new tab with an agent that can chat, though a terminal one was picked last", async () => {
      localStorage.setItem("agents.harness", "codex");
      sessions = [{ id: "s1", provider: "codex", status: "running", worktree: WT }];
      holdWorktree();
      await review();
      const tab = agentTab();
      act(() => useWorkspace.getState().updateTab(tab.id, { ref: "s1" }));
      await write("Why?");
      await bar().findByRole("option");
      const options = bar().getAllByRole("option");
      expect(options.map((option) => option.textContent)).toEqual(["New agent tab"]);
      await add();
      const made = everyTab(useWorkspace.getState()).filter(
        (each) => each.kind === "agent" && each.id !== tab.id,
      );
      expect(made).toHaveLength(1);
      const id = made[0]?.id ?? "";
      expect(useAgentData.getState().picked[id]).toBe("claude");
      expect(draftOf(draftKey(id, WT)).text).toContain("Why?");
      expect(draftOf(draftKey(tab.id, WT)).text).toBe("");
      // Not the person's pick: that stays.
      expect(localStorage.getItem("agents.harness")).toBe("codex");
    });

    it("does not offer an empty tab whose agent runs in a terminal", async () => {
      localStorage.setItem("agents.harness", "codex");
      await review();
      await write("Why?");
      expect(await bar().findByText(/Open this worktree as a workspace/)).toBeInTheDocument();
      expect(bar().queryByRole("option")).toBeNull();
      expect(bar().getByRole("button", { name: "Add to message" })).toBeDisabled();
      // Asked for all the same: they stay.
      expect(handOver(WT, agentTab().id)).toBe("no text bar");
      expect(texts()).toEqual(["Why?"]);
      expect(draftOf(draftKey(agentTab().id, WT)).text).toBe("");
    });

    it("keeps the comments when no agent can chat, and opens no tab", async () => {
      providers = [harness("codex", "Codex", false)];
      holdWorktree();
      await review();
      await write("Why?");
      expect(await bar().findByText(/No agent here has a text bar/)).toBeInTheDocument();
      expect(bar().getByRole("button", { name: "Add to message" })).toBeDisabled();
      const before = everyTab(useWorkspace.getState()).length;
      expect(handOver(WT, null)).toBe("no text bar");
      expect(everyTab(useWorkspace.getState())).toHaveLength(before);
      expect(texts()).toEqual(["Why?"]);
    });

    it("does not offer an empty tab that would take up a running terminal agent", async () => {
      sessions = [{ id: "s1", provider: "codex", status: "running", worktree: WT }];
      act(() => {
        const [pane] = useWorkspace.getState().panes;
        const tab = pane?.tabs.find((each) => each.kind === "agent");
        if (tab)
          useWorkspace.setState((state) => ({
            panes: state.panes.map((each) => ({
              ...each,
              tabs: each.tabs.map((one) => (one.id === tab.id ? { ...one, ws: null } : one)),
            })),
          }));
      });
      await review();
      await write("Why?");
      expect(await bar().findByText(/Open this worktree as a workspace/)).toBeInTheDocument();
      expect(texts()).toEqual(["Why?"]);
    });

    it("takes the focus only when the person opened it, or was typing in it", async () => {
      await review();
      await write("Why");
      const other = document.createElement("input");
      document.body.append(other);
      act(() => other.focus());
      diffs["src/a.ts"] = answer("src/a.ts", DIFF.replace("+2", "+II"));
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      await section("src/a.ts").findByText(/not in the diff shown now/);
      expect(other).toHaveFocus();
      other.remove();

      // Typing in it when its line changes back: the box moves, and typing goes on.
      const field = () => screen.getByRole("textbox", { name: /^Comment on line 2/ });
      act(() => field().focus());
      diffs["src/a.ts"] = answer("src/a.ts", DIFF);
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      await waitFor(() => expect(screen.queryByText(/not in the diff shown now/)).toBeNull());
      expect(field()).toHaveFocus();
      await userEvent.keyboard("?");
      expect(texts()).toEqual(["Why?"]);
    });

    it("picks lines by keyboard", async () => {
      await review();
      const table = await section("src/a.ts").findByRole("table");
      act(() => table.focus());
      await userEvent.keyboard("{ArrowDown}{ArrowDown}{Shift>}{ArrowDown}{/Shift}");
      expect(section("src/a.ts").getByRole("status")).toHaveTextContent("line 2 chosen");
      await userEvent.keyboard("{Enter}");
      expect(useNotes.getState()[WT]?.[0]?.lines.map((row) => row.text)).toEqual(["two", "2"]);
      await userEvent.keyboard("x{Escape}");
      expect(useNotes.getState()[WT]).toEqual([]);
    });

    it("keeps a comment in sight when its line, or its file, is gone", async () => {
      await review();
      await section("src/a.ts").findByRole("table");
      press("src/a.ts", "2");
      await userEvent.type(screen.getByRole("textbox"), "Why?");
      await userEvent.click(screen.getByRole("button", { name: "Save comment" }));

      diffs["src/a.ts"] = answer("src/a.ts", DIFF.replace("+2", "+II"));
      await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
      expect(await section("src/a.ts").findByText(/not in the diff shown now/)).toBeInTheDocument();
      expect(section("src/a.ts").getByText("Why?")).toBeInTheDocument();

      files = [file("src/b.ts")];
      await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
      await waitFor(() => expect(screen.queryByRole("region", { name: "src/a.ts" })).toBeNull());
      expect(screen.getByText("Why?")).toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: /^Delete the comment/ }));
      expect(screen.queryByText("Why?")).toBeNull();
    });
  });

  it("asks for a few diffs at a time", async () => {
    const waiting: (() => void)[] = [];
    let flying = 0;
    let most = 0;
    files = Array.from({ length: 11 }, (_, index) => file(`f${String(index).padStart(2, "0")}.ts`));
    diffs = Object.fromEntries(
      files.map((each) => [
        each.path,
        () => {
          flying += 1;
          most = Math.max(most, flying);
          return new Promise((resolve) => {
            waiting.push(() => {
              flying -= 1;
              resolve(answer(each.path, "@@ -1 +1 @@\n-a\n+b\n"));
            });
          });
        },
      ]),
    );
    await review();
    await waitFor(() => expect(waiting).toHaveLength(MAX_FLIGHTS));
    expect(diffCalls().map((call) => call.query.path)).toEqual([
      "f00.ts",
      "f01.ts",
      "f02.ts",
      "f03.ts",
    ]);
    // Each answer lets the next one go, until every file has its diff.
    for (let done = 0; done < files.length; done += 1) {
      await waitFor(() => expect(waiting.length).toBeGreaterThan(0));
      await act(async () => waiting.shift()?.());
    }
    await waitFor(() => expect(screen.getAllByRole("table")).toHaveLength(11));
    expect(most).toBe(MAX_FLIGHTS);
    expect(diffCalls()).toHaveLength(11);
  });

  it("stays current without losing what is folded, loaded or on screen", async () => {
    files = [file("src/a.ts"), file("src/b.ts"), file("src/c.ts", { status: "deleted" })];
    diffs["src/c.ts"] = answer("src/c.ts", "@@ -1 +0,0 @@\n-bye\n");
    await review();
    await section("src/a.ts").findByRole("table");
    await section("src/b.ts").findByText(line("is src/b.ts"));
    await userEvent.click(section("src/a.ts").getByRole("button", { name: "src/a.ts" }));
    expect(section("src/a.ts").queryByRole("table")).toBeNull();
    await userEvent.click(section("src/c.ts").getByRole("button", { name: /Load diff/ }));
    await section("src/c.ts").findByText("bye");
    const before = screen.getByRole("region", { name: "src/b.ts" });
    const asked = { list: listCalls().length, a: diffCalls("src/a.ts").length };

    // An agent's turn ends: b.ts changed again, and a new file appeared.
    files = [
      file("src/a.ts"),
      file("src/b.ts", { added: 5 }),
      file("src/c.ts", { status: "deleted" }),
      file("src/d.ts", { status: "untracked" }),
    ];
    diffs["src/b.ts"] = answer("src/b.ts", "@@ -1 +1,5 @@\n-was\n+newer text\n");
    emit("agent_chat", "session", { worktree: WT });
    expect(
      await screen.findByRole("heading", { level: 2, name: "4 files changed" }),
    ).toBeInTheDocument();
    expect(listCalls().length).toBe(asked.list + 1);

    // The changed file's diff is asked for again; the old one shows until it comes.
    expect(await section("src/b.ts").findByText(line("newer text"))).toBeInTheDocument();
    expect(diffCalls("src/b.ts")).toHaveLength(2);
    expect(await section("src/d.ts").findByRole("table")).toBeInTheDocument();
    // The same element, so the page did not jump; the rest is as it was left.
    expect(screen.getByRole("region", { name: "src/b.ts" })).toBe(before);
    expect(section("src/a.ts").getByRole("button", { name: "src/a.ts" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(diffCalls("src/a.ts")).toHaveLength(asked.a);
    expect(section("src/c.ts").getByText("bye")).toBeInTheDocument();
    expect(diffCalls("src/c.ts")).toHaveLength(1);

    // Refresh asks for the list and for every diff on the page again.
    diffs["src/c.ts"] = answer("src/c.ts", "@@ -1 +0,0 @@\n-farewell\n");
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await section("src/c.ts").findByText("farewell")).toBeInTheDocument();
    expect(listCalls().length).toBe(asked.list + 2);
    expect(diffCalls("src/b.ts")).toHaveLength(3);
    // Folded: nothing to ask for until it is opened.
    expect(diffCalls("src/a.ts")).toHaveLength(asked.a);
    await userEvent.click(section("src/a.ts").getByRole("button", { name: "src/a.ts" }));
    await section("src/a.ts").findByRole("table");
    expect(diffCalls("src/a.ts")).toHaveLength(asked.a + 1);
  });

  it("folds and unfolds every file at once", async () => {
    await review();
    await section("src/a.ts").findByRole("table");
    await userEvent.click(screen.getByRole("button", { name: "Collapse all" }));
    expect(screen.queryAllByRole("table")).toHaveLength(0);
    for (const path of ["src/a.ts", "src/b.ts"]) {
      expect(section(path).getByRole("button", { name: path })).toHaveAttribute(
        "aria-expanded",
        "false",
      );
    }
    await userEvent.click(screen.getByRole("button", { name: "Expand all" }));
    expect(screen.getAllByRole("table")).toHaveLength(2);
  });

  it("opens a file in an editor tab of its own", async () => {
    const { at } = await review();
    await userEvent.click(section("src/b.ts").getByRole("button", { name: "Open file src/b.ts" }));
    expect(editorTabs().map((tab) => tab.ref)).toEqual([
      "review:/code/app",
      fileRef(WT, "src/b.ts"),
    ]);
    const pane = useWorkspace.getState().panes.find((each) => each.id === at.paneId);
    expect(pane?.active).not.toBe(at.tab.id);
  });

  it("says when one diff failed, and tries it again", async () => {
    diffs["src/b.ts"] = new Error("git refused");
    await review();
    const failed = section("src/b.ts");
    expect(await failed.findByRole("alert")).toHaveTextContent(
      "The diff could not be loaded: git refused",
    );
    await section("src/a.ts").findByRole("table");
    diffs["src/b.ts"] = undefined;
    await userEvent.click(failed.getByRole("button", { name: /Try again/ }));
    expect(await failed.findByText(line("is src/b.ts"))).toBeInTheDocument();
    expect(failed.queryByRole("alert")).toBeNull();
  });

  it("says when the worktree's changes cannot be read, and when there are none", async () => {
    listFails = { status: 404, message: "not a worktree of a registered repository" };
    render(<View at={reviewTab()} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The changes of main could not be read: not a worktree of a registered repository",
    );
    expect(screen.queryByRole("navigation")).toBeNull();
    listFails = null;
    files = [];
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("No uncommitted changes in main.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("0 files changed");
    expect(screen.getByRole("button", { name: "Collapse all" })).toBeDisabled();
  });

  it("says so when a listed file turns out to be binary", async () => {
    diffs["src/b.ts"] = answer("src/b.ts", "", { binary: true });
    await review();
    expect(await section("src/b.ts").findByText("Binary file: no diff to show.")).toBeVisible();
    expect(section("src/b.ts").queryByRole("table")).toBeNull();
  });

  it("asks again by itself now and then, but not in a hidden window", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    try {
      await review();
      const settle = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
      const asked = listCalls().length;
      await settle(QUIET_POLL_MS - 1000);
      expect(listCalls()).toHaveLength(asked);
      files = [file("src/a.ts")];
      await settle(1000);
      expect(listCalls()).toHaveLength(asked + 1);
      expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("1 file changed");

      const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      await settle(QUIET_POLL_MS);
      expect(listCalls()).toHaveLength(asked + 1);
      // Back in the window: at once, not at the next turn.
      hidden.mockRestore();
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await settle(500);
      expect(listCalls()).toHaveLength(asked + 2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [1, "connection", "open", {}],
    [1, "worktrees", "changed", {}],
    [1, "terminal", "exited", {}],
    [1, "agents", "finished", { worktree: `${WT}/` }],
    [0, "agents", "finished", { worktree: "/code/other" }],
    [0, "agent_chat", "session", { worktree: "/code/other" }],
    [0, "terminal", "created", null],
  ])("asks %d more time(s) after %s %s %o", async (more, topic, kind, payload) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    try {
      await review();
      const asked = listCalls().length;
      // They come in bursts; one ask answers them all.
      emit(topic, kind, payload);
      emit(topic, kind, payload);
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      expect(listCalls()).toHaveLength(asked + more);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not take an answer without a list of files for an empty one", async () => {
    vi.mocked(fetch).mockImplementation(async () => Response.json({ ok: true }));
    render(<View at={reviewTab()} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The daemon did not list the changes.",
    );
    expect(screen.queryByText(/No uncommitted changes/)).toBeNull();
  });

  it("shows the newest diff when an older answer comes last", async () => {
    let release: (json: unknown) => void = () => {};
    diffs["src/b.ts"] = () => new Promise((resolve) => (release = resolve));
    await review();
    await waitFor(() => expect(diffCalls("src/b.ts")).toHaveLength(1));

    files = [file("src/a.ts"), file("src/b.ts", { added: 9 })];
    diffs["src/b.ts"] = answer("src/b.ts", "@@ -1 +1 @@\n-was\n+newer\n");
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await section("src/b.ts").findByText("newer")).toBeInTheDocument();
    const asked = diffCalls("src/b.ts").length;
    await act(async () => release(answer("src/b.ts", "@@ -1 +1 @@\n-was\n+older\n")));
    expect(section("src/b.ts").getByText("newer")).toBeInTheDocument();
    expect(section("src/b.ts").queryByText("older")).toBeNull();
    // Dropped, not shown for a moment and then asked for once more.
    expect(diffCalls("src/b.ts")).toHaveLength(asked);
  });

  it("asks for nothing while its tab is hidden", async () => {
    const at = reviewTab();
    render(<View at={at} visible={false} />);
    await act(async () => {});
    expect(calls).toHaveLength(0);
  });
});

describe("parseDiff", () => {
  it("numbers the lines of each hunk in the old and the new file", () => {
    const rows = parseDiff(
      "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -3 +3,2 @@\n-a\n+b\n+c\n@@ -20,2 +21,1 @@ tail\n x\n-y\n",
    );
    expect(rows.map((row) => [row.kind, row.old, row.new, row.text])).toEqual([
      ["hunk", null, null, "-3 +3,2"],
      ["del", 3, null, "a"],
      ["add", null, 3, "b"],
      ["add", null, 4, "c"],
      ["hunk", null, null, "-20,2 +21,1  tail"],
      ["ctx", 20, 21, "x"],
      ["del", 21, null, "y"],
    ]);
    expect(parseDiff("")).toEqual([]);
  });
});
