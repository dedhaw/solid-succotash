/** How a line differs from the last commit: added, or modified (it replaced another). */
export type LineMark = "a" | "m";

/**
 * Which lines of the file a unified diff adds or changes, by line number
 * (from 1) in the new file. Within a hunk, added lines that directly follow
 * removed ones replace them one for one ("m"); any others are new ("a").
 */
export function marksFromDiff(diff: string): Map<number, LineMark> {
  const marks = new Map<number, LineMark>();
  let line = 0;
  let removed = 0;
  let inHunk = false;
  for (const text of diff.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) {
      line = Number(hunk[1]);
      removed = 0;
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (text.startsWith("+")) {
      marks.set(line, removed > 0 ? "m" : "a");
      if (removed > 0) removed -= 1;
      line += 1;
    } else if (text.startsWith("-")) {
      removed += 1;
    } else if (text.startsWith(" ")) {
      removed = 0;
      line += 1;
    } else if (!text.startsWith("\\")) {
      // Anything else ends the hunk: the header of the next file, or the end.
      inHunk = false;
    }
  }
  return marks;
}
