import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import { DaemonError, setDaemon } from "../../lib/daemon";
import { openInEditor, readImage, readText } from "./files";

const revealLine = vi.hoisted(() => vi.fn());
vi.mock("../editor/reveal", () => ({ revealLine }));

const requests = (answer: () => Response) => {
  const fetched = vi.fn(async (_url: string, _init?: RequestInit) => answer());
  vi.stubGlobal("fetch", fetched);
  return fetched;
};

describe("reading a file the agent names", () => {
  it("asks the daemon for an image's bytes, with the token of a remote one", async () => {
    setDaemon({ url: "http://box.example:7433/", token: "secret" });
    const fetched = requests(() => new Response("png bytes"));
    const blob = await readImage("/repo/my app", "docs/a&b.png");
    expect(blob.size).toBe("png bytes".length);
    const [address, init] = fetched.mock.calls[0] ?? [];
    const url = new URL(String(address));
    expect(url.origin + url.pathname).toBe("http://box.example:7433/api/fs/image");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      root: "/repo/my app",
      path: "docs/a&b.png",
    });
    expect(init?.headers).toEqual({ Authorization: "Bearer secret" });
  });

  it("sends no authorization without a token, and rejects when there is no such image", async () => {
    setDaemon({ url: "http://127.0.0.1:7433" });
    const fetched = requests(() => new Response("", { status: 404, statusText: "Not Found" }));
    const failed = await readImage("/repo", "gone.png").catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(DaemonError);
    expect(failed).toMatchObject({ status: 404, message: "Not Found" });
    expect(fetched.mock.calls[0]?.[1]?.headers).toEqual({});
  });

  it("gives a text file's content", async () => {
    requests(() => Response.json({ path: "a.html", content: "<p>Hi</p>" }));
    expect(await readText("/repo", "a.html")).toBe("<p>Hi</p>");
  });
});

describe("opening a file in the editor", () => {
  const editorRefs = () =>
    useWorkspace
      .getState()
      .panes.flatMap((pane) => pane.tabs)
      .filter((tab) => tab.kind === "editor")
      .map((tab) => tab.ref);

  beforeEach(() => {
    revealLine.mockReset();
    resetWorkspace();
    useWorkspace
      .getState()
      .syncDaemon(
        [{ repo: { id: "r1", path: "/repo", name: "repo" }, worktrees: [], error: null }],
        [],
      );
    useWorkspace.getState().openRepo("r1");
  });

  it("shows it in a tab, and leaves the cursor alone when no line was named", () => {
    openInEditor("/repo", "lib/auth.ts");
    expect(editorRefs()).toEqual(["/repo\nlib/auth.ts"]);
    expect(revealLine).not.toHaveBeenCalled();
  });

  it("puts the cursor where the agent pointed", () => {
    openInEditor("/repo", "lib/auth.ts", { line: 42, column: 7 });
    expect(editorRefs()).toEqual(["/repo\nlib/auth.ts"]);
    expect(revealLine).toHaveBeenCalledTimes(1);
    const [docId, position] = revealLine.mock.calls[0] ?? [];
    expect(docId).toContain("lib/auth.ts");
    expect(position).toEqual({ line: 42, column: 7 });
  });
});
