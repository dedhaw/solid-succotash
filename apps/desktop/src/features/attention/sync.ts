/**
 * The background work of "needs attention", mounted once per workspace window
 * (by the bell, which every workspace window has and pop-outs do not):
 *
 * - watches the daemon's chat sessions and terminal agents and keeps
 *   `useAttention` current;
 * - feeds them to the workspace store, which works out each workspace's
 *   status (idle, working, needs, done), harness and "working since";
 * - raises a system notification when an agent starts waiting for a person
 *   while nobody is looking at it.
 */
import { useEffect } from "react";
import { type AgentPlace, chatsOf, useWorkspace } from "../../app/workspace/store";
import { onDaemonChange } from "../../lib/daemon";
import { subscribe } from "../../lib/events";
import { fetchProviders, fetchSessions } from "../agents/api";
import { type ChatSession, reloadChats, watchChats } from "../agents/chat";
import type { Session } from "../agents/types";
import { getSettings } from "../notifications/api";
import { announcesNatively, showNative } from "../notifications/native";
import { startSeen } from "./seen";
import {
  type AttentionItem,
  attentionItems,
  harnessName,
  knowsHarness,
  useAttention,
  wants,
} from "./store";

/** What `isLookingAt` needs of a chat: its id and where it belongs. */
export type Watched = AgentPlace & { id: string };

/**
 * True while this window is in front and showing the workspace that chat
 * belongs in (`chatsOf`): the draft it was started in while that is one,
 * else the workspace of its home. A draft stands on the main worktree's path
 * but does not show the main worktree's agents, and the main workspace does
 * not stand in for a draft's.
 */
export function isLookingAt(chat: Watched): boolean {
  if (typeof document === "undefined" || !document.hasFocus()) return false;
  if (document.visibilityState === "hidden") return false;
  const { repo, workspaceId, workspaces } = useWorkspace.getState();
  if (!repo || workspaceId === null) return false;
  const shown = workspaces.find((workspace) => workspace.id === workspaceId);
  return chatsOf(shown ?? { path: workspaceId }, [chat]).length > 0;
}

/** What the system notification says. */
export function notificationFor(
  item: AttentionItem,
  names: Record<string, string>,
): { id: string; title: string; body: string } {
  // An agent in a terminal says what it waits for in its own words, and any
  // program in there can say it. So it is shown as something said.
  const own = item.terminal && !item.question ? item.target : null;
  const what =
    own !== null ? `says: ${own}` : item.target ? `${wants(item)} ${item.target}` : wants(item);
  const sentence = what.charAt(0).toUpperCase() + what.slice(1);
  return {
    id: `attention-${item.key}`,
    title: `${harnessName(item.provider, names)} needs you`,
    body: item.title ? `${item.title}\n${sentence}` : sentence,
  };
}

/** False when this window is not the one that speaks, or the person is looking at the agent. */
function worthTelling(item: AttentionItem): boolean {
  // The chat as the daemon last gave it; the item has what is needed if it is gone already.
  const chat = useAttention.getState().chats.find((each) => each.id === item.sessionId);
  const watched: Watched = chat ?? { id: item.sessionId, worktree: item.worktree, home: item.home };
  return announcesNatively() && !isLookingAt(watched);
}

/**
 * Tells the system about a request nobody is looking at. Every window hears
 * every request; only the one that raises system notifications
 * (`announcesNatively`, the notifications feature's rule) speaks, so it is
 * said once however many windows are open. The daemon's notification
 * settings apply: "agents" off silences it, "sound" decides the sound.
 */
async function announce(item: AttentionItem): Promise<void> {
  if (!worthTelling(item)) return;
  let sound = true;
  try {
    const settings = await getSettings();
    if (settings?.agents === false) return;
    if (typeof settings?.sound === "boolean") sound = settings.sound;
  } catch {
    // An older or unreachable daemon: the defaults.
  }
  await showNative(notificationFor(item, useAttention.getState().names), sound);
}

let namesAsked = false;

/** Asks the daemon for provider names, once, and only for a provider we cannot name. */
function learnNames(agents: readonly { provider: string }[]): void {
  const { names } = useAttention.getState();
  if (namesAsked || agents.every((agent) => knowsHarness(agent.provider, names))) return;
  namesAsked = true;
  fetchProviders().then(
    (providers) => {
      const next: Record<string, string> = {};
      for (const provider of providers) next[provider.id] = provider.name;
      useAttention.setState({ names: next });
    },
    () => {
      // The id is shown instead.
    },
  );
}

/**
 * Announces each request once. The first list says what was waiting when the
 * window opened: that is in the bell, but is not announced.
 */
function newsOf(): { tell: (items: AttentionItem[]) => void; reset: () => void } {
  let known: Set<string> | null = null;
  return {
    tell: (items) => {
      const before = known;
      known = new Set(items.map((item) => item.key));
      if (before === null) return;
      for (const item of items) {
        if (!before.has(item.key)) void announce(item);
      }
    },
    reset: () => {
      known = null;
    },
  };
}

/** A terminal agent is announced once it has waited this long. */
export const WAIT_MS = 1000;
/** After a notification about a terminal agent, the next one about it comes this much later. */
export const QUIET_MS = 30_000;

/**
 * The same for agents in a terminal, but slower: what they say comes from
 * whatever prints there, as often as it likes. One that still waits after
 * `WAIT_MS` is announced, and at most once in `QUIET_MS`. Nothing is left out:
 * what it waits for when that time is over is announced then.
 */
function terminalNewsOf(): { tell: (sessions: Session[]) => void; reset: () => void } {
  let waiting: Map<string, AttentionItem> | null = null;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** By session: the last request it was announced for (or looked at), and when a notification was shown. */
  const told = new Map<string, string>();
  const shown = new Map<string, number>();

  const cancel = (id: string) => {
    clearTimeout(timers.get(id));
    timers.delete(id);
  };
  const speak = (id: string) => {
    timers.delete(id);
    const item = waiting?.get(id);
    if (!item) return;
    told.set(id, item.key);
    if (!worthTelling(item)) return;
    shown.set(id, Date.now());
    void announce(item);
  };
  return {
    tell: (sessions) => {
      const first = waiting === null;
      waiting = new Map(attentionItems([], sessions).map((item) => [item.sessionId, item]));
      const there = new Set(sessions.map((session) => session.id));
      for (const known of [told, shown]) {
        for (const id of [...known.keys()]) if (!there.has(id)) known.delete(id);
      }
      for (const id of [...timers.keys()]) if (!waiting.has(id)) cancel(id);
      for (const [id, { key }] of waiting) {
        if (first) told.set(id, key);
        if (told.get(id) === key || timers.has(id)) continue;
        const quiet = (shown.get(id) ?? Number.NEGATIVE_INFINITY) + QUIET_MS - Date.now();
        timers.set(id, setTimeout(speak, Math.max(WAIT_MS, quiet), id));
      }
    },
    reset: () => {
      for (const id of [...timers.keys()]) cancel(id);
      waiting = null;
      told.clear();
      shown.clear();
    },
  };
}

/** Starts the watcher. Returns a function that stops it. */
export function startAttentionSync(): () => void {
  const chatNews = newsOf();
  const terminalNews = terminalNewsOf();

  const onChange = (chats: ChatSession[]) => {
    useAttention.setState({ chats, loaded: true });
    useWorkspace.getState().syncChats(chats);
    learnNames(chats);
    chatNews.tell(attentionItems(chats));
  };

  let asked = 0;
  /** Answers to questions before this one are out of date. */
  let wanted = 1;
  const loadSessions = async () => {
    asked += 1;
    const mine = asked;
    try {
      const sessions = await fetchSessions();
      // Not only the newest: asked again faster than it answers, a slow daemon
      // would never be heard.
      if (mine < wanted || !Array.isArray(sessions)) return;
      wanted = mine;
      useAttention.setState({ sessions });
      learnNames(sessions);
      terminalNews.tell(sessions);
    } catch {
      // No answer: what is known stands until the next event.
    }
  };
  void loadSessions();
  const stopSessions = subscribe((event) => {
    const opened =
      event.topic === "connection" && (event.kind === "open" || event.kind === "lagged");
    if (event.topic === "agents" || opened) void loadSessions();
  });

  const stop = watchChats(onChange);
  const stopSeen = startSeen();
  const unwatch = onDaemonChange(() => {
    // Another daemon: its agents are not news, and the old ones are gone.
    chatNews.reset();
    terminalNews.reset();
    namesAsked = false;
    useAttention.setState({ chats: [], sessions: [], names: {}, loaded: false });
    useWorkspace.getState().syncChats([]);
    reloadChats();
    wanted = asked + 1;
    void loadSessions();
  });
  return () => {
    unwatch();
    stopSessions();
    stopSeen();
    terminalNews.reset();
    wanted = Number.POSITIVE_INFINITY;
    stop();
  };
}

/** Keeps "needs attention" and the workspaces' statuses in step with the daemon. */
export function useAttentionSync(): void {
  // `watchChats` asks again by itself whenever the event stream (re)opens.
  useEffect(() => startAttentionSync(), []);
}
