import { useCallback, useEffect, useRef, useState } from "react";
import { Canvas, useTheme } from "./canvas";
import { parseDiagram } from "./format";
import { Banner, Header, type SaveState, SaveStatus, useCanvasControl, ZoomStrip } from "./frame";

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

/**
 * One diagram kept in this device's storage, for when no worktree is selected
 * (no repository is open, or a pop-out window, which is not told the worktree).
 * There are no files, so there is no list.
 */
export function ScratchDiagram({ visible = true }: { visible?: boolean }) {
  const theme = useTheme();
  const [initial] = useState(storedScratch);
  const [state, setState] = useState<SaveState>("saved");
  const pending = useRef<(() => string) | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const canvas = useCanvasControl();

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
    <div className="dg-root dg-scratch" data-narrow="false" data-list="closed" data-empty="false">
      <section className="dg-main" aria-label="Scratch diagram">
        <Header
          name="Scratch"
          title="Kept on this device. Open a repository to save diagrams as files."
          status={<SaveStatus state={state} savedLabel="On this device" />}
          handle={canvas.handle}
        />
        <Banner open={state === "error"} tone="danger">
          <span>This device's storage is full or unavailable.</span>
          <div className="dg-banner-btns">
            <button type="button" className="dg-btn" onClick={flush}>
              Try again
            </button>
          </div>
        </Banner>
        <div className="dg-canvas" data-ready="true">
          <div className="dg-stage">
            <Canvas
              initialText={initial}
              name="scratch"
              theme={theme}
              visible={visible}
              onChange={onChange}
              onReady={canvas.onReady}
              onZoom={canvas.onZoom}
            />
          </div>
          <ZoomStrip handle={canvas.handle} zoom={canvas.zoom} />
        </div>
      </section>
    </div>
  );
}
