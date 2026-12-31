/**
 * What a change to a file was, as unified-diff lines: added lines green,
 * removed lines red, the lines around them plain. For an edit's row, and for
 * a request to make an edit.
 *
 *     <DiffView hunks={item.diff} truncated={item.diff_truncated} />
 *     <DiffView hunks={detail.hunks} truncated={detail.truncated} path={detail.path} />
 *
 * A long line scrolls sideways and a long diff scrolls in its own box, so a
 * diff never makes the transcript wide or very tall.
 */
import { memo } from "react";
import type { DiffHunk } from "./chat";

export interface DiffViewProps {
  hunks: DiffHunk[];
  /** The hunks are not the whole change: says so under them. */
  truncated?: boolean | undefined;
  /** The file, shown over the lines. Leave it out where the row already names it. */
  path?: string | null | undefined;
  /** The keyboard can go to the lines and scroll them. */
  tabbable?: boolean | undefined;
}

/** How many lines of a hunk were there before the change, and after. */
function spans(lines: string[]): [before: number, after: number] {
  let before = 0;
  let after = 0;
  for (const line of lines) {
    if (line.startsWith("+")) after += 1;
    else if (line.startsWith("-")) before += 1;
    else {
      before += 1;
      after += 1;
    }
  }
  return [before, after];
}

/**
 * "@@ -12,5 +12,7 @@", as a unified diff heads a hunk. Null when the line
 * numbers are not known (both 0): a sub-agent's edit, a request.
 */
export function hunkHeader(hunk: DiffHunk): string | null {
  if (!(hunk.old_start > 0) && !(hunk.new_start > 0)) return null;
  const [before, after] = spans(hunk.lines);
  // A new file has nothing before: "-0,0", as git says it.
  return `@@ -${Math.max(0, hunk.old_start)},${before} +${Math.max(0, hunk.new_start)},${after} @@`;
}

const SIGNS: Record<string, "add" | "del"> = { "+": "add", "-": "del" };

export const DiffView = memo(function DiffView({
  hunks,
  truncated = false,
  path,
  tabbable = false,
}: DiffViewProps) {
  return (
    // One box, so the Environment tray moves it as a whole.
    // biome-ignore lint/a11y/useSemanticElements: a fieldset is for form controls
    <div
      className="ag-diff"
      role="group"
      aria-label={path ? `Changes to ${path}` : "Changes"}
      data-tray-whole=""
    >
      {path ? (
        <div className="ag-diff-path" title={path}>
          {path}
        </div>
      ) : null}
      <div className="ag-diff-scroll" tabIndex={tabbable ? 0 : undefined}>
        <div className="ag-diff-lines">
          {hunks.map((hunk, at) => {
            const header = hunkHeader(hunk);
            return (
              // Hunks and lines never move: the index is a stable key.
              // biome-ignore lint/suspicious/noArrayIndexKey: see above
              <div className="ag-diff-hunk" key={at}>
                {header ? <div className="ag-diff-at">{header}</div> : null}
                {hunk.lines.map((line, index) => {
                  const sign = line.charAt(0);
                  const kind = SIGNS[sign];
                  return (
                    <div
                      // biome-ignore lint/suspicious/noArrayIndexKey: see above
                      key={index}
                      className={kind ? `ag-diff-line ag-diff-${kind}` : "ag-diff-line"}
                    >
                      {/* Not selected with the text: a copied line is the line alone. */}
                      <span className="ag-diff-sign">{kind ? sign : " "}</span>
                      {line.slice(1)}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
      {truncated ? <div className="ag-diff-more">… more not shown</div> : null}
    </div>
  );
});
