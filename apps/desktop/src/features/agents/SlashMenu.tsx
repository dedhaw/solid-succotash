/**
 * The list of slash commands over the text bar, shown while a command's name
 * is being typed. The text bar keeps the focus: it moves the highlight with
 * the arrow keys and picks with Enter or Tab; this only draws the list and
 * reports a press on a row.
 */
import { Check } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { type ChatCommand, fetchChatCommands } from "./chat";
import type { Choice } from "./choices";
import type { SlashCommand } from "./commands";

/** The id of a row, for the text bar's `aria-activedescendant`. */
export const slashOptionId = (menuId: string, index: number) => `${menuId}-${index}`;

/**
 * The provider's slash commands for a worktree, asked for each time `wanted`
 * turns true (the list changes as chats start and skills are added). The
 * last answer is shown meanwhile. Empty when they cannot be had.
 */
export function useChatCommands(
  provider: string,
  worktree: string | null,
  wanted: boolean,
): ChatCommand[] {
  const key = worktree === null ? null : `${provider}\n${worktree}`;
  const [listed, setListed] = useState<{ key: string; commands: ChatCommand[] } | null>(null);

  useEffect(() => {
    if (!wanted || key === null || worktree === null) return;
    let stale = false;
    fetchChatCommands(provider, worktree).then(
      (commands) => {
        if (!stale) setListed({ key, commands });
      },
      // Without the list the menu still has the app's own commands, and a
      // command typed in full is sent all the same.
      () => {},
    );
    return () => {
      stale = true;
    };
  }, [wanted, key, provider, worktree]);

  return listed && listed.key === key ? listed.commands : [];
}

export interface SlashMenuProps {
  id: string;
  commands: SlashCommand[];
  /** Index of the highlighted row. */
  active: number;
  onHover: (index: number) => void;
  onPick: (command: SlashCommand) => void;
}

export function SlashMenu({ id, commands, active, onHover, onPick }: SlashMenuProps) {
  const list = useRef<HTMLDivElement>(null);

  // The highlight moved with the keys: it stays in view.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the rows change with the commands
  useEffect(() => {
    const row = list.current?.children[active];
    if (row instanceof HTMLElement && typeof row.scrollIntoView === "function") {
      row.scrollIntoView({ block: "nearest" });
    }
  }, [active, commands]);

  return (
    <div ref={list} id={id} className="ws-menu ag-slash" role="listbox" aria-label="Commands">
      {commands.map((command, index) => (
        // biome-ignore lint/a11y/useFocusableInteractive: the text bar keeps the focus and names the active row
        // biome-ignore lint/a11y/useKeyWithClickEvents: the keys are the text bar's
        <div
          key={command.name}
          id={slashOptionId(id, index)}
          className="ag-slash-item"
          role="option"
          aria-selected={index === active}
          title={command.description || undefined}
          // The press must not take the focus from the text bar.
          onPointerDown={(event) => event.preventDefault()}
          onMouseDown={(event) => event.preventDefault()}
          onPointerMove={() => {
            if (index !== active) onHover(index);
          }}
          onClick={() => onPick(command)}
        >
          <span className="ag-slash-name">
            /{command.name}
            {command.argument_hint ? (
              <span className="ag-slash-hint"> {command.argument_hint}</span>
            ) : null}
          </span>
          <span className="ag-slash-what">{command.description}</span>
        </div>
      ))}
    </div>
  );
}

export interface ChoiceMenuProps {
  id: string;
  /** The command the choices are of, without the slash. */
  command: string;
  choices: Choice[];
  /** Index of the highlighted row; -1 when none is. */
  active: number;
  onHover: (index: number) => void;
  onPick: (choice: Choice) => void;
}

/**
 * The choices of a command's argument, in the slash menu's place once the
 * command's name is typed in full. The text bar keeps the focus here too.
 */
export function ChoiceMenu({ id, command, choices, active, onHover, onPick }: ChoiceMenuProps) {
  const list = useRef<HTMLDivElement>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the rows change with the choices
  useEffect(() => {
    const row = list.current?.children[active];
    if (row instanceof HTMLElement && typeof row.scrollIntoView === "function") {
      row.scrollIntoView({ block: "nearest" });
    }
  }, [active, choices]);

  return (
    <div ref={list} id={id} className="ws-menu ag-slash" role="listbox" aria-label={`/${command}`}>
      {choices.map((choice, index) => (
        // biome-ignore lint/a11y/useFocusableInteractive: the text bar keeps the focus and names the active row
        // biome-ignore lint/a11y/useKeyWithClickEvents: the keys are the text bar's
        <div
          key={choice.value}
          id={slashOptionId(id, index)}
          className="ag-slash-item"
          role="option"
          aria-selected={index === active}
          aria-current={choice.current ? "true" : undefined}
          title={choice.note}
          onPointerDown={(event) => event.preventDefault()}
          onMouseDown={(event) => event.preventDefault()}
          onPointerMove={() => {
            if (index !== active) onHover(index);
          }}
          onClick={() => onPick(choice)}
        >
          <span className={choice.label ? "ag-slash-label" : "ag-slash-name"}>
            {choice.label ?? choice.value}
          </span>
          <span className="ag-slash-what">{choice.note ?? (choice.more ? "…" : "")}</span>
          {choice.current ? (
            <Check className="ag-slash-check" size={14} aria-label="In use" />
          ) : null}
        </div>
      ))}
    </div>
  );
}
