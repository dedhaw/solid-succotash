/**
 * Keeps the status line for a worktree up to date. See "When to refetch" in
 * docs/features/statusline.md.
 */
import { useEffect, useRef, useState } from "react";
import { subscribe } from "../../lib/events";
import {
  fetchStatusLine,
  type Pill,
  pills,
  refreshDelay,
  type StatusLine,
  type StatusLineContext,
} from "./api";

/** Each request starts a process: never start two within this many milliseconds. */
export const MIN_GAP_MS = 1000;

/** The pills drawn now, and the worktree whose status line printed them. */
interface Shown {
  worktree: string;
  pills: Pill[];
}

/**
 * What to draw after an answer. Nothing at all when there is no status line
 * or it failed; a slow command keeps what was there.
 */
export function nextPills(status: StatusLine, last: Pill[] | null): Pill[] {
  switch (status.reason) {
    case null:
      return pills(status);
    case "timed_out":
      // The last good answer; without one, whatever it printed in time.
      return last && last.length > 0 ? last : pills(status);
    default:
      return [];
  }
}

function hidden(): boolean {
  return typeof document !== "undefined" && document.hidden;
}

/**
 * The pills of the user's status line for `worktree`: fetched on mount, when
 * the worktree or `context` changes, every `refresh_interval` seconds if the
 * user set one, when an agent in the worktree starts or finishes, and when
 * the window is shown or focused again. One request at a time, none while
 * the document is hidden, and the previous pills stay until an answer
 * replaces them.
 */
export function useStatusLine(worktree: string, context: StatusLineContext): Pill[] {
  const [shown, setShown] = useState<Shown | null>(null);
  const contextKey = JSON.stringify(context);
  const contextRef = useRef(context);
  contextRef.current = context;
  // The running effect's "ask again"; `again` also asks once more after a request in flight.
  const ask = useRef<(again: boolean) => void>(() => {});

  useEffect(() => {
    let disposed = false;
    let lastStart = Number.NEGATIVE_INFINITY;
    let inFlight: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let delay: number | null = null;
    // A refetch is owed: asked for while hidden or while a request was running.
    let owed = false;

    const schedule = (ms: number) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        request(true);
      }, ms);
    };

    const request = (again: boolean) => {
      if (disposed) return;
      if (hidden()) {
        owed = true;
        return;
      }
      if (inFlight) {
        if (again) owed = true;
        return;
      }
      const wait = lastStart + MIN_GAP_MS - Date.now();
      if (wait > 0) {
        schedule(wait);
        return;
      }
      if (timer) clearTimeout(timer);
      timer = null;
      owed = false;
      lastStart = Date.now();
      const mine = new AbortController();
      inFlight = mine;
      fetchStatusLine(worktree, contextRef.current, mine.signal)
        .then(
          (status) => {
            if (disposed) return;
            delay = refreshDelay(status);
            setShown((last) => ({
              worktree,
              pills: nextPills(status, last?.worktree === worktree ? last.pills : null),
            }));
          },
          () => {
            if (disposed) return;
            // Unreachable daemon: keep this worktree's pills. Never another's.
            setShown((last) => (last?.worktree === worktree ? last : null));
          },
        )
        .finally(() => {
          if (disposed) return;
          inFlight = null;
          if (owed) request(true);
          else if (delay !== null) schedule(delay);
        });
    };

    ask.current = request;
    request(true);

    const onVisible = () => {
      if (!hidden()) request(owed);
    };
    const onFocus = () => request(false);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onFocus);
    const unsubscribe = subscribe((event) => {
      if (event.topic === "connection" && event.kind === "open") request(false);
      if (event.topic !== "agents") return;
      if (event.kind !== "started" && event.kind !== "finished") return;
      const payload = event.payload as { worktree?: unknown } | null;
      if (typeof payload?.worktree === "string" && samePath(payload.worktree, worktree)) {
        request(true);
      }
    });

    return () => {
      disposed = true;
      ask.current = () => {};
      inFlight?.abort();
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onFocus);
      unsubscribe();
    };
  }, [worktree]);

  // The session, model or extra data changed: the answer in flight (if any)
  // was asked with the old ones, so ask once more after it.
  const firstContext = useRef(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: contextKey is the context by value.
  useEffect(() => {
    if (firstContext.current) {
      firstContext.current = false;
      return;
    }
    ask.current(true);
  }, [contextKey]);

  return shown?.pills ?? EMPTY;
}

const EMPTY: Pill[] = [];

/** A path without the slashes at its end; the root stays the root. */
const trimSlash = (path: string) => (path.length > 1 ? path.replace(/[\\/]+$/, "") : path);
/** The daemon and the window may spell one folder with and without a slash at the end. */
const samePath = (a: string, b: string) => trimSlash(a) === trimSlash(b);
