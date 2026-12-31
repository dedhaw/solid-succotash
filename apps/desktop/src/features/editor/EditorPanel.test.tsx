import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useShell } from "../../app/store";
import { resetDaemon, setDaemon } from "../../lib/daemon";
import type { DaemonEvent } from "../../lib/events";
import type { CodeEditorProps } from "./CodeEditor";
import { EditorPanel } from "./EditorPanel";
import { useEditor } from "./store";

// CodeMirror needs real layout; the panel only relies on this small contract.
vi.mock("./CodeEditor", () => ({
  CodeEditor: ({ path, initialValue, onChange }: CodeEditorProps) => (
    <textarea
      aria-label={`Contents of ${path}`}
      defaultValue={initialValue}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
}));

/** Handlers the panel registered with the event stream, by topic. */
const handlers = new Map<string, Set<(event: DaemonEvent) => void>>();

// The real stream opens a WebSocket; tests never touch the network.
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

interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  body: Record<string, unknown> | null;
}

type Reply = { status?: number; json: unknown };

/** A stand-in daemon: `routes` maps "METHOD /path" to a reply. */
function fakeDaemon(routes: Record<string, (call: Call) => Reply>) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      const call: Call = {
        method: init?.method ?? "GET",
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      };
      calls.push(call);
      const route = routes[`${call.method} ${call.path}`];
      const reply = route
        ? route(call)
        : { status: 404, json: { code: "not_found", message: "no such route" } };
      return new Response(JSON.stringify(reply.json), { status: reply.status ?? 200 });
    }),
  );
  return {
    calls,
    sent: (method: string, path: string) =>
      calls.filter((call) => call.method === method && call.path === path),
  };
}

const file = (name: string, path = name) => ({
  name,
  path,
  kind: "file",
  size: 10,
  symlink: false,
});
const dir = (name: string, path = name) => ({ name, path, kind: "dir", size: 0, symlink: false });

/** A repo with `src/main.rs` and `README.md`, both readable and writable. */
function repo(overrides: Record<string, (call: Call) => Reply> = {}) {
  const listings: Record<string, unknown[]> = {
    "": [dir("src"), file("README.md")],
    src: [file("main.rs", "src/main.rs")],
  };
  const contents: Record<string, string> = {
    "src/main.rs": "fn main() {}\n",
    "README.md": "# Hello\n",
  };
  let clock = 1000;
  return fakeDaemon({
    "GET /api/fs/tree": ({ query }) => ({
      json: { path: query.path ?? "", entries: listings[query.path ?? ""] ?? [], truncated: false },
    }),
    "GET /api/fs/file": ({ query }) => {
      const content = contents[query.path ?? ""] ?? "";
      return {
        json: { path: query.path, content, size: content.length, modified_ms: clock },
      };
    },
    "PUT /api/fs/file": ({ body }) => {
      clock += 1000;
      return { json: { path: body?.path, size: 1, modified_ms: clock } };
    },
    ...overrides,
  });
}

const files = () => within(screen.getByRole("navigation", { name: "Files" }));

async function openMain() {
  await userEvent.click(await files().findByRole("button", { name: "src" }));
  await userEvent.click(await files().findByRole("button", { name: "main.rs" }));
  return (await screen.findByLabelText("Contents of src/main.rs")) as HTMLTextAreaElement;
}

beforeEach(async () => {
  await resetDaemon();
  useEditor.setState({ tabs: [], activeId: null });
  useShell.setState({ activeWorktree: "/repo", activeMain: "editor" });
});

describe("Editor panel", () => {
  it("asks for a worktree when none is selected, and calls nothing", () => {
    const daemon = repo();
    useShell.setState({ activeWorktree: null });
    render(<EditorPanel />);
    expect(screen.getByText("Select a worktree to browse its files.")).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Files" })).not.toBeInTheDocument();
    expect(daemon.calls).toHaveLength(0);
  });

  it("loads the root, then a folder only when it is opened", async () => {
    const daemon = repo();
    render(<EditorPanel />);

    const folder = await files().findByRole("button", { name: "src" });
    expect(files().getByRole("button", { name: "README.md" })).toBeInTheDocument();
    expect(folder).toHaveAttribute("aria-expanded", "false");
    expect(files().queryByRole("button", { name: "main.rs" })).not.toBeInTheDocument();
    expect(daemon.sent("GET", "/api/fs/tree").map((call) => call.query)).toEqual([
      { root: "/repo", path: "" },
    ]);

    await userEvent.click(folder);
    expect(await files().findByRole("button", { name: "main.rs" })).toBeInTheDocument();
    expect(folder).toHaveAttribute("aria-expanded", "true");
    expect(daemon.sent("GET", "/api/fs/tree").at(1)?.query).toEqual({ root: "/repo", path: "src" });

    await userEvent.click(folder);
    expect(files().queryByRole("button", { name: "main.rs" })).not.toBeInTheDocument();
  });

  it("opens a file in a tab, marks edits as unsaved and saves with Ctrl+S", async () => {
    const daemon = repo();
    render(<EditorPanel />);
    const editor = await openMain();

    expect(editor).toHaveValue("fn main() {}\n");
    expect(daemon.sent("GET", "/api/fs/file").at(0)?.query).toEqual({
      root: "/repo",
      path: "src/main.rs",
    });
    const tab = screen.getByRole("tab", { name: "main.rs" });
    expect(tab).toHaveAttribute("aria-selected", "true");
    expect(files().getByRole("button", { name: "main.rs" })).toHaveAttribute(
      "aria-current",
      "true",
    );

    await userEvent.type(editor, "// more");
    expect(screen.getByRole("tab", { name: "main.rs, unsaved changes" })).toBeInTheDocument();

    await userEvent.keyboard("{Control>}s{/Control}");
    await waitFor(() => expect(daemon.sent("PUT", "/api/fs/file")).toHaveLength(1));
    expect(daemon.sent("PUT", "/api/fs/file").at(0)?.body).toEqual({
      root: "/repo",
      path: "src/main.rs",
      content: "fn main() {}\n// more",
      expected_modified_ms: 1000,
    });
    await waitFor(() => expect(screen.getByRole("tab", { name: "main.rs" })).toBeInTheDocument());

    // The next save presents the time the daemon returned for the last one.
    await userEvent.type(editor, "!");
    await userEvent.keyboard("{Meta>}s{/Meta}");
    await waitFor(() => expect(daemon.sent("PUT", "/api/fs/file")).toHaveLength(2));
    expect(daemon.sent("PUT", "/api/fs/file").at(1)?.body?.expected_modified_ms).toBe(2000);
  });

  it("keeps each open file's text when switching tabs", async () => {
    repo();
    render(<EditorPanel />);
    const main = await openMain();
    await userEvent.type(main, "x");
    await userEvent.click(files().getByRole("button", { name: "README.md" }));
    const readme = await screen.findByLabelText("Contents of README.md");
    expect(readme).toHaveValue("# Hello\n");
    expect(screen.getByRole("tabpanel", { name: "README.md" })).toBeVisible();

    await userEvent.click(screen.getByRole("tab", { name: "main.rs, unsaved changes" }));
    expect(screen.getByLabelText("Contents of src/main.rs")).toHaveValue("fn main() {}\nx");
  });

  it("explains a save conflict and lets the user overwrite", async () => {
    let refuse = true;
    const daemon = repo({
      "PUT /api/fs/file": ({ body }) =>
        refuse && body?.expected_modified_ms !== undefined
          ? {
              status: 409,
              json: {
                code: "conflict",
                message: "src/main.rs changed on disk since it was opened",
              },
            }
          : { json: { path: "src/main.rs", size: 1, modified_ms: 5000 } },
    });
    render(<EditorPanel />);
    const editor = await openMain();
    await userEvent.type(editor, "mine");
    await userEvent.keyboard("{Control>}s{/Control}");

    const notice = await screen.findByRole("alert");
    expect(notice).toHaveTextContent("src/main.rs changed on disk since it was opened");
    // Nothing was lost and the file is still marked unsaved.
    expect(editor).toHaveValue("fn main() {}\nmine");
    expect(screen.getByRole("tab", { name: "main.rs, unsaved changes" })).toBeInTheDocument();

    await userEvent.click(within(notice).getByRole("button", { name: "Overwrite" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    const puts = daemon.sent("PUT", "/api/fs/file");
    expect(puts).toHaveLength(2);
    expect(puts.at(1)?.body).toEqual({
      root: "/repo",
      path: "src/main.rs",
      content: "fn main() {}\nmine",
    });
    expect(screen.getByRole("tab", { name: "main.rs" })).toBeInTheDocument();
    refuse = false;
  });

  it("reloads the version on disk after a conflict when asked", async () => {
    let onDisk = "fn main() {}\n";
    const daemon = repo({
      "GET /api/fs/file": ({ query }) => ({
        json: { path: query.path, content: onDisk, size: onDisk.length, modified_ms: 1000 },
      }),
      "PUT /api/fs/file": () => ({
        status: 409,
        json: { code: "conflict", message: "src/main.rs changed on disk since it was opened" },
      }),
    });
    render(<EditorPanel />);
    const editor = await openMain();
    await userEvent.type(editor, "mine");
    onDisk = "// rewritten by an agent\n";
    await userEvent.keyboard("{Control>}s{/Control}");

    await userEvent.click(await screen.findByRole("button", { name: "Reload from disk" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Contents of src/main.rs")).toHaveValue(
        "// rewritten by an agent\n",
      ),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "main.rs" })).toBeInTheDocument();
    expect(daemon.sent("PUT", "/api/fs/file")).toHaveLength(1);
  });

  it("shows a save failure and keeps the edits", async () => {
    repo({
      "PUT /api/fs/file": () => ({
        status: 500,
        json: { code: "internal", message: "Permission denied (os error 13)" },
      }),
    });
    render(<EditorPanel />);
    const editor = await openMain();
    await userEvent.type(editor, "x");
    await userEvent.keyboard("{Control>}s{/Control}");

    const notice = await screen.findByRole("alert");
    expect(notice).toHaveTextContent("Permission denied");
    expect(screen.getByRole("tab", { name: "main.rs, unsaved changes" })).toBeInTheDocument();
    await userEvent.click(within(notice).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("says why a binary or oversized file cannot be opened", async () => {
    repo({
      "GET /api/fs/file": () => ({
        status: 400,
        json: {
          code: "invalid",
          message: "README.md is a binary file and cannot be opened as text",
        },
      }),
    });
    render(<EditorPanel />);
    await userEvent.click(await files().findByRole("button", { name: "README.md" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("README.md is a binary file and cannot be opened as text");
    expect(screen.queryByLabelText("Contents of README.md")).not.toBeInTheDocument();
    expect(within(alert).getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("shows the daemon's message when the tree cannot be listed", async () => {
    repo({
      "GET /api/fs/tree": () => ({
        status: 404,
        json: { code: "not_found", message: "/repo does not exist" },
      }),
    });
    render(<EditorPanel />);
    expect(await files().findByRole("alert")).toHaveTextContent("/repo does not exist");
  });

  it("asks before closing a file with unsaved changes", async () => {
    repo();
    render(<EditorPanel />);
    const editor = await openMain();
    await userEvent.type(editor, "x");

    await userEvent.click(screen.getByRole("button", { name: "Close main.rs" }));
    const notice = screen.getByRole("alert");
    expect(notice).toHaveTextContent("main.rs has unsaved changes.");
    await userEvent.click(within(notice).getByRole("button", { name: "Cancel" }));
    expect(screen.getByLabelText("Contents of src/main.rs")).toHaveValue("fn main() {}\nx");

    await userEvent.click(screen.getByRole("button", { name: "Close main.rs" }));
    await userEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
    expect(screen.getByText("Choose a file on the left to open it.")).toBeInTheDocument();
  });

  it("opens the file named by a workspace:open-file event", async () => {
    const daemon = repo();
    render(<EditorPanel />);
    await files().findByRole("button", { name: "src" });

    act(() => {
      window.dispatchEvent(
        new CustomEvent("workspace:open-file", { detail: { path: "/repo/src/main.rs" } }),
      );
    });
    expect(await screen.findByLabelText("Contents of src/main.rs")).toHaveValue("fn main() {}\n");

    // A file outside the worktree is addressed relative to its own folder.
    act(() => {
      window.dispatchEvent(
        new CustomEvent("workspace:open-file", { detail: { path: "/elsewhere/README.md" } }),
      );
    });
    await screen.findByRole("tab", { name: "README.md in elsewhere" });
    expect(daemon.sent("GET", "/api/fs/file").map((call) => call.query)).toEqual([
      { root: "/repo", path: "src/main.rs" },
      { root: "/elsewhere", path: "README.md" },
    ]);

    // Malformed requests are ignored.
    act(() => {
      window.dispatchEvent(new CustomEvent("workspace:open-file", { detail: { path: 42 } }));
      window.dispatchEvent(new CustomEvent("workspace:open-file", { detail: { path: "rel.txt" } }));
      window.dispatchEvent(new CustomEvent("workspace:open-file"));
    });
    expect(screen.getAllByRole("tab")).toHaveLength(2);
  });

  it("creates a new file and opens it", async () => {
    const daemon = repo({
      "POST /api/fs/create": ({ body }) => ({
        json: { name: "notes.md", path: body?.path, kind: "file", size: 0, symlink: false },
      }),
      "GET /api/fs/file": ({ query }) => ({
        json: { path: query.path, content: "", size: 0, modified_ms: 1 },
      }),
    });
    render(<EditorPanel />);
    await userEvent.click(screen.getByRole("button", { name: "New file" }));
    await userEvent.type(screen.getByLabelText("New file path"), "docs/notes.md{Enter}");

    expect(await screen.findByLabelText("Contents of docs/notes.md")).toHaveValue("");
    expect(daemon.sent("POST", "/api/fs/create").at(0)?.body).toEqual({
      root: "/repo",
      path: "docs/notes.md",
      kind: "file",
    });
    expect(screen.queryByLabelText("New file path")).not.toBeInTheDocument();
  });

  it("asks the daemon for ignored files when the toggle is on", async () => {
    const daemon = repo();
    render(<EditorPanel />);
    await files().findByRole("button", { name: "src" });
    await userEvent.click(screen.getByRole("button", { name: "Show ignored files" }));
    await waitFor(() =>
      expect(daemon.sent("GET", "/api/fs/tree").at(-1)?.query).toEqual({
        root: "/repo",
        path: "",
        show_ignored: "true",
      }),
    );
  });

  it("tells two files with the same name in two worktrees apart", async () => {
    const daemon = repo();
    render(<EditorPanel />);
    await userEvent.click(await files().findByRole("button", { name: "README.md" }));
    await userEvent.type(await screen.findByLabelText("Contents of README.md"), "one");
    expect(screen.getByText("Files").parentElement).toHaveTextContent("Filesrepo");

    // The sidebar (or another window) switches the active worktree.
    act(() => useShell.setState({ activeWorktree: "/code/other" }));
    await waitFor(() =>
      expect(daemon.sent("GET", "/api/fs/tree").map((call) => call.query.root)).toContain(
        "/code/other",
      ),
    );
    expect(screen.getByText("Files").parentElement).toHaveTextContent("Filesother");
    // The tab that is still open says it is the other worktree's file.
    const first = screen.getByRole("tab", { name: "README.md in repo, unsaved changes" });
    expect(first).toHaveTextContent("README.mdrepo");
    expect(screen.getByRole("button", { name: "Close README.md in repo" })).toBeInTheDocument();

    await userEvent.click(await files().findByRole("button", { name: "README.md" }));
    const second = await screen.findByRole("tab", { name: "README.md" });
    expect(second).toHaveAttribute("aria-selected", "true");
    expect(second).not.toBe(first);
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(screen.getByRole("tabpanel", { name: "README.md" })).toBeVisible();
    // The hidden panel of the other file has its own name too.
    expect(
      screen.getAllByRole("tabpanel", { hidden: true }).map((el) => el.getAttribute("aria-label")),
    ).toEqual(["README.md in repo", "README.md"]);

    // Saving goes to the worktree the tab in front belongs to.
    await userEvent.keyboard("{Control>}s{/Control}");
    await waitFor(() => expect(daemon.sent("PUT", "/api/fs/file")).toHaveLength(1));
    expect(daemon.sent("PUT", "/api/fs/file").at(0)?.body?.root).toBe("/code/other");
  });

  /** Opens main.rs (left clean) and README.md (edited), as files of `/repo`. */
  async function openCleanAndEdited() {
    await openMain();
    await userEvent.click(files().getByRole("button", { name: "README.md" }));
    await userEvent.type(await screen.findByLabelText("Contents of README.md"), "mine");
  }

  it("closes a removed worktree's clean tabs and keeps edited ones with a way out", async () => {
    let removed = false;
    const gone = () => ({
      status: 404,
      json: { code: "not_found", message: "/repo does not exist" },
    });
    const daemon = repo({
      "GET /api/fs/tree": ({ query }) =>
        removed
          ? gone()
          : {
              json: {
                path: query.path ?? "",
                entries: query.path
                  ? [file("main.rs", "src/main.rs")]
                  : [dir("src"), file("README.md")],
                truncated: false,
              },
            },
      "PUT /api/fs/file": gone,
    });
    render(<EditorPanel />);
    await openCleanAndEdited();
    expect(screen.getAllByRole("tab")).toHaveLength(2);

    // The worktree is removed: the sidebar clears the selection and the
    // daemon announces the change.
    removed = true;
    act(() => useShell.setState({ activeWorktree: null }));
    await act(async () => emit("worktrees", "changed", { repo: "r1" }));

    await waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(1));
    expect(screen.getByRole("tab", { name: "README.md in repo, unsaved changes" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    const notice = screen.getByRole("alert");
    expect(notice).toHaveTextContent(
      "The worktree repo no longer exists, so README.md can’t be saved.",
    );
    // The text is still there, and saving is not attempted any more.
    expect(screen.getByLabelText("Contents of README.md")).toHaveValue("# Hello\nmine");
    await userEvent.keyboard("{Control>}s{/Control}");
    expect(daemon.sent("PUT", "/api/fs/file")).toHaveLength(0);
    expect(within(notice).queryByRole("button", { name: "Overwrite" })).not.toBeInTheDocument();

    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await userEvent.click(within(notice).getByRole("button", { name: "Copy text" }));
    expect(writeText).toHaveBeenCalledWith("# Hello\nmine");
    expect(await within(notice).findByText(/Copied\./)).toBeInTheDocument();

    await userEvent.click(within(notice).getByRole("button", { name: "Discard changes" }));
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
  });

  it("finds out from a failed save that the worktree is gone", async () => {
    repo({
      "PUT /api/fs/file": () => ({
        status: 404,
        json: { code: "not_found", message: "/repo does not exist" },
      }),
    });
    render(<EditorPanel />);
    await openCleanAndEdited();
    await userEvent.keyboard("{Control>}s{/Control}");

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The worktree repo no longer exists, so README.md can’t be saved.",
    );
    expect(screen.getAllByRole("tab")).toHaveLength(1);
    expect(screen.getByLabelText("Contents of README.md")).toHaveValue("# Hello\nmine");
  });

  it("closes clean tabs and marks edited ones when the app switches daemon", async () => {
    const daemon = repo();
    render(<EditorPanel />);
    await openCleanAndEdited();

    act(() => setDaemon({ url: "http://other-machine.test:7433" }));

    await waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(1));
    const notice = screen.getByRole("alert");
    expect(notice).toHaveTextContent(
      "README.md was opened on another daemon, so it can’t be saved from here.",
    );
    expect(within(notice).getByRole("button", { name: "Copy text" })).toBeInTheDocument();
    // The other machine's copy of that path is never written.
    await userEvent.keyboard("{Control>}s{/Control}");
    expect(daemon.sent("PUT", "/api/fs/file")).toHaveLength(0);

    await userEvent.click(within(notice).getByRole("button", { name: "Discard changes" }));
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
  });

  it("shows the tree first, the open file next, and a way back", async () => {
    repo();
    const { container } = render(<EditorPanel />);
    const panel = container.querySelector(".editor");
    expect(panel).toHaveAttribute("data-pane", "files");

    await openMain();
    expect(panel).toHaveAttribute("data-pane", "editor");
    await userEvent.click(screen.getByRole("button", { name: "Back to files" }));
    expect(panel).toHaveAttribute("data-pane", "files");

    // Choosing the file again shows it; closing the last file shows the tree.
    await userEvent.click(files().getByRole("button", { name: "main.rs" }));
    expect(panel).toHaveAttribute("data-pane", "editor");
    await userEvent.click(screen.getByRole("button", { name: "Close main.rs" }));
    expect(panel).toHaveAttribute("data-pane", "files");
  });
});
