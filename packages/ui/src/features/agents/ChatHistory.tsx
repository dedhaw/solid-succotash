/**
 * The chat history of a workspace: every chat the daemon keeps for it, the
 * one updated last first. It opens over the text bar (`/resume`, or the
 * command "Show chat history"); from it a chat is opened in the tab, renamed,
 * or deleted.
 *
 * The filter field has the keyboard: typing narrows the list by title, Up
 * and Down move the highlight, Enter opens the highlighted chat and Escape
 * closes the list. Each row's Rename and Delete are buttons of their own,
 * reached with Tab. The view does the work (`onOpen`, `onRename`,
 * `onRemove`); this draws the list and says what was chosen.
 */

import { Check, GitFork, Pencil, Trash2 } from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { isComposing } from "../../app/commands";
import { chatsOf, useWorkspace, type Workspace } from "../../app/workspace/store";
import { ago } from "../attention/store";
import { AgentLogo } from "./AgentLogo";
import { providerName, useAgentData } from "./agentData";
import type { ChatSession } from "./chat";
import { copyOf } from "./fork";
import { type ChatMark, chatMark, cleanTitle, historyRows, TITLE_MAX } from "./history";

const MARK_WORD: Record<ChatMark, string> = {
  working: "Working",
  needs: "Needs you",
  ended: "Ended",
};

/** How often "3m ago" is looked at again while the list is open. */
const CLOCK_MS = 30_000;

export interface ChatHistoryProps {
  /** For the ids of the rows. */
  id: string;
  /** The tab the list belongs to: the chats of the other agent tabs are marked. */
  tabId: string;
  workspace: Pick<Workspace, "path" | "draft">;
  /** The chat this tab shows. */
  current: string | undefined;
  /** What the filter starts with (`/resume login`). */
  filter: string;
  onOpen: (chat: ChatSession) => void;
  /** Resolves once the title is changed, or it is said why not. */
  onRename: (chat: ChatSession, title: string) => Promise<void>;
  /** Asks first. Resolves once the chat is gone, or stays. */
  onRemove: (chat: ChatSession) => Promise<void>;
  /** `away`: closed by a press somewhere else, which keeps the focus it takes. */
  onClose: (away: boolean) => void;
}

export function ChatHistory({
  id,
  tabId,
  workspace,
  current,
  filter,
  onOpen,
  onRename,
  onRemove,
  onClose,
}: ChatHistoryProps) {
  const chats = useAgentData((state) => state.chats);
  const providers = useAgentData((state) => state.providers);
  // Which chat is whose changes with the drafts too: they are in the list of workspaces.
  const workspaces = useWorkspace((state) => state.workspaces);
  /** The chats the other agent tabs show, as one string that changes when one of them does. */
  const others = useWorkspace((state) =>
    state.panes
      .flatMap((pane) => pane.tabs)
      .filter((tab) => tab.kind === "agent" && tab.id !== tabId && tab.ref)
      .map((tab) => tab.ref)
      .sort()
      .join("\n"),
  );
  const [typed, setTyped] = useState(filter);
  const [at, setAt] = useState(0);
  /** The chat whose title is being changed, and what is typed of the new one. */
  const [naming, setNaming] = useState<{ id: string; title: string } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const root = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  /** A question is being asked (delete?): a press on it is not a press away from the list. */
  const asking = useRef(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `workspaces` says which chat is whose (`chatsOf` reads the drafts)
  const rows = useMemo(
    () => historyRows(chatsOf(workspace, chats ?? []), typed),
    [chats, workspace, workspaces, typed],
  );
  const taken = useMemo(() => new Set(others === "" ? [] : others.split("\n")), [others]);
  const active = Math.min(at, rows.length - 1);

  useEffect(() => {
    field.current?.focus({ preventScroll: true });
    const clock = setInterval(() => setNow(Date.now()), CLOCK_MS);
    return () => clearInterval(clock);
  }, []);

  // A press anywhere else closes the list.
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const away = (event: PointerEvent) => {
      if (asking.current) return;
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

  const optionId = (index: number) => `${id}-chat-${index}`;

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
      const chat = rows[active];
      if (chat) onOpen(chat);
    }
  };

  const rename = (chat: ChatSession) => {
    const title = cleanTitle(naming?.title ?? "");
    setNaming(null);
    field.current?.focus({ preventScroll: true });
    if (title === "" || title === chat.title) return;
    void onRename(chat, title);
  };

  const remove = (chat: ChatSession) => {
    asking.current = true;
    void onRemove(chat).finally(() => {
      asking.current = false;
      // The row, and the button that had the keyboard, may be gone.
      field.current?.focus({ preventScroll: true });
    });
  };

  return (
    <div
      ref={root}
      className="ws-menu ag-slash ag-history"
      role="dialog"
      aria-label="Chat history"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || isComposing(event)) return;
        // This Escape is the list's: it does not stop the agent's turn too.
        event.preventDefault();
        event.stopPropagation();
        if (naming) {
          setNaming(null);
          field.current?.focus({ preventScroll: true });
        } else onClose(false);
      }}
    >
      <input
        ref={field}
        className="ag-history-filter"
        type="text"
        role="combobox"
        aria-label="Filter chats by title"
        aria-expanded="true"
        aria-controls={`${id}-chats`}
        aria-autocomplete="list"
        aria-activedescendant={rows.length > 0 ? optionId(active) : undefined}
        placeholder="Find a chat by its title"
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
          {chats === null
            ? "Loading chats…"
            : typed.trim() === ""
              ? "No chats in this workspace yet"
              : "No chat has that in its title"}
        </div>
      ) : null}
      <div
        ref={list}
        id={`${id}-chats`}
        className="ag-history-list"
        role="listbox"
        aria-label="Chats of this workspace"
      >
        {rows.map((chat, index) => {
          const mark = chatMark(chat);
          const here = chat.id === current;
          const elsewhere = !here && taken.has(chat.id);
          const title = chat.title.trim() || "Untitled";
          return (
            <div
              key={chat.id}
              className="ag-history-row"
              role="presentation"
              data-active={index === active || undefined}
              onPointerMove={() => {
                if (index !== active) setAt(index);
              }}
            >
              {naming?.id === chat.id ? (
                <input
                  className="ag-history-name"
                  type="text"
                  aria-label={`New title for ${title}`}
                  maxLength={TITLE_MAX}
                  autoComplete="off"
                  spellCheck={false}
                  value={naming.title}
                  // biome-ignore lint/a11y/noAutofocus: the field opens on a press of Rename, to be typed in
                  autoFocus
                  onFocus={(event) => event.currentTarget.select()}
                  onChange={(event) => setNaming({ id: chat.id, title: event.target.value })}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" || isComposing(event)) return;
                    event.preventDefault();
                    rename(chat);
                  }}
                />
              ) : (
                // biome-ignore lint/a11y/useFocusableInteractive: the filter field keeps the focus and names the active row
                // biome-ignore lint/a11y/useKeyWithClickEvents: the keys are the filter field's
                <div
                  id={optionId(index)}
                  className="ag-history-main"
                  role="option"
                  aria-selected={index === active}
                  aria-current={here ? "true" : undefined}
                  title={chat.title}
                  onClick={() => onOpen(chat)}
                >
                  <span className="ag-history-dot" data-mark={mark ?? "idle"} aria-hidden="true" />
                  <AgentLogo name={providerName(providers, chat.provider)} />
                  <span className="ag-history-title">{title}</span>
                  {chat.forked_from ? (
                    <span className="ag-history-tag" title={copyOf(chat.forked_from)}>
                      <GitFork size={12} aria-hidden="true" />
                      {chat.forked_from.rewound ? "Rewound" : "Copy"}
                    </span>
                  ) : null}
                  {here ? (
                    <span className="ag-history-tag">
                      <Check size={12} aria-hidden="true" />
                      This tab
                    </span>
                  ) : elsewhere ? (
                    <span className="ag-history-tag">In another tab</span>
                  ) : null}
                  {mark ? (
                    <span className="ag-history-mark" data-mark={mark}>
                      {MARK_WORD[mark]}
                    </span>
                  ) : null}
                  <span className="ag-history-what">{providerName(providers, chat.provider)}</span>
                  <span className="ag-history-when">{ago(chat.updated_at_ms, now)}</span>
                </div>
              )}
              {naming?.id === chat.id ? (
                <button
                  type="button"
                  className="ag-history-act"
                  aria-label="Save title"
                  title="Save the title (Enter)"
                  onClick={() => rename(chat)}
                >
                  <Check size={13} aria-hidden="true" />
                </button>
              ) : (
                <button
                  type="button"
                  className="ag-history-act"
                  aria-label={`Rename ${title}`}
                  title="Rename"
                  onClick={() => setNaming({ id: chat.id, title: chat.title })}
                >
                  <Pencil size={12} aria-hidden="true" />
                </button>
              )}
              <button
                type="button"
                className="ag-history-act"
                data-danger="true"
                aria-label={`Delete ${title}`}
                title="Delete"
                onClick={() => remove(chat)}
              >
                <Trash2 size={12} aria-hidden="true" />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
