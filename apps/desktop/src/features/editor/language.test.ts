import { language } from "@codemirror/language";
import { EditorState, type Extension } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { languageByName, languageFor, languageLabel } from "./language";

const languageOf = (extension: Extension) =>
  EditorState.create({ extensions: [extension] }).facet(language);
const grammar = (extension: Extension) => languageOf(extension)?.name;

/** Whether the grammar a path gets can read this code. */
function reads(path: string, code: string): boolean {
  // The whole text at once: an editor's own tree is parsed against the clock.
  const tree = languageOf(languageFor(path))?.parser.parse(code);
  let clean = tree !== undefined;
  tree?.iterate({
    enter: (node) => {
      if (node.type.isError) clean = false;
    },
  });
  return clean;
}

describe("languageFor", () => {
  it.each([
    ["json", ["package.json", "tsconfig.jsonc"]],
    ["css", ["editor.css"]],
    ["html", ["index.html", "old.htm", "logo.svg", "feed.xml", "Card.vue"]],
    ["markdown", ["README.md", "notes.markdown", "intro.mdx"]],
    ["python", ["main.py", "types.pyi"]],
    ["rust", ["src/lib.rs", "SRC/LIB.RS"]],
  ])("highlights %s", (name, paths) => {
    for (const path of paths) expect(grammar(languageFor(path)), path).toBe(name);
  });

  it("gives plain text to a file it does not know", () => {
    for (const path of ["LICENSE", "a.toml", ".json", "folder.rs/notes"]) {
      expect(grammar(languageFor(path)), path).toBeUndefined();
    }
  });

  it("reads types only in TypeScript files, and tags only in the x ones", () => {
    const typed = "type A = string;";
    const tags = 'const a = <b title="c">hi</b>;';
    const paths = ["a.js", "a.mjs", "a.cjs", "a.jsx", "a.ts", "a.mts", "a.cts", "a.tsx"];
    expect(paths.filter((path) => reads(path, "const a = b;"))).toEqual(paths);
    expect(paths.filter((path) => reads(path, typed))).toEqual(["a.ts", "a.mts", "a.cts", "a.tsx"]);
    expect(paths.filter((path) => reads(path, tags))).toEqual(["a.jsx", "a.tsx"]);
  });
});

describe("a language given by its key", () => {
  it("highlights as a file with that extension would, and is plain when unknown", () => {
    expect(grammar(languageByName("py"))).toBe("python");
    expect(grammar(languageByName("cobol"))).toBeUndefined();
    expect(grammar(languageByName(null))).toBeUndefined();
  });

  it("is named for people, or by the key when it has no name", () => {
    expect(languageLabel("tsx")).toBe("TSX");
    expect(languageLabel("cobol")).toBe("cobol");
  });
});
