/**
 * A chat's transcript: messages, tool activity (`ToolRows`), the inline
 * approval card, and the ends of turns. It keeps the end in view while the
 * agent writes, unless the reader has scrolled up.
 */
import {
  type KeyboardEvent,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Loader } from "../../app/ui/Loader";
import { CopyButton } from "./Copy";
import type { ChatItem, PermissionDecision, PermissionItem, ToolKind } from "./chat";
import { Markdown } from "./Markdown";
import { rowClass, runRows } from "./ToolRows";
import { blocks } from "./tools";
import { useTrayExclusion } from "./useTrayExclusion";

const reducedMotion = () =>
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Within this many pixels of the end counts as "at the end". */
const STICK_PX = 48;

const ASKS: Record<ToolKind, string> = {
  read: "read a file",
  edit: "edit a file",
  write: "write a file",
  command: "run a command",
  search: "search",
  fetch: "fetch a page",
  other: "use a tool",
};

/** "Codex wants to run a command". */
export function permissionTitle(harness: string, item: Pick<PermissionItem, "kind">): string {
  return `${harness} wants to ${ASKS[item.kind] ?? ASKS.other}`;
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

const ANSWERED: Record<Exclude<PermissionItem["status"], "pending">, string> = {
  allowed: "Allowed",
  denied: "Denied",
  cancelled: "Not answered",
};

/** How a request is answered. `message` goes with a denial: what to do instead. */
export type Answer = (item: PermissionItem, decision: PermissionDecision, message?: string) => void;

/** What the field under Deny asks for. */
const REASON_LABEL = "Tell the agent what to do instead";

/**
 * A request to allow a tool call. Pending, it is a card: what is asked, then
 * Deny and Allow. Deny opens a field for what the agent should do instead
 * (Enter sends the denial, with or without words; Escape goes back). With the
 * keyboard on one of its buttons, A or Y allows and D or N opens the field.
 * The card itself does not take the keyboard: a click on its text followed by
 * typing must never answer. Answered, it is one quiet line.
 *
 * To move the keyboard to a waiting request from outside:
 *
 *     document.querySelector<HTMLElement>('[data-approval="pending"] .ag-btn-primary')?.focus()
 */
function ApprovalRow({
  item,
  fresh,
  harness,
  onAnswer,
}: {
  item: PermissionItem;
  fresh: boolean;
  harness: string;
  onAnswer: Answer;
}) {
  const element = useRef<HTMLDivElement>(null);
  /** The card's height as last drawn: where the collapse starts from. */
  const measured = useRef(0);
  const status = useRef(item.status);
  const [denying, setDenying] = useState(false);
  const [reason, setReason] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const denyButton = useRef<HTMLButtonElement>(null);
  /** The field was opened or closed by the reader: the keyboard follows. */
  const moved = useRef(false);
  const what = item.target ?? item.tool;
  const title = permissionTitle(harness, item);

  // Answered: the card collapses to its one-line summary.
  useLayoutEffect(() => {
    const node = element.current;
    if (!node) return;
    const changed = status.current !== item.status;
    status.current = item.status;
    const from = measured.current;
    if (!changed || from === 0 || reducedMotion()) return;
    const height = node.getBoundingClientRect().height;
    node.style.height = `${from}px`;
    void node.offsetHeight;
    node.style.height = `${height}px`;
    const timer = setTimeout(() => {
      node.style.height = "";
    }, 360);
    return () => {
      clearTimeout(timer);
      node.style.height = "";
    };
  }, [item.status]);

  // After every draw of the card: its height changes when the field opens.
  useLayoutEffect(() => {
    const node = element.current;
    if (node && item.status === "pending" && node.style.height === "") {
      measured.current = node.getBoundingClientRect().height;
    }
  });

  useEffect(() => {
    if (!moved.current) return;
    moved.current = false;
    (denying ? field.current : denyButton.current)?.focus();
  }, [denying]);

  const openField = (open: boolean) => {
    moved.current = true;
    setDenying(open);
  };
  const deny = () => onAnswer(item, "deny", reason.trim() || undefined);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    // Typing in the field is typing.
    if (!(event.target instanceof HTMLButtonElement)) return;
    const key = event.key.toLowerCase();
    if (key === "a" || key === "y") {
      event.preventDefault();
      onAnswer(item, "allow");
    } else if (key === "d" || key === "n") {
      event.preventDefault();
      openField(true);
    }
  };

  return (
    <div
      ref={element}
      className={rowClass("ag-approval", fresh, item.status !== "pending" && "ag-done")}
    >
      {item.status === "pending" ? (
        // biome-ignore lint/a11y/useSemanticElements: a fieldset would bring its own box and legend
        <div
          className="ag-approval-card"
          role="group"
          aria-label={title}
          data-approval="pending"
          onKeyDown={onKeyDown}
        >
          <div className="ag-approval-text">
            <span className="ag-approval-title">{title}</span>
            <span className="ag-approval-cmd">{what}</span>
          </div>
          {denying ? (
            <form
              className="ag-approval-deny"
              onSubmit={(event) => {
                event.preventDefault();
                deny();
              }}
            >
              <input
                ref={field}
                className="ag-approval-reason"
                type="text"
                value={reason}
                placeholder={REASON_LABEL}
                aria-label={REASON_LABEL}
                autoComplete="off"
                onChange={(event) => setReason(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Escape") return;
                  event.preventDefault();
                  event.stopPropagation();
                  openField(false);
                }}
              />
              <button type="button" className="ag-btn" onClick={() => openField(false)}>
                Back
              </button>
              <button type="submit" className="ag-btn ag-btn-primary">
                Deny
              </button>
            </form>
          ) : (
            <div className="ag-approval-btns">
              <button
                ref={denyButton}
                type="button"
                className="ag-btn"
                aria-keyshortcuts="D"
                onClick={() => openField(true)}
              >
                Deny
              </button>
              <button
                type="button"
                className="ag-btn ag-btn-primary"
                aria-keyshortcuts="A"
                onClick={() => onAnswer(item, "allow")}
              >
                Allow
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="ag-answered" data-state={item.status}>
          <span className="ag-dot" />
          <span className="ag-verb">{ANSWERED[item.status]}</span>
          <span className="ag-what" title={what}>
            {what}
          </span>
        </div>
      )}
    </div>
  );
}

/** A user's message longer than this, in lines or in characters, starts folded. */
const LONG_LINES = 14;
const LONG_CHARS = 1400;

/** True for a message that is shown folded, with "Show more". */
export function isLong(text: string): boolean {
  if (text.length > LONG_CHARS) return true;
  let lines = 1;
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) lines += 1;
  return lines > LONG_LINES;
}

/**
 * A message the reader sent. A very long one (a pasted log, say) shows its
 * first twelve lines or so, and "Show more". Copy shows when it is pointed at.
 */
const UserBubble = memo(function UserBubble({ text, fresh }: { text: string; fresh: boolean }) {
  const long = useMemo(() => isLong(text), [text]);
  const [open, setOpen] = useState(false);
  return (
    <div className={rowClass("ag-user-box", fresh)}>
      <div className={long && !open ? "ag-user ag-clamp" : "ag-user"}>{text}</div>
      {long ? (
        <button
          type="button"
          className="ag-user-more"
          aria-expanded={open}
          onClick={() => setOpen((was) => !was)}
        >
          {open ? "Show less" : "Show more"}
        </button>
      ) : null}
      <CopyButton text={text} what="message" className="ag-user-copy" />
    </div>
  );
});

/**
 * The items in the order they are drawn. The daemon lists a tool call before
 * the request to allow it, which would read "Running npm install" above a
 * card that asks whether it may run. So a request comes before its call, and
 * the call shows only once it was allowed: a pending, denied or withdrawn
 * request already says everything its call would.
 */
export function arrange(items: ChatItem[]): ChatItem[] {
  const out: ChatItem[] = [];
  for (const item of items) {
    if (item.type !== "permission") {
      out.push(item);
      continue;
    }
    // Its call: the nearest one before it in this turn, for the same thing.
    let at = -1;
    for (let index = out.length - 1; index >= 0; index -= 1) {
      const other = out[index];
      if (!other || other.type === "user" || other.type === "result") break;
      if (other.type === "permission") continue;
      if (other.type === "tool" && other.tool === item.tool && other.target === item.target) {
        at = index;
        break;
      }
    }
    if (at < 0) out.push(item);
    else if (item.status === "allowed") out.splice(at, 0, item);
    else out.splice(at, 1, item);
  }
  return out;
}

interface RowProps {
  item: ChatItem;
  fresh: boolean;
  harness: string;
  onAnswer: Answer;
  root: string | null;
  /** On the last row only: sends the turn's message again. */
  onRetry?: () => void;
}

/** "Retry" on the row that says the last turn failed or was stopped. */
function Retry({ onRetry }: { onRetry: (() => void) | undefined }) {
  if (!onRetry) return null;
  return (
    <button
      type="button"
      className="ag-retry"
      title="Send the last message again"
      onClick={onRetry}
    >
      Retry
    </button>
  );
}

/**
 * One item of the transcript. Memoised: while the agent writes, only the row
 * whose item changed is drawn again. So every prop must stay the same object
 * from one render to the next unless it really changed.
 */
const Row = memo(function Row({
  item,
  fresh,
  harness,
  onAnswer,
  root,
  onRetry,
}: RowProps): ReactNode {
  switch (item.type) {
    case "user":
      return <UserBubble text={item.text} fresh={fresh} />;
    case "assistant":
      // Nothing to show until the first words arrive: the thinking dots cover that.
      if (item.text === "") return null;
      return (
        <div className={rowClass("ag-say", fresh)}>
          <Markdown text={item.text} streaming={item.streaming} root={root} />
          {item.streaming ? null : (
            // Under the text, and seen only when the message is pointed at.
            <div className="ag-say-actions">
              <CopyButton text={item.text} what="message" />
            </div>
          )}
        </div>
      );
    case "permission":
      return <ApprovalRow item={item} fresh={fresh} harness={harness} onAnswer={onAnswer} />;
    case "result":
      if (item.ok) {
        return (
          <div className={rowClass("ag-result", fresh)} data-state="done">
            <span className="ag-dot" />
            <span className="ag-verb">Done</span>
            {item.duration_ms !== null ? (
              <span className="ag-what">{formatDuration(item.duration_ms)}</span>
            ) : null}
          </div>
        );
      }
      if (item.interrupted) {
        return (
          <div className={rowClass("ag-result", fresh)} data-state="stopped">
            <span className="ag-dot" />
            <span className="ag-verb">Stopped</span>
            <Retry onRetry={onRetry} />
          </div>
        );
      }
      return (
        <div className={rowClass("ag-error", fresh)} role="alert">
          {item.error ?? "The turn failed."}
          <Retry onRetry={onRetry} />
        </div>
      );
    case "error":
      return (
        <div className={rowClass("ag-error", fresh)} role="alert">
          {item.message}
          <Retry onRetry={onRetry} />
        </div>
      );
    case "notice":
      // What the harness or a hook says to the person: quiet, and plain text.
      return (
        <div className={rowClass("ag-notice", fresh)} data-level={item.level}>
          {item.text}
        </div>
      );
    default:
      return null;
  }
});

export interface TranscriptProps {
  items: ChatItem[];
  /** The pane the tab is in. Moving to another pane loses the scroll position: it is put back. */
  paneId?: string;
  /** False until the chat's transcript has been loaded: what comes with it is not "new". */
  loaded: boolean;
  /** A chat is bound and its transcript has not come yet: the loader shows. */
  loading?: boolean;
  /** A message on its way to the daemon, shown until the transcript has it. */
  pending: string | null;
  /** The agent works and nothing on screen says so yet. */
  thinking: boolean;
  /** Something the app could not do (send, answer), said under the transcript. */
  error: string | null;
  /** The harness's name, for "Codex wants to run a command". */
  harness: string;
  /** The tab is on screen. */
  visible: boolean;
  /** Changes when the reader sends something: the end comes back into view. */
  sent: number;
  /** Fades in: the tab moved on to another workspace's chat. */
  entering: boolean;
  /** The folder the agent works in: where the files its messages name are. */
  root?: string | null;
  /** `message` comes with a denial that says what to do instead. */
  onAnswer: Answer;
  /** Shows a sub-agent: its rows are then buttons. */
  onAgent?: (id: string) => void;
  /**
   * The last turn failed or was stopped and can be tried again: its row (the
   * last one) gets a "Retry" button that calls this.
   */
  onRetry?: (() => void) | undefined;
  /** What the log is called, when it is not the chat itself. */
  label?: string;
  /** Stays at the top of the transcript while it scrolls. */
  head?: ReactNode;
}

export function Transcript({
  items,
  paneId,
  loaded,
  loading = false,
  pending,
  thinking,
  error,
  harness,
  visible,
  sent,
  entering,
  root = null,
  onAnswer,
  onAgent,
  onRetry,
  label = "Chat",
  head = null,
}: TranscriptProps) {
  const scroller = useRef<HTMLDivElement>(null);
  /** The reader is at the end, so new content keeps it in view. */
  const stick = useRef(true);
  /** The reader has scrolled away from the end: "Jump to latest" shows. */
  const [away, setAway] = useState(false);
  /** Away, and a request waits for an answer further down than what is on screen. */
  const [asking, setAsking] = useState(false);
  /** Where the reader is, for when the view is moved to another pane. */
  const lastTop = useRef(0);
  /** Whether each item rises in: decided once, when it is first drawn. */
  const fresh = useRef(new Map<string, boolean>());
  const wasLoaded = useRef(false);
  // The rows level with the Environment tray end to its left.
  useTrayExclusion(scroller);

  for (const item of items) {
    if (fresh.current.has(item.id)) continue;
    // A sent message is already on screen as the pending bubble: its real item takes its place.
    const replacesPending = item.type === "user" && pending !== null;
    fresh.current.set(item.id, wasLoaded.current && !replacesPending);
  }
  useEffect(() => {
    wasLoaded.current = loaded;
    if (!loaded) fresh.current.clear();
  }, [loaded]);

  const isFresh = useCallback((id: string) => fresh.current.get(id) ?? false, []);

  // The same function for the life of the view, so that a new `onAnswer`
  // (there is one after every event) does not draw every row again.
  const answerNow = useRef(onAnswer);
  answerNow.current = onAnswer;
  const answer = useCallback<Answer>(
    (item, decision, message) => answerNow.current(item, decision, message),
    [],
  );
  const agentNow = useRef(onAgent);
  agentNow.current = onAgent;
  const hasAgent = onAgent !== undefined;
  const showAgent = useMemo(
    () => (hasAgent ? (id: string) => agentNow.current?.(id) : undefined),
    [hasAgent],
  );
  // The same function while there is one, as for `onAnswer`.
  const retryNow = useRef(onRetry);
  retryNow.current = onRetry;
  const hasRetry = onRetry !== undefined;
  const retry = useMemo(() => (hasRetry ? () => retryNow.current?.() : undefined), [hasRetry]);
  const permission = useCallback(
    (item: PermissionItem, isNew: boolean) => (
      <Row
        key={item.id}
        item={item}
        fresh={isNew}
        harness={harness}
        onAnswer={answer}
        root={root}
      />
    ),
    [harness, answer, root],
  );
  // Arranged once for each transcript, not on every render.
  const arranged = useMemo(() => blocks(arrange(items)), [items]);
  const waits = useMemo(
    () => items.some((item) => item.type === "permission" && item.status === "pending"),
    [items],
  );

  /** True when a pending request's card ends below the part that is on screen. */
  const askBelow = useCallback(() => {
    const node = scroller.current;
    const card = node?.querySelector('[data-approval="pending"]');
    if (!node || !card) return false;
    return card.getBoundingClientRect().bottom > node.getBoundingClientRect().bottom;
  }, []);
  // A request came, or was answered, while the reader is somewhere else.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `arranged` is the trigger
  useLayoutEffect(() => {
    setAsking(waits && !stick.current && askBelow());
  }, [waits, arranged, askBelow]);

  const toEnd = (smooth: boolean) => {
    const node = scroller.current;
    if (!node) return;
    if (smooth && !reducedMotion() && typeof node.scrollTo === "function") {
      node.scrollTo({ top: node.scrollHeight, behavior: "smooth" });
    } else {
      node.scrollTop = node.scrollHeight;
      // Known at once, so the next scroll is compared with where this put it.
      lastTop.current = node.scrollTop;
    }
  };

  // What makes the transcript taller: more rows, more text in the last one, the dots.
  const last = items[items.length - 1];
  const count = items.length + (pending === null ? 0 : 1);
  const tail = last?.type === "assistant" ? last.text.length : (last?.id ?? "");
  const counted = useRef(count);
  // biome-ignore lint/correctness/useExhaustiveDependencies: tail, thinking and error are what changes the height
  useLayoutEffect(() => {
    const added = count > counted.current;
    counted.current = count;
    if (stick.current) toEnd(added && wasLoaded.current);
  }, [count, tail, thinking, error]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `sent` is the trigger
  useLayoutEffect(() => {
    if (sent === 0) return;
    stick.current = true;
    setAway(false);
    toEnd(true);
  }, [sent]);

  // Back on screen, or the pane changed size: keep the end in view.
  // biome-ignore lint/correctness/useExhaustiveDependencies: toEnd only reads refs
  useLayoutEffect(() => {
    if (visible && stick.current) toEnd(false);
    const node = scroller.current;
    if (!node || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(() => {
      if (stick.current) toEnd(false);
    });
    observer.observe(node);
    // The content too: it grows after a row is drawn (the dots unfold, an image loads).
    const chat = node.querySelector(".ag-chat");
    if (chat) observer.observe(chat);
    return () => observer.disconnect();
  }, [visible]);

  // Moved to another pane: the browser put the scroll back at the top.
  const pane = useRef(paneId);
  // biome-ignore lint/correctness/useExhaustiveDependencies: toEnd only reads refs
  useLayoutEffect(() => {
    if (pane.current === paneId) return;
    pane.current = paneId;
    const node = scroller.current;
    if (!node) return;
    if (stick.current) toEnd(false);
    else node.scrollTop = lastTop.current;
  }, [paneId]);

  return (
    <div
      ref={scroller}
      className={entering ? "ag-scroll ag-layer-in" : "ag-scroll"}
      onScroll={(event) => {
        const node = event.currentTarget;
        const up = node.scrollTop < lastTop.current;
        lastTop.current = node.scrollTop;
        // Only scrolling up lets go of the end. Away from it without having
        // moved up means the content grew, or a smooth scroll is on its way.
        if (node.scrollHeight - node.scrollTop - node.clientHeight < STICK_PX) stick.current = true;
        else if (up) stick.current = false;
        setAway(!stick.current);
        setAsking(waits && !stick.current && askBelow());
      }}
    >
      {loading ? <Loader label="Loading conversation…" fill /> : null}
      <div className="ag-chat" role="log" aria-live="polite" aria-label={label}>
        {head}
        {arranged.flatMap<ReactNode>((block) =>
          block.type === "item"
            ? [
                <Row
                  key={block.item.id}
                  item={block.item}
                  fresh={isFresh(block.item.id)}
                  harness={harness}
                  onAnswer={answer}
                  root={root}
                  {...(retry && block.item.id === last?.id ? { onRetry: retry } : {})}
                />,
              ]
            : // Tool activity: calls that are over fold into one quiet row.
              runRows({
                units: block.units,
                active: block.active,
                isFresh,
                permission,
                onAgent: showAgent,
                root,
              }),
        )}
        {pending !== null ? <UserBubble text={pending} fresh /> : null}
        {error ? (
          <div className="ag-msg ag-error" role="alert">
            {error}
          </div>
        ) : null}
        <div className={thinking ? "ag-thinking ag-on" : "ag-thinking"} aria-hidden="true">
          <i />
          <i />
          <i />
        </div>
      </div>
      {away ? (
        // Stays at the bottom of what is on screen while the transcript scrolls under it.
        <div className="ag-latest-dock">
          <button
            type="button"
            className="ag-latest"
            data-asking={asking || undefined}
            onClick={() => {
              stick.current = true;
              setAway(false);
              toEnd(true);
            }}
          >
            {asking ? "Needs your answer" : "Jump to latest"}
          </button>
        </div>
      ) : null}
    </div>
  );
}
