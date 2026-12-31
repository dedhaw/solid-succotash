/**
 * The bell, top right: how many agents wait for a person, and the list of
 * what they ask, with Allow and Deny. Everything behind it is in
 * `features/attention`; this is also where that feature's background sync is
 * mounted, because every workspace window has exactly one bell.
 */
import { Bell as BellIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { type Command, useCommands } from "../../app/commands";
import { useDismiss } from "../../app/shell/useDismiss";
import { useShell } from "../../app/store";
import { useWorkspace } from "../../app/workspace/store";
import { AttentionList } from "../attention/AttentionList";
import { goToNextAgent } from "../attention/next";
import { attentionItems, finishedItems, useAttention } from "../attention/store";
import { useAttentionSync } from "../attention/sync";
import "../attention/attention.css";

export function Bell() {
  useAttentionSync();
  const chats = useAttention((state) => state.chats);
  const loaded = useAttention((state) => state.loaded);
  const sessions = useAttention((state) => state.sessions);
  const items = useMemo(() => attentionItems(chats, sessions), [chats, sessions]);
  const count = items.length;
  const finished = useMemo(() => finishedItems(chats), [chats]);

  const hasRepo = useWorkspace((state) => state.repo !== null);
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);

  const close = () => {
    // Focus must not stay inside something that is no longer there.
    if (anchor.current?.contains(document.activeElement)) button.current?.focus();
    setOpen(false);
  };
  useDismiss(open, close, anchor);

  // The list takes the focus when it opens, so the keyboard reaches Allow / Deny.
  useEffect(() => {
    if (open) popover.current?.focus();
  }, [open]);

  // The bell shakes when something new needs a person, not for what was
  // already waiting when the window opened.
  const last = useRef({ count, loaded });
  const [shakes, setShakes] = useState(0);
  useEffect(() => {
    if (last.current.loaded && count > last.current.count) setShakes((shaken) => shaken + 1);
    last.current = { count, loaded };
  }, [count, loaded]);

  // The badge keeps its digit while it pops out.
  const digit = useRef(count);
  if (count > 0) digit.current = count;

  const commands: Command[] = [
    {
      id: "attention.show",
      title: "Show what needs your attention",
      group: "Agents",
      keywords: ["bell", "approval", "allow", "deny", "permission", "waiting", "needs you"],
      // The top bar shows the bell only while a repository is open.
      enabled: hasRepo,
      run: () => setOpen(true),
    },
    {
      id: "attention.next",
      title: "Go to the next agent that needs you",
      group: "Agents",
      shortcut: "Mod+Shift+J",
      keywords: ["jump", "approval", "question", "waiting", "finished", "done", "unseen", "unread"],
      enabled: hasRepo,
      run: goToNextAgent,
    },
  ];
  useCommands(commands);

  return (
    <div className="at-anchor" ref={anchor}>
      <button
        ref={button}
        type="button"
        className="ws-iconbtn at-bell"
        aria-label={`Needs your attention${count > 0 ? `: ${count}` : ""}${finished.length > 0 ? `, ${finished.length} finished` : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Needs your attention"
        onClick={() => (open ? close() : setOpen(true))}
      >
        <span key={shakes} className={shakes > 0 ? "at-bell-icon at-shake" : "at-bell-icon"}>
          <BellIcon size={15} aria-hidden="true" />
        </span>
        {count === 0 && finished.length > 0 ? (
          <span className="at-news" aria-hidden="true" />
        ) : null}
        <span className={count > 0 ? "at-badge at-on" : "at-badge"} aria-hidden="true">
          <span key={digit.current} className="at-badge-digit">
            {digit.current > 0 ? digit.current : null}
          </span>
        </span>
      </button>
      <div
        ref={popover}
        className={open ? "ws-menu at-pop at-open" : "ws-menu at-pop"}
        role="dialog"
        aria-label="Needs your attention"
        aria-hidden={!open}
        inert={!open}
        tabIndex={-1}
        // The bar drags the window from anything inside it that is not a
        // button. The list is not part of the bar's surface: a press in it
        // must not reach Tauri's listener on the document.
        onMouseDown={(event) => event.stopPropagation()}
      >
        <AttentionList
          items={items}
          finished={finished}
          open={open}
          onGo={() => {
            setOpen(false);
            // The agent gone to is behind Settings.
            useShell.getState().closeSettings();
          }}
          onAnswered={() => popover.current?.focus()}
        />
      </div>
    </div>
  );
}
