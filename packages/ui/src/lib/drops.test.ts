import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDaemon } from "./daemon";
import {
  dropFailure,
  filesOf,
  guardStrayDrops,
  hasFiles,
  keepFile,
  keepFiles,
  shellQuote,
} from "./drops";

describe("shellQuote", () => {
  it("leaves a plain path as it is", () => {
    expect(shellQuote("/Users/me/data/drops/ab12/shot-1.png")).toBe(
      "/Users/me/data/drops/ab12/shot-1.png",
    );
  });

  it("quotes anything a shell would read as more than one word", () => {
    expect(shellQuote("/a/Application Support/x.png")).toBe("'/a/Application Support/x.png'");
    expect(shellQuote("/a/it's $HOME;rm.png")).toBe("'/a/it'\\''s $HOME;rm.png'");
    expect(shellQuote("/a/(1).png")).toBe("'/a/(1).png'");
  });
});

describe("files of a drop or paste", () => {
  const file = new File(["x"], "a.png", { type: "image/png" });

  it("knows a drag carries files from its types alone, before the drop", () => {
    expect(hasFiles({ types: ["Files"], files: [] } as unknown as DataTransfer)).toBe(true);
    expect(hasFiles({ types: ["text/plain"], files: [] } as unknown as DataTransfer)).toBe(false);
    expect(hasFiles(null)).toBe(false);
  });

  it("reads a transfer that lists its files but no types, and none from nothing", () => {
    const bare = { files: [file] } as unknown as DataTransfer;
    expect(hasFiles(bare)).toBe(true);
    expect(filesOf(bare)).toEqual([file]);
    expect(filesOf({} as DataTransfer)).toEqual([]);
    expect(filesOf(null)).toEqual([]);
  });

  it("leaves out a dropped folder, which has no bytes to send", () => {
    const folder = new File([], "folder");
    const entry = (isDirectory: boolean) => ({
      kind: "file",
      webkitGetAsEntry: () => ({ isDirectory }),
    });
    const transfer = {
      types: ["Files"],
      files: [folder, file],
      items: [{ kind: "string" }, entry(true), entry(false)],
    } as unknown as DataTransfer;
    expect(filesOf(transfer)).toEqual([file]);
  });
});

describe("keepFile", () => {
  const fetched = vi.fn();

  beforeEach(() => {
    fetched.mockReset();
    vi.stubGlobal("fetch", fetched);
    setDaemon({ url: "http://127.0.0.1:9", token: "tok" });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const answer = (status: number, body: unknown) =>
    fetched.mockResolvedValue(new Response(JSON.stringify(body), { status }));

  it("sends the bytes to the daemon and returns the path it has there", async () => {
    answer(200, { path: "/data/drops/1/Screen Shot.png", name: "Screen Shot.png", size: 3 });
    const file = new File(["png"], "Screen Shot.png", { type: "image/png" });

    await expect(keepFile(file)).resolves.toMatchObject({ path: "/data/drops/1/Screen Shot.png" });

    const [url, init] = fetched.mock.calls[0] ?? [];
    expect(url).toBe("http://127.0.0.1:9/api/fs/drop?name=Screen%20Shot.png");
    expect(init).toMatchObject({
      method: "POST",
      headers: { "Content-Type": "image/png", Authorization: "Bearer tok" },
    });
    expect(init.body).toBe(file);
  });

  it("names a pasted picture by the time, since every one arrives as image.png", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-30T21:15:02Z"));
    answer(200, { path: "/p", name: "n", size: 1 });
    await keepFile(new File(["x"], "image.png", { type: "image/jpeg" }));
    expect(fetched.mock.calls[0]?.[0]).toContain("name=pasted-20261230-211502.jpg");
  });

  it("names a pasted picture of an odd type .png rather than put the type in a path", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-30T21:15:02Z"));
    for (const type of ["image/svg+xml", ""]) {
      fetched.mockClear();
      answer(200, { path: "/p", name: "n", size: 1 });
      await keepFile(new File(["x"], "image.png", { type }));
      expect(fetched.mock.calls[0]?.[0]).toMatch(/name=pasted-20261230-211502\.png$/);
    }
  });

  it("fails with the status when the answer is not the daemon's", async () => {
    fetched.mockResolvedValue(new Response("<html>", { status: 502, statusText: "Bad Gateway" }));
    await expect(keepFile(new File(["x"], "a.png"))).rejects.toMatchObject({
      status: 502,
      code: "internal",
      message: "Bad Gateway",
    });
    // Accepted, says the status, but there is no path to give anybody.
    fetched.mockResolvedValue(new Response("<html>", { status: 200, statusText: "OK" }));
    await expect(keepFile(new File(["x"], "a.png"))).rejects.toThrow();
  });

  it("sends several files, answers in their order, and fails as a whole", async () => {
    const files = [new File(["1"], "one.txt"), new File(["2"], "two.txt")];
    const named = (url: string) => new URL(url).searchParams.get("name") ?? "";
    fetched.mockImplementation(async (url: string) => {
      // The first is the slower one.
      if (named(url) === "one.txt") await new Promise((resolve) => setTimeout(resolve, 5));
      return new Response(JSON.stringify({ path: `/drops/${named(url)}`, name: "", size: 1 }));
    });
    const kept = await keepFiles(files);
    expect(kept.map((file) => file.path)).toEqual(["/drops/one.txt", "/drops/two.txt"]);

    fetched.mockImplementation(async (url: string) =>
      named(url) === "two.txt"
        ? new Response(JSON.stringify({ code: "io", message: "disk full" }), { status: 500 })
        : new Response(JSON.stringify({ path: "/drops/one.txt", name: "", size: 1 })),
    );
    const failure = await keepFiles(files).catch((error: unknown) => error);
    expect(dropFailure(failure)).toBe("Could not add the file: disk full");
    expect(dropFailure("cancelled")).toBe("Could not add the file: cancelled");
  });

  it("fails with what the daemon said", async () => {
    answer(413, { code: "too_large", message: "the file is too large: the limit is 25 MB" });
    await expect(keepFile(new File(["x"], "a.png"))).rejects.toThrow(
      "the file is too large: the limit is 25 MB",
    );
  });

  it("does not send a file the daemon would refuse for its size", async () => {
    const big = new File(["x"], "big.mov");
    Object.defineProperty(big, "size", { value: 26 * 1024 * 1024 });
    await expect(keepFile(big)).rejects.toThrow("big.mov is too large: the limit is 25 MB");
    expect(fetched).not.toHaveBeenCalled();
  });
});

describe("guardStrayDrops", () => {
  let remove: () => void;
  beforeEach(() => {
    remove = guardStrayDrops();
  });
  afterEach(() => remove());

  function send(type: string, target: Element, types: string[]) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    const dataTransfer = { types, files: [], dropEffect: "copy" };
    Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
    target.dispatchEvent(event);
    return { event, dataTransfer };
  }

  it("stops a file dropped where nothing takes files from replacing the app", () => {
    const over = send("dragover", document.body, ["Files"]);
    expect(over.event.defaultPrevented).toBe(true);
    expect(over.dataTransfer.dropEffect).toBe("none");
    expect(send("drop", document.body, ["Files"]).event.defaultPrevented).toBe(true);
  });

  it("leaves other drags, and the code editor's own file drop, alone", () => {
    expect(send("drop", document.body, ["text/plain"]).event.defaultPrevented).toBe(false);

    const editor = document.createElement("div");
    editor.className = "cm-content";
    document.body.append(editor);
    const over = send("dragover", editor, ["Files"]);
    expect(over.event.defaultPrevented).toBe(false);
    expect(over.dataTransfer.dropEffect).toBe("copy");
    editor.remove();
  });
});
