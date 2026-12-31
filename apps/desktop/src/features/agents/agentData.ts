/**
 * What every agent tab shares: the providers, the daemon's chat sessions and
 * terminal agent sessions, which harness an empty chat was given, and whose
 * harness menu is open. One set of watchers serves all tabs; it runs while
 * at least one of them is mounted (`useAgentFeed`).
 */
import { useEffect } from "react";
import { create } from "zustand";
import { DaemonError } from "../../lib/daemon";
import { subscribe } from "../../lib/events";
import { fetchProviders, fetchSessions } from "./api";
import { type ChatSession, providerSupportsChat, watchChats } from "./chat";
import type { Provider, Session } from "./types";

/** The harness picked last, offered first in the next empty chat. */
const LAST_KEY = "agents.harness";

/** Names to show before the daemon has answered, or if it does not list the provider. */
const KNOWN_NAMES: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  gemini: "Gemini CLI",
  opencode: "opencode",
};

interface AgentData {
  /** Null until the daemon has answered once. */
  providers: Provider[] | null;
  chats: ChatSession[] | null;
  sessions: Session[] | null;
  /** The harness picked for a tab's empty chat, by tab id. */
  picked: Record<string, string>;
  /** Tab and worktree pairs (`freshKey`) that asked for a new chat: not given an older one. */
  fresh: Record<string, true>;
  /** Id of the tab whose harness menu is open. */
  menu: string | null;

  loadProviders: () => Promise<void>;
  loadSessions: () => Promise<void>;
  /** Adds or updates a chat ahead of its event, e.g. the answer of `startChat`. */
  noteChat: (chat: ChatSession) => void;
  /** Drops a chat the daemon no longer has. */
  dropChat: (id: string) => void;
  pick: (tabId: string, providerId: string) => void;
  setFresh: (tabId: string, worktree: string, fresh: boolean) => void;
  toggleMenu: (tabId: string) => void;
  closeMenu: () => void;
}

/**
 * Chats this window started whose `session` event may not have come yet. The
 * daemon's list is merged with them, so a tab never loses the chat it just
 * started to a list that is one event behind.
 */
const noted = new Map<string, ChatSession>();

function withNoted(chats: ChatSession[]): ChatSession[] {
  for (const chat of chats) noted.delete(chat.id);
  return noted.size > 0 ? [...chats, ...noted.values()] : chats;
}

export const freshKey = (tabId: string, worktree: string) => `${tabId}\n${worktree}`;

function lastPicked(): string | null {
  try {
    return localStorage.getItem(LAST_KEY);
  } catch {
    return null;
  }
}

export const useAgentData = create<AgentData>((set, get) => ({
  providers: null,
  chats: null,
  sessions: null,
  picked: {},
  fresh: {},
  menu: null,

  loadProviders: async () => {
    try {
      set({ providers: await fetchProviders() });
    } catch {
      // Offline or an older daemon: keep what is known.
    }
  },
  loadSessions: async () => {
    try {
      set({ sessions: await fetchSessions() });
    } catch {
      // As above.
    }
  },
  noteChat: (chat) => {
    const chats = get().chats ?? [];
    const known = chats.find((other) => other.id === chat.id);
    if (known && known.seq >= chat.seq) return;
    if (!known) noted.set(chat.id, chat);
    set({
      chats: known ? chats.map((other) => (other === known ? chat : other)) : [...chats, chat],
    });
  },
  dropChat: (id) => {
    noted.delete(id);
    const chats = get().chats;
    if (chats?.some((chat) => chat.id === id)) {
      set({ chats: chats.filter((chat) => chat.id !== id) });
    }
  },
  pick: (tabId, providerId) => {
    set({ picked: { ...get().picked, [tabId]: providerId } });
    try {
      localStorage.setItem(LAST_KEY, providerId);
    } catch {
      // Private mode: the choice lasts for this window.
    }
  },
  setFresh: (tabId, worktree, fresh) => {
    const key = freshKey(tabId, worktree);
    const next = { ...get().fresh };
    if (fresh) next[key] = true;
    else if (key in next) delete next[key];
    else return;
    set({ fresh: next });
  },
  toggleMenu: (tabId) => set({ menu: get().menu === tabId ? null : tabId }),
  closeMenu: () => {
    if (get().menu !== null) set({ menu: null });
  },
}));

/** For tests. */
export function resetAgentData(): void {
  noted.clear();
  useAgentData.setState({
    providers: null,
    chats: null,
    sessions: null,
    picked: {},
    fresh: {},
    menu: null,
  });
}

export function providerName(providers: Provider[] | null, id: string): string {
  return providers?.find((provider) => provider.id === id)?.name ?? KNOWN_NAMES[id] ?? id;
}

/**
 * The harness of a tab's empty chat: what was picked for the tab, else what
 * was picked last anywhere, else the first installed provider that can chat.
 */
export function harnessFor(
  tabId: string,
  state: Pick<AgentData, "providers" | "picked">,
  fallback?: string | null,
): string {
  const { providers } = state;
  const usable = (id: string | null | undefined): id is string =>
    !!id && (providers === null || providers.some((provider) => provider.id === id));
  const picked = state.picked[tabId];
  if (usable(picked)) return picked;
  const last = lastPicked();
  if (usable(last) && (providers === null || providers.find((p) => p.id === last)?.installed)) {
    return last;
  }
  const installed = (providers ?? []).filter((provider) => provider.installed);
  return (
    installed.find(providerSupportsChat)?.id ??
    (usable(fallback) ? fallback : undefined) ??
    installed[0]?.id ??
    "claude"
  );
}

let users = 0;
let stop: (() => void) | null = null;

function start(): () => void {
  const data = useAgentData.getState();
  void data.loadProviders();
  void data.loadSessions();
  const stopChats = watchChats(
    (chats) => useAgentData.setState({ chats: withNoted(chats) }),
    (error) => {
      // A daemon from before chat sessions answers 404: every tab is an empty
      // chat. Anything else (no answer, a daemon still starting) says nothing:
      // a tab restored at launch keeps the chat it is bound to until the list
      // is really known.
      if (
        error instanceof DaemonError &&
        error.status === 404 &&
        useAgentData.getState().chats === null
      ) {
        useAgentData.setState({ chats: withNoted([]) });
      }
    },
  );
  const stopEvents = subscribe((event) => {
    const now = useAgentData.getState();
    if (event.topic === "agents") void now.loadSessions();
    else if (event.topic === "connection" && event.kind === "open") {
      void now.loadProviders();
      void now.loadSessions();
    } else if (event.topic === "terminal" && event.kind === "exited") {
      // A sign-in or sign-out runs in a terminal: its end may have changed a provider.
      void now.loadProviders();
    }
  });
  return () => {
    stopChats();
    stopEvents();
  };
}

/** Keeps the shared data current while the calling component is mounted. */
export function useAgentFeed(): void {
  useEffect(() => {
    users += 1;
    if (users === 1) stop = start();
    return () => {
      users -= 1;
      if (users === 0) {
        stop?.();
        stop = null;
      }
    };
  }, []);
}
