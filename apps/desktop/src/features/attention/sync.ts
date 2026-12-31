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
  // An agent in a terminal says what it waits for in its own words.
  const own = item.terminal && !item.question ? item.target : null;
  const what = own ?? (item.target ? `${wants(item)} ${item.target}` : wants(item));
  const sentence = what.charAt(0).toUpperCase() + what.slice(1);
  return {
    id: `attention-${item.key}`,
    title: `${harnessName(item.provider, names)} needs you`,
    body: item.title ? `${item.title}\n${sentence}` : sentence,
  };
}

/**
 * Tells the system about a request nobody is looking at. Every window hears
 * every request; only the one that raises system notifications
 * (`announcesNatively`, the notifications feature's rule) speaks, so it is
 * said once however many windows are open. The daemon's notification
 * settings apply: "agents" off silences it, "sound" decides the sound.
 */
async function announce(item: AttentionItem): Promise<void> {
  // The chat as the daemon last gave it; the item has what is needed if it is gone already.
  const chat = useAttention.getState().chats.find((each) => each.id === item.sessionId);
  const watched: Watched = chat ?? { id: item.sessionId, worktree: item.worktree, home: item.home };
  if (!announcesNatively() || isLookingAt(watched)) return;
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

/** Starts the watcher. Returns a function that stops it. */
export function startAttentionSync(): () => void {
  const chatNews = newsOf();
  const terminalNews = newsOf();

  const onChange = (chats: ChatSession[]) => {
    useAttention.setState({ chats, loaded: true });
    useWorkspace.getState().syncChats(chats);
    learnNames(chats);
    chatNews.tell(attentionItems(chats));
  };

  let asked = 0;
  const loadSessions = async () => {
    asked += 1;
    const mine = asked;
    try {
      const sessions = await fetchSessions();
      // Only the newest answer counts, and none that comes after the end.
      if (mine !== asked || !Array.isArray(sessions)) return;
      useAttention.setState({ sessions });
      learnNames(sessions);
      terminalNews.tell(attentionItems([], sessions));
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
    void loadSessions();
  });
  return () => {
    unwatch();
    stopSessions();
    asked += 1;
    stopSeen();
    stop();
  };
}

/** Keeps "needs attention" and the workspaces' statuses in step with the daemon. */
export function useAttentionSync(): void {
  // `watchChats` asks again by itself whenever the event stream (re)opens.
  useEffect(() => startAttentionSync(), []);
}
