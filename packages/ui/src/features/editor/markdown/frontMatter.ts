import type { EditorState } from "@codemirror/state";

/** How far the search for the closing `---` goes. */
const MAX_LINES = 200;

/**
 * Where the YAML block at the top of the file ends, or 0 without one. The
 * markdown parser would read it as a rule and a heading.
 */
export function frontMatterEnd({ doc }: EditorState): number {
  if (doc.line(1).text.trimEnd() !== "---") return 0;
  for (let n = 2; n <= Math.min(doc.lines, MAX_LINES); n += 1) {
    if (doc.line(n).text.trimEnd() === "---") return doc.line(n).to;
  }
  return 0;
}
