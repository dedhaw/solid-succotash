/**
 * The keys a phone's keyboard lacks, in a row under the terminal, and Paste,
 * which is Copy while text is selected. Only on a touch screen
 * (TerminalView.tsx).
 */
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ClipboardPaste, Copy } from "lucide-react";
import type { MouseEvent } from "react";
import type { ExtraKey } from "./keys";

const ARROWS = [
  { key: "left", label: "Left", Icon: ArrowLeft },
  { key: "up", label: "Up", Icon: ArrowUp },
  { key: "down", label: "Down", Icon: ArrowDown },
  { key: "right", label: "Right", Icon: ArrowRight },
] as const;

interface KeyRowProps {
  /** Ctrl was tapped: it goes with the next key. */
  ctrl: boolean;
  onCtrl: () => void;
  onKey: (key: ExtraKey) => void;
  /** Text is selected: it can be copied. */
  selected: boolean;
  onCopy: () => void;
  onPaste: () => void;
}

/** The terminal keeps the focus, and with it the on-screen keyboard. */
const keepFocus = (event: MouseEvent) => event.preventDefault();

export function KeyRow({ ctrl, onCtrl, onKey, selected, onCopy, onPaste }: KeyRowProps) {
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: only keeps a tap on the buttons from moving the focus
    <div className="tl-keys" onMouseDown={keepFocus}>
      <button type="button" onClick={() => onKey("escape")}>
        Esc
      </button>
      <button type="button" onClick={() => onKey("tab")}>
        Tab
      </button>
      <button type="button" aria-pressed={ctrl} onClick={onCtrl}>
        Ctrl
      </button>
      {ARROWS.map(({ key, label, Icon }) => (
        <button key={key} type="button" aria-label={label} onClick={() => onKey(key)}>
          <Icon size={16} aria-hidden="true" />
        </button>
      ))}
      {selected ? (
        <button type="button" aria-label="Copy" data-lit onClick={onCopy}>
          <Copy size={16} aria-hidden="true" />
        </button>
      ) : (
        <button type="button" aria-label="Paste" onClick={onPaste}>
          <ClipboardPaste size={16} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
