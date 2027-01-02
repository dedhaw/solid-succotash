import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "../..");

function sources(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

describe("data-command", () => {
  it("names commands that exist: a renamed command would lose its keys on screen unseen", () => {
    const code = sources(SRC).map((path) => readFileSync(path, "utf8"));
    const all = code.join("\n");
    // Ids written out in full. One built from a value (`workspace.select.${n}`) is not checked.
    const named = new Set<string>();
    for (const [, ids = ""] of all.matchAll(
      /(?:data-command=\{?[^\n]*?|command=|_COMMANDS = )"([\w. ]+)"/g,
    )) {
      for (const id of ids.split(" ")) named.add(id);
    }
    expect(named.size).toBeGreaterThan(10);
    const missing = [...named].filter((id) => !all.includes(`id: "${id}"`));
    expect(missing).toEqual([]);
  });
});
