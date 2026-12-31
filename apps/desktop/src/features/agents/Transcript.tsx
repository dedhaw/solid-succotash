/**
 * A chat's transcript: messages, tool activity (`ToolRows`), the inline
 * approval card, and the ends of turns. It keeps the end in view while the
 * agent writes, unless the reader has scrolled up.
 */
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import { Loader } from "../../app/ui/Loader";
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

function ApprovalRow({
  item,
  fresh,
  harness,
  onAnswer,
}: {
  item: PermissionItem;
  fresh: boolean;
  harness: string;
  onAnswer: (item: PermissionItem, decision: PermissionDecision) => void;
}) {
  const element = useRef<HTMLDivElement>(null);
  const before = useRef<{ status: string; height: number } | null>(null);
  const what = item.target ?? item.tool;

  // Answered: the card collapses to its one-line summary.
  useLayoutEffect(() => {
    const node = element.current;
    if (!node) return;
    const last = before.current;
    const height = node.getBoundingClientRect().height;
    before.current = { status: item.status, height };
    if (!last || last.status === item.status || last.height === 0 || reducedMotion()) return;
    node.style.height = `${last.height}px`;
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

  return (
    <div
      ref={element}
      className={rowClass("ag-approval", fresh, item.status !== "pending" && "ag-done")}
    >
      {item.status === "pending" ? (
        <div className="ag-approval-card">
          <div className="ag-approval-text">
            <span className="ag-approval-title">{permissionTitle(harness, item)}</span>
            <span className="ag-approval-cmd">{what}</span>
          </div>
          <div className="ag-approval-btns">
            <button type="button" className="ag-btn" onClick={() => onAnswer(item, "deny")}>
              Deny
            </button>
            <button
              type="button"
              className="ag-btn ag-btn-primary"
              onClick={() => onAnswer(item, "allow")}
            >
              Allow
            </button>
          </div>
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
  onAnswer: (item: PermissionItem, decision: PermissionDecision) => void;
  root: string | null;
}

/**
 * One item of the transcript. Memoised: while the agent writes, only the row
 * whose item changed is drawn again. So every prop must stay the same object
 * from one render to the next unless it really changed.
 */
const Row = memo(function Row({ item, fresh, harness, onAnswer, root }: RowProps): ReactNode {
  switch (item.type) {
    case "user":
      return <div className={rowClass("ag-user", fresh)}>{item.text}</div>;
    case "assistant":
      // Nothing to show until the first words arrive: the thinking dots cover that.
      if (item.text === "") return null;
      return (
        <div className={rowClass("ag-say", fresh)}>
          <Markdown text={item.text} streaming={item.streaming} root={root} />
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
          </div>
        );
      }
      return (
        <div className={rowClass("ag-error", fresh)} role="alert">
          {item.error ?? "The turn failed."}
        </div>
      );
    case "error":
      return (
        <div className={rowClass("ag-error", fresh)} role="alert">
          {item.message}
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
  onAnswer: (item: PermissionItem, decision: PermissionDecision) => void;
  /** Shows a sub-agent: its rows are then buttons. */
  onAgent?: (id: string) => void;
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
  label = "Chat",
  head = null,
}: TranscriptProps) {
  const scroller = useRef<HTMLDivElement>(null);
  /** The reader is at the end, so new content keeps it in view. */
  const stick = useRef(true);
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
  const answer = useCallback(
    (item: PermissionItem, decision: PermissionDecision) => answerNow.current(item, decision),
    [],
  );
  const agentNow = useRef(onAgent);
  agentNow.current = onAgent;
  const hasAgent = onAgent !== undefined;
  const showAgent = useMemo(
    () => (hasAgent ? (id: string) => agentNow.current?.(id) : undefined),
    [hasAgent],
  );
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
                />,
              ]
            : // Tool activity: calls that are over fold into one quiet row.
              runRows({
                units: block.units,
                active: block.active,
                isFresh,
                permission,
                onAgent: showAgent,
              }),
        )}
        {pending !== null ? <div className="ag-msg ag-user ag-new">{pending}</div> : null}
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
    </div>
  );
}
