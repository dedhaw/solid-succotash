/**
 * The card for a request to be allowed a tool call: what exactly is asked,
 * and the ways to answer it. A plan the agent wants to carry out is such a
 * request too, and is drawn as the plan itself.
 */

import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { isComposing } from "../../app/commands";
import { DaemonError } from "../../lib/daemon";
import { reveal, revealFile } from "../../lib/unseen";
import type {
  DiffHunk,
  PermissionDecision,
  PermissionDetail,
  PermissionItem,
  ToolKind,
} from "./chat";
import { DiffView } from "./Diff";
import { Markdown } from "./Markdown";
import { useCollapse } from "./motion";
import { rowClass } from "./ToolRows";

const ASKS: Record<ToolKind, string> = {
  read: "read a file",
  edit: "edit a file",
  write: "write a file",
  command: "run a command",
  search: "search",
  fetch: "fetch a page",
  other: "use a tool",
};

/** Requests of Codex that their kind would play down. */
const ASKS_OF_TOOL: Record<string, string> = {
  Delete: "delete a file",
  Network: "let a command use the network",
};

const isPlan = (item: Pick<PermissionItem, "detail">) => item.detail?.type === "plan";

/** "Codex wants to run a command". */
export function permissionTitle(
  harness: string,
  item: Pick<PermissionItem, "kind" | "detail" | "tool" | "calls">,
): string {
  if (isPlan(item)) return `${harness} wants to carry out this plan`;
  // One request for a call on each of several files.
  if (item.calls && item.calls.length > 1) return `${harness} wants to change files`;
  const known = ASKS_OF_TOOL[item.tool];
  if (known) return `${harness} wants to ${known}`;
  return `${harness} wants to ${ASKS[item.kind] ?? ASKS.other}`;
}

type Answered = Exclude<PermissionItem["status"], "pending">;

const ANSWERED: Record<Answered, string> = {
  allowed: "Allowed",
  denied: "Denied",
  cancelled: "Not answered",
};

const PLAN_ANSWERED: Record<Answered, string> = {
  allowed: "Approved",
  denied: "Kept planning",
  cancelled: "Not answered",
};

/**
 * How a request is answered. `message` goes with a denial: what to do
 * instead. `suggestion` goes with "allow": the id of the way chosen to not be
 * asked again.
 */
export type Answer = (
  item: PermissionItem,
  decision: PermissionDecision,
  message?: string,
  suggestion?: string,
) => void;

/** Loads all of what a request asks for, by its `request_id`. */
export type LoadWhole = (requestId: string) => Promise<PermissionDetail>;

/** What the field under Deny asks for. */
const REASON_LABEL = "Tell the agent what to do instead";
const PLAN_REASON_LABEL = "Tell the agent what to change in the plan";

/** The provider's line on the request, unless it only says the target again. */
function about(item: PermissionItem): string | null {
  const text = item.description?.trim();
  if (!text || text === item.target || item.target?.endsWith(`/${text}`)) return null;
  return reveal(text);
}

/**
 * A suggestion's label with what is in backticks as code. Only when there is
 * one such part: a command can have backticks of its own, and none of what it
 * says may go missing.
 */
function labelled(label: string): ReactNode {
  const parts = label.split("`");
  if (parts.length !== 3) return label;
  return (
    <>
      {parts[0]}
      <code>{parts[1]}</code>
      {parts[2]}
    </>
  );
}

/** "Switch this chat to auto mode" as "Approve and switch this chat to auto mode". */
const approveAnd = (label: string) =>
  `Approve and ${label.charAt(0).toLowerCase()}${label.slice(1)}`;

/** Text that scrolls in a box of its own, with the keyboard too. */
function Scroll({
  className,
  label,
  children,
}: {
  className: string;
  label: string;
  children: ReactNode;
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a part of the card, not a section of the page
    <div
      className={className}
      role="region"
      aria-label={label}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a box that scrolls must take the arrow keys
      tabIndex={0}
    >
      {children}
    </div>
  );
}

/**
 * What is asked for, with a line under it when it can have more than is in
 * sight: a box that scrolls looks complete where scrollbars hide themselves,
 * and empty lines can push the end of a command out of it. `onEnd` is called
 * once its end has been in sight. `cut`: this is not all there is, which is
 * said elsewhere, and a count of its lines would say otherwise.
 */
function InSight({
  text,
  cut = false,
  onEnd,
  children,
}: {
  text?: string;
  cut?: boolean | undefined;
  onEnd?: (() => void) | undefined;
  children: ReactNode;
}) {
  const element = useRef<HTMLDivElement>(null);
  const [scrolls, setScrolls] = useState(false);
  useLayoutEffect(() => {
    const node = element.current;
    const box = node?.querySelector(".ag-diff-scroll") ?? node?.firstElementChild;
    if (!box) return;
    const measure = () => {
      setScrolls(box.scrollHeight > box.clientHeight + 1);
      // In a tab that is not on screen nothing has a height, or is seen.
      const seen = box.checkVisibility?.() ?? true;
      if (seen && box.scrollTop + box.clientHeight >= box.scrollHeight - 2) onEnd?.();
    };
    measure();
    box.addEventListener("scroll", measure, { passive: true });
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    observer?.observe(box);
    return () => {
      box.removeEventListener("scroll", measure);
      observer?.disconnect();
    };
  }, [onEnd]);
  const lines = text === undefined ? 1 : text.replace(/\n$/, "").split("\n").length;
  const said = [lines > 1 ? `${lines} lines.` : "", scrolls ? "Scroll to see all of it." : ""];
  return (
    <>
      <div className="ag-approval-sight" ref={element}>
        {children}
      </div>
      {!cut && (lines > 1 || scrolls) ? (
        <span className="ag-approval-more">{said.filter(Boolean).join(" ")}</span>
      ) : null}
    </>
  );
}

const revealHunks = (hunks: DiffHunk[]): DiffHunk[] =>
  hunks.map((hunk) => ({
    ...hunk,
    lines: hunk.lines.map((line) => reveal(line.replace(/\r$/, ""))),
  }));

/**
 * What is asked for: as much of it as the daemon sent, else the target.
 * `onEnd`: the end of it has been in sight. `quiet`: that it was cut is said
 * by whoever draws this.
 */
function Asked({
  item,
  root,
  onEnd,
  quiet = false,
}: {
  item: PermissionItem;
  root: string | null;
  onEnd?: (() => void) | undefined;
  quiet?: boolean;
}) {
  const { detail } = item;
  const what = reveal(item.target ?? item.tool);
  const target = (
    <InSight text={what}>
      {what.includes("\n") || what.length > 200 ? (
        <Scroll className="ag-approval-cmd" label="What is asked for">
          {what}
        </Scroll>
      ) : (
        <span className="ag-approval-cmd">{what}</span>
      )}
    </InSight>
  );
  let shown = target;
  switch (detail?.type) {
    case "diff":
      // It says by itself when there is more.
      return (
        <InSight cut={detail.truncated} onEnd={onEnd}>
          <DiffView
            hunks={revealHunks(detail.hunks)}
            truncated={detail.truncated}
            path={reveal(detail.path)}
            tabbable
          />
        </InSight>
      );
    case "plan":
      shown = (
        <InSight cut={detail.truncated} onEnd={onEnd}>
          <Scroll className="ag-approval-plan" label="The plan">
            <Markdown text={revealFile(detail.text)} root={root} />
          </Scroll>
        </InSight>
      );
      break;
    case "command":
      shown = (
        <InSight text={detail.text} cut={detail.truncated} onEnd={onEnd}>
          <Scroll className="ag-approval-cmd" label="The command">
            {reveal(detail.text)}
          </Scroll>
        </InSight>
      );
      break;
    case "content":
      shown = (
        <>
          <span className="ag-approval-cmd">{reveal(detail.path)}</span>
          <InSight text={detail.text} cut={detail.truncated} onEnd={onEnd}>
            <Scroll className="ag-approval-block" label={`What ${reveal(detail.path)} will say`}>
              {revealFile(detail.text)}
            </Scroll>
          </InSight>
        </>
      );
      break;
    case "json":
      shown = (
        <>
          {target}
          <InSight text={detail.text} cut={detail.truncated} onEnd={onEnd}>
            <Scroll className="ag-approval-block" label="What the tool is given">
              {reveal(detail.text)}
            </Scroll>
          </InSight>
        </>
      );
      break;
    default:
      // Nothing more, or a kind a newer daemon added.
      return target;
  }
  return (
    <>
      {shown}
      {detail.truncated && !quiet ? (
        <span className="ag-approval-cut">There is more than is shown here.</span>
      ) : null}
    </>
  );
}

/**
 * What else the call has, above what it does: the end of a long command is
 * where a line about it would be missed.
 */
function Notes({ detail }: { detail: PermissionDetail | null | undefined }) {
  if (!detail?.notes?.length) return null;
  return (
    <ul className="ag-approval-notes">
      {detail.notes.map((note) => (
        <li key={note.text} data-warning={note.warning || undefined}>
          {reveal(note.text)}
        </li>
      ))}
    </ul>
  );
}

/** A plan that was answered: one line, which opens to the plan. */
function AnsweredPlan({
  item,
  status,
  root,
}: {
  item: PermissionItem;
  status: Answered;
  root: string | null;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <div className="ag-answered" data-state={status}>
        <span className="ag-dot" />
        <span className="ag-verb">{PLAN_ANSWERED[status]}</span>
        <button
          type="button"
          className="ag-approval-again"
          aria-expanded={open}
          onClick={() => setOpen((was) => !was)}
        >
          {open ? "Hide the plan" : "Show the plan"}
        </button>
      </div>
      {open ? (
        <>
          <Notes detail={item.detail} />
          <Asked item={item} root={root} />
        </>
      ) : null}
    </>
  );
}

type Whole =
  | { state: "cut" | "loading" | "gone" | "long" | "failed" }
  | { state: "loaded"; detail: PermissionDetail; read: boolean };

/**
 * All of a request, when the daemon sent only the start of it: `load` fetches
 * it. `complete` is true once nothing of what would be allowed is unseen.
 */
function useWhole(item: PermissionItem, onWhole: LoadWhole | undefined) {
  const cut = item.detail?.truncated === true;
  const [whole, setWhole] = useState<Whole>({ state: "cut" });
  const load = async () => {
    if (!onWhole) return setWhole({ state: "gone" });
    setWhole({ state: "loading" });
    try {
      const detail = await onWhole(item.request_id);
      setWhole(detail.truncated ? { state: "long" } : { state: "loaded", detail, read: false });
    } catch (error) {
      const status = error instanceof DaemonError ? error.status : 0;
      // 405: a daemon from before it could be asked.
      const gone = status === 404 || status === 405;
      setWhole({ state: gone ? "gone" : status === 400 ? "long" : "failed" });
    }
  };
  const onEnd = useCallback(
    () => setWhole((was) => (was.state === "loaded" && !was.read ? { ...was, read: true } : was)),
    [],
  );
  const loaded = whole.state === "loaded";
  return {
    whole: cut ? whole : null,
    load,
    onEnd: loaded ? onEnd : undefined,
    detail: loaded ? whole.detail : (item.detail ?? null),
    complete: !cut || (loaded && whole.read),
  };
}

const UNSEEN: Record<Exclude<Whole["state"], "loaded">, string> = {
  cut: "There is more than is shown here. To allow it, look at all of it first.",
  loading: "There is more than is shown here. Loading the rest…",
  gone: "There is more than is shown here, and the app no longer has the rest, so it can only be denied.",
  long: "There is more than is shown here, too much for the app to show, so it can only be denied.",
  failed: "There is more than is shown here, and the rest could not be loaded.",
};

/** Why a request cannot be allowed yet, with the way to see the rest of it. */
function Unseen({ whole, onLoad }: { whole: Whole; onLoad: () => void }) {
  if (whole.state === "loaded") {
    return whole.read ? null : (
      <span className="ag-approval-cut">This is all of it. To allow it, scroll to its end.</span>
    );
  }
  return (
    <span className="ag-approval-cut">
      {UNSEEN[whole.state]}
      {whole.state === "cut" || whole.state === "failed" ? (
        <button type="button" className="ag-btn ag-approval-load" onClick={onLoad}>
          {whole.state === "cut" ? "Show all of it" : "Try again"}
        </button>
      ) : null}
    </span>
  );
}

/**
 * A request to allow a tool call. Pending, it is a card: what is asked, then
 * Deny and Allow, and under them the ways to allow it and not be asked again.
 * Deny opens a field for what the agent should do instead (Enter sends the
 * denial, with or without words; Escape goes back). With the keyboard on one
 * of the buttons that answer, A or Y allows and D or N opens the field. The
 * card itself does not take the keyboard: a click on its text followed by
 * typing must never answer. Answered, it is one quiet line. Of a request the
 * daemon cut, all must be loaded and scrolled through before it can be
 * allowed; until then there is only Deny.
 *
 * To move the keyboard to a waiting request from outside:
 *
 *     document.querySelector<HTMLElement>('[data-approval="pending"] .ag-btn-primary')?.focus()
 */
export function ApprovalRow({
  item,
  fresh,
  harness,
  root,
  onAnswer,
  onWhole,
}: {
  item: PermissionItem;
  fresh: boolean;
  harness: string;
  /** The folder the agent works in: where the files a plan names are. */
  root: string | null;
  onAnswer: Answer;
  onWhole?: LoadWhole | undefined;
}) {
  const element = useRef<HTMLDivElement>(null);
  const [denying, setDenying] = useState(false);
  const [reason, setReason] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const denyButton = useRef<HTMLButtonElement>(null);
  /** The field was opened or closed by the reader: the keyboard follows. */
  const moved = useRef(false);
  const what = reveal(item.target ?? item.tool);
  const title = permissionTitle(harness, item);
  const plan = isPlan(item);
  const line = plan ? null : about(item);
  const reasonLabel = plan ? PLAN_REASON_LABEL : REASON_LABEL;
  const { whole, load, onEnd, detail, complete } = useWhole(item, onWhole);
  const text = useRef<HTMLDivElement>(null);
  const loaded = whole?.state === "loaded";
  useCollapse(element, item.status);

  // The button that loaded it is gone: the keyboard goes on to the text.
  useEffect(() => {
    if (!loaded) return;
    text.current
      ?.querySelector<HTMLElement>(
        ".ag-diff-scroll, .ag-approval-block, .ag-approval-plan, .ag-approval-cmd[tabindex]",
      )
      ?.focus({ preventScroll: true });
  }, [loaded]);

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
    // Typing in the field is typing, and a link in a plan is not an answer.
    const button = event.target;
    if (!(button instanceof HTMLButtonElement) || !button.closest("[data-answers]")) return;
    const key = event.key.toLowerCase();
    if (key === "a" || key === "y") {
      event.preventDefault();
      if (complete) onAnswer(item, "allow");
    } else if (key === "d" || key === "n") {
      event.preventDefault();
      openField(true);
    }
  };

  if (item.status !== "pending") {
    return (
      <div ref={element} className={rowClass("ag-approval", fresh, "ag-done")}>
        {plan ? (
          <AnsweredPlan item={item} status={item.status} root={root} />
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
  return (
    <div ref={element} className={rowClass("ag-approval", fresh)}>
      {/* biome-ignore lint/a11y/useSemanticElements: a fieldset would bring its own box and legend */}
      <div
        className="ag-approval-card"
        role="group"
        aria-label={title}
        data-approval="pending"
        onKeyDown={onKeyDown}
      >
        <div
          ref={text}
          className={item.detail ? "ag-approval-text ag-approval-wide" : "ag-approval-text"}
          data-whole={loaded || undefined}
        >
          <span className="ag-approval-title">{title}</span>
          {line ? <span className="ag-approval-about">{line}</span> : null}
          <Notes detail={detail} />
          <Asked item={{ ...item, detail }} root={root} onEnd={onEnd} quiet={whole !== null} />
          {whole ? <Unseen whole={whole} onLoad={() => void load()} /> : null}
        </div>
        {denying ? (
          <form
            className="ag-approval-deny"
            data-answers=""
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
              placeholder={reasonLabel}
              aria-label={reasonLabel}
              autoComplete="off"
              onChange={(event) => setReason(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Escape" || isComposing(event)) return;
                event.preventDefault();
                event.stopPropagation();
                openField(false);
              }}
            />
            <button type="button" className="ag-btn" onClick={() => openField(false)}>
              Back
            </button>
            <button type="submit" className="ag-btn ag-btn-primary">
              {plan ? "Keep planning" : "Deny"}
            </button>
          </form>
        ) : (
          <>
            <div className="ag-approval-btns" data-answers="">
              <button
                ref={denyButton}
                type="button"
                className="ag-btn"
                aria-keyshortcuts="D"
                onClick={() => openField(true)}
              >
                {plan ? "Keep planning" : "Deny"}
              </button>
              {complete ? (
                <button
                  type="button"
                  className="ag-btn ag-btn-primary"
                  aria-keyshortcuts="A"
                  onClick={() => onAnswer(item, "allow")}
                >
                  {plan ? "Approve" : "Allow"}
                </button>
              ) : null}
            </div>
            {complete && item.suggestions && item.suggestions.length > 0 ? (
              <div className="ag-approval-always" data-answers="">
                {item.suggestions.map((suggestion) => (
                  <button
                    key={suggestion.id}
                    type="button"
                    className="ag-btn ag-btn-quiet"
                    onClick={() => onAnswer(item, "allow", undefined, suggestion.id)}
                  >
                    {labelled(reveal(plan ? approveAnd(suggestion.label) : suggestion.label))}
                  </button>
                ))}
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
