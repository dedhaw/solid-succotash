import { createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Overlays } from "../../app/overlays/Overlays";
import { setDaemon } from "../../lib/daemon";
import { FileTree } from "./FileTree";
import { parentOf } from "./fileDrop";

/** What is on the fake disk, by path. A folder ends with "/". */
let disk: Map<string, string>;
let sent: { path: string; replace: boolean }[];

beforeEach(() => {
  setDaemon({ url: "http://host:1", token: "secret" });
  disk = new Map([
    ["src/", ""],
    ["src/main.rs", "old"],
    ["README.md", "old"],
  ]);
  sent = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      const path = url.searchParams.get("path") ?? "";
      const reply = (json: unknown, status = 200) => new Response(JSON.stringify(json), { status });
      if (url.pathname === "/api/fs/add") {
        const replace = url.searchParams.get("replace") === "true";
        sent.push({ path, replace });
        if (path.endsWith("bad.txt")) return reply({ code: "io", message: "disk full" }, 500);
        if (disk.has(path) && !replace) return reply({ code: "exists", message: "taken" }, 409);
        const body = init?.body;
        if (!(body instanceof File)) throw new Error("the bytes of the file were not sent");
        disk.set(path, body.name);
        return reply({ path, size: 1, modified_ms: 1 });
      }
      const entries = [...disk.keys()]
        .filter((key) => parentOf(key.replace(/\/$/, "")) === path)
        .map((key) => {
          const clean = key.replace(/\/$/, "");
          const kind = key.endsWith("/") ? "dir" : "file";
          return { name: clean.split("/").at(-1), path: clean, kind, size: 1, symlink: false };
        });
      return reply({ path, entries, truncated: false });
    }),
  );
});

function show() {
  return render(
    <>
      <FileTree
        root="/repo"
        showIgnored={false}
        refreshKey={0}
        activePath={null}
        onOpen={vi.fn()}
      />
      <Overlays />
    </>,
  );
}

const tree = () => screen.getByRole("navigation", { name: "Files" });
const row = (name: string) => within(tree()).findByRole("button", { name });
const files = (...names: string[]) => names.map((name) => new File(["x"], name));
const transfer = (list: File[]) => ({ dataTransfer: { types: ["Files"], files: list, items: [] } });

describe("dropping files on a file tree", () => {
  it("adds them to the folder they are dropped on, and shows them there", async () => {
    show();
    fireEvent.drop(await row("src"), transfer(files("logo.png")));
    expect(await row("logo.png")).toBeInTheDocument();
    expect(await row("src")).toHaveAttribute("aria-expanded", "true");
    expect(sent).toEqual([{ path: "src/logo.png", replace: false }]);
    expect(await screen.findByText("Added logo.png to src")).toBeInTheDocument();
  });

  it("adds beside a file, and at the top anywhere else", async () => {
    show();
    await userEvent.click(await row("src"));
    fireEvent.drop(await row("main.rs"), transfer(files("a.txt")));
    await waitFor(() => expect(disk.has("src/a.txt")).toBe(true));
    fireEvent.drop(tree(), transfer(files("b.txt")));
    expect(await row("b.txt")).toBeInTheDocument();
    expect(disk.has("b.txt")).toBe(true);
  });

  it("asks before replacing, and keeps the file when the answer is no", async () => {
    show();
    fireEvent.drop(await row("README.md"), transfer(files("README.md", "new.txt")));
    const dialog = await screen.findByRole("alertdialog", { name: "Replace README.md?" });
    // The one whose name is free did not have to wait.
    expect(disk.has("new.txt")).toBe(true);
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText("Added new.txt")).toBeInTheDocument();
    expect(disk.get("README.md")).toBe("old");
    expect(sent.some((each) => each.replace)).toBe(false);
  });

  it("replaces only the files it asked about", async () => {
    show();
    fireEvent.drop(await row("README.md"), transfer(files("README.md", "new.txt")));
    const dialog = await screen.findByRole("alertdialog", { name: "Replace README.md?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Replace" }));
    await waitFor(() => expect(disk.get("README.md")).toBe("README.md"));
    expect(sent.filter((each) => each.replace)).toEqual([{ path: "README.md", replace: true }]);
  });

  it("says which file failed and still adds the others", async () => {
    show();
    const big = new File(["x"], "big.bin");
    Object.defineProperty(big, "size", { value: 26 * 1024 * 1024 });
    fireEvent.drop(await row("src"), transfer([...files("bad.txt"), big, ...files("ok.txt")]));
    expect(await screen.findByText("Could not add bad.txt: disk full")).toBeInTheDocument();
    expect(screen.getByText("Could not add big.bin: it is larger than 25 MB")).toBeInTheDocument();
    expect(await row("ok.txt")).toBeInTheDocument();
    expect(sent.map((each) => each.path)).toEqual(["src/bad.txt", "src/ok.txt"]);
  });

  it("does not take a folder, and says so", async () => {
    show();
    const item = { kind: "file", webkitGetAsEntry: () => ({ isDirectory: true }) };
    fireEvent.drop(await row("src"), {
      dataTransfer: { types: ["Files"], files: files("photos"), items: [item] },
    });
    expect(await screen.findByText(/^Folders cannot be added/)).toBeInTheDocument();
    expect(sent).toEqual([]);
  });

  it("marks where the files would go, until they leave", async () => {
    show();
    const src = await row("src");
    fireEvent.dragEnter(src, transfer([]));
    fireEvent.dragOver(src, transfer([]));
    expect(src).toHaveAttribute("data-dropping");
    // The next element is entered before the last one is left.
    fireEvent.dragEnter(tree(), transfer([]));
    fireEvent.dragLeave(src, transfer([]));
    fireEvent.dragOver(tree(), transfer([]));
    expect(src).not.toHaveAttribute("data-dropping");
    expect(tree()).toHaveAttribute("data-dropping");
    fireEvent.dragLeave(tree(), transfer([]));
    expect(tree()).not.toHaveAttribute("data-dropping");
  });

  it("leaves a drag of anything but files alone", async () => {
    show();
    const text = { dataTransfer: { types: ["text/plain"], files: [], items: [] } };
    const over = createEvent.dragOver(await row("src"), text);
    fireEvent(await row("src"), over);
    expect(over.defaultPrevented).toBe(false);
    expect(await row("src")).not.toHaveAttribute("data-dropping");
  });
});
