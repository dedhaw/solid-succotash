/**
 * The pull request of each worktree's branch, for the sidebar's workspace
 * rows and the Worktrees settings page. One request to
 * `GET /api/worktrees/pulls` serves every reader, and nothing is asked while
 * nobody reads.
 *
 * The daemon gets its answer from GitHub and is not told when a pull request
 * changes there, so this asks again when something has probably changed (a
 * worktree event, an agent or a terminal ending, the stream reopening, the
 * window coming back) and once a minute while the window shows.
 */
import { useSyncExternalStore } from "react";
import { DaemonError, getDaemon, onDaemonChange } from "../../lib/daemon";
import { type DaemonEvent, subscribe } from "../../lib/events";
import { openLink } from "../agents/html";
import { fetchPulls, type PullRequest, type RepoPulls } from "./api";

/** How often the pull requests are asked for again while the window shows. */
export const PULLS_POLL_MS = 60_000;

/**
 * How long one request may take. The daemon asks GitHub, which can hang; a
 * request that never ends must not be the last one.
 */
export const PULLS_TIMEOUT_MS = 45_000;

/** Pull requests by worktree path (no trailing slash). */
export type Pulls = ReadonlyMap<string, PullRequest>;

const NONE: Pulls = new Map();

let pulls: Pulls = NONE;
/** The daemon `pulls` came from. */
let from: string | null = null;
const readers = new Set<() => void>();
/** Bumped when what is in flight no longer counts: another daemon, or a reset. */
let epoch = 0;
let loading = false;
/** Which run of `load` is the one that counts; an older one ends without a word. */
let run = 0;
/** Something asked while a request was in flight: one more follows it. */
let again = false;
let againFresh = false;
/** This daemon has no such endpoint (404). Not asked again until it may be another one. */
let unsupported = false;
let inFlight: AbortController | null = null;
let stops: (() => void)[] | null = null;

function key(path: string): string {
  return path.length > 1 ? path.replace(/[\\/]+$/, "") : path;
}

function same(a: PullRequest, b: PullRequest): boolean {
  return (
    a.number === b.number &&
    a.title === b.title &&
    a.url === b.url &&
    a.state === b.state &&
    a.draft === b.draft &&
    a.checks === b.checks &&
    a.auto_merge === b.auto_merge &&
    a.conflicts === b.conflicts &&
    a.review === b.review
  );
}

function show(next: Pulls): void {
  if (next === pulls) return;
  pulls = next;
  for (const reader of [...readers]) reader();
}

/**
 * What a reply says, keeping the objects (and the map) that did not change so
 * that a reader is not drawn again for the same pull request.
 */
function collect(list: RepoPulls[]): Pulls {
  const next = new Map<string, PullRequest>();
  for (const repo of list) {
    // `unavailable`: no gh, not signed in, not on GitHub. Nothing to show.
    if (!repo || repo.unavailable || !Array.isArray(repo.pulls)) continue;
    for (const entry of repo.pulls) {
      if (typeof entry?.path !== "string" || typeof entry.pull?.number !== "number") continue;
      const at = key(entry.path);
      const before = pulls.get(at);
      next.set(at, before && same(before, entry.pull) ? before : entry.pull);
    }
  }
  if (next.size !== pulls.size) return next;
  for (const [at, pull] of next) if (pulls.get(at) !== pull) return next;
  return pulls;
}

async function load(fresh: boolean): Promise<void> {
  if (unsupported) return;
  if (loading) {
    again = true;
    againFresh ||= fresh;
    return;
  }
  loading = true;
  run += 1;
  const mine = run;
  let wantFresh = fresh;
  do {
    again = false;
    againFresh = false;
    const asked = epoch;
    const controller = new AbortController();
    inFlight = controller;
    const timeout = setTimeout(() => controller.abort(), PULLS_TIMEOUT_MS);
    let list: unknown;
    let failure: unknown;
    try {
      list = await fetchPulls({ fresh: wantFresh, signal: controller.signal });
    } catch (thrown) {
      failure = thrown ?? new Error("failed");
    }
    clearTimeout(timeout);
    // Reset meanwhile: another run has taken over, or nobody is left.
    if (mine !== run) return;
    inFlight = null;
    if (failure === undefined) {
      // An answer from the daemon the window has left says nothing; nor does
      // anything that is not a list (a proxy's error page).
      if (asked === epoch && Array.isArray(list)) {
        from = getDaemon().url;
        show(collect(list as RepoPulls[]));
      }
    } else if (asked === epoch && failure instanceof DaemonError && failure.status === 404) {
      // A daemon from before pull requests: no badges, and no asking every minute.
      unsupported = true;
      from = getDaemon().url;
      show(NONE);
    }
    // Any other failure (offline, a timeout): what was known stays on screen.
    wantFresh = againFresh;
  } while (again && !unsupported && readers.size > 0);
  again = false;
  againFresh = false;
  loading = false;
}

/** What is known and what is on its way belong to a daemon that is no longer the one. */
function forget(): void {
  epoch += 1;
  unsupported = false;
  from = null;
  inFlight?.abort();
  show(NONE);
}

function visible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

function start(): void {
  // Kept from the last time someone read, so that rows that mount again (a
  // switch of repository) do not lose their badges for one request. Not if
  // the daemon changed while nobody listened.
  if (from !== null && from !== getDaemon().url) forget();

  const returned = () => {
    // Focus and visibility arrive together, and a request already on its way
    // is recent enough for either: neither asks for one more after it.
    if (visible() && !loading) void load(false);
  };
  window.addEventListener("focus", returned);
  document.addEventListener("visibilitychange", returned);
  const timer = setInterval(returned, PULLS_POLL_MS);

  stops = [
    () => window.removeEventListener("focus", returned),
    () => document.removeEventListener("visibilitychange", returned),
    () => clearInterval(timer),
    // A branch was checked out, a worktree added or removed.
    subscribe(() => void load(false), "worktrees"),
    // An agent or a command that ended may have pushed, or opened a pull
    // request, a moment ago: what the daemon remembers of GitHub (it keeps an
    // answer for half a minute) would not have it.
    subscribe((event: DaemonEvent) => {
      if (event.kind === "finished") void load(true);
    }, "agents"),
    subscribe((event: DaemonEvent) => {
      if (event.kind === "exited") void load(true);
    }, "terminal"),
    subscribe((event: DaemonEvent) => {
      if (event.kind !== "open") return;
      // The daemon may have been restarted as a newer one.
      unsupported = false;
      void load(false);
    }, "connection"),
    onDaemonChange(() => {
      forget();
      void load(false);
    }),
  ];
  void load(false);
}

function stop(): void {
  for (const end of stops ?? []) end();
  stops = null;
}

function read(reader: () => void): () => void {
  readers.add(reader);
  if (stops === null) start();
  return () => {
    readers.delete(reader);
    if (readers.size === 0) stop();
  };
}

/** Every known pull request, by worktree path. Reading it keeps it up to date. */
export function usePulls(): Pulls {
  return useSyncExternalStore(
    read,
    () => pulls,
    () => NONE,
  );
}

/** The pull request of the branch checked out in the worktree at `path`, if it has one. */
export function usePull(path: string | null | undefined): PullRequest | undefined {
  const get = () => (path ? pulls.get(key(path)) : undefined);
  return useSyncExternalStore(read, get, () => undefined);
}

/** The same, outside a component; not kept up to date unless something reads. */
export function pullOf(path: string): PullRequest | undefined {
  return pulls.get(key(path));
}

/**
 * Asks again now. `fresh` has the daemon ask GitHub instead of answering from
 * what it remembers: for a Refresh the person pressed, as for an agent or a
 * terminal that just ended. Does nothing while
 * nobody reads.
 */
export function refreshPulls(fresh = false): void {
  if (readers.size === 0) return;
  // Pressing Refresh is also how to find out that the daemon was updated.
  if (fresh) unsupported = false;
  void load(fresh);
}

/** Shows the pull request's page as a link in an agent's answer is shown: in a browser tab. */
export function openPull(pull: PullRequest): void {
  openLink(pull.url);
}

/** For tests: nothing known, nobody reading, and whatever is in flight is on its own. */
export function resetPulls(): void {
  stop();
  readers.clear();
  forget();
  run += 1;
  inFlight = null;
  loading = false;
  again = false;
  againFresh = false;
}

export type PullTone = "plain" | "muted" | "ok" | "busy" | "warn" | "danger" | "merged";
export type PullIcon = "open" | "draft" | "merged" | "closed";

export interface PullDescription {
  /** Which mark to draw. */
  icon: PullIcon;
  /** What colour: how it is going. */
  tone: PullTone;
  /** "#108" */
  label: string;
  /** One short phrase for the state: "checks passing". */
  status: string;
  /** The whole of it, for a tooltip: "#108 Title — checks passing, approved". */
  words: string;
}

/**
 * What to show for a pull request. For an open one the most pressing thing
 * wins: conflicts, failing checks, merging by itself, checks running, changes
 * requested, checks passing or approved, else plain "open".
 */
export function describePull(pull: PullRequest): PullDescription {
  let icon: PullIcon = "open";
  let tone: PullTone = "plain";
  let status = "open";
  if (pull.state === "merged") {
    icon = "merged";
    tone = "merged";
    status = "merged";
  } else if (pull.state === "closed") {
    icon = "closed";
    tone = "muted";
    status = "closed";
  } else if (pull.draft) {
    icon = "draft";
    tone = "muted";
    status = "draft";
  } else if (pull.conflicts) {
    tone = "danger";
    status = "conflicts";
  } else if (pull.checks === "failing") {
    tone = "danger";
    status = "checks failing";
  } else if (pull.auto_merge) {
    icon = "merged";
    tone = "busy";
    status = "merging";
  } else if (pull.checks === "pending") {
    tone = "busy";
    status = "checks running";
  } else if (pull.review === "changes_requested") {
    tone = "warn";
    status = "changes requested";
  } else if (pull.checks === "passing") {
    tone = "ok";
    status = "checks passing";
  } else if (pull.review === "approved") {
    tone = "ok";
    status = "approved";
  }

  // What the phrase leaves out and is still worth a look, while it is open.
  const more: string[] = [];
  if (pull.state === "open") {
    if (pull.draft && pull.conflicts) more.push("conflicts");
    if (pull.draft && pull.checks === "failing") more.push("checks failing");
    if (pull.auto_merge && pull.checks === "pending") more.push("checks running");
    if (pull.review === "approved" && status !== "approved") more.push("approved");
    if (pull.review === "changes_requested" && status !== "changes requested") {
      more.push("changes requested");
    }
  }
  const label = `#${pull.number}`;
  const title = pull.title.trim();
  return {
    icon,
    tone,
    label,
    status,
    words: `${label}${title ? ` ${title}` : ""} — ${[status, ...more].join(", ")}`,
  };
}
