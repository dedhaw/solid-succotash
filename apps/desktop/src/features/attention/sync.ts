/**
 * The background work of "needs attention", mounted once per workspace window
 * (by the bell, which every workspace window has and pop-outs do not):
 *
 * - watches the daemon's chat sessions and keeps `useAttention` current;
 * - feeds them to the workspace store, which works out each workspace's
 *   status (idle, working, needs, done), harness and "working since";
 * - raises a system notification when an agent starts waiting for a person
 *   while nobody is looking at it.
 */
import { useEffect } from "react";
import { useWorkspace } from "../../app/workspace/store";
import { onDaemonChange } from "../../lib/daemon";
import { fetchProviders } from "../agents/api";
import { type ChatSession, reloadChats, watchChats } from "../agents/chat";
import { getSettings } from "../notifications/api";
import { announcesNatively, showNative } from "../notifications/native";
import {
  type AttentionItem,
  attentionItems,
  harnessName,
  knowsHarness,
  useAttention,
  wants,
} from "./store";

function trimSlash(path: string): string {
  return path.length > 1 ? path.replace(/[\\/]+$/, "") : path;
}

/** True while this window is in front and showing that worktree's workspace. */
export function isLookingAt(worktree: string): boolean {
  if (typeof document === "undefined" || !document.hasFocus()) return false;
  if (document.visibilityState === "hidden") return false;
  const { repo, workspaceId, workspaces } = useWorkspace.getState();
  if (!repo || workspaceId === null) return false;
  // By path: a workspace with no worktree yet shows the agents it started in the main one.
  const shown = workspaces.find((workspace) => workspace.id === workspaceId)?.path ?? workspaceId;
  return trimSlash(shown) === trimSlash(worktree);
}

/** What the system notification says. */
export function notificationFor(
  item: AttentionItem,
  names: Record<string, string>,
): { id: string; title: string; body: string } {
  const what = item.target ? `${wants(item)} ${item.target}` : wants(item);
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
  if (!announcesNatively() || isLookingAt(item.worktree)) return;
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
function learnNames(chats: ChatSession[]): void {
  const { names } = useAttention.getState();
  if (namesAsked || chats.every((chat) => knowsHarness(chat.provider, names))) return;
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

/** Starts the watcher. Returns a function that stops it. */
export function startAttentionSync(): () => void {
  // Requests already known. Null until the first list: what was waiting when
  // the window opened is in the bell, but is not announced.
  let known: Set<string> | null = null;

  const onChange = (chats: ChatSession[]) => {
    useAttention.setState({ chats, loaded: true });
    useWorkspace.getState().syncChats(chats);
    learnNames(chats);

    const items = attentionItems(chats);
    const before = known;
    known = new Set(items.map((item) => item.key));
    if (before === null) return;
    for (const item of items) {
      if (!before.has(item.key)) void announce(item);
    }
  };

  const stop = watchChats(onChange);
  const unwatch = onDaemonChange(() => {
    // Another daemon: its agents are not news, and the old ones are gone.
    known = null;
    namesAsked = false;
    useAttention.setState({ chats: [], names: {}, loaded: false });
    useWorkspace.getState().syncChats([]);
    reloadChats();
  });
  return () => {
    unwatch();
    stop();
  };
}

/** Keeps "needs attention" and the workspaces' statuses in step with the daemon. */
export function useAttentionSync(): void {
  // `watchChats` asks again by itself whenever the event stream (re)opens.
  useEffect(() => startAttentionSync(), []);
}
