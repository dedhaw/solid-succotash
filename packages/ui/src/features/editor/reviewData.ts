/**
 * What the review tab (`ReviewView.tsx`) shows, kept current: the list of a
 * worktree's changed files, and the diff of each one that is wanted.
 *
 * The list of what is uncommitted is the Environment tray's (`useEnv().changes`, by worktree), so the
 * tray and the tab always agree; the tab asks for it itself while it shows,
 * at the moments docs/features/changes.md names, because the tray only asks
 * for the selected worktree and only while it is on screen.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import { subscribe } from "../../lib/events";
import { CHAT_TOPIC } from "../agents/chat";
import {
  type Against,
  type Changes,
  type FileChange,
  fileDiff,
  listChanges,
} from "../environment/changes";
import { agentRows, BUSY_POLL_MS, busyCount, QUIET_POLL_MS, useEnv } from "../environment/data";
import { type DiffRow, parseDiff } from "../environment/diff";

/** Events arrive in bursts (a turn ending, a worktree changing): ask once. */
const SETTLE_MS = 400;
/** How many diffs are asked for at once. */
export const MAX_FLIGHTS = 4;

const samePath = (a: string, b: string) => a.replace(/\/+$/, "") === b.replace(/\/+$/, "");
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const latest = new Map<string, number>();

/** Everything each worktree's branch changed, by worktree, as `useEnv().changes` is. */
export const useBranchChanges = create<{ changes: Record<string, Changes> }>(() => ({
  changes: {},
}));

/**
 * Asks the daemon what is uncommitted in `worktree`, or what its whole branch
 * changed, and puts the answer in the tray's store or in the one above.
 * Resolves to what went wrong, or null.
 */
export async function loadChanges(
  worktree: string,
  against: Against = "head",
): Promise<string | null> {
  const key = `${against}\n${worktree}`;
  const mine = (latest.get(key) ?? 0) + 1;
  latest.set(key, mine);
  const store = against === "head" ? useEnv : useBranchChanges;
  try {
    const next = await listChanges(worktree, undefined, against);
    if (mine !== latest.get(key)) return null;
    // Anything without a file list (an older daemon, a proxy's page) says nothing.
    if (!next || !Array.isArray(next.files)) return "The daemon did not list the changes.";
    const known = store.getState().changes[worktree];
    // The same answer keeps the same object, so nothing redraws.
    if (!known || JSON.stringify(known) !== JSON.stringify(next)) {
      const changes = { ...store.getState().changes, [worktree]: next };
      if (against === "head") useEnv.setState({ changes });
      else useBranchChanges.setState({ changes });
    }
    return null;
  } catch (error) {
    return mine === latest.get(key) ? messageOf(error) : null;
  }
}

export interface ReviewFeed {
  /** Undefined until the first answer. */
  changes: Changes | undefined;
  /** Why the last ask failed, or null. What was shown before stays. */
  error: string | null;
  /** An ask the person made (the first one, Refresh) is on its way. */
  asking: boolean;
  /** Asks again now. */
  ask: () => Promise<void>;
}

/** The worktree's changes, asked for again while `live` as the tray does for its own. */
export function useReviewFeed(worktree: string, live: boolean, against: Against): ReviewFeed {
  const uncommitted = useEnv((state) => state.changes[worktree]);
  const branch = useBranchChanges((state) => state.changes[worktree]);
  const changes = against === "head" ? uncommitted : branch;
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const quietly = useCallback(async () => {
    const failed = await loadChanges(worktree, against);
    if (mounted.current) setError(failed);
  }, [worktree, against]);

  const ask = useCallback(async () => {
    setAsking(true);
    await quietly();
    if (mounted.current) setAsking(false);
  }, [quietly]);

  useEffect(() => {
    if (!live) return;
    let settle: ReturnType<typeof setTimeout> | null = null;
    let poll: ReturnType<typeof setTimeout> | null = null;
    const visible = () => typeof document === "undefined" || document.visibilityState !== "hidden";
    const busy = () => busyCount(agentRows(useEnv.getState(), { path: worktree })) > 0;

    const schedule = () => {
      if (poll) clearTimeout(poll);
      poll = setTimeout(
        () => {
          if (visible()) void quietly();
          schedule();
        },
        busy() ? BUSY_POLL_MS : QUIET_POLL_MS,
      );
    };
    const soon = () => {
      if (settle) clearTimeout(settle);
      settle = setTimeout(() => {
        settle = null;
        void quietly();
        schedule();
      }, SETTLE_MS);
    };

    void ask();
    schedule();

    const stopEvents = subscribe((event) => {
      const payload = event.payload as { worktree?: unknown } | null;
      const here = typeof payload?.worktree === "string" && samePath(payload.worktree, worktree);
      if (
        (event.topic === "connection" && event.kind === "open") ||
        (event.topic === "worktrees" && event.kind === "changed") ||
        (event.topic === "terminal" && event.kind === "exited") ||
        (event.topic === "agents" && here) ||
        (event.topic === CHAT_TOPIC && event.kind === "session" && here)
      ) {
        soon();
      }
    });
    const onReturn = () => {
      if (visible()) soon();
    };
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);

    return () => {
      if (settle) clearTimeout(settle);
      if (poll) clearTimeout(poll);
      stopEvents();
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [worktree, live, ask, quietly]);

  return { changes, error, asking, ask };
}

export type DiffEntry =
  | { against: Against; sig: string; state: "error"; message: string }
  | {
      against: Against;
      sig: string;
      state: "ready";
      rows: DiffRow[];
      binary: boolean;
      truncated: boolean;
      /** What became of the file's mode, in words, when it changed. */
      mode: string | null;
    };

/** "Made executable." and the like, from the header of a git diff; null when the mode is the same. */
export function modeChange(diff: string): string | null {
  const header = diff.split(/^@@/m, 1)[0] ?? "";
  const before = /^old mode (\d+)$/m.exec(header)?.[1];
  const after = /^new mode (\d+)$/m.exec(header)?.[1];
  if (!before || !after) return null;
  if (before === "100644" && after === "100755") return "Made executable.";
  if (before === "100755" && after === "100644") return "No longer executable.";
  return `File mode changed from ${before} to ${after}.`;
}

/**
 * What a file's diff was asked for: when its status or counts change the diff
 * did too. `round` is bumped by Refresh, which asks for every diff again.
 */
const sigOf = (file: FileChange, round: number, against: Against, base: string | undefined) =>
  `${against}|${base ?? ""}|${round}|${file.status}|${file.added}|${file.removed}|${file.binary}|${file.old_path ?? ""}`;

interface Flight {
  sig: string;
  abort: AbortController;
}

/**
 * The diffs of the files in `wanted` (paths), by path: asked for at most
 * `MAX_FLIGHTS` at a time, in the order of `files`, and again when a file's
 * counts change. A diff that is being asked for again keeps showing the one
 * before it, unless that was `against` something else. `base` is the commit the
 * list was compared with, if not HEAD. `retry` forgets a file's answer, so it is asked for once more.
 */
export function useDiffs(
  worktree: string,
  files: FileChange[],
  wanted: ReadonlySet<string>,
  round: number,
  live: boolean,
  against: Against,
  base: string | undefined,
): { diffs: Record<string, DiffEntry>; retry: (path: string) => void } {
  const [diffs, setDiffs] = useState<Record<string, DiffEntry>>({});
  const flights = useRef(new Map<string, Flight>());

  // biome-ignore lint/correctness/useExhaustiveDependencies: another worktree's answers are dropped.
  useEffect(() => {
    const flying = flights.current;
    return () => {
      for (const flight of flying.values()) flight.abort.abort();
      flying.clear();
    };
  }, [worktree]);

  useEffect(() => {
    if (!live) return;
    const flying = flights.current;
    for (const file of files) {
      if (flying.size >= MAX_FLIGHTS) break;
      if (!wanted.has(file.path)) continue;
      const sig = sigOf(file, round, against, base);
      if (diffs[file.path]?.sig === sig) continue;
      const before = flying.get(file.path);
      if (before?.sig === sig) continue;
      before?.abort.abort();
      const flight: Flight = { sig, abort: new AbortController() };
      flying.set(file.path, flight);
      const land = (entry: DiffEntry) => {
        if (flying.get(file.path) !== flight) return;
        flying.delete(file.path);
        setDiffs((all) => ({ ...all, [file.path]: entry }));
      };
      fileDiff(worktree, file, flight.abort.signal, base).then(
        (answer) => {
          const diff = typeof answer?.diff === "string" ? answer.diff : "";
          land({
            against,
            sig,
            state: "ready",
            rows: parseDiff(diff),
            binary: answer?.binary === true,
            truncated: answer?.truncated === true,
            mode: modeChange(diff),
          });
        },
        (error: unknown) => land({ against, sig, state: "error", message: messageOf(error) }),
      );
    }
  }, [live, worktree, files, wanted, round, diffs, against, base]);

  const retry = useCallback((path: string) => {
    setDiffs((all) => {
      if (!(path in all)) return all;
      const next = { ...all };
      delete next[path];
      return next;
    });
  }, []);

  const own = useMemo(
    () =>
      Object.fromEntries(Object.entries(diffs).filter(([, entry]) => entry.against === against)),
    [diffs, against],
  );
  return { diffs: own, retry };
}
