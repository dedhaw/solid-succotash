/**
 * A chat's transcript: messages, tool activity (`ToolRows`), the inline
 * approval card (`Approval`) and question card (`Question`), and the ends of turns. It keeps the end in view while the
 * agent writes, unless the reader has scrolled up.
 */

import { Undo2 } from "lucide-react";
import {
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
import { type Answer, ApprovalRow, type LoadWhole } from "./Approval";
import { CopyButton } from "./Copy";
import type { ChatActivity, ChatItem, PermissionItem } from "./chat";
import { lastOfAgent } from "./composer";
import { FILES_STAY } from "./fork";
import { Markdown } from "./Markdown";
import type { MessageImage } from "./messageImages";
import { reducedMotion, useCountUp } from "./motion";
import { Pictures } from "./Pictures";
import { type AnswerQuestion, QuestionRow } from "./Question";
import { ShellRow } from "./ShellRow";
import { isCallOf } from "./subagent";
import { rowClass, runRows } from "./ToolRows";
import { blocks } from "./tools";
import { activityText, turnSummary, whenText } from "./usage";
import { useEarlier } from "./useEarlier";
import { useTrayExclusion } from "./useTrayExclusion";

/** Within this many pixels of the end counts as "at the end". */
const STICK_PX = 48;
/** A glide to the end covers about two thirds of what is left in this time. */
const GLIDE_MS = 90;
/** This near the end a glide is over. */
const NEAR_PX = 2;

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
 * A message the reader sent, its pictures over its words. A very long one (a pasted log, say) shows its
 * first twelve lines or so, and "Show more". Copy shows under its end when it is pointed at.
 */
const UserBubble = memo(function UserBubble({
  text,
  images,
  fresh,
  at = 0,
  onRewind,
}: {
  text: string;
  images?: readonly MessageImage[] | undefined;
  fresh: boolean;
  /** When it was sent. 0: it is on its way. */
  at?: number;
  /** Goes back to before this message. */
  onRewind?: (() => void) | undefined;
}) {
  const long = useMemo(() => isLong(text), [text]);
  const [open, setOpen] = useState(false);
  return (
    <div className={rowClass("ag-user-box", fresh)} title={whenText(at)}>
      {images ? <Pictures images={images} look="said" /> : null}
      {text === "" ? null : (
        <div className={long && !open ? "ag-user ag-clamp" : "ag-user"}>{text}</div>
      )}
      <div className="ag-user-foot">
        <div className="ag-user-acts">
          {onRewind ? (
            <button
              type="button"
              className="ag-rewind"
              aria-label="Rewind to here"
              title={`Rewind to here: go on in a new chat from before this message. ${FILES_STAY}`}
              onClick={onRewind}
            >
              <Undo2 size={13} aria-hidden="true" />
            </button>
          ) : null}
          {text === "" ? null : <CopyButton text={text} what="message" />}
        </div>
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
      </div>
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
    // Its call: the nearest one before it in this turn, or each one it names.
    let at = -1;
    for (let index = out.length - 1; index >= 0; index -= 1) {
      const other = out[index];
      if (!other || other.type === "user" || other.type === "result") break;
      if (!isCallOf(item, other)) continue;
      at = index;
      if (item.status !== "allowed") out.splice(index, 1);
      if (!item.calls?.length) break;
    }
    if (at < 0) out.push(item);
    else out.splice(at, 0, item);
  }
  return out;
}

interface RowProps {
  item: ChatItem;
  fresh: boolean;
  harness: string;
  onAnswer: Answer;
  onWhole: LoadWhole | undefined;
  onQuestion: AnswerQuestion;
  root: string | null;
  /** On the last row only: sends the turn's message again. */
  onRetry?: () => void;
  /** Ends a shell command of the person's. */
  onStopShell?: ((id: string) => void) | undefined;
  /** On a message the chat can be rewound to: goes back to before it. */
  onRewind?: (id: string) => void;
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
  onWhole,
  onQuestion,
  root,
  onRetry,
  onStopShell,
  onRewind,
}: RowProps): ReactNode {
  switch (item.type) {
    case "user":
      return (
        <UserBubble
          text={item.text}
          images={item.images}
          fresh={fresh}
          at={item.at_ms}
          onRewind={onRewind && (() => onRewind(item.id))}
        />
      );
    case "assistant":
      // Nothing to show until the first words arrive: the thinking dots cover that.
      if (item.text === "") return null;
      return (
        <div className={rowClass("ag-say", fresh)} title={whenText(item.at_ms)}>
          <Markdown text={item.text} streaming={item.streaming} root={root} />
        </div>
      );
    case "permission":
      return (
        <ApprovalRow
          item={item}
          fresh={fresh}
          harness={harness}
          root={root}
          onAnswer={onAnswer}
          onWhole={onWhole}
        />
      );
    case "question":
      return <QuestionRow item={item} fresh={fresh} harness={harness} onAnswer={onQuestion} />;
    case "result":
      if (item.ok) {
        const summary = turnSummary(item);
        return (
          <div className={rowClass("ag-result", fresh)} data-state="done">
            <span className="ag-dot" />
            <span className="ag-verb">Done</span>
            {summary ? <span className="ag-what">· {summary}</span> : null}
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
    case "shell":
      return <ShellRow item={item} fresh={fresh} onStop={onStopShell} />;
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
  /** The pictures of that message. */
  pendingImages?: readonly MessageImage[] | undefined;
  /** The agent works and nothing on screen says so yet. */
  thinking: boolean;
  /** What it is doing meanwhile, when it says so: compacting, in place of the dots. */
  activity?: ChatActivity | undefined;
  /**
   * What the turn has written so far, in tokens: a count that goes up, there
   * for as long as the turn runs. Beside the dots, and alone on the line
   * while something else says that the agent works (its words, a running call).
   */
  turnTokens?: number | undefined;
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
  /** Loads all of a request the daemon cut. Without it, one that was cut cannot be allowed. */
  onWhole?: LoadWhole | undefined;
  /** Answers a question of the agent; null skips it. */
  onQuestion?: AnswerQuestion;
  /** Shows a sub-agent: its rows are then buttons. */
  onAgent?: (id: string) => void;
  /**
   * The last turn failed or was stopped and can be tried again: its row (the
   * last one) gets a "Retry" button that calls this.
   */
  onRetry?: (() => void) | undefined;
  /** Ends a shell command the person ran, by its item's id. */
  onStopShell?: ((id: string) => void) | undefined;
  /** Goes back to before a message: the messages `canRewind` names have a button that calls this. */
  onRewind?: ((id: string) => void) | undefined;
  /** Whether the chat can be rewound to the message with this id. */
  canRewind?: (id: string) => boolean;
  /** What the log is called, when it is not the chat itself. */
  label?: string;
  /** Stays at the top of the transcript while it scrolls. */
  head?: ReactNode;
  /** After everything else: the messages that wait to be sent. */
  after?: ReactNode;
  /** Changes when `after` grows or shrinks, so the end is kept in view. */
  afterCount?: number;
}

export function Transcript({
  items,
  paneId,
  loaded,
  loading = false,
  pending,
  pendingImages,
  thinking,
  activity,
  turnTokens,
  error,
  harness,
  visible,
  sent,
  entering,
  root = null,
  onAnswer,
  onWhole,
  onQuestion,
  onAgent,
  onRetry,
  onStopShell,
  onRewind,
  canRewind,
  label = "Chat",
  head = null,
  after = null,
  afterCount = 0,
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
  // Arranged once for each transcript, not on every render.
  const arranged = useMemo(() => blocks(arrange(items)), [items]);
  // Of a long chat only the newest part is in the page, and what the reader asked for above it.
  const { start, showEarlier, onScrolledUp } = useEarlier(scroller, arranged);
  const drawn = useMemo(() => (start > 0 ? arranged.slice(start) : arranged), [arranged, start]);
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
  const answer = useCallback<Answer>((...answered) => answerNow.current(...answered), []);
  const questionNow = useRef(onQuestion);
  questionNow.current = onQuestion;
  const answerQuestion = useCallback<AnswerQuestion>(
    (...answered) => questionNow.current?.(...answered),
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
  const stopNow = useRef(onStopShell);
  stopNow.current = onStopShell;
  const stopShell = useCallback((id: string) => stopNow.current?.(id), []);
  const rewindNow = useRef(onRewind);
  rewindNow.current = onRewind;
  const hasRewind = onRewind !== undefined;
  const rewind = useMemo(
    () => (hasRewind ? (id: string) => rewindNow.current?.(id) : undefined),
    [hasRewind],
  );
  const permission = useCallback(
    (item: PermissionItem, isNew: boolean) => (
      <Row
        key={item.id}
        item={item}
        fresh={isNew}
        harness={harness}
        onAnswer={answer}
        onWhole={onWhole}
        onQuestion={answerQuestion}
        root={root}
      />
    ),
    [harness, answer, onWhole, answerQuestion, root],
  );
  const waits = useMemo(
    () =>
      items.some(
        (item) =>
          (item.type === "permission" || item.type === "question") && item.status === "pending",
      ),
    [items],
  );

  /** True when the card of a pending request or question ends below the part that is on screen. */
  const askBelow = useCallback(() => {
    const node = scroller.current;
    const card = node?.querySelector('[data-approval="pending"], [data-question="pending"]');
    if (!node || !card) return false;
    return card.getBoundingClientRect().bottom > node.getBoundingClientRect().bottom;
  }, []);
  // A request came, or was answered, while the reader is somewhere else.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `arranged` is the trigger
  useLayoutEffect(() => {
    setAsking(waits && !stick.current && askBelow());
  }, [waits, arranged, askBelow]);

  /** The glide to the end that is on its way: its next frame, and how far from the end it is. */
  const gliding = useRef<{ frame: number; left: number } | null>(null);
  useEffect(() => () => cancelAnimationFrame(gliding.current?.frame ?? 0), []);
  const toEnd = (smooth: boolean) => {
    const node = scroller.current;
    if (!node) return;
    const end = () => node.scrollHeight - node.clientHeight;
    const glide = smooth && !reducedMotion() && typeof node.scrollTo === "function";
    const on = gliding.current;
    if (on) {
      // A new row: the glide goes on from here. Anything else that grew is
      // followed at once, so the glide is as far from the end as it was.
      if (glide) on.left = Math.max(0, end() - node.scrollTop);
      else node.scrollTop = end() - on.left;
      lastTop.current = node.scrollTop;
      return;
    }
    const left = glide ? end() - node.scrollTop : 0;
    if (left <= NEAR_PX) node.scrollTop = node.scrollHeight;
    // Known at once, so the next scroll is compared with where this put it, or
    // with where the glide starts.
    lastTop.current = node.scrollTop;
    if (left <= NEAR_PX) return;
    // Not the browser's smooth scroll: that one goes to where the end was when
    // it set off, and anything that sets the position meanwhile ends it. The
    // transcript grows as the agent writes and as rows step aside for the tray.
    const state = { frame: 0, left };
    let before = performance.now();
    const step = (now: number) => {
      // The reader scrolled up, or the view is gone.
      if (!stick.current || !node.isConnected) {
        gliding.current = null;
        return;
      }
      state.left *= Math.exp(-Math.max(0, now - before) / GLIDE_MS);
      before = now;
      if (state.left <= NEAR_PX) {
        gliding.current = null;
        node.scrollTop = node.scrollHeight;
      } else {
        node.scrollTop = end() - state.left;
        state.frame = requestAnimationFrame(step);
      }
      lastTop.current = node.scrollTop;
    };
    state.frame = requestAnimationFrame(step);
    gliding.current = state;
  };

  // The dots say that it works: the words are the count beside them, or that it compacts.
  const written = useCountUp(turnTokens);
  const doing = activityText(activity, written);
  const dots = thinking && activity?.kind !== "compacting";
  // The count stays while the agent writes or runs something: the line is there for it alone.
  const waiting = thinking || doing !== null;

  // What makes the transcript taller: more rows, more text in the last one, the dots.
  const last = items[items.length - 1];
  const count = items.length + (pending === null ? 0 : 1) + afterCount;
  const tail =
    last?.type === "assistant"
      ? last.text.length
      : last?.type === "shell"
        ? (last.output?.length ?? 0)
        : (last?.id ?? "");
  // Where "Retry" goes: a shell command run since is not what failed.
  const lastOfTurn = lastOfAgent(items);
  const counted = useRef(count);
  // Any other change to a row counts too: to fold an answered card it is laid
  // out small for a moment, and the browser moves the view up to fit. That is
  // not the reader leaving the end.
  // biome-ignore lint/correctness/useExhaustiveDependencies: arranged, tail, waiting and error are what changes the height
  useLayoutEffect(() => {
    const added = count > counted.current;
    counted.current = count;
    if (stick.current) toEnd(added && wasLoaded.current);
  }, [arranged, count, tail, waiting, error]);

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
      // Taller (a phone's keyboard closed), the view can show the end without
      // having scrolled. Without a height it is not on screen.
      const below = node.scrollHeight - node.scrollTop - node.clientHeight;
      if (!stick.current && node.clientHeight > 0 && below < STICK_PX) {
        stick.current = true;
        setAway(false);
        setAsking(false);
      }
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
        if (up) onScrolledUp();
      }}
    >
      {loading ? <Loader label="Loading conversation…" fill /> : null}
      <div className="ag-chat" role="log" aria-live="polite" aria-label={label}>
        {head}
        {start > 0 ? (
          <button type="button" className="ag-earlier" onClick={showEarlier}>
            Show earlier messages
          </button>
        ) : null}
        {drawn.flatMap<ReactNode>((block) =>
          block.type === "item"
            ? [
                <Row
                  key={block.item.id}
                  item={block.item}
                  fresh={isFresh(block.item.id)}
                  harness={harness}
                  onAnswer={answer}
                  onWhole={onWhole}
                  onQuestion={answerQuestion}
                  root={root}
                  onStopShell={stopShell}
                  {...(retry && block.item.id === lastOfTurn?.id ? { onRetry: retry } : {})}
                  {...(rewind && block.item.type === "user" && canRewind?.(block.item.id)
                    ? { onRewind: rewind }
                    : {})}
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
        {pending !== null ? <UserBubble text={pending} images={pendingImages} fresh /> : null}
        {error ? (
          <div className="ag-msg ag-error" role="alert">
            {error}
          </div>
        ) : null}
        <div className={waiting ? "ag-thinking ag-on" : "ag-thinking"} aria-hidden="true">
          {dots ? (
            <>
              <i />
              <i />
              <i />
            </>
          ) : null}
          {doing ? <span className="ag-activity">{doing}</span> : null}
        </div>
        {after}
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
