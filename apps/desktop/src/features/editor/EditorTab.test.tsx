import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CommandLayer, listCommands, runCommand } from "../../app/commands";
import { settleConfirm, useOverlays } from "../../app/overlays";
import { useShell } from "../../app/store";
import { initialPanes, type Tab } from "../../app/workspace/model";
import { everyTab, resetWorkspace, useWorkspace } from "../../app/workspace/store";
import { resetDaemon } from "../../lib/daemon";
import type { DaemonEvent } from "../../lib/events";
import { EditorBackground } from "./Background";
import type { CodeEditorProps } from "./CodeEditor";
import { EditorTabLabel, EditorTabView, saveDoc } from "./EditorTab";
import { marksFromDiff } from "./marks";
import { fileRef, openFile, parseFileRef } from "./open";
import { flushDrafts, isDirty, tabId, useEditor } from "./store";
import { saveUntitled } from "./UntitledView";
import { dropUntitled, editUntitled, flushUntitled, untitledText, useUntitled } from "./untitled";
// Registers the editor kind's close guard, as the app does.
import "./tab";

// CodeMirror needs real layout; the tab only relies on this small contract.
vi.mock("./CodeEditor", () => ({
  CodeEditor: ({ path, language, initialValue, value, revision, onChange }: CodeEditorProps) => (
    <textarea
      key={revision}
      aria-label={`Contents of ${path}`}
      data-language={language ?? "plain"}
      defaultValue={value ?? initialValue}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
}));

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

interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  body: Record<string, unknown> | null;
}

type Reply = { status?: number; json: unknown };

/** A stand-in daemon with `src/main.rs` and `README.md`; `routes` replaces replies. */
function repo(routes: Record<string, (call: Call) => Reply> = {}) {
  const contents: Record<string, string> = {
    "src/main.rs": "fn main() {}\n",
    "README.md": "# Hello\n",
  };
  let clock = 1000;
  const all: Record<string, (call: Call) => Reply> = {
    "GET /api/fs/tree": ({ query }) => ({
      json: { path: query.path ?? "", entries: [], truncated: false },
    }),
    "GET /api/fs/file": ({ query }) => {
      const content = contents[query.path ?? ""] ?? "";
      return { json: { path: query.path, content, size: content.length, modified_ms: clock } };
    },
    "PUT /api/fs/file": ({ body }) => {
      clock += 1000;
      return { json: { path: body?.path, size: 1, modified_ms: clock } };
    },
    ...routes,
  };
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
      const route = all[`${call.method} ${call.path}`];
      const reply = route
        ? route(call)
        : { status: 404, json: { code: "not_found", message: "no such route" } };
      return new Response(JSON.stringify(reply.json), { status: reply.status ?? 200 });
    }),
  );
  return {
    sent: (method: string, path: string) =>
      calls.filter((call) => call.method === method && call.path === path),
  };
}

const conflict: Reply = {
  status: 409,
  json: { code: "conflict", message: "src/main.rs changed on disk since it was opened" },
};

const MAIN = fileRef("/repo", "src/main.rs");
const mainId = tabId("/repo", "src/main.rs");
const doc = (id = mainId) => useEditor.getState().tabs.find((item) => item.id === id);

/** Opens a file through the workspace store, as the Files tab does. */
function openTabFor(root: string, path: string): { paneId: string; tab: Tab } {
  act(() => openFile(root, path));
  const ref = fileRef(root, path);
  for (const pane of useWorkspace.getState().panes) {
    const tab = pane.tabs.find((candidate) => candidate.ref === ref);
    if (tab) return { paneId: pane.id, tab };
  }
  throw new Error(`no tab for ${path}`);
}

const editorTabs = () =>
  useWorkspace
    .getState()
    .panes.flatMap((pane) => pane.tabs)
    .filter((tab) => tab.kind === "editor");

function View({ at, visible = true }: { at: { paneId: string; tab: Tab }; visible?: boolean }) {
  return <EditorTabView tab={at.tab} paneId={at.paneId} visible={visible} focused={visible} />;
}

async function renderMain() {
  const at = openTabFor("/repo", "src/main.rs");
  const view = render(<View at={at} />);
  const editor = (await screen.findByLabelText("Contents of src/main.rs")) as HTMLTextAreaElement;
  return { at, editor, ...view };
}

beforeEach(async () => {
  await resetDaemon();
  useEditor.setState({ tabs: [], activeId: null });
  useUntitled.setState({ texts: {}, asking: null });
  localStorage.removeItem("editor.untitled");
  useOverlays.setState({ toasts: [], confirm: null });
  resetWorkspace();
  useShell.setState({ activeWorktree: "/repo", welcomeDismissed: true });
});

describe("file refs", () => {
  it("names a file by its root and the path inside it", () => {
    expect(fileRef("/repo/", "src/a.ts")).toBe("/repo\nsrc/a.ts");
    expect(parseFileRef("/repo\nsrc/a.ts")).toEqual({ root: "/repo", path: "src/a.ts" });
    expect(parseFileRef(undefined)).toBeNull();
    expect(parseFileRef("README.md")).toBeNull();
  });

  it("opens one tab per file and comes back to it", () => {
    repo();
    const first = openTabFor("/repo", "src/main.rs");
    openTabFor("/repo", "README.md");
    expect(editorTabs().map((tab) => tab.ref)).toEqual([MAIN, fileRef("/repo", "README.md")]);

    const again = openTabFor("/repo", "src/main.rs");
    expect(again.tab.id).toBe(first.tab.id);
    expect(editorTabs()).toHaveLength(2);
    const pane = useWorkspace.getState().panes.find((item) => item.id === again.paneId);
    expect(pane?.active).toBe(first.tab.id);
  });

  it("uses up an editor tab that has no file", () => {
    repo();
    act(() => useWorkspace.getState().openTab("editor"));
    expect(editorTabs().map((tab) => tab.ref)).toEqual([undefined]);
    openTabFor("/repo", "README.md");
    expect(editorTabs().map((tab) => tab.ref)).toEqual([fileRef("/repo", "README.md")]);
  });
});

describe("EditorTabView", () => {
  it("shows the file under a header with its folders, state and language", async () => {
    repo();
    const { editor, container } = await renderMain();
    expect(editor).toHaveValue("fn main() {}\n");
    expect(container.querySelector(".ed-dirs")).toHaveTextContent("src/");
    expect(container.querySelector(".ed-file")).toHaveTextContent("main.rs");
    expect(screen.getByRole("status")).toHaveTextContent("Saved");
    expect(screen.getByText("Rust")).toBeInTheDocument();
    // The tree is the Files tab's now.
    expect(screen.queryByRole("navigation", { name: "Files" })).toBeNull();
  });

  it("says Edited while there are unsaved changes, and saves", async () => {
    const daemon = repo();
    const { editor } = await renderMain();
    await userEvent.type(editor, "// more");
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Edited"));

    await act(async () => {
      expect(await saveDoc(mainId)).toBe(true);
    });
    const [put] = daemon.sent("PUT", "/api/fs/file");
    expect(put?.body).toMatchObject({
      root: "/repo",
      path: "src/main.rs",
      content: "fn main() {}\n// more",
      expected_modified_ms: 1000,
    });
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Saved"));
  });

  it("has a Save button while there are unsaved changes, for a phone without Cmd or Ctrl", async () => {
    const daemon = repo();
    const { editor } = await renderMain();
    // The style sheet is not loaded here, so the button counts as drawn.
    const save = () => screen.queryByRole("button", { name: "Save main.rs" });
    expect(save()).toBeNull();
    await userEvent.type(editor, "// more");
    await waitFor(() => expect(save()).toBeInTheDocument());

    await userEvent.click(save() as HTMLElement);
    await waitFor(() => expect(save()).toBeNull());
    const [put] = daemon.sent("PUT", "/api/fs/file");
    expect(put?.body).toMatchObject({ path: "src/main.rs", content: "fn main() {}\n// more" });
    expect(screen.getByRole("status")).toHaveTextContent("Saved");
  });

  it("marks the tab while the file has unsaved changes", async () => {
    repo();
    const { at, editor } = await renderMain();
    const label = render(<EditorTabLabel tab={at.tab} active />);
    const dirty = () =>
      useWorkspace
        .getState()
        .panes.flatMap((pane) => pane.tabs)
        .find((tab) => tab.id === at.tab.id)?.dirty;
    expect(dirty()).toBeFalsy();
    expect(label.container.querySelector(".ed-tab")).toHaveTextContent("main.rs");
    // The strip draws the dot from the tab itself: one mark, the stage's.
    await userEvent.type(editor, "x");
    await waitFor(() => expect(dirty()).toBe(true));
    await act(async () => {
      expect(await saveDoc(mainId)).toBe(true);
    });
    await waitFor(() => expect(dirty()).toBeFalsy());
  });

  it("says so when the file changes on disk under unsaved edits, once", async () => {
    let onDisk = 1000;
    repo({
      "GET /api/fs/file": ({ query }) => ({
        json: { path: query.path, content: "fn main() {}\n", size: 13, modified_ms: onDisk },
      }),
    });
    const { editor } = await renderMain();
    await userEvent.type(editor, "x");
    onDisk = 2000;
    await act(async () => {
      await useEditor.getState().revalidate(mainId);
    });
    expect(
      await screen.findByText("This file changed on disk while you were editing."),
    ).toBeVisible();
    expect(doc()?.notice?.kind).toBe("conflict");
    // The edits are kept.
    expect(doc()?.content).toBe("fn main() {}\nx");

    // Dismissed: the same change is not reported again.
    act(() => useEditor.getState().dismissNotice(mainId));
    await act(async () => {
      await useEditor.getState().revalidate(mainId);
    });
    expect(doc()?.notice).toBeNull();
  });

  it("names the worktree of a file from another one", async () => {
    repo();
    const at = openTabFor("/elsewhere/feature", "a.txt");
    const { container } = render(
      <>
        <View at={at} />
        <EditorTabLabel tab={at.tab} active />
      </>,
    );
    await screen.findByLabelText("Contents of a.txt");
    expect(container.querySelector(".ed-dir-root")).toHaveTextContent("feature");
    expect(container.querySelector(".ed-tab-root")).toHaveTextContent("feature");
  });

  it("offers to reload or overwrite when the file changed on disk", async () => {
    let refuse = true;
    const daemon = repo({
      "PUT /api/fs/file": ({ body }) =>
        refuse && body?.expected_modified_ms !== undefined
          ? conflict
          : { json: { path: "src/main.rs", size: 1, modified_ms: 5000 } },
    });
    const { editor } = await renderMain();
    await userEvent.type(editor, "mine");
    await act(async () => {
      expect(await saveDoc(mainId)).toBe(false);
    });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This file changed on disk while you were editing.",
    );
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Not saved"));

    // Saving again is refused until the banner is answered.
    await act(async () => {
      expect(await saveDoc(mainId)).toBe(false);
    });
    expect(daemon.sent("PUT", "/api/fs/file")).toHaveLength(1);

    await userEvent.click(screen.getByRole("button", { name: "Overwrite" }));
    await waitFor(() => expect(daemon.sent("PUT", "/api/fs/file")).toHaveLength(2));
    expect(daemon.sent("PUT", "/api/fs/file")[1]?.body).not.toHaveProperty("expected_modified_ms");
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    refuse = false;
  });

  it("reloads the version on disk after a conflict when asked", async () => {
    let onDisk = "fn main() {}\n";
    repo({
      "GET /api/fs/file": ({ query }) => ({
        json: { path: query.path, content: onDisk, size: onDisk.length, modified_ms: 1000 },
      }),
      "PUT /api/fs/file": () => conflict,
    });
    const { editor } = await renderMain();
    await userEvent.type(editor, "mine");
    onDisk = "// rewritten by an agent\n";
    await act(async () => {
      await saveDoc(mainId);
    });
    await userEvent.click(await screen.findByRole("button", { name: "Reload from disk" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Contents of src/main.rs")).toHaveValue(
        "// rewritten by an agent\n",
      ),
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("picks up a change on disk when the tab comes back, and says so", async () => {
    let onDisk = "fn main() {}\n";
    let modified = 1000;
    repo({
      "GET /api/fs/file": ({ query }) => ({
        json: { path: query.path, content: onDisk, size: onDisk.length, modified_ms: modified },
      }),
    });
    const { at, rerender } = await renderMain();
    rerender(<View at={at} visible={false} />);
    onDisk = "fn main() { run() }\n";
    modified = 2000;
    rerender(<View at={at} />);
    await waitFor(() =>
      expect(screen.getByLabelText("Contents of src/main.rs")).toHaveValue("fn main() { run() }\n"),
    );
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Updated from disk"));
  });

  it("leaves local edits alone when the file changes on disk", async () => {
    let onDisk = "fn main() {}\n";
    let modified = 1000;
    repo({
      "GET /api/fs/file": ({ query }) => ({
        json: { path: query.path, content: onDisk, size: onDisk.length, modified_ms: modified },
      }),
    });
    const { at, editor, rerender } = await renderMain();
    await userEvent.type(editor, "mine");
    rerender(<View at={at} visible={false} />);
    onDisk = "other\n";
    modified = 2000;
    rerender(<View at={at} />);
    await act(async () => {});
    expect(screen.getByLabelText("Contents of src/main.rs")).toHaveValue("fn main() {}\nmine");
  });

  it("says why a file cannot be opened and tries again", async () => {
    let broken = true;
    repo({
      "GET /api/fs/file": ({ query }) =>
        broken
          ? { status: 400, json: { code: "invalid", message: "src/main.rs is a binary file" } }
          : { json: { path: query.path, content: "ok\n", size: 3, modified_ms: 1 } },
    });
    render(<View at={openTabFor("/repo", "src/main.rs")} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("src/main.rs is a binary file");
    broken = false;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByLabelText("Contents of src/main.rs")).toHaveValue("ok\n");
  });

  it("closes the tab of a removed worktree when nothing is unsaved", async () => {
    let gone = false;
    repo({
      "GET /api/fs/tree": ({ query }) =>
        gone
          ? { status: 404, json: { code: "not_found", message: "/repo does not exist" } }
          : { json: { path: query.path ?? "", entries: [], truncated: false } },
    });
    await renderMain();
    gone = true;
    await act(async () => {
      await useEditor.getState().checkRoots();
    });
    expect(editorTabs()).toHaveLength(0);
  });

  it("keeps unsaved text when its worktree is removed, to copy or discard", async () => {
    let gone = false;
    const daemon = repo({
      "GET /api/fs/tree": ({ query }) =>
        gone
          ? { status: 404, json: { code: "not_found", message: "/repo does not exist" } }
          : { json: { path: query.path ?? "", entries: [], truncated: false } },
    });
    const { editor } = await renderMain();
    await userEvent.type(editor, "keep me");
    gone = true;
    await act(async () => {
      await useEditor.getState().checkRoots();
    });
    expect(editorTabs()).toHaveLength(1);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The worktree repo no longer exists, so main.rs can’t be saved.",
    );
    await act(async () => {
      expect(await saveDoc(mainId)).toBe(false);
    });
    expect(daemon.sent("PUT", "/api/fs/file")).toHaveLength(0);

    await userEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(editorTabs()).toHaveLength(0);
    expect(doc()).toBeUndefined();
  });
});

/** The tab as the stage draws it: from the store, so a change of `ref` shows. */
function Live({ id, paneId }: { id: string; paneId: string }) {
  const tab = useWorkspace((state) =>
    state.panes.flatMap((pane) => pane.tabs).find((candidate) => candidate.id === id),
  );
  return tab ? <EditorTabView tab={tab} paneId={paneId} visible focused /> : null;
}

describe("an editor tab with no file", () => {
  const PYTHON = "import os\n\ndef main():\n    print(os.getcwd())\n";

  const created = {
    "POST /api/fs/create": ({ body }: Call) => ({
      json: { name: "x", path: body?.path, kind: "file", size: 0, symlink: false },
    }),
  };
  const tree = {
    "GET /api/fs/tree": ({ query }: Call) => ({
      json: {
        path: query.path ?? "",
        entries: [{ name: "README.md", path: "README.md", kind: "file", size: 8, symlink: false }],
        truncated: false,
      },
    }),
  };

  /** A new editor tab, drawn with the editor's commands beside it. */
  function renderBlank() {
    act(() => useWorkspace.getState().openTab("editor", { fresh: true }));
    const blank = editorTabs().find((tab) => !tab.ref);
    const paneId = useWorkspace.getState().focusedPane;
    if (!blank) throw new Error("no editor tab");
    const view = render(
      <>
        <CommandLayer />
        <EditorBackground />
        <Live id={blank.id} paneId={paneId} />
      </>,
    );
    const buffer = screen.getByLabelText("Contents of Untitled") as HTMLTextAreaElement;
    return { blank, paneId, buffer, ...view };
  }

  it("shows the worktree's files beside an empty plain-text buffer", async () => {
    const daemon = repo(tree);
    const { blank, buffer, container } = renderBlank();
    expect(buffer).toHaveValue("");
    expect(buffer).toHaveAttribute("data-language", "plain");
    expect(container.querySelector(".ed-file")).toHaveTextContent("Untitled");
    expect(screen.getByText("Plain text")).toBeInTheDocument();
    expect(blank.dirty).toBeFalsy();

    const files = screen.getByRole("navigation", { name: "Files" });
    expect(files).toBeInTheDocument();
    expect(daemon.sent("GET", "/api/fs/tree")[0]?.query).toMatchObject({ root: "/repo" });

    // A file picked from the tree takes the empty tab's place.
    await userEvent.click(await screen.findByRole("button", { name: "README.md" }));
    expect(editorTabs().map((tab) => tab.ref)).toEqual([fileRef("/repo", "README.md")]);
  });

  it("names the tab Untitled", () => {
    repo();
    act(() => useWorkspace.getState().openTab("editor"));
    const [blank] = editorTabs();
    if (!blank) throw new Error("no editor tab");
    render(<EditorTabLabel tab={blank} active />);
    expect(screen.getByText("Untitled")).toBeInTheDocument();
  });

  it("detects the language from what is typed, and marks the tab unsaved", async () => {
    repo();
    const { blank, buffer } = renderBlank();
    await userEvent.click(buffer);
    await userEvent.paste(PYTHON);
    expect(await screen.findByText("Python")).toBeInTheDocument();
    expect(buffer).toHaveAttribute("data-language", "py");
    expect(untitledText(blank.id)).toBe(PYTHON);
    expect(editorTabs()[0]?.dirty).toBe(true);

    // Back to nothing: plain text again, and nothing to save.
    await userEvent.clear(buffer);
    expect(await screen.findByText("Plain text")).toBeInTheDocument();
    expect(editorTabs()[0]?.dirty).toBeFalsy();
  });

  it("saves with Mod+Shift+S: asks for a path, writes the file, and becomes its tab", async () => {
    const daemon = repo(created);
    const { blank, buffer } = renderBlank();
    await userEvent.click(buffer);
    await userEvent.paste(PYTHON);
    await screen.findByText("Python");

    const mac = /Mac/.test(navigator.platform);
    await userEvent.keyboard(
      mac ? "{Meta>}{Shift>}s{/Shift}{/Meta}" : "{Control>}{Shift>}S{/Shift}{/Control}",
    );
    const field = (await screen.findByLabelText("Save as")) as HTMLInputElement;
    // The extension follows the language; the name is selected, ready to be replaced.
    expect(field).toHaveValue("untitled.py");
    expect(field).toHaveFocus();
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, "untitled".length]);

    await userEvent.keyboard("tools/list{Enter}");
    await waitFor(() =>
      expect(editorTabs().map((tab) => tab.ref)).toEqual([fileRef("/repo", "tools/list.py")]),
    );
    expect(editorTabs()[0]?.id).toBe(blank.id);
    expect(editorTabs()[0]?.dirty).toBeFalsy();
    expect(daemon.sent("POST", "/api/fs/create")[0]?.body).toEqual({
      root: "/repo",
      path: "tools/list.py",
      kind: "file",
    });
    expect(daemon.sent("PUT", "/api/fs/file")[0]?.body).toEqual({
      root: "/repo",
      path: "tools/list.py",
      content: PYTHON,
    });
    expect(untitledText(blank.id)).toBe("");
    // It is a file's tab now.
    expect(await screen.findByLabelText("Contents of tools/list.py")).toBeInTheDocument();
  });

  it("saves what is typed while the file is being written", async () => {
    const written: unknown[] = [];
    let id = "";
    repo({
      ...created,
      "PUT /api/fs/file": ({ body }) => {
        written.push(body?.content);
        // Typed before the daemon's first answer is back.
        if (written.length === 1) editUntitled(id, "one two");
        return { json: { path: body?.path, size: 1, modified_ms: 1 } };
      },
    });
    act(() => useWorkspace.getState().openTab("editor", { fresh: true }));
    id = editorTabs()[0]?.id ?? "";
    act(() => editUntitled(id, "one"));
    await act(async () => {
      expect(await saveUntitled(id, "/repo", "notes.txt")).toBeNull();
    });
    expect(written).toEqual(["one", "one two"]);
    expect(editorTabs()[0]?.ref).toBe(fileRef("/repo", "notes.txt"));
    expect(untitledText(id)).toBe("");
  });

  it("leaves the file as it was saved when the tab is closed while it is written", async () => {
    const written: unknown[] = [];
    let id = "";
    repo({
      ...created,
      "PUT /api/fs/file": ({ body }) => {
        written.push(body?.content);
        // What the close guard does for "Discard".
        dropUntitled(id);
        const pane = useWorkspace.getState().panes[0];
        if (pane) useWorkspace.getState().closeTab(pane.id, id, true);
        return { json: { path: body?.path, size: 1, modified_ms: 1 } };
      },
    });
    act(() => useWorkspace.getState().openTab("editor", { fresh: true }));
    id = editorTabs()[0]?.id ?? "";
    act(() => editUntitled(id, "one"));
    await act(async () => {
      await saveUntitled(id, "/repo", "notes.txt");
    });
    expect(written).toEqual(["one"]);
  });

  it("still becomes the file's tab when another workspace was selected while it was written", async () => {
    repo(created);
    act(() => useWorkspace.getState().openTab("editor", { fresh: true }));
    const blank = editorTabs().find((tab) => !tab.ref);
    if (!blank) throw new Error("no editor tab");
    act(() => editUntitled(blank.id, PYTHON));
    const saving = saveUntitled(blank.id, "/repo", "tools/list.py");
    // The tab's stage is parked before the daemon has answered.
    act(() => {
      const { layout, tree: split, panes, focusedPane } = useWorkspace.getState();
      useWorkspace.setState({
        parked: { "/repo": { layout, tree: split, panes, focusedPane } },
        workspaceId: "/repo-other",
        ...initialPanes(),
      });
    });
    await act(async () => {
      expect(await saving).toBeNull();
    });
    const parked = useWorkspace.getState().parked["/repo"]?.panes.flatMap((pane) => pane.tabs);
    expect(parked?.find((tab) => tab.id === blank.id)).toMatchObject({
      ref: fileRef("/repo", "tools/list.py"),
    });
    expect(untitledText(blank.id)).toBe("");
  });

  it("saves the same way with plain Save, and Escape calls it off", async () => {
    const daemon = repo(created);
    renderBlank();
    expect(listCommands().find((command) => command.id === "editor.saveAs")?.shortcut).toBe(
      "Mod+Shift+S",
    );
    await act(async () => {
      await runCommand("editor.save");
    });
    const field = await screen.findByLabelText("Save as");
    expect(field).toHaveValue("untitled.txt");
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByLabelText("Save as")).toBeNull();
    expect(daemon.sent("POST", "/api/fs/create")).toHaveLength(0);

    // The button in the header asks too; an empty buffer makes an empty file.
    await userEvent.click(screen.getByRole("button", { name: "Save as…" }));
    await userEvent.clear(await screen.findByLabelText("Save as"));
    await userEvent.keyboard("/notes.txt{Enter}");
    await waitFor(() =>
      expect(editorTabs().map((tab) => tab.ref)).toEqual([fileRef("/repo", "notes.txt")]),
    );
    expect(daemon.sent("PUT", "/api/fs/file")).toHaveLength(0);
  });

  it("asks before replacing a file that is already there", async () => {
    const daemon = repo({
      "POST /api/fs/create": () => ({
        status: 400,
        json: { code: "invalid", message: "README.md already exists" },
      }),
    });
    const { blank, buffer } = renderBlank();
    await userEvent.click(buffer);
    await userEvent.paste("# Notes\n");
    act(() => {
      void runCommand("editor.saveAs");
    });
    const field = await screen.findByLabelText("Save as");
    await userEvent.clear(field);
    await userEvent.type(field, "README.md{Enter}");
    await waitFor(() => expect(useOverlays.getState().confirm?.title).toBe("Replace README.md?"));

    // No: nothing is written and the text stays.
    await act(async () => settleConfirm(false));
    expect(daemon.sent("PUT", "/api/fs/file")).toHaveLength(0);
    expect(untitledText(blank.id)).toBe("# Notes\n");
    expect(screen.getByLabelText("Save as")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(useOverlays.getState().confirm).not.toBeNull());
    await act(async () => settleConfirm(true));
    await waitFor(() =>
      expect(editorTabs().map((tab) => tab.ref)).toEqual([fileRef("/repo", "README.md")]),
    );
    expect(daemon.sent("PUT", "/api/fs/file")[0]?.body).toMatchObject({ content: "# Notes\n" });
  });

  it("says why a save failed and keeps the text", async () => {
    repo({
      "POST /api/fs/create": () => ({
        status: 400,
        json: { code: "invalid", message: "../x leaves the root" },
      }),
    });
    const { blank } = renderBlank();
    act(() => editUntitled(blank.id, "keep me"));
    act(() => {
      void runCommand("editor.saveAs");
    });
    await userEvent.type(await screen.findByLabelText("Save as"), "{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent("../x leaves the root");
    expect(untitledText(blank.id)).toBe("keep me");
    expect(editorTabs()[0]?.ref).toBeUndefined();
  });

  it("is not used up by another file once it has text, and asks before closing", async () => {
    repo();
    const { blank, paneId } = renderBlank();
    act(() => editUntitled(blank.id, "a thought"));
    openTabFor("/repo", "README.md");
    expect(editorTabs().map((tab) => tab.ref)).toEqual([undefined, fileRef("/repo", "README.md")]);

    act(() => useWorkspace.getState().closeTab(paneId, blank.id));
    expect(useOverlays.getState().confirm?.title).toBe("Close Untitled?");
    await act(async () => settleConfirm(false));
    expect(editorTabs()).toHaveLength(2);

    act(() => useWorkspace.getState().closeTab(paneId, blank.id));
    await act(async () => settleConfirm(true));
    expect(editorTabs().map((tab) => tab.ref)).toEqual([fileRef("/repo", "README.md")]);
    expect(untitledText(blank.id)).toBe("");
  });

  it("keeps its text across a reload of the window", () => {
    repo();
    const { blank, paneId, unmount } = renderBlank();
    act(() => editUntitled(blank.id, "half a thought"));
    flushUntitled();
    expect(localStorage.getItem("editor.untitled")).toContain("half a thought");
    unmount();

    render(<EditorTabView tab={blank} paneId={paneId} visible focused />);
    expect(screen.getByLabelText("Contents of Untitled")).toHaveValue("half a thought");

    act(() => editUntitled(blank.id, ""));
    flushUntitled();
    expect(localStorage.getItem("editor.untitled")).toBeNull();
  });

  it("has no file tree and nothing to save to without a worktree", () => {
    repo();
    act(() => useShell.setState({ activeWorktree: null }));
    renderBlank();
    expect(screen.queryByRole("navigation", { name: "Files" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Save as…" })).toBeNull();
    expect(listCommands().some((command) => command.id === "editor.saveAs")).toBe(false);
  });
});

describe("closing an editor tab", () => {
  it("closes a saved file at once and forgets it", async () => {
    repo();
    const { at, unmount } = await renderMain();
    act(() => useWorkspace.getState().closeTab(at.paneId, at.tab.id));
    expect(editorTabs()).toHaveLength(0);
    expect(useOverlays.getState().confirm).toBeNull();
    unmount();
    expect(doc()).toBeUndefined();
  });

  it("asks before closing a file with unsaved changes", async () => {
    repo();
    const { at, editor } = await renderMain();
    await userEvent.type(editor, "x");

    act(() => useWorkspace.getState().closeTab(at.paneId, at.tab.id));
    expect(editorTabs()).toHaveLength(1);
    expect(useOverlays.getState().confirm).toMatchObject({
      title: "Close main.rs?",
      confirmLabel: "Discard",
    });
    await act(async () => settleConfirm(false));
    expect(editorTabs()).toHaveLength(1);
    expect(doc()?.content).toBe("fn main() {}\nx");

    act(() => useWorkspace.getState().closeTab(at.paneId, at.tab.id));
    await act(async () => settleConfirm(true));
    expect(editorTabs()).toHaveLength(0);
    expect(doc()).toBeUndefined();
  });
});

describe("EditorBackground", () => {
  const command = (id: string) => listCommands().find((candidate) => candidate.id === id);
  /** `listCommands` leaves out the ones that are turned off. */
  const on = (id: string) => command(id) !== undefined;

  it("opens the file another feature asks for", async () => {
    repo();
    render(<EditorBackground />);
    act(() => {
      window.dispatchEvent(
        new CustomEvent("workspace:open-file", { detail: { path: "/repo/src/main.rs" } }),
      );
      window.dispatchEvent(new CustomEvent("workspace:open-file", { detail: { path: 7 } }));
      window.dispatchEvent(
        new CustomEvent("workspace:open-file", { detail: { path: "/other/notes.md" } }),
      );
    });
    expect(editorTabs().map((tab) => tab.ref)).toEqual([MAIN, fileRef("/other", "notes.md")]);
    await act(async () => {});
  });

  it("saves, cycles and closes against the focused editor tab", async () => {
    const daemon = repo();
    const at = openTabFor("/repo", "src/main.rs");
    render(
      <>
        <CommandLayer />
        <EditorBackground />
        <View at={at} />
      </>,
    );
    const editor = await screen.findByLabelText("Contents of src/main.rs");
    expect(on("editor.save")).toBe(true);
    expect(on("editor.next")).toBe(false);
    expect(command(`editor.show./repo/src/main.rs`)?.title).toBe("Open file: src/main.rs");

    await userEvent.type(editor, "y");
    await act(async () => {
      await runCommand("editor.save");
    });
    await waitFor(() => expect(daemon.sent("PUT", "/api/fs/file")).toHaveLength(1));

    openTabFor("/repo", "README.md");
    expect(on("editor.next")).toBe(true);
    await act(async () => {
      await runCommand("editor.next");
    });
    const pane = () => useWorkspace.getState().panes.find((item) => item.id === at.paneId);
    expect(pane()?.active).toBe(at.tab.id);

    await act(async () => {
      await runCommand("editor.close");
    });
    expect(editorTabs().map((tab) => tab.ref)).toEqual([fileRef("/repo", "README.md")]);

    // Another kind of tab in front: the editor's keys are not taken.
    act(() => useWorkspace.getState().openTab("term"));
    expect(on("editor.save")).toBe(false);
  });

  it("goes to a file with Mod+P and opens the one chosen", async () => {
    const daemon = repo({
      "GET /api/fs/files": () => ({
        json: { files: ["README.md", "src/lib.rs", "src/main.rs"], truncated: false },
      }),
    });
    render(
      <>
        <CommandLayer />
        <EditorBackground />
      </>,
    );
    expect(command("editor.goToFile")?.shortcut).toBe("Mod+P");
    expect(command("editor.goToLine")?.shortcut).toBe("Ctrl+G");

    const mac = /Mac/.test(navigator.platform);
    await userEvent.keyboard(mac ? "{Meta>}p{/Meta}" : "{Control>}p{/Control}");
    const input = await screen.findByRole("combobox", { name: /Search files by name/ });
    expect(input).toHaveValue("");
    expect(await screen.findByRole("option", { name: /lib\.rs/ })).toBeInTheDocument();
    expect(daemon.sent("GET", "/api/fs/files")[0]?.query).toEqual({ root: "/repo" });

    await userEvent.type(input, "main");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
    expect(screen.getByRole("option")).toHaveTextContent("main.rs");
    expect(screen.getByRole("option")).toHaveTextContent("src");
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(editorTabs().map((tab) => tab.ref)).toEqual([MAIN]));
    // One request for the whole time the palette was open.
    expect(daemon.sent("GET", "/api/fs/files")).toHaveLength(1);

    // ":" is the go-to-line mode; no editor is mounted here, and it says so.
    await userEvent.keyboard("{Control>}g{/Control}");
    expect(await screen.findByRole("combobox", { name: /Go to line/ })).toHaveValue(":");
    expect(screen.getByText(/No file is in front/)).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");

    // Without a worktree there are no files to go to.
    act(() => useShell.setState({ activeWorktree: null }));
    expect(on("editor.goToFile")).toBe(false);
  });
});

describe("drafts", () => {
  it("keeps unsaved text across a reload of the window", async () => {
    repo();
    await useEditor.getState().open("/repo", "src/main.rs");
    useEditor.getState().edit(mainId, "fn main() { draft }\n");
    flushDrafts();
    const stored = localStorage.getItem("editor.drafts");
    expect(stored).toContain("draft");

    // A new window: the store is empty, the storage is not.
    useEditor.setState({ tabs: [], activeId: null });
    localStorage.setItem("editor.drafts", stored ?? "");
    await useEditor.getState().open("/repo", "src/main.rs");
    const restored = doc();
    expect(restored?.content).toBe("fn main() { draft }\n");
    expect(restored?.saved).toBe("fn main() {}\n");
    expect(restored && isDirty(restored)).toBe(true);
    expect(restored?.notice).toBeNull();

    // Saved: nothing left to keep.
    await useEditor.getState().save(mainId);
    flushDrafts();
    expect(localStorage.getItem("editor.drafts")).toBeNull();
  });

  it("asks before saving a draft over a file that changed meanwhile", async () => {
    let modified = 1000;
    repo({
      "GET /api/fs/file": ({ query }) => ({
        json: { path: query.path, content: "disk\n", size: 5, modified_ms: modified },
      }),
      "PUT /api/fs/file": ({ body }) =>
        body?.expected_modified_ms === modified
          ? { json: { path: body?.path, size: 1, modified_ms: modified } }
          : conflict,
    });
    await useEditor.getState().open("/repo", "src/main.rs");
    useEditor.getState().edit(mainId, "mine\n");
    flushDrafts();
    const stored = localStorage.getItem("editor.drafts") ?? "";

    useEditor.setState({ tabs: [], activeId: null });
    localStorage.setItem("editor.drafts", stored);
    modified = 2000;
    await useEditor.getState().open("/repo", "src/main.rs");
    expect(doc()?.content).toBe("mine\n");
    expect(doc()?.notice?.kind).toBe("conflict");
    expect(await useEditor.getState().save(mainId)).toBe(false);
  });
});

describe("marksFromDiff", () => {
  it("tells added lines from ones that replace others", () => {
    const diff = [
      "diff --git a/a.ts b/a.ts",
      "index 1..2 100644",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1,4 +1,5 @@",
      " one",
      "-two",
      "+TWO",
      "+two and a half",
      " three",
      "+four",
      "@@ -10,2 +11,1 @@ fn x()",
      " ten",
      "-eleven",
      "\\ No newline at end of file",
      "",
    ].join("\n");
    expect([...marksFromDiff(diff)]).toEqual([
      [2, "m"],
      [3, "a"],
      [5, "a"],
    ]);
    expect(marksFromDiff("").size).toBe(0);
  });
});

describe("editor tabs of a workspace that is not the selected one", () => {
  const listed = (path: string, main: boolean) => ({
    repo: "r1",
    path,
    branch: main ? "main" : "feat/other",
    head: "abc1234def",
    detached: false,
    bare: false,
    locked: false,
    prunable: false,
    main,
    dirty: false,
  });

  function twoWorkspaces() {
    useWorkspace.getState().syncDaemon(
      [
        {
          repo: { id: "r1", path: "/repo", name: "repo" },
          worktrees: [listed("/repo", true), listed("/repo-other", false)],
          error: null,
        },
      ],
      [],
    );
    act(() => useShell.getState().setActiveWorktree("/repo"));
  }

  it("keeps unsaved text, its name and its own root while another workspace is selected", async () => {
    const user = userEvent.setup();
    repo();
    twoWorkspaces();
    const { at, editor } = await renderMain();
    await user.type(editor, "// edit");
    expect(isDirty(doc() as NonNullable<ReturnType<typeof doc>>)).toBe(true);
    const mine = () => everyTab(useWorkspace.getState()).find((tab) => tab.id === at.tab.id);
    expect(mine()).toMatchObject({ title: "main.rs", sub: "src" });

    act(() => useWorkspace.getState().selectWorkspace("/repo-other"));

    // Not on screen, still open: the tab, its document and what was typed.
    expect(editorTabs()).toHaveLength(0);
    expect(mine()).toMatchObject({ ref: MAIN, dirty: true });
    expect(doc()?.content).toContain("// edit");
    // The file is still of its own worktree: not marked as living elsewhere.
    render(<EditorTabLabel tab={mine() as Tab} active={false} />);
    expect(document.querySelector(".ed-tab-root")).toBeNull();

    act(() => useWorkspace.getState().selectWorkspace("/repo"));
    expect(editorTabs().map((tab) => tab.id)).toEqual([at.tab.id]);
    expect(doc()?.content).toContain("// edit");
  });

  it("keeps an untitled buffer's text across a switch and back", () => {
    twoWorkspaces();
    act(() => useWorkspace.getState().openTab("editor", { fresh: true }));
    const blank = editorTabs().find((tab) => !parseFileRef(tab.ref));
    if (!blank) throw new Error("no untitled tab");
    act(() => editUntitled(blank.id, "notes"));

    act(() => useWorkspace.getState().selectWorkspace("/repo-other"));
    act(() => useWorkspace.getState().selectWorkspace("/repo"));

    expect(editorTabs().some((tab) => tab.id === blank.id)).toBe(true);
    expect(untitledText(blank.id)).toBe("notes");
  });

  it("shows the name the user gave the tab in its label", () => {
    render(
      <EditorTabLabel tab={{ id: "t9", kind: "editor", ref: MAIN, name: "Entry point" }} active />,
    );
    expect(screen.getByText("Entry point")).toBeInTheDocument();
  });
});
