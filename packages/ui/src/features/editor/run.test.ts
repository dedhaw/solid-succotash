import { beforeEach, describe, expect, it, vi } from "vitest";

const terminal = vi.hoisted(() => ({
  createTerminal: vi.fn(),
  listTerminals: vi.fn(),
  typeInto: vi.fn(),
  openTerminalTab: vi.fn(),
}));
const listDir = vi.hoisted(() => vi.fn());
const overlays = vi.hoisted(() => ({ confirm: vi.fn(), toast: vi.fn() }));

vi.mock("../terminal/api", () => ({
  createTerminal: terminal.createTerminal,
  listTerminals: terminal.listTerminals,
  typeInto: terminal.typeInto,
}));
vi.mock("../terminal/terminals", () => ({ openTerminalTab: terminal.openTerminalTab }));
vi.mock("./api", () => ({ listDir }));
vi.mock("../../app/overlays", () => overlays);

import { canRun, quote, resetRun, runFile, runLine } from "./run";

const ROOT = "/work/repo";

/** A worktree with these files in it, for `listDir`. */
function tree(files: string[]) {
  listDir.mockImplementation(async (_root: string, folder: string) => ({
    path: folder,
    truncated: false,
    entries: files
      .filter((file) => file.slice(0, Math.max(file.lastIndexOf("/"), 0)) === folder)
      .map((file) => ({ name: file.split("/").pop(), path: file, kind: "file" })),
  }));
}

beforeEach(() => {
  resetRun();
  for (const mock of [...Object.values(terminal), listDir, ...Object.values(overlays)]) {
    mock.mockReset();
  }
  terminal.createTerminal.mockResolvedValue({ id: "t1" });
  terminal.listTerminals.mockResolvedValue([]);
  terminal.typeInto.mockResolvedValue(undefined);
});

describe("the command that runs a file", () => {
  it("is the language's own program and the whole path of the file", async () => {
    expect(await runLine(ROOT, "tools/fetch.py")).toBe("python3 /work/repo/tools/fetch.py");
    expect(await runLine(ROOT, "server.mjs")).toBe("node /work/repo/server.mjs");
    expect(await runLine(ROOT, "src/main.TS")).toBe("npx tsx /work/repo/src/main.TS");
    expect(await runLine(ROOT, "cmd/app/main.go")).toBe("go run /work/repo/cmd/app/main.go");
    expect(await runLine("/work/repo/", "x.sh")).toBe("sh /work/repo/x.sh");
  });

  it("keeps a name with spaces or shell signs one argument", async () => {
    expect(quote("plain-name_1.py")).toBe("plain-name_1.py");
    expect(quote("my file.py")).toBe("'my file.py'");
    expect(quote("it's; rm -rf $(x).py")).toBe(`'it'\\''s; rm -rf $(x).py'`);
    expect(await runLine(ROOT, "a b/$(touch x).py")).toBe("python3 '/work/repo/a b/$(touch x).py'");
  });

  it("is nothing for a file no program runs", async () => {
    for (const path of ["README.md", "data.json", "Makefile", "style.css"]) {
      expect(canRun(path), path).toBe(false);
      expect(await runLine(ROOT, path), path).toBeNull();
    }
    expect(canRun("a/b.py")).toBe(true);
    expect(canRun("src/lib.rs")).toBe(true);
  });

  it("runs a Rust file by the package it belongs to", async () => {
    tree(["Cargo.toml", "src/main.rs", "crates/tool/Cargo.toml", "crates/tool/src/deep/mod.rs"]);
    expect(await runLine(ROOT, "src/main.rs")).toBe("cargo run");
    expect(await runLine(ROOT, "src/bin/serve.rs")).toBe("cargo run --bin serve");
    expect(await runLine(ROOT, "src/bin/serve/main.rs")).toBe("cargo run --bin serve");
    expect(await runLine(ROOT, "examples/demo.rs")).toBe("cargo run --example demo");
    expect(await runLine(ROOT, "tests/api.rs")).toBe("cargo test --test api");
    // The nearest package, not the one at the top.
    expect(await runLine(ROOT, "crates/tool/src/deep/mod.rs")).toBe(
      "cargo run --manifest-path /work/repo/crates/tool/Cargo.toml",
    );
    expect(await runLine(ROOT, "crates/tool/examples/one.rs")).toBe(
      "cargo run --manifest-path /work/repo/crates/tool/Cargo.toml --example one",
    );
  });

  it("is nothing for a Rust file with no package above it", async () => {
    tree(["notes/try.rs"]);
    expect(await runLine(ROOT, "notes/try.rs")).toBeNull();
    expect(await runFile(ROOT, "notes/try.rs")).toBe(false);
    expect(overlays.toast).toHaveBeenCalledWith("No Cargo.toml was found above try.rs.");
    expect(terminal.createTerminal).not.toHaveBeenCalled();
  });
});

describe("running a file", () => {
  it("opens a Run terminal in the worktree and types the command into its shell", async () => {
    expect(await runFile(ROOT, "tools/fetch.py")).toBe(true);
    expect(terminal.createTerminal).toHaveBeenCalledWith({ cwd: ROOT, title: "Run" });
    expect(terminal.openTerminalTab).toHaveBeenCalledWith("t1");
    expect(terminal.typeInto).toHaveBeenCalledWith("t1", "python3 /work/repo/tools/fetch.py\r");
  });

  it("uses the worktree's Run terminal again while its shell is there", async () => {
    await runFile(ROOT, "a.py");
    terminal.listTerminals.mockResolvedValue([{ id: "t1", running: true, shell: true }]);
    await runFile(ROOT, "b.py");
    expect(terminal.createTerminal).toHaveBeenCalledTimes(1);
    expect(terminal.typeInto).toHaveBeenLastCalledWith("t1", "python3 /work/repo/b.py\r");

    // Another worktree has its own.
    terminal.createTerminal.mockResolvedValue({ id: "t2" });
    await runFile("/work/other", "a.py");
    expect(terminal.typeInto).toHaveBeenLastCalledWith("t2", "python3 /work/other/a.py\r");

    // The shell was left, or the terminal closed: a new one.
    terminal.listTerminals.mockResolvedValue([{ id: "t1", running: false, shell: true }]);
    terminal.createTerminal.mockResolvedValue({ id: "t3" });
    await runFile(ROOT, "a.py");
    expect(terminal.typeInto).toHaveBeenLastCalledWith("t3", "python3 /work/repo/a.py\r");
  });

  it("asks before it stops what still runs there", async () => {
    await runFile(ROOT, "server.py");
    terminal.typeInto.mockClear();
    terminal.listTerminals.mockResolvedValue([
      { id: "t1", running: true, shell: true, command: "python3" },
    ]);

    overlays.confirm.mockResolvedValue(false);
    expect(await runFile(ROOT, "server.py")).toBe(false);
    expect(overlays.confirm.mock.calls[0]?.[0].title).toBe("Stop python3?");
    expect(terminal.typeInto).not.toHaveBeenCalled();

    overlays.confirm.mockResolvedValue(true);
    expect(await runFile(ROOT, "server.py")).toBe(true);
    expect(terminal.typeInto.mock.calls).toEqual([
      ["t1", "\x03"],
      ["t1", "python3 /work/repo/server.py\r"],
    ]);
  });

  it("says so when the daemon refuses", async () => {
    terminal.createTerminal.mockRejectedValue(new Error("The daemon did not answer."));
    expect(await runFile(ROOT, "a.py")).toBe(false);
    expect(overlays.toast).toHaveBeenCalledWith("Could not run a.py. The daemon did not answer.");
  });
});
