import { beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonError, setDaemon } from "../../lib/daemon";
import {
  type Changes,
  changeMarks,
  type FileChange,
  fileDiff,
  listChanges,
  splitPath,
} from "./changes";

const fetchMock = vi.fn();

function answer(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function change(path: string, status: FileChange["status"] = "modified"): FileChange {
  return { path, old_path: null, status, added: 1, removed: 0, binary: false };
}

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  setDaemon({ url: "http://host:1", token: "secret" });
});

describe("changes client", () => {
  it("lists the changes of a worktree", async () => {
    const changes: Changes = {
      worktree: "/code/store front",
      files: [change("app/page.tsx")],
      totals: { files: 1, added: 1, removed: 0 },
      truncated: false,
    };
    fetchMock.mockResolvedValue(answer(changes));

    expect(await listChanges("/code/store front")).toEqual(changes);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://host:1/api/changes?worktree=%2Fcode%2Fstore+front");
    expect(init.method).toBe("GET");
    expect(init.headers).toMatchObject({ Authorization: "Bearer secret" });
  });

  it("asks for one file's diff, naming the old path only for a rename", async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(answer({ path: "b.ts", diff: "diff", binary: false, truncated: false })),
    );

    await fileDiff("/w", change("a.ts"));
    await fileDiff("/w", { ...change("b.ts", "renamed"), old_path: "old/b.ts" });
    await fileDiff("/w", { path: "c d.ts" });

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "http://host:1/api/changes/diff?worktree=%2Fw&path=a.ts",
      "http://host:1/api/changes/diff?worktree=%2Fw&path=b.ts&old_path=old%2Fb.ts",
      "http://host:1/api/changes/diff?worktree=%2Fw&path=c+d.ts",
    ]);
  });

  it("asks for a whole branch, and for a diff against where it began", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(answer({})));
    await listChanges("/w", undefined, "branch");
    await fileDiff("/w", { path: "a.ts" }, undefined, "abc");
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "http://host:1/api/changes?worktree=%2Fw&against=branch",
      "http://host:1/api/changes/diff?worktree=%2Fw&path=a.ts&base=abc",
    ]);
  });

  it("passes the abort signal on and surfaces the daemon's error", async () => {
    const controller = new AbortController();
    fetchMock.mockResolvedValue(
      answer(
        { code: "not_found", message: "/x is not a worktree of a registered repository" },
        404,
      ),
    );

    const error = await listChanges("/x", controller.signal).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DaemonError);
    expect(error).toMatchObject({ status: 404, code: "not_found" });

    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_, reject) =>
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
        ),
    );
    const request = listChanges("/x", controller.signal).catch((e: unknown) => e);
    await Promise.resolve();
    controller.abort();
    expect(await request).toBe(controller.signal.reason);
  });
});

describe("splitPath", () => {
  it("separates the file name from its folder", () => {
    expect(splitPath("app/checkout/page.tsx")).toEqual({ name: "page.tsx", dir: "app/checkout" });
    expect(splitPath("package.json")).toEqual({ name: "package.json", dir: "" });
    expect(splitPath("vendor/lib/")).toEqual({ name: "lib", dir: "vendor" });
  });
});

describe("changeMarks", () => {
  it("marks each changed file with its status and its folders as modified", () => {
    const marks = changeMarks([
      change("app/checkout/page.tsx"),
      change("app/new.tsx", "untracked"),
      change("gone.txt", "deleted"),
      change("vendor/lib/", "untracked"),
    ]);

    expect(Object.fromEntries(marks)).toEqual({
      app: "modified",
      "app/checkout": "modified",
      "app/checkout/page.tsx": "modified",
      "app/new.tsx": "untracked",
      "gone.txt": "deleted",
      vendor: "modified",
      "vendor/lib": "untracked",
    });
  });

  it("is empty for a clean worktree", () => {
    expect(changeMarks([]).size).toBe(0);
  });
});
