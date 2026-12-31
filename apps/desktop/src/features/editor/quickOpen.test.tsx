import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openPalette, type PaletteItem, useCommandStore } from "../../app/commands";
import { useShell } from "../../app/store";
import { focusedTab } from "../../app/workspace/model";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import { resetDaemon } from "../../lib/daemon";
import { CodeEditor } from "./CodeEditor";
import { openFile, parseFileRef } from "./open";
import {
  filesMode,
  lineMode,
  MAX_ROWS,
  parsePosition,
  rankPaths,
  resetQuickOpen,
  scorePath,
  setFrontFile,
  splitQuery,
} from "./quickOpen";
import * as reveal from "./reveal";
import { tabId } from "./store";

const fetchMock = vi.fn();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const FILES = [
  "README.md",
  "apps/desktop/src/features/editor/store.ts",
  "apps/desktop/src/features/editor/store.test.ts",
  "apps/desktop/src/app/store.ts",
  "apps/desktop/src/app/store/notes.md",
  "crates/core/src/fs/mod.rs",
  "docs/features/editor.md",
];

const search = async (query: string) => await filesMode.search(query, new AbortController().signal);
const titles = (items: { title: string; detail?: string }[]) =>
  items.map((item) => (item.detail ? `${item.detail}/${item.title}` : item.title));
const inFront = () => parseFileRef(focusedTab(useWorkspace.getState())?.ref);

beforeEach(async () => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => json({ files: FILES, truncated: false }));
  await resetDaemon();
  resetQuickOpen();
  resetWorkspace();
  useShell.setState({ activeWorktree: "/repo", welcomeDismissed: true });
  useCommandStore.setState({ paletteOpen: false });
  openPalette("");
});

describe("parsing a line", () => {
  it("reads a line, and a column after : or ,", () => {
    expect(parsePosition("42")).toEqual({ line: 42 });
    expect(parsePosition(" 42:7 ")).toEqual({ line: 42, column: 7 });
    expect(parsePosition("42,7")).toEqual({ line: 42, column: 7 });
    // A column still being typed.
    expect(parsePosition("42:")).toEqual({ line: 42 });
  });

  it("refuses anything that is not a line number", () => {
    for (const text of ["", "0", "-3", "abc", "4x", "1:2:3", "1.5"]) {
      expect(parsePosition(text), text).toBeNull();
    }
  });

  it("takes a line off the end of a file query", () => {
    expect(splitQuery("store.ts:42")).toEqual({ name: "store.ts", position: { line: 42 } });
    expect(splitQuery("src/app.tsx:42:7")).toEqual({
      name: "src/app.tsx",
      position: { line: 42, column: 7 },
    });
    expect(splitQuery("store.ts")).toEqual({ name: "store.ts", position: null });
    expect(splitQuery("store.ts:")).toEqual({ name: "store.ts:", position: null });
    expect(splitQuery("a:b")).toEqual({ name: "a:b", position: null });
  });
});

describe("ranking paths", () => {
  it("puts a match in the file name above a match in the folder", () => {
    const ranked = rankPaths(FILES, "store");
    expect(ranked.slice(0, 3)).toEqual([
      "apps/desktop/src/app/store.ts",
      "apps/desktop/src/features/editor/store.ts",
      "apps/desktop/src/features/editor/store.test.ts",
    ]);
    // The file that only lives in a folder called store comes after them.
    expect(ranked[3]).toBe("apps/desktop/src/app/store/notes.md");
  });

  it("matches letters in order across folders, and nothing else", () => {
    expect(rankPaths(FILES, "edstore")[0]).toBe("apps/desktop/src/features/editor/store.ts");
    expect(rankPaths(FILES, "zzz")).toEqual([]);
    expect(scorePath("zzz", "README.md")).toBeNull();
  });

  it("matches a query with a slash on the path, not the name", () => {
    expect(rankPaths(FILES, "fs/mod")).toEqual(["crates/core/src/fs/mod.rs"]);
    expect(rankPaths(FILES, "app/store")[0]).toBe("apps/desktop/src/app/store.ts");
  });

  it("stops at the limit", () => {
    const many = Array.from({ length: 500 }, (_, index) => `src/file${index}.ts`);
    expect(rankPaths(many, "file")).toHaveLength(MAX_ROWS);
  });
});

describe("the files mode", () => {
  it("asks the daemon for the selected worktree's files once per opening", async () => {
    await search("");
    await search("sto");
    await search("store");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("/api/fs/files?root=%2Frepo");

    openPalette("");
    await search("");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Another worktree has other files.
    useShell.setState({ activeWorktree: "/other" });
    await search("");
    expect(String(fetchMock.mock.calls[2]?.[0])).toContain("root=%2Fother");
  });

  it("lists nothing without a worktree, and asks again after a failure", async () => {
    useShell.setState({ activeWorktree: null });
    expect(await search("store")).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();

    useShell.setState({ activeWorktree: "/repo" });
    fetchMock.mockImplementationOnce(async () =>
      json({ code: "not_found", message: "/repo does not exist" }, 404),
    );
    await expect(search("store")).rejects.toThrow("/repo does not exist");
    expect(await search("store")).not.toEqual([]);
  });

  it("shows the name as the title and the folder beside it, best match first", async () => {
    const items = await search("store");
    expect(items[0]).toMatchObject({ title: "store.ts", detail: "apps/desktop/src/app" });
    expect(items.every((item) => item.group === undefined)).toBe(true);
    expect((await search("readme"))[0]).toMatchObject({ title: "README.md", detail: undefined });
  });

  it("with nothing typed lists the open files first, the one in front on top", async () => {
    openFile("/repo", "docs/features/editor.md");
    openFile("/repo", "crates/core/src/fs/mod.rs");
    const items = await search("");
    expect(titles(items).slice(0, 3)).toEqual([
      "crates/core/src/fs/mod.rs",
      "docs/features/editor.md",
      "README.md",
    ]);
    expect(items.map((item) => item.group).slice(0, 3)).toEqual([
      "Open files",
      "Open files",
      "Files",
    ]);
    // An open file is not listed a second time.
    expect(items).toHaveLength(FILES.length);
  });

  it("opens the chosen file in an editor tab", async () => {
    const [first] = await search("fsmod");
    await first?.run();
    expect(inFront()).toEqual({ root: "/repo", path: "crates/core/src/fs/mod.rs" });
  });

  it("opens name:line at that line", async () => {
    const go = vi.spyOn(reveal, "revealLine");
    const [first] = await search("fsmod:42:7");
    expect(first).toMatchObject({ title: "mod.rs" });
    await first?.run();
    expect(inFront()).toEqual({ root: "/repo", path: "crates/core/src/fs/mod.rs" });
    expect(go).toHaveBeenCalledWith(tabId("/repo", "crates/core/src/fs/mod.rs"), {
      line: 42,
      column: 7,
    });
    go.mockRestore();
  });
});

describe("the line mode", () => {
  const TEXT = "one\ntwo\nthree\nfour\nfive";
  const id = tabId("/repo", "a.txt");
  const find = (query: string) =>
    lineMode.search(query, new AbortController().signal) as PaletteItem[];
  const mount = () =>
    render(<CodeEditor docId={id} path="a.txt" initialValue={TEXT} onChange={vi.fn()} />);

  it("has nothing to offer while no file is in front", () => {
    expect(find("42")).toEqual([]);
    // A file that is in front but whose editor is not on screen yet.
    setFrontFile(id);
    expect(find("42")).toEqual([]);
    expect(lineMode.empty).toMatch(/No file is in front/);
  });

  it("moves the cursor of the editor in front and gives it the keyboard", async () => {
    const { container } = mount();
    setFrontFile(id);
    expect(reveal.cursorOf(id)).toEqual({ line: 1, column: 1, lines: 5 });

    const [go] = find("3:2");
    expect(go?.title).toBe("Go to line 3, column 2");
    await go?.run();
    expect(reveal.cursorOf(id)).toEqual({ line: 3, column: 2, lines: 5 });
    expect(container.querySelector(".cm-activeLine")?.textContent).toBe("three");
    expect(container.querySelector(".cm-content")).toHaveFocus();
  });

  it("stops at the last line and at the end of a line", async () => {
    mount();
    setFrontFile(id);
    const [go] = find("400");
    expect(go).toMatchObject({ title: "Go to line 5", detail: "the file has 5 lines" });
    await go?.run();
    expect(reveal.cursorOf(id)).toMatchObject({ line: 5, column: 1 });
    await find("2:99")[0]?.run();
    expect(reveal.cursorOf(id)).toMatchObject({ line: 2, column: 4 });
  });

  it("says what to type until there is a line number", () => {
    mount();
    setFrontFile(id);
    for (const query of ["", "abc"]) {
      expect(find(query)[0]).toMatchObject({
        title: "Type a line number from 1 to 5",
        detail: "now on line 1, column 1",
      });
    }
  });

  it("goes back to the file, where the cursor was, when no line was typed", async () => {
    const { container } = mount();
    setFrontFile(id);
    reveal.revealLine(id, { line: 3, column: 2 });
    await find("")[0]?.run();
    expect(reveal.cursorOf(id)).toEqual({ line: 3, column: 2, lines: 5 });
    expect(container.querySelector(".cm-content")).toHaveFocus();
  });

  it("forgets an editor that went away", () => {
    const { unmount } = mount();
    setFrontFile(id);
    unmount();
    expect(reveal.cursorOf(id)).toBeNull();
    expect(find("2")).toEqual([]);
  });

  it("goes to a line asked for before the file's editor was there", () => {
    reveal.revealLine(id, { line: 4, column: 3 });
    mount();
    expect(reveal.cursorOf(id)).toMatchObject({ line: 4, column: 3 });
    // Only the once: the next editor for the file starts at the top.
    const other = tabId("/repo", "b.txt");
    render(<CodeEditor docId={other} path="b.txt" initialValue={TEXT} onChange={vi.fn()} />);
    expect(reveal.cursorOf(other)).toMatchObject({ line: 1, column: 1 });
  });
});
