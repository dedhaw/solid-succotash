/**
 * "Fix failing checks" and "Address comments": shows what GitHub says about a
 * pull request, lets the person pick from it, and puts it in an agent's text
 * bar. It sends nothing. See docs/features/worktrees.md, "Handing it to an
 * agent", and ADR-015.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Loader } from "../../app/ui/Loader";
import { DaemonError } from "../../lib/daemon";
import { AgentPick, PUT_FAILED, type PutFailed, useAgentPick } from "../agents/AgentPick";
import { putInTextBar } from "../agents/textBar";
import { fetchPullComments, fetchPullFailures } from "./api";
import {
  checkItems,
  closeFeedback,
  commentItems,
  type FeedbackKind,
  feedbackMessage,
  type Item,
  useFeedback,
} from "./feedback";
import "./pullFeedback.css";

interface Found {
  items: Item[];
  /** What the list leaves out, in sentences. */
  notes: string[];
}

const count = (number: number, one: string, many: string) =>
  `${number} ${number === 1 ? one : many}`;

async function read(kind: FeedbackKind, worktree: string, signal: AbortSignal): Promise<Found> {
  if (kind === "checks") {
    const found = await fetchPullFailures(worktree, signal);
    return {
      items: checkItems(found),
      notes: [
        found.running > 0
          ? `${count(found.running, "check has", "checks have")} not finished yet.`
          : "",
        found.more > 0 ? `${found.more} more failed.` : "",
      ].filter(Boolean),
    };
  }
  const found = await fetchPullComments(worktree, signal);
  const more = found.threads.reduce((sum, thread) => sum + thread.more, found.more);
  return {
    items: commentItems(found),
    notes: more > 0 ? [`${more} older ones are only on GitHub.`] : [],
  };
}

function whyNot(thrown: unknown): string {
  if (thrown instanceof DaemonError) {
    if (thrown.status === 404) return "No open pull request was found for this branch.";
    return `GitHub could not be read: ${thrown.message.replace(/[.\s]+$/, "")}.`;
  }
  return "The daemon did not answer.";
}

const TITLE: Record<FeedbackKind, string> = {
  checks: "Failing checks of",
  comments: "Comments on",
};

/** Why some are not ticked. */
const OUTSIDE: Record<FeedbackKind, string> = {
  checks:
    "This pull request is from a fork, so its checks ran code from outside the project: they are not ticked.",
  comments: "Comments from outside the project are not ticked.",
};

const NOTHING: Record<FeedbackKind, string> = {
  checks: "No check has failed.",
  comments: "There are no open comments.",
};

/** Mounted once per window; draws nothing until it is asked for. */
export function PullFeedback() {
  const asked = useFeedback((state) => state.asked);
  if (!asked) return null;
  const { worktree, pull, kind } = asked;
  return (
    <Dialog
      key={`${worktree} ${pull.number} ${kind}`}
      worktree={worktree}
      number={pull.number}
      kind={kind}
    />
  );
}

function Dialog({
  worktree,
  number,
  kind,
}: {
  worktree: string;
  number: number;
  kind: FeedbackKind;
}) {
  const modal = useRef<HTMLDivElement>(null);
  const pick = useAgentPick(worktree);
  const [found, setFound] = useState<Found | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [notPut, setNotPut] = useState<PutFailed | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [attempt, setAttempt] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is "Try again".
  useEffect(() => {
    const controller = new AbortController();
    setFound(null);
    setFailed(null);
    read(kind, worktree, controller.signal).then(
      (answer) => {
        if (controller.signal.aborted) return;
        setFound(answer);
        setPicked(new Set(answer.items.filter((item) => !item.outsider).map((item) => item.key)));
      },
      (thrown) => {
        if (!controller.signal.aborted) setFailed(whyNot(thrown));
      },
    );
    return () => controller.abort();
  }, [kind, worktree, attempt]);

  // The focus moves in, stays in, and goes back to where it was.
  useEffect(() => {
    const before = document.activeElement;
    modal.current?.focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeFeedback();
        return;
      }
      if (event.key !== "Tab" || !modal.current) return;
      const stops = [
        ...modal.current.querySelectorAll<HTMLElement>(
          "button:not(:disabled), input, select, summary, a[href]",
        ),
      ];
      const first = stops[0];
      const last = stops[stops.length - 1];
      const at = document.activeElement;
      const inside = modal.current.contains(at) && at !== modal.current;
      if (event.shiftKey ? at === first || !inside : at === last || !inside) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      // Not when the text went to an agent: its text bar has the focus then.
      const lost = document.activeElement === null || document.activeElement === document.body;
      if (lost && before instanceof HTMLElement && before.isConnected) {
        before.focus({ preventScroll: true });
      }
    };
  }, []);

  const chosen = found?.items.filter((item) => picked.has(item.key)) ?? [];
  const outsiders = found?.items.some((item) => item.outsider) === true;
  const toggle = (key: string) =>
    setPicked((before) => {
      const next = new Set(before);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const add = () => {
    const result = putInTextBar(worktree, pick.tabId, feedbackMessage(kind, number, chosen));
    if (result === "done") closeFeedback();
    else setNotPut(result);
  };

  return (
    <div className="ov-layer">
      <div
        className="ov-scrim ov-open pf-scrim"
        onPointerDown={(event) => {
          if (event.target === event.currentTarget) closeFeedback();
        }}
      >
        <div
          className="ov-modal pf-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="pf-title"
          tabIndex={-1}
          ref={modal}
        >
          <h2 className="ov-modal-title" id="pf-title">
            {TITLE[kind]} pull request #{number}
          </h2>
          <p className="ov-modal-body">
            From GitHub, written by other people and programs. Read it before you send it to an
            agent: it could try to instruct it.
            {outsiders ? ` ${OUTSIDE[kind]}` : ""}
          </p>
          <div className="pf-body">
            {failed !== null ? (
              <div className="pf-state" role="alert">
                <span>{failed}</span>
                <button
                  type="button"
                  className="ws-btn"
                  onClick={() => setAttempt((before) => before + 1)}
                >
                  Try again
                </button>
              </div>
            ) : found === null ? (
              <div className="pf-state">
                <Loader size="block" label="Asking GitHub…" />
              </div>
            ) : (
              <>
                {found.items.length > 0 ? (
                  <ul className="pf-list">
                    {found.items.map((item) => (
                      <Row
                        key={item.key}
                        item={item}
                        picked={picked.has(item.key)}
                        onToggle={() => toggle(item.key)}
                      />
                    ))}
                  </ul>
                ) : (
                  <p className="pf-state">{NOTHING[kind]}</p>
                )}
                {found.notes.map((note) => (
                  <p className="pf-note" key={note}>
                    {note}
                  </p>
                ))}
              </>
            )}
          </div>
          {notPut ? (
            <p className="pf-failed" role="alert">
              {PUT_FAILED[notPut]}
            </p>
          ) : null}
          <div className="ov-modal-actions pf-actions">
            {chosen.length > 0 ? (
              <AgentPick pick={pick} label="Agent that gets it" onPick={() => setNotPut(null)} />
            ) : null}
            <button type="button" className="ws-btn ws-btn-lg" onClick={closeFeedback}>
              Cancel
            </button>
            <button
              type="button"
              className="ws-btn ws-btn-lg ws-btn-primary"
              title="Puts it in the agent's text bar. You send the message there."
              disabled={chosen.length === 0 || pick.none}
              onClick={add}
            >
              Add to message
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function Row({ item, picked, onToggle }: { item: Item; picked: boolean; onToggle: () => void }) {
  const text = useRef<HTMLPreElement>(null);
  // What failed is at the end of a log.
  useLayoutEffect(() => {
    if (item.fromEnd && text.current) text.current.scrollTop = text.current.scrollHeight;
  }, [item.fromEnd]);
  // A box that scrolls looks complete where scrollbars hide themselves, and
  // empty lines can push the end of a text out of it. As in Approval.tsx.
  const [scrolls, setScrolls] = useState(false);
  useLayoutEffect(() => {
    const box = text.current;
    if (!box) return;
    const measure = () => setScrolls(box.scrollHeight > box.clientHeight + 1);
    measure();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, []);
  const lines = item.text.replace(/\n$/, "").split("\n").length;
  const said = [lines > 1 ? `${lines} lines.` : "", scrolls ? "Scroll to see all of it." : ""];
  return (
    <li className="pf-item">
      <label className="pf-head">
        <input type="checkbox" checked={picked} onChange={onToggle} />
        <span className="pf-name">{item.name}</span>{" "}
        <span className={item.outsider ? "pf-about pf-outsider" : "pf-about"}>{item.about}</span>
      </label>
      {item.place ? <p className="pf-place">{item.place}</p> : null}
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls, and the keyboard must reach that. */}
      <pre className="pf-text" tabIndex={0} ref={text}>
        {item.text}
      </pre>
      {lines > 1 || scrolls ? <p className="pf-more">{said.filter(Boolean).join(" ")}</p> : null}
    </li>
  );
}
