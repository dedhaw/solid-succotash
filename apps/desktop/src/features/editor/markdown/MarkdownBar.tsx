/** The formatting bar over a rendered markdown file, as in a word processor. */

import { redo, undo } from "@codemirror/commands";
import type { StateCommand } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import {
  Bold,
  Code,
  Italic,
  Link,
  List,
  ListChecks,
  ListOrdered,
  type LucideIcon,
  Minus,
  Redo2,
  SquareCode,
  Strikethrough,
  Table,
  TextQuote,
  Undo2,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { formatShortcut, isComposing } from "../../../app/commands";
import {
  type Format,
  type InlineMark,
  insertBlock,
  type Level,
  type ListKind,
  linkAt,
  setLevel,
  setLink,
  toggleCodeBlock,
  toggleInline,
  toggleList,
  toggleQuote,
} from "./commands";
import type { TableEdit } from "./tables";
import { changeTable, deleteTable, toggleInCell } from "./tableWidget";

export type MarkdownMode = "rendered" | "source";

const LEVELS: { value: Level; label: string }[] = [
  { value: 0, label: "Normal text" },
  { value: 1, label: "Heading 1" },
  { value: 2, label: "Heading 2" },
  { value: 3, label: "Heading 3" },
  { value: 4, label: "Heading 4" },
  { value: 5, label: "Heading 5" },
  { value: 6, label: "Heading 6" },
];

const NEW_TABLE = "| Column 1 | Column 2 |\n| --- | --- |\n|  |  |";

const TABLE_EDITS: { edit: TableEdit; label: string }[] = [
  { edit: "rowBelow", label: "Add row" },
  { edit: "columnRight", label: "Add column" },
  { edit: "deleteRow", label: "Delete row" },
  { edit: "deleteColumn", label: "Delete column" },
];

interface ToolProps {
  label: string;
  shortcut?: string;
  icon: LucideIcon;
  /** Left out for a button that does something once and is never "on". */
  on?: boolean;
  disabled?: boolean;
  onPress: () => void;
}

function Tool({ label, shortcut, icon: Icon, on, disabled, onPress }: ToolProps) {
  return (
    <button
      type="button"
      className="md-tool"
      title={shortcut ? `${label} (${formatShortcut(shortcut)})` : label}
      aria-label={label}
      aria-pressed={on}
      disabled={disabled}
      onClick={onPress}
    >
      <Icon size={15} strokeWidth={2} aria-hidden />
    </button>
  );
}

const Group = ({ children }: { children: ReactNode }) => <div className="md-group">{children}</div>;

export interface MarkdownBarProps {
  view: EditorView | null;
  format: Format | null;
  /** The keyboard is in a cell of a table. */
  inTable: boolean;
  mode: MarkdownMode;
  onMode: (mode: MarkdownMode) => void;
}

export function MarkdownBar({ view, format, inTable, mode, onMode }: MarkdownBarProps) {
  const [linking, setLinking] = useState<string | null>(null);
  const address = useRef<HTMLInputElement>(null);
  const asking = linking !== null;
  useEffect(() => {
    if (asking) address.current?.select();
  }, [asking]);

  const run = (command: StateCommand) => {
    if (!view) return;
    command(view);
    view.focus();
  };
  const inline = (mark: InlineMark) => {
    if (view && !toggleInCell(view, mark)) run(toggleInline(mark));
  };
  const list = (kind: ListKind) => run(toggleList(kind));
  const rendered = mode === "rendered";
  // What makes a block has no meaning inside a cell.
  const blocked = !view || inTable;

  return (
    <div className="md-bar-wrap">
      <div className="md-bar">
        {rendered ? (
          <div
            className="md-tools"
            role="toolbar"
            aria-label="Formatting"
            // The text keeps the keyboard and its selection.
            onMouseDown={(event) => {
              if (!(event.target instanceof HTMLSelectElement)) event.preventDefault();
            }}
          >
            <Group>
              <Tool
                label="Undo"
                shortcut="Mod+Z"
                icon={Undo2}
                disabled={!format?.canUndo}
                onPress={() => view && undo(view)}
              />
              <Tool
                label="Redo"
                shortcut="Mod+Shift+Z"
                icon={Redo2}
                disabled={!format?.canRedo}
                onPress={() => view && redo(view)}
              />
            </Group>
            <select
              className="md-style"
              aria-label="Text style"
              title="Text style"
              value={format?.level ?? 0}
              disabled={blocked || format?.codeBlock}
              onChange={(event) => run(setLevel(Number(event.target.value) as Level))}
            >
              {LEVELS.map(({ value, label }) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
            <Group>
              <Tool
                label="Bold"
                shortcut="Mod+B"
                icon={Bold}
                on={format?.bold ?? false}
                disabled={!view}
                onPress={() => inline("**")}
              />
              <Tool
                label="Italic"
                shortcut="Mod+I"
                icon={Italic}
                on={format?.italic ?? false}
                disabled={!view}
                onPress={() => inline("*")}
              />
              <Tool
                label="Strikethrough"
                shortcut="Mod+Shift+X"
                icon={Strikethrough}
                on={format?.strike ?? false}
                disabled={!view}
                onPress={() => inline("~~")}
              />
              <Tool
                label="Code"
                shortcut="Mod+E"
                icon={Code}
                on={format?.code ?? false}
                disabled={!view}
                onPress={() => inline("`")}
              />
              <Tool
                label="Link"
                icon={Link}
                on={format?.link != null}
                disabled={blocked}
                onPress={() => setLinking(asking || !view ? null : (linkAt(view.state)?.url ?? ""))}
              />
            </Group>
            <Group>
              <Tool
                label="Bulleted list"
                icon={List}
                on={format?.list === "bullet"}
                disabled={blocked}
                onPress={() => list("bullet")}
              />
              <Tool
                label="Numbered list"
                icon={ListOrdered}
                on={format?.list === "ordered"}
                disabled={blocked}
                onPress={() => list("ordered")}
              />
              <Tool
                label="Checklist"
                icon={ListChecks}
                on={format?.list === "task"}
                disabled={blocked}
                onPress={() => list("task")}
              />
            </Group>
            <Group>
              <Tool
                label="Quote"
                icon={TextQuote}
                on={format?.quote ?? false}
                disabled={blocked}
                onPress={() => run(toggleQuote)}
              />
              <Tool
                label="Code block"
                icon={SquareCode}
                on={format?.codeBlock ?? false}
                disabled={blocked}
                onPress={() => run(toggleCodeBlock)}
              />
              <Tool
                label="Insert table"
                icon={Table}
                disabled={blocked}
                onPress={() => run(insertBlock(NEW_TABLE))}
              />
              <Tool
                label="Insert divider"
                icon={Minus}
                disabled={blocked}
                onPress={() => run(insertBlock("---"))}
              />
            </Group>
          </div>
        ) : (
          <div className="md-tools" />
        )}
        <fieldset className="md-modes" aria-label="View">
          {(["rendered", "source"] as const).map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={mode === value}
              onClick={() => {
                setLinking(null);
                onMode(value);
              }}
            >
              {value === "rendered" ? "Rendered" : "Source"}
            </button>
          ))}
        </fieldset>
      </div>

      {rendered && inTable && view ? (
        <div
          className="md-bar md-sub"
          role="toolbar"
          aria-label="Table"
          onMouseDown={(event) => event.preventDefault()}
        >
          {TABLE_EDITS.map(({ edit, label }) => (
            <button
              key={edit}
              type="button"
              className="ed-btn"
              onClick={() => changeTable(view, edit)}
            >
              {label}
            </button>
          ))}
          <button type="button" className="ed-btn" onClick={() => deleteTable(view)}>
            Delete table
          </button>
        </div>
      ) : null}

      {rendered && linking !== null ? (
        <form
          className="md-bar md-sub"
          onSubmit={(event) => {
            event.preventDefault();
            setLinking(null);
            run(setLink(linking));
          }}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || isComposing(event)) return;
            event.stopPropagation();
            setLinking(null);
            view?.focus();
          }}
        >
          <input
            ref={address}
            className="md-address"
            aria-label="Link address"
            placeholder="https://… or a file, such as docs/setup.md"
            value={linking}
            onChange={(event) => setLinking(event.target.value)}
          />
          <button type="submit" className="ed-btn ed-primary">
            {format?.link != null && !linking.trim() ? "Remove link" : "Apply"}
          </button>
          {format?.link != null && linking.trim() ? (
            <button
              type="button"
              className="ed-btn"
              onClick={() => {
                setLinking(null);
                run(setLink(""));
              }}
            >
              Remove link
            </button>
          ) : null}
        </form>
      ) : null}
    </div>
  );
}
