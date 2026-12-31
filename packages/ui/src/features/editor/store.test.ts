import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetDaemon } from "../../lib/daemon";
import { locate } from "./api";
import { languageName } from "./language";
import { isDirty, tabId, useEditor } from "./store";

const fetchMock = vi.fn();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const fileReply = (content: string, modified_ms: number) =>
  json({ path: "a.txt", content, size: content.length, modified_ms });

const id = tabId("/repo", "a.txt");
const tab = () => {
  const found = useEditor.getState().tabs.find((item) => item.id === id);
  if (!found) throw new Error("tab is not open");
  return found;
};

beforeEach(async () => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  await resetDaemon();
  useEditor.setState({ tabs: [], activeId: null });
});

describe("editor store", () => {
  it("saves a Windows file with its own line endings", async () => {
    fetchMock.mockResolvedValueOnce(fileReply("one\r\ntwo\r\n", 10));
    await useEditor.getState().open("/repo", "a.txt");
    // The editor works in \n; the file is not "dirty" just from being opened.
    expect(tab().content).toBe("one\ntwo\n");
    expect(isDirty(tab())).toBe(false);

    useEditor.getState().edit(id, "one\ntwo\nthree\n");
    fetchMock.mockResolvedValueOnce(json({ path: "a.txt", size: 17, modified_ms: 20 }));
    expect(await useEditor.getState().save(id)).toBe(true);

    const body = JSON.parse(fetchMock.mock.calls[1]?.[1].body);
    expect(body.content).toBe("one\r\ntwo\r\nthree\r\n");
    expect(tab().modifiedMs).toBe(20);
    expect(isDirty(tab())).toBe(false);
  });

  it("leaves untouched lines of a mixed-ending file byte-identical", async () => {
    fetchMock.mockResolvedValueOnce(fileReply("a\r\nb\nc\r\n", 10));
    await useEditor.getState().open("/repo", "a.txt");
    expect(tab().content).toBe("a\nb\nc\n");

    // Saved untouched, the file is written back exactly as it was.
    fetchMock.mockResolvedValueOnce(json({ path: "a.txt", size: 9, modified_ms: 20 }));
    await useEditor.getState().save(id);
    expect(JSON.parse(fetchMock.mock.calls[1]?.[1].body).content).toBe("a\r\nb\nc\r\n");

    // Editing the first line leaves the other lines' endings alone.
    useEditor.getState().edit(id, "A\nb\nc\n");
    fetchMock.mockResolvedValueOnce(json({ path: "a.txt", size: 9, modified_ms: 30 }));
    await useEditor.getState().save(id);
    expect(JSON.parse(fetchMock.mock.calls[2]?.[1].body).content).toBe("A\r\nb\nc\r\n");

    // Two separate edits and a new line: the line between them is still
    // untouched, and the new line gets the file's usual ending.
    useEditor.getState().edit(id, "A2\nb\nnew\nc!\n");
    fetchMock.mockResolvedValueOnce(json({ path: "a.txt", size: 9, modified_ms: 40 }));
    await useEditor.getState().save(id);
    expect(JSON.parse(fetchMock.mock.calls[3]?.[1].body).content).toBe("A2\r\nb\nnew\r\nc!\r\n");
    expect(isDirty(tab())).toBe(false);
  });

  it("keeps the endings of a file that only uses carriage returns", async () => {
    fetchMock.mockResolvedValueOnce(fileReply("old\rmac\r", 10));
    await useEditor.getState().open("/repo", "a.txt");
    expect(tab().content).toBe("old\nmac\n");

    useEditor.getState().edit(id, "new\nmac\n");
    fetchMock.mockResolvedValueOnce(json({ path: "a.txt", size: 8, modified_ms: 20 }));
    await useEditor.getState().save(id);
    expect(JSON.parse(fetchMock.mock.calls[1]?.[1].body).content).toBe("new\rmac\r");
  });

  it("stays dirty when typing continued while the save was in flight", async () => {
    fetchMock.mockResolvedValueOnce(fileReply("a", 10));
    await useEditor.getState().open("/repo", "a.txt");
    useEditor.getState().edit(id, "ab");

    let finish: (response: Response) => void = () => {};
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => (finish = resolve)));
    const saving = useEditor.getState().save(id);
    useEditor.getState().edit(id, "abc");
    // A second save while one is running is ignored rather than raced.
    expect(await useEditor.getState().save(id)).toBe(false);
    finish(json({ path: "a.txt", size: 2, modified_ms: 20 }));
    await saving;

    expect(tab().saved).toBe("ab");
    expect(isDirty(tab())).toBe(true);
  });

  it("picks up a change on disk only when there are no local edits", async () => {
    fetchMock.mockResolvedValueOnce(fileReply("v1", 10));
    await useEditor.getState().open("/repo", "a.txt");
    const opened = tab().revision;

    fetchMock.mockResolvedValueOnce(fileReply("v2 from an agent", 20));
    await useEditor.getState().revalidate(id);
    expect(tab().content).toBe("v2 from an agent");
    expect(tab().revision).toBe(opened + 1);

    // With local edits the text is kept, and the change is said once.
    useEditor.getState().edit(id, "my edit");
    fetchMock.mockResolvedValueOnce(fileReply("v3 from an agent", 30));
    await useEditor.getState().revalidate(id);
    expect(tab().content).toBe("my edit");
    expect(tab().revision).toBe(opened + 1);
    expect(tab().notice?.kind).toBe("conflict");
    useEditor.getState().dismissNotice(id);
    fetchMock.mockResolvedValueOnce(fileReply("v3 from an agent", 30));
    await useEditor.getState().revalidate(id);
    expect(tab().notice).toBeNull();

    // Unchanged on disk: the editor is left alone (no remount).
    fetchMock.mockResolvedValueOnce(fileReply("v3 from an agent", 30));
    await useEditor.getState().reload(id);
    const reloaded = tab().revision;
    fetchMock.mockResolvedValueOnce(fileReply("v3 from an agent", 30));
    await useEditor.getState().revalidate(id);
    expect(tab().revision).toBe(reloaded);
  });

  it("keeps the text when reloading fails", async () => {
    fetchMock.mockResolvedValueOnce(fileReply("v1", 10));
    await useEditor.getState().open("/repo", "a.txt");
    useEditor.getState().edit(id, "my edit");
    fetchMock.mockResolvedValueOnce(
      json({ code: "not_found", message: "a.txt does not exist" }, 404),
    );
    await useEditor.getState().reload(id);
    expect(tab().status).toBe("ready");
    expect(tab().content).toBe("my edit");
    expect(tab().notice).toEqual({ kind: "error", message: "a.txt does not exist" });
  });

  it("closes clean tabs and marks edited ones when their root is gone", async () => {
    fetchMock.mockResolvedValue(fileReply("v1", 10));
    await useEditor.getState().open("/repo", "a.txt");
    await useEditor.getState().open("/repo", "b.txt");
    await useEditor.getState().open("/other", "a.txt");
    useEditor.getState().edit(id, "my edit");

    // Saving finds out: the daemon says the root itself is missing.
    fetchMock.mockResolvedValueOnce(
      json({ code: "not_found", message: "/repo does not exist" }, 404),
    );
    expect(await useEditor.getState().save(id)).toBe(false);

    expect(useEditor.getState().tabs.map((item) => item.id)).toEqual([
      id,
      tabId("/other", "a.txt"),
    ]);
    expect(tab().gone).toBe("worktree");
    expect(tab().content).toBe("my edit");
    expect(tab().saving).toBe(false);

    // Nothing more is sent for a file that has nowhere to go.
    fetchMock.mockClear();
    expect(await useEditor.getState().save(id)).toBe(false);
    await useEditor.getState().reload(id);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("finds out from a reload that the worktree is gone, and keeps the text", async () => {
    fetchMock.mockResolvedValue(fileReply("v1", 10));
    await useEditor.getState().open("/repo", "a.txt");
    await useEditor.getState().open("/repo", "b.txt");
    useEditor.getState().edit(id, "my edit");
    fetchMock.mockResolvedValueOnce(
      json({ code: "not_found", message: "/repo does not exist" }, 404),
    );
    await useEditor.getState().reload(id);
    expect(useEditor.getState().tabs.map((item) => item.id)).toEqual([id]);
    // b.txt was in front and is gone: what is left is shown.
    expect(useEditor.getState().activeId).toBe(id);
    expect(tab()).toMatchObject({ gone: "worktree", content: "my edit", notice: null });
  });

  it("drops an answer for a file that was closed while it was read or saved", async () => {
    let answer: (response: Response) => void = () => {};
    const held = () =>
      fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => (answer = resolve)));
    const { open, close, save, revalidate } = useEditor.getState();

    held();
    const opening = open("/repo", "a.txt");
    close(id);
    answer(fileReply("late", 10));
    await opening;
    expect(useEditor.getState().tabs).toEqual([]);

    fetchMock.mockResolvedValueOnce(fileReply("v1", 10));
    await open("/repo", "a.txt");
    held();
    const checking = revalidate(id);
    close(id);
    answer(fileReply("v2", 20));
    await checking;
    expect(useEditor.getState().tabs).toEqual([]);

    fetchMock.mockResolvedValueOnce(fileReply("v1", 10));
    await open("/repo", "a.txt");
    useEditor.getState().edit(id, "mine");
    held();
    const saving = save(id);
    close(id, true);
    answer(json({ path: "a.txt", size: 4, modified_ms: 30 }));
    expect(await saving).toBe(true);
    expect(useEditor.getState().tabs).toEqual([]);
  });

  it("closes a file once its save lands on the daemon the app has since left", async () => {
    fetchMock.mockResolvedValueOnce(fileReply("v1", 10));
    await useEditor.getState().open("/repo", "a.txt");
    useEditor.getState().edit(id, "mine");
    let finish: (response: Response) => void = () => {};
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => (finish = resolve)));
    const saving = useEditor.getState().save(id);
    useEditor.getState().daemonChanged();
    expect(tab().gone).toBe("daemon");
    finish(json({ path: "a.txt", size: 4, modified_ms: 20 }));
    await saving;
    // Everything is saved, so there is nothing to rescue.
    expect(useEditor.getState().tabs).toEqual([]);
  });

  it.each([["{oops"], ["null"], ['{"\\n/repo\\na.txt": {"content": 7}}']])(
    "opens a file as it is on disk when the stored drafts are damaged: %s",
    async (stored) => {
      localStorage.setItem("editor.drafts", stored);
      fetchMock.mockResolvedValueOnce(fileReply("v1", 10));
      await useEditor.getState().open("/repo", "a.txt");
      expect(tab()).toMatchObject({ status: "ready", content: "v1", notice: null });
    },
  );

  it("does not treat a missing file as a missing root", async () => {
    fetchMock.mockResolvedValueOnce(fileReply("v1", 10));
    await useEditor.getState().open("/repo", "a.txt");
    fetchMock.mockResolvedValueOnce(
      json({ code: "not_found", message: "a.txt does not exist" }, 404),
    );
    await useEditor.getState().revalidate(id);
    fetchMock.mockResolvedValueOnce(json({ path: "", entries: [], truncated: false }));
    await useEditor.getState().checkRoots();
    expect(tab().gone).toBeNull();
  });

  it("opening the same file twice focuses the existing tab", async () => {
    fetchMock.mockResolvedValue(fileReply("v1", 10));
    await useEditor.getState().open("/repo", "a.txt");
    await useEditor.getState().open("/repo", "b.txt");
    await useEditor.getState().open("/repo", "a.txt");
    expect(useEditor.getState().tabs).toHaveLength(2);
    expect(useEditor.getState().activeId).toBe(id);
    useEditor.getState().close(id);
    expect(useEditor.getState().activeId).toBe(tabId("/repo", "b.txt"));
  });
});

describe("locate", () => {
  it("addresses files inside the worktree relative to it", () => {
    expect(locate("/repo/src/a.ts", "/repo")).toEqual({ root: "/repo", path: "src/a.ts" });
    expect(locate("/repo/src/a.ts", "/repo/")).toEqual({ root: "/repo", path: "src/a.ts" });
  });

  it("addresses other files relative to their own folder", () => {
    expect(locate("/repo-two/a.ts", "/repo")).toEqual({ root: "/repo-two", path: "a.ts" });
    expect(locate("/etc/hosts", null)).toEqual({ root: "/etc", path: "hosts" });
    expect(locate("/hosts", null)).toEqual({ root: "/", path: "hosts" });
  });
});

describe("languageName", () => {
  it("chooses by extension and falls back to plain text", () => {
    expect(languageName("src/App.TSX")).toBe("tsx");
    expect(languageName("crates/core/src/lib.rs")).toBe("rs");
    expect(languageName("Makefile")).toBeNull();
    expect(languageName(".gitignore")).toBeNull();
    expect(languageName("notes.unknown")).toBeNull();
  });
});
