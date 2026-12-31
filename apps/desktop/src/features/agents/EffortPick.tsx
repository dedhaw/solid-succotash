/**
 * The effort switch beside the mode: a pill that says the level, and over it
 * a small menu of the levels the model has. Nothing for a model without any.
 */
import { Check } from "lucide-react";
import { type KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { effortChoices, effortName } from "./effort";
import { shiftIntoPane } from "./withinPane";

export interface EffortPickProps {
  levels: readonly string[];
  /** The level asked for; null is the CLI's own default. */
  current: string | null;
  /** The level the agent says it works at. */
  inUse?: string | undefined;
  onPick: (level: string | null) => void;
  /** The menu closed after a choice: focus needs a home. */
  onDone?: () => void;
}

export function EffortPick({ levels, current, inUse, onPick, onDone }: EffortPickProps) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  // Before it is drawn: the pill can stand near the pane's right edge, which cuts the menu.
  useLayoutEffect(() => {
    if (!open || !root.current || !menu.current) return;
    const shift = shiftIntoPane(root.current, menu.current.offsetWidth);
    if (shift > 0) menu.current.style.left = `${-shift}px`;
  }, [open]);

  useEffect(() => {
    if (!open) return;
    root.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
    const away = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node | null)) setOpen(false);
    };
    window.addEventListener("pointerdown", away, true);
    return () => window.removeEventListener("pointerdown", away, true);
  }, [open]);

  if (levels.length === 0) return null;
  const level = current ?? inUse;

  const onKeyDown = (event: KeyboardEvent) => {
    if (!open) return;
    if (event.key === "Escape") {
      // The menu's own Escape: it does not also stop the agent.
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      button.current?.focus();
      return;
    }
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (step === 0) return;
    const items = [...(root.current?.querySelectorAll<HTMLElement>(".ws-menu-item") ?? [])];
    if (items.length === 0) return;
    event.preventDefault();
    const at = items.indexOf(document.activeElement as HTMLElement);
    items[(at + step + items.length) % items.length]?.focus();
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the keys are those of the menu inside
    <div ref={root} className="ag-effort" onKeyDown={onKeyDown}>
      <button
        ref={button}
        type="button"
        className="ag-mode"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Effort: ${current ? effortName(current) : inUse ? `Default, ${effortName(inUse)}` : "Default"}`}
        title="How hard the agent thinks before it answers"
        onClick={() => setOpen(!open)}
      >
        {level ? `${effortName(level)} effort` : "Effort"}
      </button>
      {open ? (
        <div
          ref={menu}
          className="ws-menu ag-menu ag-menu-up ag-effort-menu"
          role="menu"
          aria-label="Effort"
        >
          {effortChoices(levels, current, inUse).map((choice) => (
            <button
              key={choice.value}
              type="button"
              className="ws-menu-item"
              role="menuitemradio"
              aria-checked={choice.current === true}
              onClick={() => {
                setOpen(false);
                if (!choice.current) onPick(choice.value === "default" ? null : choice.value);
                onDone?.();
              }}
            >
              <span className="ag-menu-name">{choice.label}</span>
              {choice.note ? <span className="ag-menu-note">{choice.note}</span> : null}
              {choice.current ? <Check size={14} aria-hidden="true" /> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
