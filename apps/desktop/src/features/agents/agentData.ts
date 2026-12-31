/**
 * What every agent tab shares: the providers and their models, the daemon's
 * chat sessions and terminal agent sessions, which harness and model an empty
 * chat was given, and whose model menu is open. One set of watchers serves all tabs; it runs while
 * at least one of them is mounted (`useAgentFeed`).
 */
import { useEffect } from "react";
import { create } from "zustand";
import { type AgentPlace, homeOf, samePath, useWorkspace } from "../../app/workspace/store";
import { DaemonError } from "../../lib/daemon";
import { subscribe } from "../../lib/events";
import { fetchModels, fetchProviders, fetchSessions } from "./api";
import {
  CHAT_MODES,
  type ChatMode,
  type ChatSession,
  DEFAULT_CHAT_MODE,
  forgetChat,
  providerSupportsChat,
  watchChats,
} from "./chat";
import type { Provider, ProviderModels, Session } from "./types";

/** The harness picked last, offered first in the next empty chat. */
const LAST_KEY = "agents.harness";
/** The model picked with it. Absent: the harness's own default. */
const LAST_MODEL_KEY = "agents.model";

/** The mode picked last, which the next empty chat starts in. */
const LAST_MODE_KEY = "agents.mode";

/** A model picked for a tab. It counts only while the tab's harness is `provider`. */
export interface ModelPick {
  provider: string;
  /** Null: the harness's own default. */
  model: string | null;
}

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
  /**
   * The model menu's sections: the providers that are installed and not signed
   * out, each with its models. Null until the daemon has answered once.
   */
  models: ProviderModels[] | null;
  /** The daemon is from before models: `models` is made from `providers`. */
  noModels: boolean;
  chats: ChatSession[] | null;
  sessions: Session[] | null;
  /** The harness picked for a tab's empty chat, by tab id. */
  picked: Record<string, string>;
  /** The model picked with it, by tab id. */
  pickedModel: Record<string, ModelPick>;
  /**
   * Tab and worktree pairs (`freshKey`) that asked for a new chat: not given
   * an older one. It holds until the tab is bound to a chat again there.
   */
  fresh: Record<string, true>;
  /** Id of the tab whose model menu is open. */
  menu: string | null;
  /**
   * Agents whose home just became another worktree, and the worktree they
   * left, by agent id. The tab that shows one keeps showing it there
   * (`staysIn`) until the window has followed it or decided not to: at most
   * `STAY_MS`, and never past a change of the selected workspace.
   */
  staying: Record<string, string>;

  loadProviders: () => Promise<void>;
  loadModels: () => Promise<void>;
  loadSessions: () => Promise<void>;
  /** Adds a terminal session ahead of the list that has it, e.g. the answer of `startSession`. */
  noteSession: (session: Session) => void;
  /** Adds or updates a chat ahead of its event, e.g. the answer of `startChat`. */
  noteChat: (chat: ChatSession) => void;
  /** Drops a chat the daemon no longer has. */
  dropChat: (id: string) => void;
  /**
   * The daemon said an agent's home is another worktree now (`agents`/`moved`,
   * or `worktree_spawned` with `moved`): the lists say so without waiting for
   * the daemon's, and the agent stays on show where it was (`staying`) until
   * `release`. `from` is where it was, when the event says.
   */
  agentMoved: (kind: "terminal" | "chat", id: string, home: string, from?: string) => void;
  /** The window has decided: the agent shows only where it belongs. */
  release: (id: string) => void;
  /** The person's choice for a tab: kept for the tab, and as the last pick. */
  pick: (tabId: string, providerId: string, model?: string | null) => void;
  /** The model a tab's chat turned out to have. Not a choice: the last pick stays. */
  noteModel: (tabId: string, providerId: string, model: string | null) => void;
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

/** Numbers the requests for the terminal sessions: only the newest one's answer counts. */
let sessionsAsked = 0;

/** How long an agent that moved stays on show where it was, if nobody says sooner. */
export const STAY_MS = 4000;

/** Where each agent was last known to belong, by agent id. */
const homes = new Map<string, string>();
const stays = new Map<string, ReturnType<typeof setTimeout>>();

function expire(id: string): void {
  clearTimeout(stays.get(id));
  stays.set(
    id,
    setTimeout(() => useAgentData.getState().release(id), STAY_MS),
  );
}

/**
 * Notes where the listed agents belong. One whose home changed since it was
 * last listed stays on show in the worktree it left for a moment: returned as
 * the `staying` to set together with the list, so no tab sees its agent gone
 * before the window has decided whether to follow it.
 */
function noteHomes(agents: readonly (AgentPlace & { id: string })[]): {
  staying?: Record<string, string>;
} {
  let staying: Record<string, string> | null = null;
  for (const agent of agents) {
    const home = homeOf(agent);
    const before = homes.get(agent.id);
    homes.set(agent.id, home);
    if (before === undefined || samePath(before, home)) continue;
    staying = { ...(staying ?? useAgentData.getState().staying), [agent.id]: before };
    expire(agent.id);
  }
  return staying ? { staying } : {};
}

/**
 * The agent a tab is bound to has just left this workspace and is still on
 * show in it (`staying`). A draft never holds one: its chats are its own
 * wherever their agent works.
 */
export function staysIn(
  agentId: string | undefined,
  workspace: { path: string; draft?: unknown } | undefined,
  staying: Record<string, string>,
): boolean {
  if (agentId === undefined || !workspace || workspace.draft) return false;
  const left = staying[agentId];
  return left !== undefined && samePath(left, workspace.path);
}

/**
 * What each tab showed last in each workspace (a chat's or a terminal
 * session's id), so that going back to a workspace goes back to what was on
 * screen there, not to whatever changed last. This window's own, not saved.
 */
const lastShown = new Map<string, string>();

/** `scope` is the workspace's id: a draft shares its path with the main worktree. */
export const lastShownIn = (tabId: string, scope: string): string | undefined =>
  lastShown.get(freshKey(tabId, scope));

/** Notes what a tab shows in a workspace; `undefined` forgets it (the tab was cleared there). */
export function noteShown(tabId: string, scope: string, id: string | undefined): void {
  if (id === undefined) lastShown.delete(freshKey(tabId, scope));
  else lastShown.set(freshKey(tabId, scope), id);
}

export const freshKey = (tabId: string, worktree: string) => `${tabId}\n${worktree}`;

function stored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

const lastPicked = () => stored(LAST_KEY);

/** The mode an empty chat starts in: the one picked last, else the default. */
export function lastMode(): ChatMode {
  const mode = stored(LAST_MODE_KEY) as ChatMode | null;
  return mode !== null && CHAT_MODES.includes(mode) ? mode : DEFAULT_CHAT_MODE;
}

/** The person picked a mode: the next empty chat starts in it. */
export function rememberMode(mode: ChatMode): void {
  try {
    localStorage.setItem(LAST_MODE_KEY, mode);
  } catch {
    // Private mode: the choice lasts for this tab.
  }
}

/**
 * What a daemon from before models can say: one section for each provider
 * that is installed and not signed out, with its default only.
 */
function sectionsOf(providers: Provider[]): ProviderModels[] {
  return providers
    .filter((provider) => provider.installed && provider.auth !== "signed_out")
    .map((provider) => ({
      provider: provider.id,
      name: provider.name,
      chat: providerSupportsChat(provider),
      default_label: null,
      models: [],
    }));
}

export const useAgentData = create<AgentData>((set, get) => ({
  providers: null,
  models: null,
  noModels: false,
  chats: null,
  sessions: null,
  picked: {},
  pickedModel: {},
  fresh: {},
  menu: null,
  staying: {},

  loadProviders: async () => {
    try {
      const providers = await fetchProviders();
      set(get().noModels ? { providers, models: sectionsOf(providers) } : { providers });
    } catch {
      // Offline or an older daemon: keep what is known.
    }
  },
  loadModels: async () => {
    try {
      set({ models: await fetchModels(), noModels: false });
    } catch (error) {
      // Offline: keep what is known. A daemon from before models answers 404:
      // the providers are the sections, each with its default only.
      if (!(error instanceof DaemonError) || error.status !== 404) return;
      const { providers } = get();
      set({ noModels: true, models: providers ? sectionsOf(providers) : null });
      if (!providers) await get().loadProviders();
    }
  },
  loadSessions: async () => {
    sessionsAsked += 1;
    const mine = sessionsAsked;
    try {
      const sessions = await fetchSessions();
      // An answer from before a newer request was sent may be from before what it was sent for.
      if (mine === sessionsAsked) set({ sessions, ...noteHomes(sessions) });
    } catch {
      // As above.
    }
  },
  noteSession: (session) => {
    const sessions = get().sessions ?? [];
    if (!sessions.some((other) => other.id === session.id)) {
      homes.set(session.id, homeOf(session));
      set({ sessions: [...sessions, session] });
    }
  },
  noteChat: (chat) => {
    const listed = get().chats;
    // The list is not known yet: the chat joins it when it is. One chat is
    // not the list, and must not read as "the daemon has no other".
    if (listed === null) {
      noted.set(chat.id, chat);
      return;
    }
    const chats = listed;
    const known = chats.find((other) => other.id === chat.id);
    if (known && known.seq >= chat.seq) return;
    if (!known) noted.set(chat.id, chat);
    set({
      chats: known ? chats.map((other) => (other === known ? chat : other)) : [...chats, chat],
      ...noteHomes([chat]),
    });
  },
  dropChat: (id) => {
    noted.delete(id);
    // Not handed back by the next event either.
    forgetChat(id);
    const chats = get().chats;
    if (chats?.some((chat) => chat.id === id)) {
      set({ chats: chats.filter((chat) => chat.id !== id) });
    }
  },
  agentMoved: (kind, id, home, from) => {
    const list: (AgentPlace & { id: string })[] | null =
      kind === "chat" ? get().chats : get().sessions;
    const known = list?.find((agent) => agent.id === id);
    const moved = known !== undefined && !samePath(homeOf(known), home);
    // Where it was: the event says, else the list that has not heard of the move yet.
    const before = from || (moved ? homeOf(known) : undefined);
    const left = before !== undefined && !samePath(before, home) ? before : undefined;
    homes.set(id, home);
    if (!moved && left === undefined) return;
    if (left !== undefined) expire(id);
    const at = (agent: { id: string }) => agent.id === id;
    set({
      ...(moved && kind === "chat"
        ? { chats: (get().chats ?? []).map((chat) => (at(chat) ? { ...chat, home } : chat)) }
        : {}),
      ...(moved && kind === "terminal"
        ? { sessions: (get().sessions ?? []).map((one) => (at(one) ? { ...one, home } : one)) }
        : {}),
      ...(left !== undefined ? { staying: { ...get().staying, [id]: left } } : {}),
    });
  },
  release: (id) => {
    clearTimeout(stays.get(id));
    stays.delete(id);
    if (!(id in get().staying)) return;
    const staying = { ...get().staying };
    delete staying[id];
    set({ staying });
  },
  pick: (tabId, providerId, model = null) => {
    set({
      picked: { ...get().picked, [tabId]: providerId },
      pickedModel: { ...get().pickedModel, [tabId]: { provider: providerId, model } },
    });
    try {
      localStorage.setItem(LAST_KEY, providerId);
      if (model === null) localStorage.removeItem(LAST_MODEL_KEY);
      else localStorage.setItem(LAST_MODEL_KEY, model);
    } catch {
      // Private mode: the choice lasts for this window.
    }
  },
  noteModel: (tabId, providerId, model) => {
    const known = get().pickedModel[tabId];
    if (known?.provider === providerId && known.model === model) return;
    set({ pickedModel: { ...get().pickedModel, [tabId]: { provider: providerId, model } } });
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

// The selected workspace changed: the window has followed the agent, or the
// person went elsewhere. Either way nothing is held back any longer.
useWorkspace.subscribe((state, previous) => {
  if (state.workspaceId === previous.workspaceId) return;
  for (const id of Object.keys(useAgentData.getState().staying)) {
    useAgentData.getState().release(id);
  }
});

/** For tests. */
export function resetAgentData(): void {
  noted.clear();
  lastShown.clear();
  homes.clear();
  for (const timer of stays.values()) clearTimeout(timer);
  stays.clear();
  sessionsAsked += 1;
  useAgentData.setState({
    providers: null,
    models: null,
    noModels: false,
    chats: null,
    sessions: null,
    picked: {},
    pickedModel: {},
    fresh: {},
    menu: null,
    staying: {},
  });
}

export function providerName(providers: Provider[] | null, id: string): string {
  return providers?.find((provider) => provider.id === id)?.name ?? KNOWN_NAMES[id] ?? id;
}

/**
 * The harness of a tab's empty chat: what was picked for the tab, else what
 * was picked last anywhere if it can still be used, else the first provider
 * of the model menu that can chat, else the first installed one that can.
 */
export function harnessFor(
  tabId: string,
  state: Pick<AgentData, "providers" | "picked"> & Partial<Pick<AgentData, "models">>,
  fallback?: string | null,
): string {
  const { providers } = state;
  const models = state.models ?? null;
  const usable = (id: string | null | undefined): id is string =>
    !!id && (providers === null || providers.some((provider) => provider.id === id));
  const picked = state.picked[tabId];
  if (usable(picked)) return picked;
  const last = lastPicked();
  // The last pick may have been removed or signed out since.
  const offered =
    models !== null
      ? models.some((entry) => entry.provider === last)
      : providers === null || providers.find((p) => p.id === last)?.installed;
  if (usable(last) && offered) return last;
  const installed = (providers ?? []).filter((provider) => provider.installed);
  return (
    models?.find((entry) => entry.chat && usable(entry.provider))?.provider ??
    installed.find(providerSupportsChat)?.id ??
    (usable(fallback) ? fallback : undefined) ??
    installed[0]?.id ??
    "claude"
  );
}

/**
 * The model of a tab's next chat with `providerId`: what was picked for the
 * tab with that harness, else what was picked last anywhere with it. Null is
 * the harness's own default, which is also what a model the harness no longer
 * lists becomes (`listed` false: the model of a chat that runs is kept as it is).
 */
export function modelFor(
  tabId: string,
  providerId: string,
  state: Pick<AgentData, "models" | "picked" | "pickedModel">,
  listed = true,
): string | null {
  const ofTab = state.pickedModel[tabId];
  const model =
    ofTab?.provider === providerId
      ? ofTab.model
      : // A harness given to the tab without a model (`showAgentTab`) is on its default.
        state.picked[tabId] === undefined && lastPicked() === providerId
        ? stored(LAST_MODEL_KEY)
        : null;
  if (model === null || !listed || state.models === null) return model;
  const entry = state.models.find((candidate) => candidate.provider === providerId);
  return entry?.models.some((candidate) => candidate.id === model) ? model : null;
}

/** The name to show for a model: the provider's name for it, else its id. */
export function modelName(
  models: ProviderModels[] | null,
  providerId: string,
  model: string,
): string {
  const entry = models?.find((candidate) => candidate.provider === providerId);
  return entry?.models.find((candidate) => candidate.id === model)?.name ?? model;
}

let users = 0;
let stop: (() => void) | null = null;

function start(): () => void {
  const data = useAgentData.getState();
  void data.loadProviders();
  void data.loadModels();
  void data.loadSessions();
  const stopChats = watchChats(
    (chats) => {
      const listed = withNoted(chats);
      useAgentData.setState({ chats: listed, ...noteHomes(listed) });
    },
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
    else if (event.topic === "connection" && (event.kind === "open" || event.kind === "lagged")) {
      void now.loadProviders();
      void now.loadModels();
      void now.loadSessions();
    } else if (event.topic === "terminal" && event.kind === "exited") {
      // A sign-in or sign-out runs in a terminal: its end may have changed a
      // provider, and with it the models there are to choose from.
      void now.loadProviders();
      void now.loadModels();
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
