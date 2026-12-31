/**
 * The list of the worktree's files over the text bar, shown while a file is
 * being named with `@` (`mentionQuery`, commands.ts). As with the slash menu
 * the text bar keeps the focus: it moves the highlight and picks; this draws
 * the rows and reports a press on one.
 */
import { useEffect, useRef, useState } from "react";
import { listFiles } from "../editor/api";
import { slashOptionId } from "./SlashMenu";

/** Most rows the list shows. More is narrowed by typing. */
export const MENTION_ROWS = 20;

/**
 * Every file of a worktree that git does not ignore, relative to it. Asked
 * for once each time `wanted` turns true (each opening of the list); the last
 * answer is shown meanwhile. Null until there is one for this root.
 */
export function useWorktreeFiles(root: string | null, wanted: boolean): string[] | null {
  const [listed, setListed] = useState<{ root: string; files: string[] } | null>(null);

  useEffect(() => {
    if (!wanted || root === null) return;
    const control = new AbortController();
    let stale = false;
    listFiles(root, control.signal).then(
      (list) => {
        if (!stale && Array.isArray(list?.files)) setListed({ root, files: list.files });
      },
      // Without the list there is no menu, and the `@` is sent as typed.
      () => {},
    );
    return () => {
      stale = true;
      control.abort();
    };
  }, [wanted, root]);

  return listed && listed.root === root ? listed.files : null;
}

export interface MentionMenuProps {
  id: string;
  /** Paths relative to the worktree, best match first. */
  files: string[];
  /** Index of the highlighted row. */
  active: number;
  onHover: (index: number) => void;
  onPick: (path: string) => void;
}

export function MentionMenu({ id, files, active, onHover, onPick }: MentionMenuProps) {
  const list = useRef<HTMLDivElement>(null);

  // The highlight moved with the keys: it stays in view.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the rows change with the files
  useEffect(() => {
    const row = list.current?.children[active];
    if (row instanceof HTMLElement && typeof row.scrollIntoView === "function") {
      row.scrollIntoView({ block: "nearest" });
    }
  }, [active, files]);

  return (
    <div ref={list} id={id} className="ws-menu ag-slash" role="listbox" aria-label="Files">
      {files.map((path, index) => {
        const cut = path.lastIndexOf("/");
        return (
          // biome-ignore lint/a11y/useFocusableInteractive: the text bar keeps the focus and names the active row
          // biome-ignore lint/a11y/useKeyWithClickEvents: the keys are the text bar's
          <div
            key={path}
            id={slashOptionId(id, index)}
            className="ag-slash-item"
            role="option"
            aria-selected={index === active}
            aria-label={path}
            title={path}
            // The press must not take the focus from the text bar.
            onPointerDown={(event) => event.preventDefault()}
            onMouseDown={(event) => event.preventDefault()}
            onPointerMove={() => {
              if (index !== active) onHover(index);
            }}
            onClick={() => onPick(path)}
          >
            <span className="ag-slash-name">{path.slice(cut + 1)}</span>
            <span className="ag-slash-what">{cut < 0 ? "" : path.slice(0, cut)}</span>
          </div>
        );
      })}
    </div>
  );
}
