/**
 * A chat's transcript: messages, compact tool and sub-agent rows, the inline
 * approval card, and the ends of turns. It keeps the end in view while the
 * agent writes, unless the reader has scrolled up.
 */
import { type ReactNode, useEffect, useLayoutEffect, useRef } from "react";
import { Loader } from "../../app/ui/Loader";
import type {
  ChatItem,
  PermissionDecision,
  PermissionItem,
  SubagentItem,
  ToolItem,
  ToolKind,
  ToolStatus,
} from "./chat";
import { Markdown } from "./Markdown";

const reducedMotion = () =>
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Within this many pixels of the end counts as "at the end". */
const STICK_PX = 48;

const VERBS: Record<ToolKind, [running: string, done: string]> = {
  read: ["Reading", "Read"],
  edit: ["Editing", "Edited"],
  write: ["Writing", "Wrote"],
  command: ["Running", "Ran"],
  search: ["Searching", "Searched"],
  fetch: ["Fetching", "Fetched"],
  other: ["Using", "Used"],
};

/** "Read lib/auth.ts", "Running npm test": the verb says what the call does and how far it is. */
export function toolVerb(kind: ToolKind, status: ToolStatus): string {
  if (status === "denied") return "Denied";
  const [running, done] = VERBS[kind] ?? VERBS.other;
  // A failed call keeps its verb; its dot says how it went.
  return status === "running" ? running : done;
}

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

function Ellipsis() {
  return (
    <span className="ag-ell" aria-hidden="true">
      <i>.</i>
      <i>.</i>
      <i>.</i>
    </span>
  );
}

/** The verb of a row. It rises in again when the call moves on ("Running" → "Ran"). */
function Verb({ text }: { text: string }) {
  const first = useRef(text);
  const swapped = first.current !== text;
  return (
    <span className={swapped ? "ag-verb ag-swap" : "ag-verb"} key={text}>
      <span className="ag-verb-t">{text}</span>
      <Ellipsis />
    </span>
  );
}

function rowClass(base: string, fresh: boolean, more?: string | false): string {
  return ["ag-msg", base, fresh && "ag-new", more].filter(Boolean).join(" ");
}

function ToolRow({ item, fresh }: { item: ToolItem; fresh: boolean }) {
  const live = item.status === "running";
  const counted = item.added !== null || item.removed !== null;
  return (
    <div
      className={rowClass(
        "ag-tool",
        fresh,
        [live && "ag-live", item.subagent && "ag-sub"].filter(Boolean).join(" "),
      )}
      data-status={item.status}
    >
      <span className="ag-dot" />
      <Verb text={toolVerb(item.kind, item.status)} />
      <span className="ag-what" title={item.target ?? item.tool}>
        {item.target ?? item.tool}
      </span>
      {counted ? (
        <span className="ag-counts">
          <span className="ag-add">+{item.added ?? 0}</span>{" "}
          <span className="ag-del">−{item.removed ?? 0}</span>
        </span>
      ) : null}
    </div>
  );
}

function SubagentRow({ item, fresh }: { item: SubagentItem; fresh: boolean }) {
  const live = item.status === "running";
  return (
    <div
      className={rowClass("ag-tool ag-agent", fresh, live && "ag-live")}
      data-status={item.status}
    >
      <span className="ag-dot" />
      <span className="ag-verb">
        <span className="ag-verb-t">{item.name}</span>
        {live ? <Ellipsis /> : null}
      </span>
      {item.description ? (
        <span className="ag-what" title={item.description}>
          {item.description}
        </span>
      ) : null}
    </div>
  );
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
            <span className="ag-approval-cmd" title={what}>
              {what}
            </span>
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

function row(
  item: ChatItem,
  fresh: boolean,
  harness: string,
  onAnswer: (item: PermissionItem, decision: PermissionDecision) => void,
  root: string | null,
): ReactNode {
  switch (item.type) {
    case "user":
      return (
        <div key={item.id} className={rowClass("ag-user", fresh)}>
          {item.text}
        </div>
      );
    case "assistant":
      // Nothing to show until the first words arrive: the thinking dots cover that.
      if (item.text === "") return null;
      return (
        <div key={item.id} className={rowClass("ag-say", fresh)}>
          <Markdown text={item.text} streaming={item.streaming} root={root} />
        </div>
      );
    case "tool":
      return <ToolRow key={item.id} item={item} fresh={fresh} />;
    case "subagent":
      return <SubagentRow key={item.id} item={item} fresh={fresh} />;
    case "permission":
      return (
        <ApprovalRow
          key={item.id}
          item={item}
          fresh={fresh}
          harness={harness}
          onAnswer={onAnswer}
        />
      );
    case "result":
      if (item.ok) {
        return (
          <div key={item.id} className={rowClass("ag-result", fresh)} data-state="done">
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
          <div key={item.id} className={rowClass("ag-result", fresh)} data-state="stopped">
            <span className="ag-dot" />
            <span className="ag-verb">Stopped</span>
          </div>
        );
      }
      return (
        <div key={item.id} className={rowClass("ag-error", fresh)} role="alert">
          {item.error ?? "The turn failed."}
        </div>
      );
    case "error":
      return (
        <div key={item.id} className={rowClass("ag-error", fresh)} role="alert">
          {item.message}
        </div>
      );
    case "notice":
      // What the harness or a hook says to the person: quiet, and plain text.
      return (
        <div key={item.id} className={rowClass("ag-notice", fresh)} data-level={item.level}>
          {item.text}
        </div>
      );
    default:
      return null;
  }
}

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
}: TranscriptProps) {
  const scroller = useRef<HTMLDivElement>(null);
  /** The reader is at the end, so new content keeps it in view. */
  const stick = useRef(true);
  /** Where the reader is, for when the view is moved to another pane. */
  const lastTop = useRef(0);
  /** Whether each item rises in: decided once, when it is first drawn. */
  const fresh = useRef(new Map<string, boolean>());
  const wasLoaded = useRef(false);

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

  const toEnd = (smooth: boolean) => {
    const node = scroller.current;
    if (!node) return;
    if (smooth && !reducedMotion() && typeof node.scrollTo === "function") {
      node.scrollTo({ top: node.scrollHeight, behavior: "smooth" });
    } else {
      node.scrollTop = node.scrollHeight;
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
        lastTop.current = node.scrollTop;
        stick.current = node.scrollHeight - node.scrollTop - node.clientHeight < STICK_PX;
      }}
    >
      {loading ? <Loader label="Loading conversation…" fill /> : null}
      <div className="ag-chat" role="log" aria-live="polite" aria-label="Chat">
        {arrange(items).map((item) =>
          row(item, fresh.current.get(item.id) ?? false, harness, onAnswer, root),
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
