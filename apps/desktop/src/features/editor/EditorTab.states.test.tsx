import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listCommands, runCommand } from "../../app/commands";
import { settleConfirm, useOverlays } from "../../app/overlays";
import { useShell } from "../../app/store";
import { focusedTab } from "../../app/workspace/model";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import { getDaemon, resetDaemon, setDaemon } from "../../lib/daemon";
import { EditorBackground } from "./Background";
import type { CodeEditorProps } from "./CodeEditor";
import { EditorTabView, saveDoc } from "./EditorTab";
import { fileRef, isUntitled, openFile, openFileAt } from "./open";
import { tabId, useEditor } from "./store";
import { saveUntitled } from "./UntitledView";
import { editUntitled, untitledText, useUntitled } from "./untitled";

// CodeMirror needs real layout; the tab only relies on this small contract.
vi.mock("./CodeEditor", () => ({
  CodeEditor: ({ path, initialValue, value, revision, marks, onChange }: CodeEditorProps) => (
    <textarea
      key={revision}
      aria-label={`Contents of ${path}`}
      data-marks={[...(marks ?? [])].map(([line, kind]) => `${line}${kind}`).join(" ")}
      defaultValue={value ?? initialValue}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
}));

// The real stream opens a WebSocket; tests never touch the network.
const handlers = new Map<string, Set<() => void>>();
vi.mock("../../lib/events", () => ({
  subscribe: (handler: () => void, topic: string) => {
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

/** The files of the stand-in daemon, all in `/repo`, and when they were last written. */
let disk: Record<string, { content: string; at: number }>;
let calls: Call[];
/** Replaces the reply of a route ("PUT /api/fs/file") for one test. */
let routes: Record<string, (call: Call) => Reply>;

function answer(call: Call): Reply {
  const route = `${call.method} ${call.path}`;
  if (routes[route]) return routes[route](call);
  const path = call.query.path ?? String(call.body?.path ?? "");
  if (route === "GET /api/fs/tree") {
    const entries = Object.keys(disk).map((name) => ({
      name,
      path: name,
      kind: "file",
      size: 1,
      symlink: false,
    }));
    return { json: { path, entries, truncated: false } };
  }
  if (route === "GET /api/fs/file" && disk[path]) {
    const { content, at } = disk[path];
    return { json: { path, content, size: content.length, modified_ms: at } };
  }
  if (route === "PUT /api/fs/file") {
    const at = (disk[path]?.at ?? 0) + 1;
    disk[path] = { content: String(call.body?.content), at };
    return { json: { path, size: 1, modified_ms: at } };
  }
  return { status: 404, json: { code: "not_found", message: `${path} does not exist` } };
}

const sent = (method: string, path: string) =>
  calls.filter((call) => call.method === method && call.path === path);

const fetchStub = async (input: string, init?: RequestInit) => {
  const url = new URL(input);
  const call: Call = {
    method: init?.method ?? "GET",
    path: url.pathname,
    query: Object.fromEntries(url.searchParams),
    body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
  };
  calls.push(call);
  const { json, status = 200 } = answer(call);
  return new Response(JSON.stringify(json), { status });
};

const A = tabId("/repo", "a.txt");
const B = tabId("/repo", "b.txt");
const doc = (id: string) => useEditor.getState().tabs.find((item) => item.id === id);
const refs = () =>
  useWorkspace
    .getState()
    .panes.flatMap((pane) => pane.tabs)
    .filter((tab) => tab.kind === "editor")
    .map((tab) => tab.ref);
const front = () => focusedTab(useWorkspace.getState());

/** The editor tab in front, as the stage draws it: from the store. */
function Front({ visible = true }: { visible?: boolean }) {
  const paneId = useWorkspace((state) => state.focusedPane);
  const tab = useWorkspace((state) => focusedTab(state));
  if (tab?.kind !== "editor") return null;
  return <EditorTabView key={tab.id} tab={tab} paneId={paneId} visible={visible} focused />;
}

const contents = (name: string) => screen.findByLabelText(`Contents of ${name}`);
const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });

/** Opens a.txt in a tab of its own and draws it. */
async function openA() {
  act(() => openFile("/repo", "a.txt"));
  const view = render(<Front />);
  return { ...view, editor: await contents("a.txt") };
}

/** Every box that is watched for a change of size, by its element. */
let boxes: Map<Element, () => void>;
function resize(element: Element, width: number) {
  Object.defineProperty(element, "clientWidth", { configurable: true, value: width });
  act(() => boxes.get(element)?.());
}

beforeEach(async () => {
  disk = { "a.txt": { content: "alpha", at: 1 }, "b.txt": { content: "beta", at: 1 } };
  calls = [];
  routes = {};
  vi.stubGlobal("fetch", vi.fn(fetchStub));
  await resetDaemon();
  boxes = new Map();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly notify: () => void) {}
      observe(element: Element) {
        boxes.set(element, this.notify);
      }
      disconnect() {}
    },
  );
  useEditor.setState({ tabs: [], activeId: null });
  useUntitled.setState({ texts: {}, asking: null });
  useOverlays.setState({ toasts: [], confirm: null });
  resetWorkspace();
  useShell.setState({ activeWorktree: "/repo", welcomeDismissed: true });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a file in an editor tab", () => {
  it("marks the lines that differ from the last commit, and none in a binary diff", async () => {
    const diff = "@@ -1 +1,2 @@\n-old\n+alpha\n+more\n";
    routes["GET /api/changes/diff"] = () => ({ json: { diff, binary: false } });
    const { editor } = await openA();
    await waitFor(() => expect(editor).toHaveAttribute("data-marks", "1m 2a"));
    expect(sent("GET", "/api/changes/diff")[0]?.query).toEqual({
      worktree: "/repo",
      path: "a.txt",
    });

    // Written by an agent: the diff is another one too.
    routes["GET /api/changes/diff"] = () => ({ json: { diff, binary: true } });
    disk["a.txt"] = { content: "omega", at: 2 };
    await act(async () => {
      await useEditor.getState().revalidate(A);
    });
    await waitFor(() => expect(sent("GET", "/api/changes/diff")).toHaveLength(2));
    await waitFor(async () => expect(await contents("a.txt")).toHaveAttribute("data-marks", ""));
    expect(await contents("a.txt")).toHaveValue("omega");
  });

  it("looks at the disk now and then while there are unsaved edits on screen", async () => {
    const { editor } = await openA();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    type(editor, "mine");
    disk["a.txt"] = { content: "theirs", at: 2 };

    // Not while the window is hidden.
    const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await act(async () => vi.advanceTimersByTime(4000));
    expect(doc(A)?.notice).toBeNull();
    hidden.mockRestore();
    await act(async () => vi.advanceTimersByTime(4000));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This file changed on disk while you were editing.",
    );
    expect(doc(A)?.content).toBe("mine");
  });

  it("shakes the question about a conflict when it is saved again unanswered", async () => {
    const animate = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "animate", { configurable: true, value: animate });
    try {
      const { editor } = await openA();
      type(editor, "mine");
      routes["PUT /api/fs/file"] = () => ({
        status: 409,
        json: { code: "conflict", message: "a.txt changed on disk" },
      });
      await act(async () => {
        await saveDoc(A);
      });
      expect(animate).not.toHaveBeenCalled();
      await act(async () => {
        await saveDoc(A);
      });
      expect(animate.mock.contexts).toEqual([screen.getByRole("alert")]);

      // Not for someone who asked for less motion.
      vi.stubGlobal("matchMedia", () => ({ matches: true }));
      await act(async () => {
        await saveDoc(A);
      });
      expect(animate).toHaveBeenCalledTimes(1);
    } finally {
      Reflect.deleteProperty(HTMLElement.prototype, "animate");
    }
  });

  it("says why a save failed until that is dismissed, and keeps the edit", async () => {
    const { editor } = await openA();
    type(editor, "mine");
    routes["PUT /api/fs/file"] = () => ({
      status: 500,
      json: { code: "internal", message: "disk full" },
    });
    await act(async () => {
      expect(await saveDoc(A)).toBe(false);
    });
    expect(screen.getByRole("alert")).toHaveTextContent("disk full");
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(editor).toHaveValue("mine");
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Edited"));
  });

  it("offers the text to copy when the app moved to another daemon", async () => {
    render(<EditorBackground />);
    const { editor } = await openA();
    type(editor, "mine");
    act(() => setDaemon({ url: "http://other.test:1" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "a.txt was opened on another daemon, so it can’t be saved from here.",
    );

    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal("navigator", Object.create(navigator, { clipboard: { value: { writeText } } }));
    await userEvent.click(screen.getByRole("button", { name: "Copy text" }));
    expect(writeText).toHaveBeenCalledWith("mine");
    await waitFor(() => expect(alert).toHaveTextContent("Copied."));

    writeText.mockRejectedValueOnce(new Error("not allowed"));
    await userEvent.click(screen.getByRole("button", { name: "Copy text" }));
    await waitFor(() =>
      expect(alert).toHaveTextContent("Copying was not allowed; select the text and copy it."),
    );
  });

  it("knows when its pane is narrow", async () => {
    const { container } = await openA();
    const root = container.querySelector(".ed-root") as HTMLElement;
    resize(root, 380);
    expect(root).toHaveAttribute("data-narrow", "true");
    resize(root, 900);
    expect(root).toHaveAttribute("data-narrow", "false");
  });
});

describe("an untitled tab", () => {
  function openBlank(text = "") {
    act(() => useWorkspace.getState().openTab("editor", { fresh: true }));
    const tab = front();
    if (!tab) throw new Error("no tab");
    if (text) act(() => editUntitled(tab.id, text));
    return tab.id;
  }

  const exists = () => ({
    status: 400,
    json: { code: "invalid", message: "a.txt already exists" },
  });

  it("saved over a file that is open goes to that file's tab, which shows the new text", async () => {
    await openA();
    const id = openBlank("from the buffer");
    routes["POST /api/fs/create"] = exists;
    let done: Promise<string | null> = Promise.resolve("not run");
    act(() => {
      done = saveUntitled(id, "/repo", "./a.txt");
    });
    await waitFor(() => expect(useOverlays.getState().confirm?.title).toBe("Replace a.txt?"));
    await act(async () => {
      settleConfirm(true);
      expect(await done).toBeNull();
    });
    expect(refs()).toEqual([fileRef("/repo", "a.txt")]);
    expect(front()?.ref).toBe(fileRef("/repo", "a.txt"));
    expect(untitledText(id)).toBe("");
    await waitFor(async () => expect(await contents("a.txt")).toHaveValue("from the buffer"));
  });

  it("empties the file it replaces when it is empty itself", async () => {
    const id = openBlank();
    routes["POST /api/fs/create"] = exists;
    const done = saveUntitled(id, "/repo", "a.txt");
    await waitFor(() => expect(useOverlays.getState().confirm).not.toBeNull());
    settleConfirm(true);
    expect(await done).toBeNull();
    expect(disk["a.txt"]?.content).toBe("");
  });

  it("asks for a file name, not a folder's, and writes nothing without one", async () => {
    const id = openBlank("text");
    expect(await saveUntitled(id, "/repo", "docs/")).toBe("Name a file, not a folder.");
    expect(await saveUntitled(id, "/repo", " / ")).toBeNull();
    expect(calls).toEqual([]);
    expect(untitledText(id)).toBe("text");
  });

  it("lists the files again when it comes back, and has no room for them when narrow", async () => {
    openBlank();
    const { container, rerender } = render(<Front />);
    expect(await screen.findByRole("button", { name: "b.txt" })).toBeInTheDocument();
    rerender(<Front visible={false} />);
    disk["new.txt"] = { content: "", at: 1 };
    rerender(<Front />);
    expect(await screen.findByRole("button", { name: "new.txt" })).toBeInTheDocument();

    const root = container.querySelector(".ed-root") as HTMLElement;
    resize(root, 400);
    expect(screen.queryByRole("navigation", { name: "Files" })).toBeNull();
    resize(root, 800);
    expect(await screen.findByRole("navigation", { name: "Files" })).toBeInTheDocument();
  });

  it("stops asking where to save when its tab goes behind another", async () => {
    const id = openBlank("text");
    const { rerender } = render(<Front />);
    await userEvent.click(screen.getByRole("button", { name: "Save as…" }));
    expect(screen.getByLabelText("Save as")).toHaveFocus();
    rerender(<Front visible={false} />);
    expect(useUntitled.getState().asking).toBeNull();
    expect(untitledText(id)).toBe("text");
  });
});

describe("the editor's commands", () => {
  const run = async (id: string) => {
    let found = false;
    await act(async () => {
      found = runCommand(id);
    });
    expect(found, `command ${id} is not available`).toBe(true);
  };

  it("step both ways through the open files, around the ends", async () => {
    render(<EditorBackground />);
    act(() => {
      for (const name of ["a.txt", "b.txt", "c.txt"]) openFile("/repo", name);
    });
    const at = () => front()?.ref?.split("\n")[1];
    expect(at()).toBe("c.txt");
    await run("editor.next");
    expect(at()).toBe("a.txt");
    await run("editor.previous");
    expect(at()).toBe("c.txt");
    await run("editor.previous");
    expect(at()).toBe("b.txt");
  });

  it("show an open file by its path, past the welcome screen", async () => {
    render(<EditorBackground />);
    act(() => {
      openFile("/repo", "a.txt");
      openFile("/repo", "b.txt");
      useShell.setState({ welcomeDismissed: false });
    });
    await run("editor.show./repo/a.txt");
    expect(front()?.ref).toBe(fileRef("/repo", "a.txt"));
    expect(useShell.getState().welcomeDismissed).toBe(true);
  });

  it("make one new file at a time: an untitled tab that is open is shown again", async () => {
    render(<EditorBackground />);
    await run("editor.newFile");
    const blank = front();
    expect(blank && isUntitled(blank)).toBe(true);
    act(() => editUntitled(blank?.id ?? "", "text"));
    act(() => openFile("/repo", "a.txt"));
    await run("editor.newFile");
    expect(front()?.id).toBe(blank?.id);
    expect(refs()).toHaveLength(2);
  });

  it("are not offered without a worktree when they need one", () => {
    act(() => useShell.setState({ activeWorktree: null }));
    render(<EditorBackground />);
    const ids = listCommands().map((command) => command.id);
    expect(ids).not.toContain("editor.newFile");
    expect(ids).not.toContain("editor.goToFile");
  });

  it.each(["worktrees", "connection"])(
    "check that the files' worktrees are still there on a %s event",
    async (topic) => {
      render(<EditorBackground />);
      await useEditor.getState().open("/repo", "a.txt");
      await useEditor.getState().open("/repo", "b.txt");
      act(() => useEditor.getState().edit(A, "mine"));
      routes["GET /api/fs/tree"] = () => ({
        status: 404,
        json: { code: "not_found", message: "/repo does not exist" },
      });
      await act(async () => {
        for (const handler of handlers.get(topic) ?? []) handler();
      });
      await waitFor(() => expect(doc(B)).toBeUndefined());
      expect(doc(A)).toMatchObject({ gone: "worktree", content: "mine" });
    },
  );

  it("save an untitled tab by asking where to", async () => {
    render(<EditorBackground />);
    await run("editor.newFile");
    await run("editor.save");
    expect(useUntitled.getState().asking).toBe(front()?.id);
  });

  it("close the clean files and keep the edited ones when the app moves to another daemon", async () => {
    render(<EditorBackground />);
    await useEditor.getState().open("/repo", "a.txt");
    await useEditor.getState().open("/repo", "b.txt");
    act(() => useEditor.getState().edit(A, "mine"));
    // The same daemon with another token is still the same machine.
    act(() => setDaemon({ ...getDaemon(), token: "new" }));
    expect(doc(B)).toBeDefined();
    act(() => setDaemon({ url: "http://other.test:1" }));
    expect(doc(B)).toBeUndefined();
    expect(doc(A)).toMatchObject({ gone: "daemon", content: "mine" });
  });
});

describe("openFileAt", () => {
  it("opens nothing for a relative path or a folder", () => {
    openFileAt("a.txt");
    openFileAt("/repo/");
    expect(refs()).toEqual([]);
    openFileAt("/repo/src/a.txt");
    expect(refs()).toEqual([fileRef("/repo", "src/a.txt")]);
  });
});
