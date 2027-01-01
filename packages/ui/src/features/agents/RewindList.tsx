/**
 * The person's earlier messages, newest first, to go back to one (`/rewind`,
 * or the command "Rewind chat"). It opens over the text bar like the chat
 * history (`ChatHistory.tsx`) and has the same keys: the filter field has the
 * keyboard, typing narrows the list, Up and Down move the highlight, Enter
 * chooses and Escape closes.
 *
 * Choosing a message goes on in a new chat that ends just before it; the
 * view does that (`onPick`).
 */

import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { isComposing } from "../../app/commands";
import { focusList } from "../../lib/touch";
import { ago } from "../attention/store";
import type { UserItem } from "./chat";
import { FILES_STAY } from "./fork";
import { saidText } from "./messageImages";

export interface RewindListProps {
  /** For the ids of the rows. */
  id: string;
  /** Newest first (`rewindPoints`). */
  messages: UserItem[];
  onPick: (message: UserItem) => void;
  /** `away`: closed by a press somewhere else, which keeps the focus it takes. */
  onClose: (away: boolean) => void;
}

/** A message as one line; one of pictures alone says so. */
const lineOf = (message: UserItem) =>
  saidText(message.text.replace(/\s+/g, " ").trim(), message.images);

export function RewindList({ id, messages, onPick, onClose }: RewindListProps) {
  const [typed, setTyped] = useState("");
  const [at, setAt] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);

  const rows = useMemo(() => {
    const wanted = typed.trim().toLowerCase();
    return messages.filter((message) => lineOf(message).toLowerCase().includes(wanted));
  }, [messages, typed]);
  const active = Math.min(at, rows.length - 1);

  useEffect(() => focusList(field.current), []);

  // A press anywhere else closes the list.
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const away = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node | null)) close.current(true);
    };
    window.addEventListener("pointerdown", away, true);
    return () => window.removeEventListener("pointerdown", away, true);
  }, []);

  // The highlight moved with the keys: it stays in view.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the rows change with the list
  useEffect(() => {
    const row = list.current?.children[active];
    if (row instanceof HTMLElement && typeof row.scrollIntoView === "function") {
      row.scrollIntoView({ block: "nearest" });
    }
  }, [active, rows.length]);

  const optionId = (index: number) => `${id}-rewind-${index}`;
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (step !== 0) {
      event.preventDefault();
      if (rows.length > 0) setAt((active + step + rows.length) % rows.length);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const message = rows[active];
      if (message) onPick(message);
    }
  };

  return (
    <div
      ref={root}
      className="ws-menu ag-slash ag-history"
      role="dialog"
      aria-label="Rewind chat"
      aria-describedby={`${id}-rewind-note`}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || isComposing(event)) return;
        // This Escape is the list's: it does not stop the agent's turn too.
        event.preventDefault();
        event.stopPropagation();
        onClose(false);
      }}
    >
      <input
        ref={field}
        className="ag-history-filter"
        type="text"
        role="combobox"
        aria-label="Filter your messages"
        aria-expanded="true"
        aria-controls={`${id}-rewinds`}
        aria-autocomplete="list"
        aria-activedescendant={rows.length > 0 ? optionId(active) : undefined}
        placeholder="Go back to before which message?"
        autoComplete="off"
        spellCheck={false}
        value={typed}
        onChange={(event) => {
          setTyped(event.target.value);
          setAt(0);
        }}
        onKeyDown={onKeyDown}
      />
      {rows.length === 0 ? (
        <div className="ag-history-none" role="status">
          {messages.length === 0
            ? "There is no message to go back to"
            : "No message has that in it"}
        </div>
      ) : null}
      <div
        ref={list}
        id={`${id}-rewinds`}
        className="ag-history-list"
        role="listbox"
        aria-label="Your messages"
      >
        {rows.map((message, index) => (
          <div
            key={message.id}
            className="ag-history-row"
            role="presentation"
            data-active={index === active || undefined}
            onPointerMove={() => {
              if (index !== active) setAt(index);
            }}
          >
            {/* biome-ignore lint/a11y/useFocusableInteractive: the filter field keeps the focus and names the active row */}
            {/* biome-ignore lint/a11y/useKeyWithClickEvents: the keys are the filter field's */}
            <div
              id={optionId(index)}
              className="ag-history-main"
              role="option"
              aria-selected={index === active}
              title={message.text}
              onClick={() => onPick(message)}
            >
              <span className="ag-history-title">{lineOf(message)}</span>
              <span className="ag-history-when">{ago(message.at_ms, Date.now())}</span>
            </div>
          </div>
        ))}
      </div>
      <div className="ag-rewind-note" id={`${id}-rewind-note`}>
        Goes on in a new chat; this one stays in the history. {FILES_STAY}
      </div>
    </div>
  );
}
