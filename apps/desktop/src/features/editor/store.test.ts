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

    useEditor.getState().edit(id, "my edit");
    await useEditor.getState().revalidate(id);
    expect(tab().content).toBe("my edit");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Unchanged on disk: the editor is left alone (no remount).
    useEditor.getState().edit(id, "v2 from an agent");
    fetchMock.mockResolvedValueOnce(fileReply("v2 from an agent", 20));
    await useEditor.getState().revalidate(id);
    expect(tab().revision).toBe(opened + 1);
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
