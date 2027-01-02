/**
 * What every agent tab shares: the providers and their models, the daemon's
 * chat sessions and terminal agent sessions, which harness and model an empty
 * chat was given, and whose model menu is open. One set of watchers serves all tabs; it runs while
 * at least one of them is mounted (`useAgentFeed`).
 */
import { useEffect } from "react";
import { create } from "zustand";
import { type AgentPlace, homeOf, samePath } from "../../app/workspace/store";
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
import { effortLevels } from "./effort";
import { type RunIn, storeRunIn, terminalProviders } from "./runIn";
import type { Provider, ProviderModels, Session } from "./types";

/** The harness picked last, offered first in the next empty chat. */
const LAST_KEY = "agents.harness";
/** The model picked with it. Absent: the harness's own default. */
const LAST_MODEL_KEY = "agents.model";

/**
 * The agent and model every new chat starts with (Settings, "Chats"), as
 * JSON. Absent: the ones picked last.
 */
const USUAL_KEY = "agents.default";

/** The effort level picked last with a harness. Absent: its own default. */
const lastEffortKey = (providerId: string) => `agents.effort.${providerId}`;

/** The mode picked last, which the next empty chat starts in. */
const LAST_MODE_KEY = "agents.mode";
/** The provider that mode was picked for. */
const MODE_OF_KEY = "agents.modeOf";

/** A model picked for a tab. It counts only while the tab's harness is `provider`. */
export interface ModelPick {
  provider: string;
  /** Null: the harness's own default. */
  model: string | null;
}

/** An effort level picked for a tab, as `ModelPick`. */
export interface EffortPicked {
  provider: string;
  /** Null: the harness's own default. */
  effort: string | null;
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
  /** The providers the daemon can run as a chat, whatever the person wants. */
  ableToChat: string[];
  /** Those the person runs in a terminal all the same (`runIn.ts`). */
  inTerminal: string[];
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
  /** The effort level picked with them, by tab id. */
  pickedEffort: Record<string, EffortPicked>;
  /**
   * The agent and model a new chat starts with, set under Settings. Null: the
   * ones picked last. A pick made in a tab still counts for that tab.
   */
  usual: ModelPick | null;
  /**
   * Tab and worktree pairs (`freshKey`) that asked for a new chat: not given
   * an older one. It holds until the tab is bound to a chat again there.
   */
  fresh: Record<string, true>;
  /** Id of the tab whose model menu is open. */
  menu: string | null;
  /** Which of its two buttons opened it: the selector on the text bar, or the tab. It opens beside that one. */
  menuFrom: "bar" | "tab";
  /**
   * Agents whose home just became another worktree, and the worktree they
   * left, by agent id. The tab that shows one keeps showing it there
   * (`staysIn`) until its tabs have moved to the new workspace's stage, or
   * the window decided they do not (`release`): at most `STAY_MS`.
   */
  staying: Record<string, string>;

  loadProviders: () => Promise<void>;
  loadModels: () => Promise<void>;
  /** Runs this provider's next agents as a chat or in a terminal. */
  setRunIn: (providerId: string, runIn: RunIn) => void;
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
  /** Sets what a new chat starts with, on this device; null: what was picked last. */
  setUsual: (usual: ModelPick | null) => void;
  /** The model a tab's chat turned out to have. Not a choice: the last pick stays. */
  noteModel: (tabId: string, providerId: string, model: string | null) => void;
  /** The person's choice of effort for a tab: kept for the tab, and as the last pick. */
  pickEffort: (tabId: string, providerId: string, effort: string | null) => void;
  /** The effort a tab's chat turned out to have, as `noteModel`. */
  noteEffort: (tabId: string, providerId: string, effort: string | null) => void;
  setFresh: (tabId: string, worktree: string, fresh: boolean) => void;
  /** Opens the menu beside the button pressed; a second press of that button closes it. */
  toggleMenu: (tabId: string, from?: "bar" | "tab") => void;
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
export const STAY_MS = 6000;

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

/** What is stored as the usual agent and model. Anything else there is ignored. */
function storedUsual(): ModelPick | null {
  try {
    const usual: unknown = JSON.parse(stored(USUAL_KEY) ?? "null");
    if (typeof usual !== "object" || usual === null) return null;
    const { provider, model } = usual as Record<string, unknown>;
    if (typeof provider !== "string" || provider === "") return null;
    return { provider, model: typeof model === "string" ? model : null };
  } catch {
    return null;
  }
}

/** The mode an empty chat starts in: the one picked last, else the default. */
export function lastMode(): ChatMode {
  const mode = stored(LAST_MODE_KEY) as ChatMode | null;
  return mode !== null && CHAT_MODES.includes(mode) ? mode : DEFAULT_CHAT_MODE;
}

/**
 * Whether `lastMode` can be used for `provider` while nothing is known of it:
 * nothing was picked yet, or it was picked for that one.
 */
export function lastModeIsFor(provider: string): boolean {
  return stored(LAST_MODE_KEY) === null || stored(MODE_OF_KEY) === provider;
}

/** The person picked a mode for `provider`: the next empty chat starts in it. */
export function rememberMode(mode: ChatMode, provider: string): void {
  try {
    localStorage.setItem(LAST_MODE_KEY, mode);
    localStorage.setItem(MODE_OF_KEY, provider);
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

/** `chat` as the person wants it: false for a provider they run in a terminal. */
const wanted = (provider: string, able: string[], inTerminal: string[]) =>
  able.includes(provider) && !inTerminal.includes(provider);

export const useAgentData = create<AgentData>((set, get) => ({
  providers: null,
  ableToChat: [],
  inTerminal: terminalProviders(),
  models: null,
  noModels: false,
  chats: null,
  sessions: null,
  picked: {},
  pickedModel: {},
  pickedEffort: {},
  usual: storedUsual(),
  fresh: {},
  menu: null,
  menuFrom: "tab",
  staying: {},

  loadProviders: async () => {
    try {
      const fetched = await fetchProviders();
      const ableToChat = fetched.filter(providerSupportsChat).map((provider) => provider.id);
      const { inTerminal } = get();
      const providers = fetched.map((provider) => ({
        ...provider,
        chat: wanted(provider.id, ableToChat, inTerminal),
      }));
      set({ ableToChat });
      set(get().noModels ? { providers, models: sectionsOf(providers) } : { providers });
    } catch {
      // Offline or an older daemon: keep what is known.
    }
  },
  loadModels: async () => {
    try {
      const models = await fetchModels();
      const { inTerminal } = get();
      set({
        models: models.map((section) => ({
          ...section,
          chat: section.chat && !inTerminal.includes(section.provider),
        })),
        noModels: false,
      });
    } catch (error) {
      // Offline: keep what is known. A daemon from before models answers 404:
      // the providers are the sections, each with its default only.
      if (!(error instanceof DaemonError) || error.status !== 404) return;
      const { providers } = get();
      set({ noModels: true, models: providers ? sectionsOf(providers) : null });
      if (!providers) await get().loadProviders();
    }
  },
  setRunIn: (providerId, runIn) => {
    storeRunIn(providerId, runIn);
    const { ableToChat, inTerminal: before, providers, models } = get();
    const others = before.filter((id) => id !== providerId);
    const inTerminal = runIn === "chat" ? others : [...others, providerId];
    set({
      inTerminal,
      providers:
        providers?.map((one) => ({ ...one, chat: wanted(one.id, ableToChat, inTerminal) })) ?? null,
      models:
        models?.map((one) => ({ ...one, chat: wanted(one.provider, ableToChat, inTerminal) })) ??
        null,
    });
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
  setUsual: (usual) => {
    // `picked` anew: what draws an empty chat reads it, and draws again.
    set({ usual, picked: { ...get().picked } });
    try {
      if (usual === null) localStorage.removeItem(USUAL_KEY);
      else localStorage.setItem(USUAL_KEY, JSON.stringify(usual));
    } catch {
      // Private mode: the choice lasts for this window.
    }
  },
  noteModel: (tabId, providerId, model) => {
    const known = get().pickedModel[tabId];
    if (known?.provider === providerId && known.model === model) return;
    set({ pickedModel: { ...get().pickedModel, [tabId]: { provider: providerId, model } } });
  },
  pickEffort: (tabId, providerId, effort) => {
    get().noteEffort(tabId, providerId, effort);
    try {
      if (effort === null) localStorage.removeItem(lastEffortKey(providerId));
      else localStorage.setItem(lastEffortKey(providerId), effort);
    } catch {
      // As above.
    }
  },
  noteEffort: (tabId, providerId, effort) => {
    const known = get().pickedEffort[tabId];
    if (known?.provider === providerId && known.effort === effort) return;
    set({ pickedEffort: { ...get().pickedEffort, [tabId]: { provider: providerId, effort } } });
  },
  setFresh: (tabId, worktree, fresh) => {
    const key = freshKey(tabId, worktree);
    const next = { ...get().fresh };
    if (fresh) next[key] = true;
    else if (key in next) delete next[key];
    else return;
    set({ fresh: next });
  },
  toggleMenu: (tabId, from = "tab") => {
    const { menu, menuFrom } = get();
    if (menu === tabId && menuFrom === from) set({ menu: null });
    else set({ menu: tabId, menuFrom: from });
  },
  closeMenu: () => {
    if (get().menu !== null) set({ menu: null });
  },
}));

// Set in another window.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== USUAL_KEY && event.key !== null) return;
    const { picked } = useAgentData.getState();
    useAgentData.setState({ usual: storedUsual(), picked: { ...picked } });
  });
}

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
    pickedEffort: {},
    usual: storedUsual(),
    fresh: {},
    menu: null,
    menuFrom: "tab",
    staying: {},
  });
}

export function providerName(providers: Provider[] | null, id: string): string {
  return providers?.find((provider) => provider.id === id)?.name ?? KNOWN_NAMES[id] ?? id;
}

/**
 * The harness of a tab's empty chat: what was picked for the tab, else the
 * one set under Settings, else what was picked last anywhere, each if it can
 * still be used, else the first provider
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
  // Either may have been removed or signed out since.
  const offered = (id: string) =>
    models !== null
      ? models.some((entry) => entry.provider === id)
      : providers === null || providers.find((p) => p.id === id)?.installed;
  const usual = useAgentData.getState().usual?.provider;
  if (usable(usual) && offered(usual)) return usual;
  const last = lastPicked();
  if (usable(last) && offered(last)) return last;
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
 * tab with that harness, else the one set under Settings with it, else what
 * was picked last anywhere with it. Null is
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
  const usual = useAgentData.getState().usual;
  const model =
    ofTab?.provider === providerId
      ? ofTab.model
      : // A harness given to the tab without a model (`showAgentTab`) is on its default.
        state.picked[tabId] !== undefined
        ? null
        : usual?.provider === providerId
          ? usual.model
          : lastPicked() === providerId
            ? stored(LAST_MODEL_KEY)
            : null;
  if (model === null || !listed || state.models === null) return model;
  const entry = state.models.find((candidate) => candidate.provider === providerId);
  return entry?.models.some((candidate) => candidate.id === model) ? model : null;
}

/**
 * The effort of a tab's next chat with `model` of `providerId`: what was
 * picked for the tab with that harness, else what was picked last anywhere
 * with it. Null, the harness's own default, for a level the model lacks.
 */
export function effortFor(
  tabId: string,
  providerId: string,
  model: string | null,
  state: Pick<AgentData, "models" | "pickedEffort">,
): string | null {
  const ofTab = state.pickedEffort[tabId];
  const effort = ofTab?.provider === providerId ? ofTab.effort : stored(lastEffortKey(providerId));
  return effort !== null && effortLevels(state.models, providerId, model).includes(effort)
    ? effort
    : null;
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
