/**
 * The Run button: runs the file in front the way its language is run, in a
 * terminal of the file's worktree. The command is typed into the user's own
 * shell, so it finds what their shell finds (`PATH`, a version manager), it
 * can be read and run again with the up arrow, and Ctrl+C stops it.
 *
 * One Run terminal per worktree is used again for the next run.
 */
import { confirm, toast } from "../../app/overlays";
import { createTerminal, listTerminals, typeInto } from "../terminal/api";
import { openTerminalTab } from "../terminal/terminals";
import { listDir } from "./api";

/** One argument as a shell reads it: quoted unless it is plainly safe. */
export function quote(argument: string): string {
  if (/^[\w@%+=:,./-]+$/.test(argument)) return argument;
  return `'${argument.replaceAll("'", `'\\''`)}'`;
}

/** The program that runs a file of each kind, given the file. */
const RUNNERS: Record<string, string> = {
  py: "python3",
  js: "node",
  mjs: "node",
  cjs: "node",
  ts: "npx tsx",
  mts: "npx tsx",
  cts: "npx tsx",
  tsx: "npx tsx",
  jsx: "npx tsx",
  sh: "sh",
  bash: "bash",
  zsh: "zsh",
  rb: "ruby",
  go: "go run",
  php: "php",
  lua: "lua",
  pl: "perl",
  swift: "swift",
};

function extensionOf(path: string): string {
  const name = path.split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** True for a file the Run button knows how to run. */
export function canRun(path: string): boolean {
  const extension = extensionOf(path);
  return extension === "rs" || extension in RUNNERS;
}

/**
 * How a Rust file is run: by the package it belongs to, the folder of the
 * nearest `Cargo.toml` at or above it. A file under `src/bin`, `examples` or
 * `tests` is run as that target, anything else runs the package.
 */
async function cargoLine(root: string, path: string): Promise<string | null> {
  const parts = path.split("/").slice(0, -1);
  for (let depth = parts.length; depth >= 0; depth -= 1) {
    const folder = parts.slice(0, depth).join("/");
    const listing = await listDir(root, folder, true);
    const found = listing.entries.some(
      (entry) => entry.kind === "file" && entry.name === "Cargo.toml",
    );
    if (!found) continue;
    const inside = path.slice(folder ? folder.length + 1 : 0);
    const manifest = `${root}/${folder ? `${folder}/` : ""}Cargo.toml`;
    const from = folder ? ` --manifest-path ${quote(manifest)}` : "";
    const target = /^(src\/bin|examples|tests)\/([^/]+?)(?:\.rs|\/main\.rs)$/.exec(inside);
    if (!target) return `cargo run${from}`;
    const [, place, name] = target;
    if (place === "tests") return `cargo test${from} --test ${quote(name ?? "")}`;
    const flag = place === "examples" ? "--example" : "--bin";
    return `cargo run${from} ${flag} ${quote(name ?? "")}`;
  }
  return null;
}

/** The command line that runs a file, or null when there is no way to. */
export async function runLine(root: string, path: string): Promise<string | null> {
  const extension = extensionOf(path);
  if (extension === "rs") return cargoLine(root, path);
  const runner = RUNNERS[extension];
  return runner ? `${runner} ${quote(`${root.replace(/\/+$/, "")}/${path}`)}` : null;
}

/** The Run terminal of each worktree, by root. */
const terminals = new Map<string, string>();

/** How long a program gets to end after Ctrl+C before the next one is typed. */
const STOP_MS = 400;

/**
 * Runs a file. Answers false when nothing was run: no way to run it, the
 * user kept what was running, or the daemon refused.
 */
export async function runFile(root: string, path: string): Promise<boolean> {
  const name = path.split("/").pop() ?? path;
  try {
    const line = await runLine(root, path);
    if (line === null) {
      toast(
        extensionOf(path) === "rs"
          ? `No Cargo.toml was found above ${name}.`
          : `There is no known way to run ${name}.`,
      );
      return false;
    }
    let id = terminals.get(root);
    const running = id ? (await listTerminals()).find((each) => each.id === id) : undefined;
    const usable = running?.running === true && running.shell === true;
    if (usable && id && running.command) {
      const stop = await confirm({
        title: `Stop ${running.command}?`,
        body: "It is still running in the Run terminal. It is stopped first, as Ctrl+C does.",
        confirmLabel: "Stop and run",
      });
      if (!stop) return false;
      await typeInto(id, "\x03");
      await new Promise((resolve) => setTimeout(resolve, STOP_MS));
    }
    if (!usable || !id) {
      id = (await createTerminal({ cwd: root, title: "Run" })).id;
      terminals.set(root, id);
    }
    openTerminalTab(id);
    await typeInto(id, `${line}\r`);
    return true;
  } catch (error) {
    toast(`Could not run ${name}. ${error instanceof Error ? error.message : ""}`.trim());
    return false;
  }
}

/** For tests: forgets every Run terminal. */
export function resetRun(): void {
  terminals.clear();
}
