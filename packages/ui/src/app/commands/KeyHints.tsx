/**
 * Hold Mod (Command on a Mac, Control elsewhere) and every control on screen
 * that a shortcut also does is ringed, with its keys beside it.
 *
 * A control says which command it does with `data-command="<id>"` (several
 * ids, space between, when which one answers depends on what is in front).
 * The keys are read from the registry, so a control is marked only while its
 * command is on and in reach: nothing here can promise a key that does nothing.
 */
import { useEffect, useState } from "react";
import { isTouchOnly } from "../../lib/touch";
import { formatShortcut, isMac, shortcutsOf } from "./shortcuts";
import { inReach, listCommands } from "./store";
import "./keyHints.css";

/** How long Mod is held, alone, before the keys show: a quick Mod+C never sees them. */
export const HOLD_MS = 400;

/** Past this width the keys go inside the control's end, not on its lower edge. */
const WIDE = 120;
/** Room kept for a label that hangs over a control's edge. */
const EDGE = 44;

export interface KeyHint {
  /** The command the control does. */
  id: string;
  /** Its keys, as shown: `⌘B`. */
  keys: string;
  left: number;
  top: number;
  width: number;
  height: number;
  radius: string;
  /** Where the label sits: at the end of a wide control, else over its lower (or upper) edge. */
  place: "end" | "below" | "above";
  /** Which side of the control the label lines up with, near the window's edge. */
  align: "start" | "centre" | "end";
}

/** True when something else is drawn over the middle of `element`: a menu, a dialog. */
function isCovered(element: Element, x: number, y: number): boolean {
  const top = document.elementFromPoint?.(x, y);
  return top != null && !element.contains(top) && !top.contains(element);
}

/** The controls on screen whose command has keys right now, with where to mark them. */
export function findKeyHints(): KeyHint[] {
  const commands = listCommands().filter(
    (command) => shortcutsOf(command).length > 0 && inReach(command),
  );
  const hints: KeyHint[] = [];
  for (const element of document.querySelectorAll<HTMLElement>("[data-command]")) {
    if (element.closest("[inert]")) continue;
    const ids = (element.dataset.command ?? "").split(" ");
    const command = commands.find((candidate) => ids.includes(candidate.id));
    const shortcut = command ? shortcutsOf(command)[0] : undefined;
    if (!command || !shortcut) continue;
    if (element.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) {
      continue;
    }
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) continue;
    if (isCovered(element, x, y)) continue;
    const wide = rect.width > WIDE;
    hints.push({
      id: command.id,
      keys: formatShortcut(shortcut),
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      radius: getComputedStyle(element).borderRadius,
      place: wide ? "end" : rect.bottom + 14 > window.innerHeight ? "above" : "below",
      align: wide || x > window.innerWidth - EDGE ? "end" : x < EDGE ? "start" : "centre",
    });
  }
  return hints;
}

const MODIFIERS = ["Meta", "Control", "Shift", "Alt", "AltGraph", "CapsLock", "Fn"];

/**
 * True once Mod has been held for `HOLD_MS` with no other key, until it is let
 * go. Any other key ends it (a shortcut was pressed, and what is on screen may
 * have changed), and so does a press of the mouse or the window losing the
 * keyboard, which can swallow the key's release. Shift and Alt do not.
 */
export function useModHeld(): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (isTouchOnly()) return;
    const mod = isMac() ? "Meta" : "Control";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      clearTimeout(timer);
      timer = undefined;
      setHeld(false);
    };
    const onDown = (event: KeyboardEvent) => {
      if (event.key === mod) {
        if (!event.repeat && timer === undefined) timer = setTimeout(() => setHeld(true), HOLD_MS);
      } else if (!MODIFIERS.includes(event.key)) stop();
    };
    const onUp = (event: KeyboardEvent) => {
      if (event.key === mod) stop();
    };
    // Capture: a terminal or editor with the focus must not swallow the keys.
    window.addEventListener("keydown", onDown, true);
    window.addEventListener("keyup", onUp, true);
    window.addEventListener("pointerdown", stop, true);
    window.addEventListener("blur", stop);
    window.addEventListener("resize", stop);
    document.addEventListener("visibilitychange", stop);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("keydown", onDown, true);
      window.removeEventListener("keyup", onUp, true);
      window.removeEventListener("pointerdown", stop, true);
      window.removeEventListener("blur", stop);
      window.removeEventListener("resize", stop);
      document.removeEventListener("visibilitychange", stop);
    };
  }, []);
  return held;
}

/** Mount once per window, with the command layer. Drawn over everything; takes no press. */
export function KeyHints() {
  const held = useModHeld();
  const [hints, setHints] = useState<KeyHint[]>([]);
  useEffect(() => {
    setHints(held ? findKeyHints() : []);
  }, [held]);
  if (!held || hints.length === 0) return null;
  return (
    <div className="key-hints" aria-hidden="true">
      {hints.map((hint, index) => (
        <span
          // One command may have two controls on screen.
          // biome-ignore lint/suspicious/noArrayIndexKey: the list is drawn once and dropped.
          key={`${hint.id}-${index}`}
          className="key-hint"
          data-command-hint={hint.id}
          data-place={hint.place}
          data-align={hint.align}
          style={{
            left: hint.left,
            top: hint.top,
            width: hint.width,
            height: hint.height,
            borderRadius: hint.radius,
          }}
        >
          <kbd>{hint.keys}</kbd>
        </span>
      ))}
    </div>
  );
}
