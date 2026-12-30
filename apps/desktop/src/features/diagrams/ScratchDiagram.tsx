import { useCallback, useEffect, useRef, useState } from "react";
import { Canvas, type SaveState, SaveStatus, useTheme } from "./canvas";
import { parseDiagram } from "./format";

export const SCRATCH_KEY = "workspace.diagrams.scratch";
export const SCRATCH_SAVE_DELAY_MS = 500;

function storedScratch(): string {
  try {
    const text = localStorage.getItem(SCRATCH_KEY) ?? "";
    parseDiagram(text);
    return text;
  } catch {
    return "";
  }
}

/** One diagram kept in this device's storage, for when no worktree is selected. */
export function ScratchDiagram() {
  const theme = useTheme();
  const [initial] = useState(storedScratch);
  const [state, setState] = useState<SaveState>("saved");
  const pending = useRef<(() => string) | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flush = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    const read = pending.current;
    if (!read) return;
    try {
      localStorage.setItem(SCRATCH_KEY, read());
      pending.current = null;
      setState("saved");
    } catch {
      // Usually the storage quota: a pasted image can be larger than it allows.
      setState("error");
    }
  }, []);

  const onChange = useCallback(
    (read: () => string) => {
      pending.current = read;
      setState("unsaved");
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = setTimeout(flush, SCRATCH_SAVE_DELAY_MS);
    },
    [flush],
  );

  // Leaving scratch mode (a worktree was selected) keeps the last edit.
  useEffect(() => flush, [flush]);

  return (
    <div className="diagrams diagrams-scratch">
      <aside className="diagrams-files">
        <div className="diagrams-bar">
          <span className="diagrams-title">Diagrams</span>
        </div>
        <p className="diagrams-note">
          No worktree is selected, so this is a scratch diagram kept on this device only.
        </p>
        <p className="diagrams-note">
          Select a worktree to save diagrams as files in its <code>diagrams/</code> folder, where
          git and your agents can see them.
        </p>
      </aside>
      <section className="diagrams-main" aria-label="Scratch diagram">
        <div className="diagrams-bar">
          <span className="diagrams-name">Scratch diagram</span>
          <SaveStatus state={state} savedLabel="Kept on this device" />
        </div>
        {state === "error" ? (
          <div className="diagrams-notice danger" role="alert">
            <span>
              The scratch diagram could not be kept: this device's storage is full or unavailable.
              Select a worktree to save diagrams as files.
            </span>
          </div>
        ) : null}
        <div className="diagrams-stage">
          <Canvas initialText={initial} name="scratch" theme={theme} onChange={onChange} />
        </div>
      </section>
    </div>
  );
}
