/**
 * Whether the daemon answers, for the whole window: asks its health check and
 * keeps `daemonStatus`. While it answers that is every 5 seconds. While it does
 * not, a new try starts every 1.5 seconds without waiting for the last one, so
 * a try that hangs holds nothing up, and at once when the person comes back to
 * the window, taps it, or presses "Try now". The event stream and the terminals
 * are dialled again only once the daemon has answered (lib/events.ts).
 */
import { useEffect } from "react";
import { daemonReady, dropReads, onDaemonChange, PING_TIMEOUT_MS, pingDaemon } from "../lib/daemon";
import { dialAgain, isStreamQuiet, onStreamClosed } from "../lib/events";
import { isTouchOnly } from "../lib/touch";
import { useShell } from "./store";

/** Between checks while the daemon answers, or while nobody can see the window. */
const CHECK_MS = 5000;
/** Between tries while it does not. */
export const TRY_MS = 1500;
/**
 * How many short checks follow the first one that hung. A browser keeps idle
 * connections, six at most to one address, and takes one of them for the next
 * request. After a silent loss they are all dead, and each would cost a check.
 */
const FLUSH = 5;
/** Coming back to the window and tapping it say the same thing: one try for both. */
const NUDGE_MS = 300;

let tryAgain: (() => Promise<void>) | null = null;

/** Asks the daemon now. Resolves when this try has its answer, 4 seconds at most. */
export function tryNow(): Promise<void> {
  return tryAgain?.() ?? Promise.resolve();
}

export function useDaemonConnection() {
  const setStatus = useShell((state) => state.setDaemonStatus);
  useEffect(() => {
    /** The checks whose answer still counts. */
    const waiting = new Set<AbortController>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let nudged = 0;
    let started = false;
    /** Reads were ended, or events were lost, so whoever asked has to ask again. */
    let missed = false;
    const online = () => useShell.getState().daemonStatus === "online";

    const plan = (ms = online() || document.hidden ? CHECK_MS : TRY_MS) => {
      clearTimeout(timer);
      timer = setTimeout(() => void check(), ms);
    };
    /** Drops the checks under way: their answers are late, or about another daemon. */
    const drop = () => {
      const late = [...waiting];
      waiting.clear();
      for (const one of late) one.abort();
    };
    const check = async (limit = PING_TIMEOUT_MS) => {
      started = true;
      const asked = Date.now();
      const mine = new AbortController();
      waiting.add(mine);
      plan();
      const answered = await pingDaemon(mine.signal, limit);
      if (!waiting.delete(mine)) return;
      if (answered) {
        drop();
        setStatus("online");
        plan();
        dialAgain(missed);
        missed = false;
      } else if (!online() || waiting.size === 0) {
        // (While online, a newer check still under way decides.) Reads that got
        // no answer either are ended: they would keep the checks from getting out.
        // A short check says nothing about them: the daemon may only be slow.
        if (limit === PING_TIMEOUT_MS && dropReads()) missed = true;
        if (useShell.getState().daemonStatus === "offline") return;
        setStatus("offline");
        // From now on more often. (The next check is planned as each one starts:
        // one that fails must not put it off.)
        plan();
        if (Date.now() - asked >= limit) {
          for (let n = 0; n < FLUSH; n++) void check(TRY_MS);
        }
      }
    };
    const nudge = () => {
      // iOS freezes an app that is not in front, and may end its connections
      // without saying so. A stream that was quiet that long is not trusted.
      if (!document.hidden && isTouchOnly() && isStreamQuiet()) missed = true;
      if (document.hidden || Date.now() - nudged < NUDGE_MS) return;
      nudged = Date.now();
      void check();
    };
    const tapped = () => {
      if (!online()) nudge();
    };

    const stopDaemon = onDaemonChange(() => {
      drop();
      setStatus("connecting");
      void check();
    });
    // Not at once: a daemon that only restarts is often back by then.
    const stopStream = onStreamClosed(() => {
      if (online()) plan(TRY_MS);
    });
    window.addEventListener("focus", nudge);
    window.addEventListener("online", nudge);
    document.addEventListener("visibilitychange", nudge);
    document.addEventListener("pointerdown", tapped, true);
    tryAgain = () => check();
    let stopped = false;
    void daemonReady().then(() => {
      if (!stopped && !started) void check();
    });
    return () => {
      stopped = true;
      tryAgain = null;
      drop();
      clearTimeout(timer);
      stopDaemon();
      stopStream();
      window.removeEventListener("focus", nudge);
      window.removeEventListener("online", nudge);
      document.removeEventListener("visibilitychange", nudge);
      document.removeEventListener("pointerdown", tapped, true);
    };
  }, [setStatus]);
}
