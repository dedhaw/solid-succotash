/**
 * One agent tab: one chat in one workspace. The transcript, the line of
 * status pills, the mode switch, the text bar and the model selector; or,
 * for a provider that cannot chat, its terminal.
 *
 * The chat is bound to the tab by `tab.ref` (the chat's id), which survives
 * moves, splits and reloads for as long as the daemon keeps the chat.
 */
import { ArrowUp, ChevronDown, Paperclip } from "lucide-react";
import {
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { formatShortcut, useCommands } from "../../app/commands";
import { confirm } from "../../app/overlays";
import { useUnderTray } from "../../app/shell/useUnderTray";
import { type PaneState, paneRects, type Tab } from "../../app/workspace/model";
import {
  agentsOf,
  chatsOf,
  draftBecame,
  findTabAnywhere,
  samePath,
  showTab,
  tabRoot,
  tabWorkspace,
  useSolo,
  useWorkspace,
  type Workspace,
} from "../../app/workspace/store";
import { DaemonError } from "../../lib/daemon";
import { dropFailure, filesOf, hasFiles, keepFiles } from "../../lib/drops";
import { focusForTyping, isTouchOnly } from "../../lib/touch";
import { rankPaths } from "../editor/quickOpen";
import { useNarrow } from "../mobile/drawer";
import { Dictation } from "../models/Dictation";
import { StatusPills } from "../statusline/StatusPills";
import type { TabViewProps } from "../tabs";
import { AgentLogo } from "./AgentLogo";
import {
  effortFor,
  freshKey,
  harnessFor,
  lastMode,
  lastModeIsFor,
  lastShownIn,
  modelFor,
  noteShown,
  providerName,
  rememberMode,
  staysIn,
  useAgentData,
  useAgentFeed,
} from "./agentData";
import { ChatHistory } from "./ChatHistory";
import { ContextNote } from "./ContextNote";
import { ContinueNote, heldText } from "./ContinueNote";
import {
  adoptWorktree,
  answerPermission,
  answerQuestion,
  type ChatImageRef,
  type ChatMode,
  type ChatSession,
  type ChatTranscript,
  chatModeDoes,
  chatModeName,
  chatModes,
  continueAtReset,
  DEFAULT_CHAT_MODE,
  dismissQuestion,
  interruptChat,
  type McpServer,
  modeAmong,
  nextChatMode,
  type PermissionDecision,
  type PermissionItem,
  providerSupportsChat,
  refreshMcp,
  removeChat,
  renameChat,
  runShell,
  sendChatMessage,
  setChatEffort,
  setChatMode,
  setChatModel,
  startChat,
  stopChat,
  stopShell,
  watchChat,
  wholeRequest,
  withdrawChatMessage,
} from "./chat";
import { type Choice, choiceQuery, hintChoices, matchChoices, modelChoices } from "./choices";
import {
  appCommand,
  matchCommands,
  mentionQuery,
  modeNamed,
  needsArguments,
  parseSlash,
  type SlashCommand,
  slashCommands,
  slashQuery,
} from "./commands";
import {
  asTyped,
  holdsQuote,
  inputHistory,
  isCommand,
  menuRoom,
  shellCommand,
  showsThinking,
  withSpoken,
} from "./composer";
import {
  draftKey,
  draftOf,
  dropEdit,
  EMPTY_DRAFT,
  editDraft,
  type QueuedMessage,
  queuedMessage,
  queueId,
  saveEdit,
  useDrafts,
} from "./drafts";
import { EffortPick } from "./EffortPick";
import { effortChoices, effortLevels } from "./effort";
import { canRewindTo, copyChat, rewindPoints } from "./fork";
import { cleanTitle, midTurn, retryItem, TITLE_MAX } from "./history";
import { chatAlive, commandsWarning, noteTyping } from "./housekeeping";
import { LimitNote } from "./LimitNote";
import { keepListed } from "./leftChats";
import { McpList, McpNote } from "./McpList";
import { MENTION_ROWS, MentionMenu, useWorktreeFiles } from "./MentionMenu";
import { ModelMenu } from "./ModelMenu";
import {
  blindModel,
  keepPictures,
  MAX_PICTURES,
  type MessageImage,
  noPictures,
  picturesSaid,
  sortFiles,
  takesPictures,
  withPaths,
  writtenPath,
} from "./messageImages";
import { Pictures } from "./Pictures";
import { PullStepNote } from "./PullStepNote";
import type { AnswerQuestion } from "./Question";
import { Queued } from "./Queued";
import { RewindList } from "./RewindList";
import { runningModel } from "./runningModel";
import { ChoiceMenu, SlashMenu, slashOptionId, useChatCommands } from "./SlashMenu";
import { StillWorking } from "./StillWorking";
import { SubHead } from "./SubHead";
import { SwarmPanel } from "./SwarmPanel";
import { showChatBeside } from "./show";
import { beginStart, startingElsewhere, useStarting } from "./starting";
import {
  closeSubagent,
  mainItems,
  showSubagent,
  subagentView,
  useSubagentView,
  workflowShown,
} from "./subagent";
import { TerminalAgent } from "./TerminalAgent";
import { Transcript } from "./Transcript";
import type { AgentModel, ProviderModels, Session } from "./types";
import { statusExtra } from "./usage";
import { WorkflowView } from "./Workflow";
import "./agent.css";

/** Changes the focused chat's mode. Shift+Tab does too, in the text bar. */
const MODE_SHORTCUT = "Mod+Shift+M";
/** Why a text with a quote in it (`holdsQuote`) is not run or sent as a command. */
const QUOTE_IN_COMMAND =
  "This is not run as a command: it holds a quote that others may have written. To send it as a message, take away the ! or / at its start.";

const NO_SERVERS: readonly McpServer[] = [];

/** The text bar grows with its text up to this height, then scrolls. */
const INPUT_MAX_PX = 160;

/**
 * A message on its way to the daemon, shown at the end of the transcript
 * until the transcript has it.
 */
interface Pending {
  text: string;
  images: MessageImage[];
  /** The chat it goes to. Null while that chat is being started. */
  chat: string | null;
  /** The chat that was on screen when it was sent, if any. */
  from: string | null;
  /** The message's `user` item, once the daemon has answered with it. */
  id: string | null;
  /** How many `user` items its chat had before it: until then it is looked for after those. */
  after: number;
  /** The daemon took it, and an older one did not say as which item. */
  taken?: boolean;
}

/** No pictures, the same list every time, so that nothing is drawn again for it. */
const NO_IMAGES: MessageImage[] = [];
const NO_IDS: readonly string[] = [];
const NOTHING_HANDED: { chat: string; ids: readonly string[] } = { chat: "", ids: NO_IDS };

function message(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "Something went wrong.";
}

/**
 * What the other agent tabs of the same stage show (chat ids and terminal
 * session ids), sorted: a tab does not take the agent of another tab beside
 * it, and looks again when one is let go. The stage is the tab's own, which
 * is a parked one while another workspace is selected.
 */
function takenBy(
  state: { panes: PaneState["panes"]; parked: Record<string, PaneState> },
  exceptTabId: string,
): string[] {
  const holds = (panes: { tabs: Tab[] }[]) =>
    panes.some((pane) => pane.tabs.some((tab) => tab.id === exceptTabId));
  const panes = holds(state.panes)
    ? state.panes
    : (Object.values(state.parked).find((stage) => holds(stage.panes))?.panes ?? state.panes);
  const taken: string[] = [];
  for (const pane of panes) {
    for (const other of pane.tabs) {
      if (other.kind === "agent" && other.id !== exceptTabId && other.ref) taken.push(other.ref);
    }
  }
  return taken.sort();
}

/** A workspace as the choice needs it; a bare path stands for a worktree's workspace. */
type Place = Pick<Workspace, "path" | "draft"> | string;

const placeOf = (place: Place): Pick<Workspace, "path" | "draft"> =>
  typeof place === "string" ? { path: place } : place;

/**
 * The chat a tab shows for a workspace: the one it is bound to; else, for the
 * tab that follows the selected workspace, the chat it showed there last
 * (`last`), else the newest chat of that workspace that no other tab shows (so
 * going back to a workspace goes back to its chat); else none. A tab opened
 * for one workspace (`ws`) starts empty: it never takes up an older chat
 * nobody asked it to show.
 *
 * A chat has one home workspace (`chatsOf`): a draft has the chats started in
 * it, a worktree the chats whose home it is, less those a draft still holds.
 */
export function chatForTab(
  tab: Pick<Tab, "id" | "ref" | "ws">,
  place: Place,
  chats: ChatSession[],
  taken: Set<string>,
  fresh: boolean,
  last?: string,
): string | undefined {
  const own = chatsOf(placeOf(place), chats);
  if (tab.ref && own.some((chat) => chat.id === tab.ref)) return tab.ref;
  if (fresh || tab.ws) return undefined;
  const free = own.filter((chat) => !taken.has(chat.id));
  if (last !== undefined && free.some((chat) => chat.id === last)) return last;
  return free.sort((a, b) => b.updated_at_ms - a.updated_at_ms)[0]?.id;
}

export interface AgentChoice {
  /** Every chat the daemon lists. */
  chats: ChatSession[];
  /** The terminal agents. Null: not known yet, so an id that is no chat's may be one of theirs. */
  sessions: Session[] | null;
  /** What the other agent tabs show, and what they are starting. */
  taken: Set<string>;
  /** The tab asked for a new chat here. */
  fresh: boolean;
  /** What the tab showed in this workspace last. */
  last?: string | undefined;
  /** The harness picked for the tab by hand, if any. */
  picked?: string | undefined;
  /**
   * The tab's agent has just left this workspace for a worktree it made and
   * is still on show here (`staysIn`, agentData.ts): the tab keeps it until
   * the window has followed it or decided not to.
   */
  held?: boolean | undefined;
}

/** The terminal agents that run in a workspace. A draft has none. */
function runningIn(place: Place, sessions: Session[] | null): Session[] {
  return agentsOf(placeOf(place), { chats: [], sessions: sessions ?? [] }).sessions.filter(
    (session) => session.status === "running",
  );
}

/**
 * The agent a tab shows for a workspace, as the id `tab.ref` holds: a chat's
 * (`chatForTab`), or a terminal agent session's. A terminal session is bound
 * to its tab like a chat: the tab keeps it while it runs there, two tabs never
 * embed the same one, and the tab that follows the selected workspace takes
 * the newest free one when the workspace has no chat for it, unless another
 * harness was picked for the tab by hand.
 */
export function agentForTab(
  tab: Pick<Tab, "id" | "ref" | "ws">,
  place: Place,
  { chats, sessions, taken, fresh, last, picked, held }: AgentChoice,
): string | undefined {
  if (held && tab.ref !== undefined) return tab.ref;
  const running = runningIn(place, sessions);
  const isChat = tab.ref !== undefined && chats.some((chat) => chat.id === tab.ref);
  if (tab.ref !== undefined && !isChat) {
    // Not known yet whether it is a terminal agent's: it stays until it is.
    if (sessions === null) return tab.ref;
    if (running.some((session) => session.id === tab.ref)) return tab.ref;
  }
  const lastChat = last !== undefined && chats.some((chat) => chat.id === last) ? last : undefined;
  const chat = chatForTab(tab, place, chats, taken, fresh, lastChat);
  if (chat !== undefined || fresh || tab.ws) return chat;
  const free = running.filter(
    (session) => !taken.has(session.id) && (picked === undefined || picked === session.provider),
  );
  if (last !== undefined && free.some((session) => session.id === last)) return last;
  return free.sort((a, b) => b.started_at_ms - a.started_at_ms)[0]?.id;
}

/**
 * Keeps `tab.ref` on the right agent, and a chat's transcript current.
 *
 * A draft workspace stands on the main worktree's path until it has a
 * worktree of its own, but it is not the main workspace: only the chats that
 * were started in it are its chats, and no terminal agent is. The store's
 * `chatsOf` / `agentsOf` say which agents are a workspace's.
 *
 * An agent that makes a worktree for itself belongs there from then on, and
 * its tabs move to that workspace's stage with it (`worktreeSpawned`,
 * app/workspace/sync.ts). Until they have, the tab keeps the agent (`held`)
 * instead of letting go of one that is no longer its workspace's.
 */
function useTabAgent(tab: Tab, workspace: Workspace | undefined) {
  const worktree = useAgentWorktree(tab, workspace);
  const scope = workspace?.id ?? null;
  const chats = useAgentData((state) => state.chats);
  const sessions = useAgentData((state) => state.sessions);
  // Which chat is whose changes with the drafts too: they are in the list of workspaces.
  const workspaces = useWorkspace((state) => state.workspaces);
  const fresh = useAgentData((state) =>
    worktree ? state.fresh[freshKey(tab.id, worktree)] === true : false,
  );
  const picked = useAgentData((state) => state.picked[tab.id]);
  /** What the other agent tabs show: this tab looks again when one of them lets go. */
  const others = useWorkspace((state) => takenBy(state, tab.id).join("\n"));
  const starts = useStarting((state) => state.starts);
  const dropChat = useAgentData((state) => state.dropChat);
  const setFresh = useAgentData((state) => state.setFresh);
  const updateTab = useWorkspace((state) => state.updateTab);
  const held = useAgentData((state) => staysIn(tab.ref, workspace, state.staying));
  const [loaded, setLoaded] = useState<ChatTranscript | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `workspaces` says which chat is whose (`chatsOf` reads the drafts)
  useEffect(() => {
    if (chats === null || !workspace || !worktree || !scope) return;
    const next = agentForTab(tab, workspace, {
      chats,
      sessions,
      taken: new Set([
        ...(others === "" ? [] : others.split("\n")),
        ...startingElsewhere(tab.id, starts, [...chats, ...(sessions ?? [])]),
      ]),
      fresh,
      last: lastShownIn(tab.id, scope),
      picked,
      held,
    });
    if (next !== undefined) {
      noteShown(tab.id, scope, next);
      // Bound again (a chat was started, or the tab was shown one): the next
      // visit here goes back to it.
      if (fresh) setFresh(tab.id, worktree, false);
    }
    if (next !== tab.ref) updateTab(tab.id, { ref: next });
  }, [
    chats,
    sessions,
    workspace,
    workspaces,
    worktree,
    scope,
    tab,
    fresh,
    picked,
    others,
    held,
    starts,
    updateTab,
    setFresh,
  ]);

  /** The terminal agent the tab is bound to, while it runs here (or has just left: `held`). */
  const terminal =
    tab.ref !== undefined && workspace
      ? (held
          ? (sessions ?? []).filter((session) => session.status === "running")
          : runningIn(workspace, sessions)
        ).find((session) => session.id === tab.ref)
      : undefined;
  // A terminal agent's id is no chat's: there is no transcript to ask for.
  const chatId = terminal ? undefined : tab.ref;

  useEffect(() => {
    if (!chatId) return;
    return watchChat(
      chatId,
      (transcript) => {
        // Removed on the daemon: the tab is an empty chat again.
        if (transcript === null) dropChat(chatId);
        setLoaded(transcript);
      },
      (error) => {
        // The daemon no longer has it (chats live in its memory only).
        if (error instanceof DaemonError && error.code === "not_found") dropChat(chatId);
      },
    );
  }, [chatId, dropChat]);

  const here = (session: ChatSession) =>
    workspace !== undefined &&
    ((held && session.id === tab.ref) || chatsOf(workspace, [session]).length > 0);
  const known = chatId ? chats?.find((chat) => chat.id === chatId) : undefined;
  const listed = known && here(known) ? known : undefined;
  // Where the chat belongs, the list says first: it hears of a move before the transcript does.
  const transcript =
    loaded && loaded.session.id === chatId && here(known ?? loaded.session) ? loaded : null;
  return {
    transcript,
    /** The session as far as it is known: from the transcript, else from the list. */
    session: transcript?.session ?? listed ?? null,
    terminal,
    /** A chat is bound and its transcript has not come yet. */
    loading: chatId !== undefined && transcript === null,
  };
}

/**
 * The worktree an agent tab works in, where a new chat starts: the tab's own
 * (`tab.wt`, "New agent in worktree…", the worktree its chat moved to) while
 * it is one of its workspace's, else the workspace's current one. A draft:
 * the main worktree it stands on.
 */
export function useAgentWorktree(tab: Tab, workspace: Workspace | undefined): string | null {
  const root = useWorkspace((state) =>
    workspace && !workspace.draft ? tabRoot(state, tab) : null,
  );
  if (!workspace) return null;
  if (workspace.draft || root === null) return workspace.path;
  return workspace.worktrees.some((each) => samePath(each.path, root)) ? root : workspace.path;
}

export function AgentView({ tab, paneId, visible, focused }: TabViewProps) {
  useAgentFeed();
  const workspace = useWorkspace((state) => tabWorkspace(state, tab));
  const solo = useSolo();
  // The selector on the text bar: there when the agent has the whole stage,
  // tab strip or not (then the tab has the model menu's button too). In a
  // pane beside others, and on a phone, the tab alone has it.
  const whole = useWorkspace((state) => state.panes.length === 1);
  const narrow = useNarrow();
  const onBar = solo || (whole && !narrow);
  // The menu opens beside the button pressed: up from the bar, or down under the tab.
  const menuUp = useAgentData((state) => onBar && (solo || state.menuFrom === "bar"));
  /** The pane reaches the stage's bottom-left corner, where the sidebar's pill sits. */
  const corner = useWorkspace((state) => {
    const rect = paneRects(state.tree)[paneId];
    return !rect || (rect.x < 0.001 && rect.y + rect.h > 0.999);
  });
  const updateTab = useWorkspace((state) => state.updateTab);
  const providers = useAgentData((state) => state.providers);
  const models = useAgentData((state) => state.models);
  const picked = useAgentData((state) => state.picked);
  const pickedModel = useAgentData((state) => state.pickedModel);
  const menuOpen = useAgentData((state) => state.menu === tab.id);
  /** The daemon's list of chats has come: which chat the tab shows is settled. */
  const chatsKnown = useAgentData((state) => state.chats !== null);
  const pickedEffort = useAgentData((state) => state.pickedEffort);
  const { toggleMenu, pick, noteModel, pickEffort, noteEffort, setFresh, noteChat } =
    useAgentData.getState();

  const worktree = useAgentWorktree(tab, workspace);
  /** What the tab shows the chat of: a draft shares its path with the main worktree. */
  const scope = workspace?.id ?? null;
  const { transcript, session, terminal, loading } = useTabAgent(tab, workspace);

  // The text bar and the queue of this tab in this workspace (`drafts.ts`):
  // what is typed for one workspace stays there, and is there after a reload.
  // `text`, `images`: what is in the bar. `queue`: messages written while the agent
  // worked, oldest first, each sent when the turn before it ends; the daemon
  // knows nothing of it. `held`: the queue is paused. `editing`: a queued
  // message is in the bar to be changed.
  const key = draftKey(tab.id, scope);
  const {
    text,
    images = NO_IMAGES,
    queue,
    held,
    editing,
  } = useDrafts((state) => state.drafts[key]) ?? EMPTY_DRAFT;
  const editingId = editing?.id ?? null;
  const setText = useCallback(
    (next: string) =>
      editDraft(key, (draft) => (draft.text === next ? draft : { ...draft, text: next })),
    [key],
  );
  const setHeld = (next: boolean) =>
    editDraft(key, (draft) => (draft.held === next ? draft : { ...draft, held: next }));
  /** A message that could not be sent is first in the queue again, and the queue waits. */
  const putBack = (entry: QueuedMessage) =>
    editDraft(key, (draft) => ({ ...draft, queue: [entry, ...draft.queue], held: true }));

  const [pending, setPending] = useState<Pending | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(0);
  const [focus, setFocus] = useState(false);
  /** Files are being dragged over the text bar. */
  const [dropping, setDropping] = useState(false);
  /** Files dropped, pasted or picked that are not in the message yet. */
  const [adding, setAdding] = useState(0);
  /** Enter was pressed meanwhile: the message goes when they are. True: at once (Control+Enter). */
  const [sendAfterAdding, setSendAfterAdding] = useState<boolean | null>(null);
  /** A picture went in as a path, because this harness cannot be sent one. */
  const [asPath, setAsPath] = useState(false);
  // Said until that message has gone.
  if (asPath && text === "" && adding === 0) setAsPath(false);
  const input = useRef<HTMLTextAreaElement>(null);
  /** The file picker the attach button opens. */
  const picker = useRef<HTMLInputElement>(null);
  /** Where the caret goes once the text bar has drawn the text just set. */
  const caret = useRef<number | null>(null);
  /** Where the caret is, for what is typed there (a file named with `@`). */
  const [caretAt, setCaretAt] = useState(0);
  /** What was sent from this view, oldest first: Up in the text bar brings it back. */
  const [sentHere, setSentHere] = useState<string[]>([]);
  /**
   * Going back through earlier messages with Up: how far back (0 is the
   * newest), and what was being typed, which Down past the newest brings back.
   */
  const [recall, setRecall] = useState<{
    back: number;
    typed: string;
    images: MessageImage[];
  } | null>(null);
  /**
   * The chat history is open over the text bar (`ChatHistory.tsx`), with
   * what its filter starts with. `count` tells one opening from the next.
   */
  const [chatList, setChatList] = useState<{ filter: string; count: number } | null>(null);
  /** The list of messages to go back to is open over the text bar (`RewindList.tsx`). */
  const [rewinding, setRewinding] = useState(false);
  /** A copy of the chat is on its way: a second press does not make another. */
  const copying = useRef(false);
  // Typing goes on in the text bar after a press on anything else here.
  const focusInput = useCallback(() => focusForTyping(input.current), []);

  // The tab moved on to another workspace: what was typed for the last one stays there.
  const agentId = session?.id ?? terminal?.id;
  const [layer, setLayer] = useState({ scope, count: 0, agent: agentId });
  if (layer.scope === scope) {
    if (layer.agent !== agentId) setLayer({ ...layer, agent: agentId });
  } else {
    // The draft got its worktree: the same workspace and the same chat, under its name.
    const named = scope !== null && draftBecame(layer.scope) === scope;
    // The tab went with its agent into the worktree that agent made: the same agent.
    const followed = agentId !== undefined && agentId === layer.agent;
    if (named || followed) {
      setLayer({ ...layer, scope });
    } else {
      setLayer({ scope, count: layer.count + 1, agent: agentId });
      setPending(null);
      setError(null);
      setAdding(0);
      setAsPath(false);
      setSendAfterAdding(null);
      setSentHere([]);
      setRecall(null);
      setChatList(null);
      setRewinding(false);
    }
  }
  // Another chat in the same workspace starts at its own end, not where the
  // last one was scrolled to. The first message of an empty chat is no move.
  const [shown, setShown] = useState({ chat: tab.ref, count: 0 });
  if (shown.chat !== tab.ref) {
    setRewinding(false);
    setShown({ chat: tab.ref, count: shown.count + (shown.chat === undefined ? 0 : 1) });
  }

  const providerId =
    session?.provider ??
    terminal?.provider ??
    harnessFor(tab.id, { providers, models, picked }, workspace?.harness);
  const provider = providers?.find((candidate) => candidate.id === providerId);
  const name = providerName(providers, providerId);
  // A terminal agent bound to the tab shows its terminal, whatever its harness could do.
  const chatMode = session !== null || (!terminal && (!provider || providerSupportsChat(provider)));
  // One that is asleep counts: nobody has to know that its process is gone.
  const alive = session !== null && chatAlive(session);
  /**
   * The chat takes a message, a mode and a model: its agent is alive, or the
   * daemon starts it again on the same conversation when one comes (`resumable`).
   */
  const live = alive || session?.resumable === true;

  // The model. A chat's own is the daemon's (`requested_model`); it is kept
  // for the tab too, so a pick shows at once and the tab's next chat starts
  // with it. A terminal agent that runs has the one it started with.
  const asked = session?.requested_model;
  const chatId = session?.id;
  const chatProvider = session?.provider;
  useLayoutEffect(() => {
    if (chatId && chatProvider && asked !== undefined) noteModel(tab.id, chatProvider, asked);
  }, [chatId, chatProvider, asked, tab.id, noteModel]);
  const inTerminal = chatMode ? undefined : terminal;
  const modelId = inTerminal
    ? (inTerminal.model ?? null)
    : alive && asked === undefined
      ? // A daemon from before models: the chat is on its harness's default.
        null
      : modelFor(tab.id, providerId, { models, picked, pickedModel }, !alive);
  /** The model the agent is on, as it reports it: what the selector says after the harness. */
  const onModel = runningModel(models, providerId, session, modelId);

  /** The chosen model, if it takes no pictures: a message with some waits in the bar. */
  const blind = takesPictures(provider)
    ? blindModel(models, providerId, modelId, session?.model)
    : null;

  // The effort level, kept as the model is. No levels: neither picker nor command.
  const levels = effortLevels(models, providerId, modelId);
  const askedEffort = session?.effort ?? null;
  useLayoutEffect(() => {
    if (chatId && chatProvider) noteEffort(tab.id, chatProvider, askedEffort);
  }, [chatId, chatProvider, askedEffort, tab.id, noteEffort]);
  const effort = effortFor(tab.id, providerId, modelId, { models, pickedEffort });
  const effortInUse = live && askedEffort === effort ? session?.effort_in_use : undefined;

  // What its sub-agents say is shown with each of them, not in the chat.
  const every = transcript?.items;
  const items = useMemo(() => mainItems(every ?? []), [every]);
  /** The sub-agent on show in place of the chat, after a click on it. */
  const subId = useSubagentView((state) => (chatId ? state.open[chatId] : undefined));
  const sub = useMemo(() => (every && subId ? subagentView(every, subId) : null), [every, subId]);
  /** The same for a workflow. */
  const flow = useMemo(() => (every && subId ? workflowShown(every, subId) : null), [every, subId]);
  const userCount = useMemo(
    () => items.reduce((count, item) => count + (item.type === "user" ? 1 : 0), 0),
    [items],
  );
  // The pending message shows until the transcript of its chat has it: by its
  // item's id once the daemon has answered. The item's event can come before
  // the answer: until then it is a new item that says the same, since another
  // device can write in this chat too.
  const cameSince = (after: number, text: string) =>
    items
      .filter((item) => item.type === "user")
      .slice(after)
      .some((item) => item.text === text);
  const pendingShown =
    pending !== null &&
    (pending.chat === null
      ? // The tab can show the chat being started before the daemon has answered.
        (transcript?.session.id ?? pending.from) === pending.from || !cameSince(0, pending.text)
      : transcript?.session.id !== pending.chat ||
        (pending.id !== null
          ? !items.some((item) => item.id === pending.id)
          : pending.taken
            ? userCount <= pending.after
            : !cameSince(pending.after, pending.text)));
  /** Messages the transcript had before the daemon's answer to them came. */
  const arrived = useRef(new WeakSet<Pending>());
  useEffect(() => {
    if (pending === null || pendingShown) return;
    arrived.current.add(pending);
    setPending(null);
  }, [pending, pendingShown]);
  /** The chats this tab has shown. */
  const hasShown = useRef(new Set<string>());
  useEffect(() => {
    if (tab.ref) hasShown.current.add(tab.ref);
  }, [tab.ref]);

  // The mode switch. A chat's mode is the daemon's, also once the chat has
  // ended; it is kept here too, so a press shows at once and the next chat of
  // this tab starts in it. An empty chat starts in the mode picked last.
  const [sharedMode, setSharedMode] = useState<ChatMode>(lastMode);
  const modes = chatModes(provider);
  const liveMode = alive ? session?.mode : undefined;
  const sessionMode = session?.mode ?? undefined;
  /**
   * An agent without the app's usual mode takes none that was picked for
   * another chat: each starts in the mode that asks. So does one of which
   * nothing is known yet, unless the mode was picked for it.
   */
  const startsAsking = provider ? !modes.includes(DEFAULT_CHAT_MODE) : !lastModeIsFor(providerId);
  // A chat that has ended for good: what is sent now starts another one.
  const modeOf = `${providerId} ${chatId ?? ""} ${session && !live ? "next" : ""}`;
  const [ownMode, setOwnMode] = useState<{ of: string; mode: ChatMode } | null>(null);
  const setMode = (next: ChatMode) => {
    if (startsAsking || !provider) setOwnMode({ of: modeOf, mode: next });
    if (!startsAsking || !provider) setSharedMode(next);
  };
  const chatsMode = live ? sessionMode : undefined;
  const mode = !startsAsking
    ? sharedMode
    : modeAmong((ownMode?.of === modeOf ? ownMode.mode : chatsMode) ?? "ask", modes);
  /** Mode changes of this tab the daemon has not answered yet. */
  const modeChanges = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another chat in the same mode says it again
  useEffect(() => {
    // Not while a change of this tab is on its way: the daemon still says the
    // mode before it, and a second press would start from that one.
    if (sessionMode && modeChanges.current === 0 && (live || !startsAsking)) setMode(sessionMode);
  }, [sessionMode, chatId, startsAsking]);
  /** Said before the first message too: the provider knows it then. */
  const neverAsks = chatMode && (session ? session.never_asks : provider?.never_asks) === true;
  // A running chat without a mode: its provider has none, or the daemon is older.
  const hasModes =
    chatMode &&
    !neverAsks &&
    worktree !== null &&
    (alive ? liveMode != null : provider?.modes !== false);
  /**
   * The agent is in a mode the app has no name for: `mode` is then out of
   * date. Not once a mode was picked here: the agent is on its way to that.
   */
  const reportedMode = session?.running ? session.other_mode : undefined;
  const [leftMode, setLeftMode] = useState<string | undefined>(undefined);
  if (leftMode !== undefined && leftMode !== reportedMode) setLeftMode(undefined);
  const otherMode = reportedMode === leftMode ? undefined : reportedMode;
  const pickMode = (next: ChatMode) => {
    if (!hasModes) return;
    setMode(next);
    if (provider && !startsAsking) rememberMode(next, providerId);
    if (!session || !live) return;
    setError(null);
    setLeftMode(reportedMode);
    modeChanges.current += 1;
    setChatMode(session.id, next).then(
      (changed) => {
        modeChanges.current -= 1;
        // The last answer is what the daemon has.
        if (modeChanges.current === 0 && changed?.mode) setMode(changed.mode);
      },
      (cause: unknown) => {
        modeChanges.current -= 1;
        if (modeChanges.current === 0) setMode(session.mode ?? DEFAULT_CHAT_MODE);
        setLeftMode(undefined);
        setError(message(cause));
      },
    );
  };
  // From a mode that is not one of the app's, first back to the last that was.
  const cycleMode = () => pickMode(otherMode ? mode : nextChatMode(mode, modes));

  const turn = session?.status === "working" || session?.status === "needs";
  const busy = turn || pendingShown;
  // The model can change under a turn that runs: the agent takes it with its
  // next request. Not while the first message is on its way to a chat the
  // daemon has not answered with yet: there is nothing to change then.
  const canPick = session !== null || !pendingShown;
  /** The turn is over and a sub-agent goes on; a message can be sent all the same. */
  const stillWorking = !turn && session?.still_working === true;
  /** The agent waits for a pull request's checks, merges one, or monitors one. */
  const pullStep = session?.status === "needs" ? undefined : session?.pull_step;
  /** What the agent says it is doing; said also while a sub-agent's row shows that it works. */
  const activity = session?.status === "working" ? session.activity : undefined;
  /** What the turn has written so far: said beside the dots, whenever they show. */
  const turnTokens = session?.status === "working" ? session.turn_tokens : undefined;
  const thinking = pendingShown || activity !== undefined || showsThinking(items, session?.status);
  /** A call of the sub-agent on show is running: its row says that it works. */
  const subLast = sub?.items[sub.items.length - 1];
  const subBusy = subLast?.type === "tool" && subLast.status === "running";
  const ended = session?.status === "done" || session?.status === "failed";
  const status =
    session && turn
      ? session.status
      : pendingShown || stillWorking || pullStep
        ? "working"
        : ended
          ? "done"
          : "idle";
  const ready = worktree !== null && !loading;
  /** What is typed is a shell command of the person's own (`!git status`); null: a message. */
  const shell = chatMode && !editing && !holdsQuote(text) ? shellCommand(text) : null;
  const written = text.trim() !== "" || images.length > 0;
  const canSend =
    worktree !== null &&
    (shell === null
      ? !busy &&
        written &&
        // A change to a queued message is only saved.
        (editing || blind === null || images.length === 0)
      : ready && shell !== "");
  /**
   * The chat cannot be trusted with the queue: its agent has gone, or its
   * last turn failed. A queued message is not sent into that by itself.
   */
  const stalled = session !== null && (!alive || session.status === "failed");
  /**
   * A usage limit has stopped the chat, and nobody has written since: it may
   * have gone on by itself, but the queue goes only when the person says so,
   * for each stop anew (ADR-016). `released`: the chat and stop they said it for.
   */
  const limitStops = session?.limit_stops ?? 0;
  const [released, setReleased] = useState("");
  const thisStop = `${session?.id}:${limitStops}`;
  const limited = limitStops > 0 && released !== thisStop;
  const release = () => setReleased(thisStop);
  const unheld = queue.length > 0 && !held;
  useEffect(() => {
    if (limitStops === 0) setReleased("");
    // So that it stays held once the person has written something else.
    else if (limited && unheld) editDraft(key, (draft) => ({ ...draft, held: true }));
  }, [limitStops, limited, unheld, key]);
  const paused = queue.length > 0 && (held || stalled || limited);

  /**
   * The chat can be copied, whole (fork) or up to a message (rewind). Not
   * offered over a sub-agent's view: a copy is of the chat, not of that.
   */
  const canFork = session?.can_fork === true && userCount > 0 && !sub;
  const canRewind = canFork && session.rewindable_from !== undefined && !busy;

  // The slash menu: open while a command's name is being typed, until Escape.
  const slashId = useId();
  const slash = chatMode ? slashQuery(text) : null;
  /** The text the menu was closed at with Escape: it stays closed until the text changes. */
  const [slashClosed, setSlashClosed] = useState<string | null>(null);
  // Closed for that text only: the same words typed again open it again.
  if (slashClosed !== null && slashClosed !== text) setSlashClosed(null);
  const slashWanted = slash !== null && focus && slashClosed !== text;
  // Its name typed in full, a command with a set of arguments lists them.
  const argument = chatMode ? choiceQuery(text) : null;
  const choiceWanted = argument !== null && focus && slashClosed !== text;
  const listed = useChatCommands(providerId, worktree, slashWanted || choiceWanted);
  // The chat's MCP servers. None: neither the list nor its command.
  const servers = session?.mcp_servers ?? NO_SERVERS;
  const noServers = !alive || servers.length === 0;
  /** The chat whose list of servers is open over the text bar. */
  const [mcpOf, setMcpOf] = useState<string | null>(null);
  const mcpOpen = mcpOf !== null && mcpOf === session?.id && !noServers;
  const noEffort = levels.length === 0;
  const noChat = session === null;
  const commands = useMemo(
    () =>
      slashCommands(listed, [
        ...(noEffort ? (["effort"] as const) : []),
        ...(noServers ? (["mcp"] as const) : []),
        ...(noChat ? (["continue"] as const) : []),
        ...(canFork ? [] : (["fork", "rewind"] as const)),
      ]),
    [listed, noEffort, canFork, noServers, noChat],
  );
  const matches = useMemo(
    () => (slashWanted ? matchCommands(commands, slash ?? "") : []),
    [slashWanted, commands, slash],
  );
  const [slashAt, setSlashAt] = useState({ query: slash, index: 0 });
  // Other letters, other rows: the highlight starts at the best one again.
  if (slashAt.query !== slash) setSlashAt({ query: slash, index: 0 });
  const slashIndex = Math.min(slashAt.index, Math.max(matches.length - 1, 0));
  /** The highlighted command; none when the menu is closed. */
  const chosen = matches[slashIndex];

  /** The command whose argument is being typed, when the agent lists it. */
  const argued = useMemo(
    () =>
      choiceWanted && argument
        ? (commands.find((command) =>
            [command.name, ...command.aliases].some((name) => name.toLowerCase() === argument.name),
          ) ?? null)
        : null,
    [choiceWanted, argument, commands],
  );
  const ofModel = argued?.name === "model";
  const choices = useMemo(() => {
    if (!argued || !argument) return [];
    const all = ofModel
      ? modelChoices(models, providerId, modelId)
      : argued.run === "effort"
        ? effortChoices(levels, effort, effortInUse)
        : hintChoices(argued.argument_hint);
    // The app's `/mode` starts on the mode in use.
    const marked =
      argued.run === "mode"
        ? all
            .filter((choice) => modeNamed(choice.value, modes))
            .map((choice) =>
              modeNamed(choice.value) === mode ? { ...choice, current: true as const } : choice,
            )
        : all;
    return matchChoices(marked, argument.arg);
  }, [
    argued,
    argument,
    ofModel,
    models,
    providerId,
    modelId,
    mode,
    modes,
    levels,
    effort,
    effortInUse,
  ]);
  // A command that needs its argument starts on a row: the model in use, else
  // the first. One that runs without starts on none, and Enter sends what is typed.
  const choiceStart =
    argued && needsArguments(argued)
      ? Math.max(
          choices.findIndex((choice) => choice.current),
          0,
        )
      : -1;
  // Other text or other rows (the list came): the highlight starts over.
  const choiceKey = `${choices.length}\n${text}`;
  const [choiceAt, setChoiceAt] = useState({ key: choiceKey, index: choiceStart });
  if (choiceAt.key !== choiceKey) setChoiceAt({ key: choiceKey, index: choiceStart });
  const choiceIndex =
    choiceAt.key === choiceKey ? Math.min(choiceAt.index, choices.length - 1) : choiceStart;
  const choosing = choices.length > 0;

  // Its arguments are being typed and there is nothing to choose from: the
  // command's hint says what it takes.
  const named =
    chatMode && focus && slashClosed !== text
      ? (/^\/(\S+)\s/.exec(text)?.[1]?.toLowerCase() ?? null)
      : null;
  const hinted = useMemo(
    () =>
      named === null
        ? null
        : (commands.find((command) =>
            [command.name, ...command.aliases].some((name) => name.toLowerCase() === named),
          ) ?? null),
    [named, commands],
  );

  // The file picker: open while a file is named with `@` at the caret.
  const mention = chatMode && focus && slashClosed !== text ? mentionQuery(text, caretAt) : null;
  const mentionOpen = mention !== null;
  const mentionText = mention?.query ?? null;
  const files = useWorktreeFiles(session?.worktree ?? worktree, mentionOpen);
  const found = useMemo(
    () => (mentionText !== null && files ? rankPaths(files, mentionText, MENTION_ROWS) : []),
    [mentionText, files],
  );
  const [mentionAt, setMentionAt] = useState({ query: mentionText, index: 0 });
  if (mentionAt.query !== mentionText) setMentionAt({ query: mentionText, index: 0 });
  const mentionIndex = Math.min(mentionAt.index, Math.max(found.length - 1, 0));
  /** The highlighted file; none when the picker is closed. */
  const mentioned = mention ? found[mentionIndex] : undefined;

  const history = useMemo(() => inputHistory(items, sentHere), [items, sentHere]);

  // A list over the text bar is as tall as the room above the bar allows: in
  // a short pane it scrolls instead of being cut off at the pane's top.
  const bar = useRef<HTMLDivElement>(null);
  const menuShown =
    chosen !== undefined ||
    choosing ||
    mentioned !== undefined ||
    Boolean(hinted?.argument_hint) ||
    chatList !== null ||
    mcpOpen ||
    rewinding;
  useLayoutEffect(() => {
    const node = bar.current;
    const root = node?.closest(".ag-root");
    if (!menuShown || !node || !root) return;
    const measure = () => {
      const room = node.getBoundingClientRect().top - root.getBoundingClientRect().top;
      node.style.setProperty("--ag-menu-room", `${menuRoom(room)}px`);
    };
    measure();
    if (typeof ResizeObserver !== "function") return;
    // The pane was resized, or the bar grew a line.
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    observer.observe(node);
    return () => observer.disconnect();
  }, [menuShown]);

  const fitInput = useCallback(() => {
    const node = input.current;
    if (!node) return;
    node.style.height = "auto";
    const height = Math.min(node.scrollHeight, INPUT_MAX_PX);
    node.style.height = height > 0 ? `${height}px` : "";
    node.style.overflowY = node.scrollHeight > INPUT_MAX_PX ? "auto" : "hidden";
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the height follows the text
  useLayoutEffect(fitInput, [text, chatMode]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the caret is put once the text is drawn
  useLayoutEffect(() => {
    const at = caret.current;
    if (at === null) return;
    caret.current = null;
    input.current?.setSelectionRange(at, at);
  }, [text]);

  // A narrower or wider pane wraps the text differently: the height follows that too.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the text bar is there in chat mode only
  useEffect(() => {
    const node = input.current;
    if (!node || typeof ResizeObserver !== "function") return;
    let width = node.clientWidth;
    const observer = new ResizeObserver(() => {
      if (node.clientWidth === width) return;
      width = node.clientWidth;
      fitInput();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [chatMode, fitInput]);

  // Brought to the front, or moved to another pane (which takes the focus
  // away): typing goes to the text bar.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `paneId` is the move
  useEffect(() => {
    if (focused && chatMode) focusInput();
  }, [focused, chatMode, paneId, focusInput]);

  /** The chat being started from here, until it is there to be sent to. */
  const starting = useRef<{ scope: string | null; chat: Promise<ChatSession> } | null>(null);

  /**
   * Starts a chat in this workspace, with its first message if one is given,
   * and binds the tab to it. In a workspace with no worktree yet the agent is
   * asked to make one.
   */
  const startHere = (
    first: { prompt: string; images?: ChatImageRef[] } | { title: string },
  ): Promise<ChatSession> => {
    const begin = async (at: string): Promise<ChatSession> => {
      // Its chat is announced before the answer: no other tab takes it meanwhile.
      const settled = beginStart(
        tab.id,
        { provider: providerId, worktree: at },
        useAgentData.getState().chats ?? [],
      );
      try {
        const draft = workspace?.draft ? workspace.id : null;
        let started = await startChat({
          provider: providerId,
          worktree: at,
          ...first,
          ...(hasModes ? { mode } : {}),
          ...(draft ? { make_worktree: true } : {}),
          ...(modelId ? { model: modelId } : {}),
          ...(effort ? { effort } : {}),
        });
        // Before the tab is bound to it: in a draft only the draft's own chats show.
        if (draft) {
          const became = draftBecame(draft);
          if (became === undefined) useWorkspace.getState().noteDraftChat(draft, started.id);
          else {
            // The draft was named while the chat was starting: nobody handed
            // the chat its worktree, as the chats it already had were.
            try {
              started = await adoptWorktree(started.id, became);
            } catch {
              // The daemon is older: the chat stays in the main worktree.
            }
          }
        }
        noteChat(started);
        const bound = findTabAnywhere(useWorkspace.getState(), (other) => other.id === tab.id);
        // Shown before the answer came, and left since (`/clear`): it stays left.
        if (bound?.tab.ref !== started.id && hasShown.current.has(started.id)) return started;
        // The tab has its chat: "new chat" (`/clear`) is over for it here.
        setFresh(tab.id, at, false);
        updateTab(tab.id, { ref: started.id });
        return started;
      } finally {
        settled();
        if (starting.current?.chat === chat) starting.current = null;
      }
    };
    if (!worktree) return Promise.reject(new Error("Open a repository to start."));
    const chat = begin(worktree);
    starting.current = { scope, chat };
    return chat;
  };

  /**
   * The chat that what is typed goes to: the one on screen, or the one this
   * tab is starting. Null: there is none, or it has ended for good.
   */
  const chatHere = async (): Promise<ChatSession | null> => {
    // A chat whose agent has gone and can be started again takes it too.
    if (session && live) return session;
    if (starting.current?.scope !== scope) return null;
    return starting.current.chat.catch(() => null);
  };

  /**
   * Runs a shell command of the person's at once, whatever the agent does. In
   * an empty tab, or after a chat that has ended for good, it starts a chat
   * that has said nothing yet. A command that could not run is in the text
   * bar again.
   */
  const runTyped = async (command: string) => {
    const typed = `!${command}`;
    if (session) closeSubagent(session.id);
    setError(null);
    setSent((count) => count + 1);
    setSentHere((earlier) => [...earlier, typed]);
    try {
      const to = (await chatHere()) ?? (await startHere({ title: typed.slice(0, TITLE_MAX) }));
      await runShell(to.id, command);
    } catch (cause) {
      setError(
        cause instanceof DaemonError && cause.message === "no such route"
          ? "This daemon is too old to run shell commands. Update it."
          : message(cause),
      );
      editDraft(key, (draft) => (draft.text === "" ? { ...draft, text: typed } : draft));
    }
  };

  const stopCommand = (itemId: string) => {
    if (!session) return;
    setError(null);
    stopShell(session.id, itemId).catch((cause: unknown) => setError(message(cause)));
    focusInput();
  };

  /** Sends one message now: to the running chat, else as the first of a new one. True when it went. */
  const send = async (
    words: string,
    sentImages: MessageImage[] = [],
    sentAs?: string,
  ): Promise<boolean> => {
    if (!worktree) return false;
    // The agent's CLI would run it, with the quote as its arguments.
    if (holdsQuote(words) && words.trimStart().startsWith("/")) {
      setError(QUOTE_IN_COMMAND);
      return false;
    }
    // One from the queue, whose model was changed since. The change can come
    // with the end of the turn, before this tab is drawn with it.
    const chosen = alive ? modelFor(tab.id, providerId, useAgentData.getState(), false) : modelId;
    const unseeing = blindModel(models, providerId, chosen, session?.model);
    if (unseeing !== null && takesPictures(provider) && sentImages.length > 0) {
      setError(noPictures(unseeing));
      return false;
    }
    // The harness was changed since they were added: it gets their paths.
    const canSee = takesPictures(provider);
    const value = canSee ? words : withPaths(words, sentImages);
    const going = canSee ? sentImages : NO_IMAGES;
    // The message goes to the agent itself: back to where its answer comes.
    if (session) closeSubagent(session.id);
    setError(null);
    setSent((count) => count + 1);
    setSentHere((earlier) => [...earlier, asTyped(value)]);
    const named = going.map(({ path, name }) => ({ path, name }));
    const known = session && live ? session.id : null;
    const mine: Pending = {
      text: value,
      images: going,
      chat: known,
      from: session?.id ?? null,
      id: null,
      after: userCount,
    };
    setPending(mine);
    try {
      const to = known ?? (await chatHere())?.id;
      if (to) {
        const item = await sendChatMessage(to, value, named, sentAs);
        const id = typeof item?.id === "string" ? item.id : null;
        setPending((current) =>
          current === mine ? { ...mine, chat: to, id, taken: true } : current,
        );
      } else {
        // The first message starts the chat. So does one after the agent has
        // gone for good: the chat it leaves stays on screen until the new one is there.
        const started = await startHere({
          prompt: value,
          ...(named.length > 0 ? { images: named } : {}),
        });
        setPending((current) =>
          current === mine ? { ...mine, chat: started.id, after: 0, taken: true } : current,
        );
      }
      return true;
    } catch (cause) {
      // Only the answer was lost (a phone that went to sleep): the chat has the message.
      if (!(cause instanceof DaemonError) && arrived.current.has(mine)) return true;
      setPending((current) => (current === mine ? null : current));
      setError(message(cause));
      return false;
    }
  };

  /**
   * Sends what was typed, at once. If it cannot be sent it goes back to the
   * text bar; if something else was typed meanwhile, to the head of the
   * queue, which then waits. It is never dropped.
   */
  const sendTyped = async (value: string, typedImages: MessageImage[]) => {
    if (await send(value, typedImages)) return;
    editDraft(key, (draft) =>
      draft.text.trim() === "" && !draft.images?.length
        ? { ...draft, text: asTyped(value), images: typedImages }
        : { ...draft, queue: [queuedMessage(value, typedImages), ...draft.queue], held: true },
    );
  };

  /** Sends a message that has left the queue. If it cannot be sent it is first in it again. */
  const sendQueued = (entry: QueuedMessage) => {
    // Under the id the agent may have held it as, so that it is said once.
    void send(entry.text, entry.images, entry.sent).then((went) => {
      if (!went) putBack(entry);
    });
  };

  // While the agent works, a chat that `holds` is given the queue at once:
  // the agent reads each message at its next step (after the tool call that
  // runs) instead of when the whole turn has ended. The messages stay in the
  // queue, where they can be changed and removed, until their items arrive.
  const holds = session?.holds === true && alive;
  /** The queue ids the agent holds in this turn of this chat. */
  const [handed, setHanded] = useState<{ chat: string; ids: readonly string[] }>(NOTHING_HANDED);
  const agentHas = chatId !== undefined && handed.chat === chatId ? handed.ids : NO_IDS;
  /** A message is on its way to the agent. */
  const handing = useRef(false);
  /** Nothing more is handed over in this turn: it is being stopped, or the daemon refused. */
  const [noMore, setNoMore] = useState(false);
  if (!turn && (noMore || handed.ids.length > 0)) {
    setNoMore(false);
    setHanded(NOTHING_HANDED);
  }
  /** The queued messages whose items the transcript has: the agent read them. */
  const read = useMemo(() => {
    const ids = new Set<string>();
    for (const item of items) if (item.type === "user" && item.queue_id) ids.add(item.queue_id);
    return ids;
  }, [items]);
  const someRead = queue.some((entry) => entry.sent !== undefined && read.has(entry.sent));
  useEffect(() => {
    if (!someRead) return;
    editDraft(key, (draft) => ({
      ...draft,
      queue: draft.queue.filter((entry) => entry.sent === undefined || !read.has(entry.sent)),
    }));
  }, [someRead, read, key]);
  /** Takes back from the agent what it holds of `entries`. One it has read stays read. */
  const takeBack = (entries: readonly QueuedMessage[]) => {
    if (chatId === undefined) return;
    const ids = entries.flatMap((entry) =>
      entry.sent !== undefined && agentHas.includes(entry.sent) ? [entry.sent] : [],
    );
    if (ids.length === 0) return;
    setHanded((now) => ({ ...now, ids: now.ids.filter((id) => !ids.includes(id)) }));
    // Refused: the agent has read it, and its item says so.
    for (const id of ids) withdrawChatMessage(chatId, id).catch(() => undefined);
  };
  const takeBackNext = useRef(takeBack);
  takeBackNext.current = takeBack;
  // A paused queue is not the agent's to read.
  const pausedInTurn = turn && queue.length > 0 && (held || limited) && agentHas.length > 0;
  useEffect(() => {
    if (pausedInTurn) takeBackNext.current(draftOf(key).queue);
  }, [pausedInTurn, key]);
  /** The first message the agent does not have yet, unless it is being changed. */
  const toHand = (() => {
    if (!holds || !turn || noMore || held || limited || !ready || !chatsKnown) return null;
    const first = queue.find(
      (entry) =>
        entry.sent === undefined || !(agentHas.includes(entry.sent) || read.has(entry.sent)),
    );
    if (!first || first.id === editingId) return null;
    // What the turn's end has to say no to (`send`) waits for it.
    if (first.images?.length && (blind !== null || !takesPictures(provider))) return null;
    if (holdsQuote(first.text) && first.text.trimStart().startsWith("/")) return null;
    return first;
  })();
  useEffect(() => {
    if (!toHand || chatId === undefined || handing.current) return;
    const bound = findTabAnywhere(useWorkspace.getState(), (other) => other.id === tab.id)?.tab.ref;
    if (bound !== tab.ref) return;
    const as = toHand.sent ?? queueId();
    if (toHand.sent === undefined) {
      editDraft(key, (draft) => ({
        ...draft,
        queue: draft.queue.map((entry) =>
          entry.id === toHand.id ? { ...entry, sent: as } : entry,
        ),
      }));
    }
    handing.current = true;
    const named = (toHand.images ?? NO_IMAGES).map(({ path, name }) => ({ path, name }));
    sendChatMessage(chatId, toHand.text, named, as).then(
      () => {
        handing.current = false;
        setSentHere((earlier) => [...earlier, asTyped(toHand.text)]);
        setHanded((now) => ({
          chat: chatId,
          ids: now.chat === chatId ? [...now.ids.filter((id) => id !== as), as] : [as],
        }));
      },
      () => {
        // It stays queued, and goes when the turn ends as it did before.
        handing.current = false;
        setNoMore(true);
      },
    );
  }, [toHand, chatId, key, tab.id, tab.ref]);

  /**
   * Enter. With the agent idle the message goes at once. While it works the
   * message waits in the queue for the turn to end; `now` (Control+Enter)
   * puts it first and stops the turn, so it goes as soon as the agent lets go.
   * With nothing typed, Control+Enter does that to the message queued last.
   */
  const submit = async (now = false, typed?: string) => {
    const value = (typed ?? draftOf(key).text).trim();
    // A file is still on its way into the message: it goes with it.
    if (adding > 0 && typed === undefined) {
      setSendAfterAdding(now);
      return;
    }
    // A queued message being changed: the change is saved, and it keeps its
    // place (emptied, it leaves the queue). Control+Enter sends it now.
    const changing = draftOf(key).editing;
    if (changing && typed === undefined) {
      editDraft(key, saveEdit);
      caret.current = draftOf(key).text.length;
      const saved = draftOf(key).queue.find((entry) => entry.id === changing.id);
      if (now && saved) sendQueuedNow(saved);
      return;
    }
    const withImages = draftOf(key).images ?? NO_IMAGES;
    // Control+Enter on an empty bar, after Enter put the message in the queue:
    // the message queued last goes now, as if it had been sent with it.
    if (now && typed === undefined && value === "" && withImages.length === 0) {
      const last = draftOf(key).queue.at(-1);
      if (last) sendQueuedNow(last);
      return;
    }
    if (!worktree || (value === "" && withImages.length === 0)) return;
    const raw = typed ?? draftOf(key).text;
    if (holdsQuote(raw) && isCommand(raw)) {
      setError(QUOTE_IN_COMMAND);
      return;
    }
    // A shell command runs now, also while the agent works: it is never
    // queued. Pictures in the bar stay there for the next message.
    const command = shellCommand(raw);
    if (command !== null) {
      if (command === "" || !ready) return;
      setText("");
      await runTyped(command);
      return;
    }
    // The app's own commands act on the tab at once and are never sent.
    const own = appCommand(value);
    const ran = own ? runApp(own, parseSlash(value)?.args ?? "") : false;
    if (ran === "typed") return;
    if (ran) {
      setSentHere((earlier) => [...earlier, value]);
      setText("");
      return;
    }
    // The line over the bar says why. A command can still choose another model.
    if (blind !== null && withImages.length > 0) return;
    const waiting = draftOf(key).queue.length;
    // A paused queue stays where it is: this message is not one of it.
    if (ready && !busy && (waiting === 0 || paused)) {
      editDraft(key, (draft) => ({
        ...draft,
        text: "",
        images: undefined,
        held: draft.queue.length > 0,
      }));
      await sendTyped(value, withImages);
      return;
    }
    setError(null);
    if (now) release();
    const entry = queuedMessage(value, withImages);
    editDraft(key, (draft) => ({
      text: "",
      queue: now ? [entry, ...draft.queue] : [...draft.queue, entry],
      held: now ? false : draft.held,
    }));
    if (now && turn && session) {
      setNoMore(true);
      interruptChat(session.id).catch((cause: unknown) => setError(message(cause)));
    }
  };

  // The files are in: the Enter that waited for them goes.
  const submitNext = useRef(submit);
  submitNext.current = submit;
  useEffect(() => {
    if (adding > 0 || sendAfterAdding === null) return;
    setSendAfterAdding(null);
    void submitNext.current(sendAfterAdding);
  }, [adding, sendAfterAdding]);

  // The turn is over: the oldest queued message goes, then the next after its
  // turn. Not while the queue is paused, and not into a chat whose agent has
  // gone or whose turn failed: there the person says when (`resumeQueue`).
  const next = queue[0];
  const sendNext = useRef(sendQueued);
  sendNext.current = sendQueued;
  useEffect(() => {
    if (!next || busy || !ready || held || stalled || limited || !chatsKnown) return;
    // The next one is being changed: it goes once the change is saved.
    if (next.id === editingId) return;
    // The agent read it during the turn: it leaves the queue, and is not sent again.
    if (next.sent !== undefined && read.has(next.sent)) return;
    // The tab is about to show another chat (the one it had before a reload,
    // say): the message is for that one, once it is here.
    const bound = findTabAnywhere(useWorkspace.getState(), (other) => other.id === tab.id)?.tab.ref;
    if (bound !== tab.ref) return;
    editDraft(key, (draft) => ({
      ...draft,
      queue: draft.queue.filter((entry) => entry.id !== next.id),
    }));
    sendNext.current(next);
  }, [
    next,
    busy,
    ready,
    held,
    stalled,
    limited,
    chatsKnown,
    editingId,
    key,
    tab.id,
    tab.ref,
    read,
  ]);

  /** "Send" on a paused queue: its first message goes now, or when the turn that runs ends. */
  const resumeQueue = () => {
    focusInput();
    editDraft(key, saveEdit);
    const head = draftOf(key).queue[0];
    if (!head) return;
    release();
    if (busy || !ready) {
      setHeld(false);
      return;
    }
    editDraft(key, (draft) => ({
      ...draft,
      held: false,
      queue: draft.queue.filter((entry) => entry.id !== head.id),
    }));
    sendQueued(head);
  };

  const clearQueue = () => {
    takeBack(draftOf(key).queue);
    editDraft(key, (draft) => ({ ...draft, queue: [], held: false }));
    focusInput();
  };

  /**
   * The tab lets go of its chat and is an empty one again. The chat stays on
   * the daemon; its agent is stopped unless it is in the middle of a turn,
   * which it finishes.
   */
  /**
   * The agent of the chat the tab leaves is stopped, unless it is in the
   * middle of a turn, which it finishes, or another agent tab shows the chat.
   * Already gone is as good as stopped. The chat can be continued later.
   */
  const stopLeft = () => {
    if (!session || !alive || turn) return;
    const shown = findTabAnywhere(
      useWorkspace.getState(),
      (other) => other.kind === "agent" && other.id !== tab.id && other.ref === session.id,
    );
    if (!shown) stopChat(session.id).catch(() => {});
  };

  const leaveChat = () => {
    if ((!session && !terminal) || !worktree) return;
    // A terminal agent goes on in its terminal.
    stopLeft();
    // Shown before the daemon's answer to its start came: the next message is not for it.
    starting.current = null;
    setFresh(tab.id, worktree, true);
    if (scope) noteShown(tab.id, scope, undefined);
    updateTab(tab.id, { ref: undefined });
  };

  /** `/clear`: the tab is an empty chat again, with the same harness, and nothing waits. */
  const newChat = () => {
    setError(null);
    setPending(null);
    editDraft(key, (draft) => ({ ...draft, queue: [], held: false }));
    leaveChat();
  };

  /** Opens the list of the chat's MCP servers over the text bar. */
  const showServers = () => {
    setChatList(null);
    setRewinding(false);
    if (session) setMcpOf(session.id);
  };
  const lookAtServers = (reconnect?: string) => {
    if (!session) return;
    refreshMcp(session.id, reconnect)
      .then(noteChat)
      .catch((cause: unknown) => setError(message(cause)));
  };

  /** Whether the chat goes on by itself after a usage limit. */
  const switchContinue = (on: boolean) => {
    if (!session) {
      setError("There is no chat yet. Send a message first.");
      return;
    }
    setError(null);
    continueAtReset(session.id, on)
      .then(noteChat)
      .catch((cause: unknown) => setError(message(cause)));
  };

  /** Opens the chat history over the text bar, its filter starting with `filter`. */
  const showHistory = (filter = "") => {
    setMcpOf(null);
    setChatList((open) => ({ filter, count: (open?.count ?? 0) + 1 }));
  };

  /**
   * The history is closed, and typing goes on in the text bar; not after a
   * press somewhere else (`away`), which has the focus where it was made.
   */
  const closeHistory = (away = false) => {
    setChatList(null);
    if (!away) focusInput();
  };

  /**
   * A chat of the history was chosen. One that another agent tab shows comes
   * to the front in that tab: two tabs never show the same chat. Otherwise
   * this tab lets go of its chat as `leaveChat` does and shows that one; what
   * is queued was written for the chat it leaves, and waits to be sent on.
   */
  const openChat = (chat: ChatSession) => {
    closeHistory();
    if (!worktree || !workspace || chat.id === session?.id) return;
    const taken = findTabAnywhere(
      useWorkspace.getState(),
      (other) => other.kind === "agent" && other.id !== tab.id && other.ref === chat.id,
    );
    if (taken) {
      // Wherever that tab is: it may be in another workspace's stage.
      showTab(taken.tab.id);
      return;
    }
    setError(null);
    setPending(null);
    if (draftOf(key).queue.length > 0) setHeld(true);
    stopLeft();
    setFresh(tab.id, worktree, false);
    if (scope) noteShown(tab.id, scope, chat.id);
    updateTab(tab.id, { ref: chat.id });
  };

  /**
   * `/fork`: the chat is copied, and the copy opens in a tab of its own
   * beside this one. Of a chat in the middle of a turn it has what came
   * before that turn, which goes on here.
   */
  const fork = async () => {
    if (!session || !workspace || copying.current) return;
    copying.current = true;
    // The copy is announced before the answer: no other tab takes it meanwhile.
    const settled = beginStart(tab.id, session, useAgentData.getState().chats ?? []);
    setError(null);
    try {
      const copy = await copyChat(session, workspace);
      showChatBeside(workspace.id, copy.id, paneId);
    } catch (cause) {
      setError(message(cause));
    } finally {
      settled();
      copying.current = false;
    }
  };

  /**
   * "Rewind to here": this tab goes on in a copy of the chat that ends before
   * one of its messages, whose text is in the text bar to be changed and
   * sent. The chat it leaves stays in the history.
   */
  const rewindTo = async (id: string) => {
    const back = items.find((item) => item.id === id);
    if (!session || !worktree || !workspace || back?.type !== "user" || copying.current) return;
    copying.current = true;
    // The copy is announced before the answer: no other tab takes it meanwhile.
    const settled = beginStart(tab.id, session, useAgentData.getState().chats ?? []);
    setError(null);
    try {
      const copy = await copyChat(session, workspace, id);
      setRewinding(false);
      const bound = findTabAnywhere(useWorkspace.getState(), (other) => other.id === tab.id)?.tab;
      // The tab moved on meanwhile: the copy is in the history.
      if (bound?.ref !== session.id) return;
      setPending(null);
      setRecall(null);
      stopLeft();
      setFresh(tab.id, worktree, false);
      if (scope) noteShown(tab.id, scope, copy.id);
      updateTab(tab.id, { ref: copy.id });
      // What was being typed is not lost: Up brings it back. What is queued
      // was written for the chat the tab leaves, and waits to be sent on.
      editDraft(key, saveEdit);
      const { text: typed, images: had = [] } = draftOf(key);
      if (typed.trim() !== "") setSentHere((earlier) => [...earlier, typed]);
      // Words come back with Up, pictures would not: they stay in the bar.
      const again = asTyped(back.text);
      const pictures = [...(back.images ?? []), ...had].slice(0, MAX_PICTURES);
      editDraft(key, (draft) => ({
        ...draft,
        text: again,
        images: pictures.length > 0 ? pictures : undefined,
        held: draft.queue.length > 0,
      }));
      setSlashClosed(again);
      caret.current = again.length;
      focusInput();
    } catch (cause) {
      setError(message(cause));
    } finally {
      settled();
      copying.current = false;
    }
  };

  /** Why the chat cannot be copied, for a command typed all the same. */
  const noCopy = (what: "fork" | "rewind") =>
    !session || userCount === 0
      ? `There is nothing to ${what} yet.`
      : session.can_fork !== true
        ? `${name} cannot copy a conversation.`
        : null;

  /** `/rewind`: the messages to go back to, over the text bar. */
  const showRewind = () => {
    const why =
      noCopy("rewind") ??
      (busy
        ? `The agent is still working. Stop it first${isTouchOnly() ? "" : " (Escape)"}, then rewind.`
        : null);
    setError(why);
    if (why !== null) return;
    setMcpOf(null);
    setRewinding(true);
  };

  /** Gives a chat another title. The daemon's `session` event says so everywhere. */
  const rename = (chat: Pick<ChatSession, "id">, title: string): Promise<void> => {
    setError(null);
    return renameChat(chat.id, title).then(noteChat, (cause: unknown) => setError(message(cause)));
  };

  /**
   * Deletes a chat for good, after asking. The question says so when the
   * chat is in the middle of a turn. Deleting the chat on this tab leaves the
   * tab an empty chat, as `/clear` does.
   */
  const deleteChat = async (chat: ChatSession) => {
    const name = chat.title.trim() || "this chat";
    const commands = await commandsWarning([chat.id]);
    const removed = "The chat and its transcript are removed for good.";
    const sure = await confirm({
      title: `Delete ${chat.title.trim() ? `"${name}"` : name}?`,
      body: [
        midTurn(chat) ? "Its agent is in the middle of a turn and is stopped." : "",
        !midTurn(chat) && chat.still_working ? "Its sub-agent still works and is stopped." : "",
        commands,
        removed,
      ]
        .filter(Boolean)
        .join(" "),
      confirmLabel: midTurn(chat) || chat.still_working ? "Stop and delete" : "Delete",
      danger: true,
    });
    if (!sure) return;
    const bound = () =>
      findTabAnywhere(useWorkspace.getState(), (other) => other.id === tab.id)?.tab.ref;
    const mine = worktree !== null && bound() === chat.id;
    if (mine && worktree) {
      // Before the daemon says it is gone: the tab takes no older chat in its place.
      setPending(null);
      if (draftOf(key).queue.length > 0) setHeld(true);
      setFresh(tab.id, worktree, true);
      if (scope) noteShown(tab.id, scope, undefined);
      updateTab(tab.id, { ref: undefined });
    }
    setError(null);
    try {
      await removeChat(chat.id);
    } catch (cause) {
      // Deleted in another window meanwhile: gone is gone.
      if (!(cause instanceof DaemonError && cause.code === "not_found")) {
        setError(message(cause));
        // It is still there: the tab shows it again.
        if (mine && worktree && bound() === undefined) {
          setFresh(tab.id, worktree, false);
          updateTab(tab.id, { ref: chat.id });
        }
        return;
      }
    }
    useAgentData.getState().dropChat(chat.id);
  };

  /** `/rename` with no title: the command and the title in use, to be changed. */
  const typeRename = () => {
    if (!session) {
      setError("There is no chat to rename yet.");
      return;
    }
    const next = `/rename ${session.title}`;
    setError(null);
    setRecall(null);
    caret.current = next.length;
    setText(next);
    focusInput();
  };

  /**
   * "Retry" on the last turn, when it failed or was stopped: its message is
   * sent again as any message is (at once, or queued behind what waits).
   */
  const again = useMemo(() => retryItem(items), [items]);
  const retry = () => {
    if (again === null || !worktree) return;
    focusInput();
    const waiting = draftOf(key).queue.length;
    if (ready && !busy && (waiting === 0 || paused)) {
      void send(again.text, again.images);
      return;
    }
    editDraft(key, (draft) => ({
      ...draft,
      queue: [...draft.queue, queuedMessage(again.text, again.images)],
    }));
  };

  /**
   * Runs a command of the app (`APP_COMMANDS`, commands.ts): one case for
   * each `run` id. False when the message is the agent's to deal with after
   * all, and is sent as it stands. "typed": it ran, and what it wrote in the
   * text bar stays there.
   */
  const runApp = (command: SlashCommand, args: string): boolean | "typed" => {
    switch (command.run) {
      case "resume":
        showHistory(args);
        return true;
      case "rename": {
        if (args === "") {
          typeRename();
          return session ? "typed" : true;
        }
        const title = cleanTitle(args);
        if (!session) setError("There is no chat to rename yet.");
        else if (title.length > TITLE_MAX) {
          setError(`A title is at most ${TITLE_MAX} characters.`);
        } else void rename(session, title);
        return true;
      }
      case "clear":
        newChat();
        return true;
      case "stop":
        if (turn || stillWorking) stopTurn();
        return true;
      case "fork":
      case "rewind": {
        // Over a sub-agent's view: it is the chat that is copied.
        if (session) closeSubagent(session.id);
        if (command.run === "rewind") showRewind();
        else {
          const why = noCopy("fork");
          if (why === null) void fork();
          else setError(why);
        }
        return true;
      }
      case "plan":
      case "mode": {
        const wanted = modeNamed(command.run === "plan" ? "plan" : args, modes);
        if (!hasModes) setError(`${name} has no modes.`);
        else if (wanted) pickMode(wanted);
        else
          setError(`"${args}" is not a mode. ${name} has: ${modes.map(chatModeName).join(", ")}.`);
        return true;
      }
      case "model": {
        // Nothing named: the model menu has them all.
        if (args === "") {
          if (!menuOpen) toggleMenu(tab.id, onBar ? "bar" : "tab");
          return true;
        }
        const section = models?.find((entry) => entry.provider === providerId);
        const wanted = args.toLowerCase();
        const model =
          section?.models.find(
            (entry) => entry.id.toLowerCase() === wanted || entry.name.toLowerCase() === wanted,
          ) ??
          section?.models.find(
            (entry) =>
              entry.id.toLowerCase().includes(wanted) || entry.name.toLowerCase().includes(wanted),
          ) ??
          null;
        // A name only the agent's CLI knows (`sonnet`) is the agent's to take.
        if (!section || (!model && wanted !== "default")) return false;
        if (!canPick) setError("The model can be changed once the chat has started.");
        else if ((model?.id ?? null) !== modelId) pickModel(section, model);
        return true;
      }
      case "continue": {
        const wanted = args.toLowerCase();
        if (wanted === "") switchContinue(!session?.continue_at_reset);
        else if (wanted === "on" || wanted === "off") switchContinue(wanted === "on");
        else setError(`"${args}" is not on or off.`);
        return true;
      }
      case "mcp":
        // With words after it (`/mcp enable x`), or without servers: the agent's.
        if (noServers || args !== "") return false;
        showServers();
        return true;
      case "effort": {
        const wanted = args.toLowerCase();
        // What is not a level of this model is the agent's to take.
        if (wanted !== "" && wanted !== "default" && !levels.includes(wanted)) return false;
        if (levels.length === 0) return false;
        if (wanted === "") setError(`Name a level: default, ${levels.join(", ")}.`);
        else changeEffort(wanted === "default" ? null : wanted);
        return true;
      }
      default:
        return false;
    }
  };

  /**
   * A queued message goes into the text bar to be changed (a press on it, or
   * Up). It keeps its place in the queue and waits there until the change is
   * saved. A change to another one is saved first; what was being typed is
   * kept, and is back when the change is done.
   */
  const editQueued = (entry: QueuedMessage) => {
    // The agent is not to read what is being changed. If it already has, the
    // message leaves the queue, and the text bar has what was typed before.
    takeBack([entry]);
    editDraft(key, (draft) => {
      const saved = saveEdit(draft);
      const current = saved.queue.find((other) => other.id === entry.id);
      if (!current) return saved;
      return {
        ...saved,
        text: current.text,
        images: current.images,
        editing: { id: current.id, typed: saved.text, images: saved.images },
      };
    });
    setRecall(null);
    // A command being changed does not open its menu: the arrows go on through the queue.
    setSlashClosed(draftOf(key).text);
    caret.current = draftOf(key).text.length;
    focusInput();
  };

  /** Down past the newest queued message: the change is saved, and the typed text is back. */
  const finishEdit = () => {
    editDraft(key, saveEdit);
    caret.current = draftOf(key).text.length;
  };

  /** "Send now" on a queued row: as Control+Enter does with what is typed. */
  const sendQueuedNow = (queued: QueuedMessage) => {
    focusInput();
    // A change in the text bar is saved first, so what goes is what is on screen.
    editDraft(key, saveEdit);
    const entry = draftOf(key).queue.find((other) => other.id === queued.id);
    if (!entry) return;
    if (ready && !busy) {
      editDraft(key, (draft) => ({
        ...draft,
        queue: draft.queue.filter((other) => other.id !== entry.id),
      }));
      sendQueued(entry);
      return;
    }
    release();
    editDraft(key, (draft) => ({
      ...draft,
      queue: [entry, ...draft.queue.filter((other) => other.id !== entry.id)],
      held: false,
    }));
    // The daemon takes back what the agent holds when it stops the turn.
    setNoMore(true);
    if (turn && session) {
      interruptChat(session.id).catch((cause: unknown) => setError(message(cause)));
    }
  };

  /** A file of the picker was chosen: its path takes the place of the `@` word. */
  const pickMention = (path: string) => {
    if (!mention) return;
    const current = draftOf(key).text;
    // In quotes when it has a space, so the agent reads it as one path.
    const written = /\s/.test(path) ? `"${path}"` : path;
    const head = `${current.slice(0, mention.start)}${written} `;
    caret.current = head.length;
    setText(`${head}${current.slice(caretAt)}`);
    setCaretAt(head.length);
    focusInput();
  };

  /** Up and Down through the earlier messages. `step` 1 is one further back. */
  const recallBy = (step: 1 | -1) => {
    const back = (recall?.back ?? -1) + step;
    if (back >= history.length) return;
    const draft = draftOf(key);
    const typed = recall?.typed ?? draft.text;
    const typedImages = recall?.images ?? draft.images ?? NO_IMAGES;
    const shown = back < 0 ? typed : (history[history.length - 1 - back] ?? "");
    const shownImages = back < 0 ? typedImages : picturesSaid(items, shown);
    setRecall(back < 0 ? null : { back, typed, images: typedImages });
    // A command brought back does not open its menu: the arrows go on through the messages.
    setSlashClosed(shown);
    caret.current = shown.length;
    editDraft(key, (now) => ({ ...now, text: shown, images: shownImages }));
  };

  /**
   * A row of the slash menu was chosen. `complete` (Tab) writes its name
   * into the text bar for its arguments to follow; otherwise it runs, unless
   * it cannot do without arguments, or offers them and was not typed in full.
   */
  const pickSlash = (command: SlashCommand, complete: boolean, now = false) => {
    // `/rename` starts from the title in use.
    if (command.run === "rename" && session) {
      typeRename();
      return;
    }
    const offered = command.offers === true && slash !== command.name;
    if (complete || offered || needsArguments(command)) {
      setText(`/${command.name} `);
      focusInput();
      return;
    }
    void submit(now, `/${command.name}`);
  };

  /**
   * A row of the choices was chosen. It is sent with its command, unless more
   * is typed after it or `complete` (Tab) asks for it in the text bar. A
   * model is changed the way the model menu changes it.
   */
  const pickChoice = (choice: Choice, complete: boolean, now = false) => {
    if (!argued) return;
    input.current?.focus({ preventScroll: true });
    if (ofModel) {
      setText("");
      if (choice.current) return;
      if (!canPick) {
        setError("The model can be changed once the chat has started.");
        return;
      }
      const section = models?.find((entry) => entry.provider === providerId);
      const model = section?.models.find((entry) => entry.id === choice.value) ?? null;
      if (section) pickModel(section, model);
      return;
    }
    if (complete || choice.more) {
      setText(`/${argued.name} ${choice.value} `);
      return;
    }
    void submit(now, `/${argued.name} ${choice.value}`);
  };

  /** Stop: the turn ends, and what is queued waits for the person to say so. */
  const stopTurn = () => {
    if (!session) return;
    if (draftOf(key).queue.length > 0) setHeld(true);
    interruptChat(session.id).catch((cause: unknown) => setError(message(cause)));
    focusInput();
  };

  useCommands([
    {
      id: "agents.cycleMode",
      title: "Change agent mode",
      group: "Agents",
      shortcut: MODE_SHORTCUT,
      keywords: ["auto", "ask", "plan", "accept edits", "permission", "approve"],
      enabled: focused && visible && hasModes,
      run: cycleMode,
    },
    {
      id: "agents.stop",
      title: "Stop agent",
      group: "Agents",
      keywords: ["interrupt", "cancel", "escape", "halt"],
      enabled: focused && visible && (turn || stillWorking),
      run: stopTurn,
    },
    {
      id: "agents.history",
      title: "Show chat history",
      group: "Agents",
      keywords: ["resume", "chats", "sessions", "earlier", "previous", "switch", "delete", "open"],
      enabled: focused && visible && chatMode && worktree !== null,
      run: () => showHistory(),
    },
    {
      id: "agents.mcp",
      title: "Show MCP servers",
      group: "Agents",
      keywords: ["tools", "connect", "reconnect", "failed", "plugins"],
      enabled: focused && visible && chatMode && !noServers,
      run: showServers,
    },
    {
      id: "agents.continueAtReset",
      title: session?.continue_at_reset
        ? "Stop continuing by itself after a usage limit"
        : "Continue by itself after a usage limit",
      group: "Agents",
      keywords: ["rate limit", "reset", "resume", "auto", "wait", "overnight"],
      enabled: focused && visible && chatMode && session !== null,
      run: () => switchContinue(!session?.continue_at_reset),
    },
    {
      id: "agents.rename",
      title: "Rename chat",
      group: "Agents",
      keywords: ["title", "name"],
      enabled: focused && visible && chatMode && session !== null,
      run: typeRename,
    },
    {
      id: "agents.fork",
      title: "Fork chat",
      group: "Agents",
      keywords: ["copy", "branch", "duplicate", "split"],
      enabled: focused && visible && canFork,
      run: () => void fork(),
    },
    {
      id: "agents.rewind",
      title: "Rewind chat",
      group: "Agents",
      keywords: ["back", "undo", "earlier", "message", "edit", "checkpoint"],
      enabled: focused && visible && canRewind,
      run: showRewind,
    },
  ]);

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // A key that belongs to the input method (picking a word while typing
    // Japanese or Chinese). Safari reports it as not composing, with key code 229.
    const composing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
    if (chosen && !composing) {
      const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
      if (step !== 0) {
        event.preventDefault();
        const index = (slashIndex + step + matches.length) % matches.length;
        setSlashAt({ query: slash, index });
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setSlashClosed(text);
        return;
      }
      if ((event.key === "Tab" || event.key === "Enter") && !event.shiftKey) {
        event.preventDefault();
        // Only "/" is typed: Enter does not throw the chat away on the first row's say-so.
        if (event.key === "Enter" && slash === "" && chosen.discards) return;
        pickSlash(chosen, event.key === "Tab", event.ctrlKey || event.metaKey);
        return;
      }
    }
    if (choosing && !composing) {
      const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
      if (step !== 0) {
        event.preventDefault();
        // From no row, down is the first and up the last.
        const from = choiceIndex < 0 && step < 0 ? 0 : choiceIndex;
        setChoiceAt({ key: choiceKey, index: (from + step + choices.length) % choices.length });
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setSlashClosed(text);
        return;
      }
      const choice = choices[choiceIndex];
      if (choice && (event.key === "Tab" || event.key === "Enter") && !event.shiftKey) {
        event.preventDefault();
        pickChoice(choice, event.key === "Tab", event.ctrlKey || event.metaKey);
        return;
      }
    }
    if (mentioned !== undefined && !composing) {
      const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
      if (step !== 0) {
        event.preventDefault();
        const index = (mentionIndex + step + found.length) % found.length;
        setMentionAt({ query: mentionText, index });
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setSlashClosed(text);
        return;
      }
      if ((event.key === "Tab" || event.key === "Enter") && !event.shiftKey) {
        event.preventDefault();
        pickMention(mentioned);
        return;
      }
    }
    const plain = !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey;
    // The queue first: Up at the start of the text changes the newest queued
    // message. While one is being changed, Up on its first line goes to the
    // one before it, and Down on its last line to the one after it, or, past
    // the newest, back to what was being typed.
    const arrow = event.key === "ArrowUp" || event.key === "ArrowDown";
    if (arrow && plain && !composing && chatMode && queue.length > 0 && recall === null) {
      const field = event.currentTarget;
      const collapsed = field.selectionStart === field.selectionEnd;
      const at = editing ? queue.findIndex((entry) => entry.id === editing.id) : -1;
      if (event.key === "ArrowUp" && collapsed) {
        const top = editing
          ? !field.value.slice(0, field.selectionStart).includes("\n")
          : field.selectionStart === 0;
        if (top) {
          const target = editing ? queue[at - 1] : queue[queue.length - 1];
          if (target) {
            event.preventDefault();
            editQueued(target);
            return;
          }
          // The oldest is being changed: Up goes no further.
          if (editing) {
            event.preventDefault();
            return;
          }
        }
      }
      if (event.key === "ArrowDown" && editing && collapsed) {
        if (!field.value.slice(field.selectionEnd).includes("\n")) {
          event.preventDefault();
          const target = queue[at + 1];
          if (target) editQueued(target);
          else finishEdit();
          return;
        }
      }
    }
    // Up at the very start of the text goes back through earlier messages;
    // once there, Up and Down move through them until another key is pressed.
    if (arrow && plain && !composing && !editing) {
      const field = event.currentTarget;
      const atStart = field.selectionStart === 0 && field.selectionEnd === 0;
      if (recall !== null || (event.key === "ArrowUp" && atStart && history.length > 0)) {
        event.preventDefault();
        recallBy(event.key === "ArrowUp" ? 1 : -1);
        return;
      }
    } else if (
      !arrow &&
      recall !== null &&
      !["Shift", "Control", "Alt", "Meta"].includes(event.key)
    ) {
      // Any other key: the message brought back is now the one being written.
      setRecall(null);
    }
    // Escape drops the change to a queued message, before it stops anything.
    if (event.key === "Escape" && editing && !menuOpen && !composing) {
      event.preventDefault();
      editDraft(key, dropEdit);
      caret.current = draftOf(key).text.length;
      return;
    }
    // Escape makes a shell command a message again, before it stops anything.
    if (event.key === "Escape" && shell !== null && !menuOpen && !composing) {
      event.preventDefault();
      caret.current = Math.max(0, event.currentTarget.selectionStart - 1);
      setText(text.slice(1));
      return;
    }
    // Escape stops the turn. The model menu, when open, takes it for itself.
    if (event.key === "Escape" && (turn || stillWorking) && !menuOpen && !composing) {
      event.preventDefault();
      stopTurn();
      return;
    }
    if (event.key === "Tab" && event.shiftKey && hasModes) {
      event.preventDefault();
      cycleMode();
      return;
    }
    if (event.key !== "Enter" || event.shiftKey || composing) return;
    // An on-screen keyboard has no Shift+Enter: Return is a new line there, and Send sends.
    if (isTouchOnly() && !event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    // Control+Enter (Command+Enter too) does not wait for the agent to finish.
    void submit(event.ctrlKey || event.metaKey);
  };

  /**
   * Files dropped on the message, pasted into it or picked for it. A picture
   * is sent as a picture: it shows over the text until then. Any other file
   * goes in as its path, which the agent reads with its own tools; so does a
   * picture when the harness cannot be sent one. The daemon keeps the file
   * first, so the path is one it can read. Enter waits for it (`adding`).
   */
  const addFiles = (files: File[]) => {
    if (files.length === 0) return;
    const node = input.current;
    const at = node ? { start: node.selectionStart, end: node.selectionEnd } : null;
    setError(null);
    setAdding((count) => count + 1);
    const { pictures, others } = sortFiles(files);
    const canSee = takesPictures(provider);
    if (pictures.length > 0 && !canSee && provider) setAsPath(true);
    const add = async () => {
      const seen = canSee ? await keepPictures(pictures) : null;
      const kept = await keepFiles(seen ? [...others, ...seen.unreadable] : files);
      if (seen && seen.images.length > 0) {
        const have = draftOf(key).images ?? [];
        if (have.length + seen.images.length > MAX_PICTURES) {
          throw new Error(`a message can have at most ${MAX_PICTURES} pictures`);
        }
        editDraft(key, (draft) => ({ ...draft, images: [...have, ...seen.images] }));
        // A message brought back with Up is now one being written.
        setRecall(null);
        focusInput();
      }
      return kept;
    };
    add()
      .then((kept) => {
        if (kept.length === 0) return;
        const paths = kept.map((file) => writtenPath(file.path)).join(" ");
        const current = draftOf(key).text;
        const start = Math.min(at?.start ?? current.length, current.length);
        const end = Math.min(at?.end ?? current.length, current.length);
        const before = current.slice(0, start);
        const lead = before && !/\s$/.test(before) ? " " : "";
        const head = `${before}${lead}${paths} `;
        // Typing goes on right after the path.
        caret.current = head.length;
        setText(`${head}${current.slice(end)}`);
        focusInput();
      })
      .catch((cause: unknown) => {
        // The message would go without its file: it waits for another Enter.
        setSendAfterAdding(null);
        setError(dropFailure(cause));
      })
      .finally(() => setAdding((count) => Math.max(0, count - 1)));
  };

  /**
   * Dictated words go in where the caret is. They are not sent. They come a
   * while after the talking: who types somewhere else by then keeps the keyboard.
   */
  const onSpoken = (spoken: string) => {
    const current = draftOf(key).text;
    const { selectionStart, selectionEnd } = input.current ?? {};
    const start = selectionStart ?? current.length;
    const next = withSpoken(current, start, selectionEnd ?? start, spoken);
    const at = document.activeElement;
    const here = !at || at === document.body || input.current?.closest(".ag-bar")?.contains(at);
    // WebKit can move the focus with the caret, so away from here neither is touched.
    if (here) caret.current = next.caret;
    setText(next.text);
    setRecall(null);
    if (here) focusInput();
  };

  const removePicture = (index: number) => {
    editDraft(key, (draft) => ({
      ...draft,
      images: (draft.images ?? []).filter((_, at) => at !== index),
    }));
    setRecall(null);
    focusInput();
  };

  const onDragOver = (event: DragEvent) => {
    if (!hasFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };

  const onDrop = (event: DragEvent) => {
    if (!hasFiles(event.dataTransfer)) return;
    event.preventDefault();
    setDropping(false);
    const files = filesOf(event.dataTransfer);
    addFiles(files);
    // A folder has no bytes to keep, so it has no path to give the agent.
    if (files.length < (event.dataTransfer.files?.length ?? 0)) {
      setError("A folder cannot be added to a message. Drop its files instead.");
    }
  };

  // Text pastes as text, also when a file comes with it (a table copied from
  // a spreadsheet is both its text and a picture of it).
  const onPaste = (event: ClipboardEvent) => {
    const files = filesOf(event.clipboardData);
    if (files.length === 0 || event.clipboardData.getData("text/plain")) return;
    event.preventDefault();
    addFiles(files);
  };

  const answer = useCallback(
    (item: PermissionItem, decision: PermissionDecision, reason?: string, suggestion?: string) => {
      if (!session) return;
      setError(null);
      answerPermission(session.id, item.request_id, decision, reason, suggestion).catch(
        (cause: unknown) => {
          // Answered in another window, or withdrawn: the transcript already says so.
          if (cause instanceof DaemonError && cause.code === "not_found") return;
          setError(message(cause));
        },
      );
      // The button pressed goes away with the request: typing goes on in the text bar.
      focusInput();
    },
    [session, focusInput],
  );

  const loadWhole = useMemo(
    () => (chatId ? (requestId: string) => wholeRequest(chatId, requestId) : undefined),
    [chatId],
  );

  const reply = useCallback<AnswerQuestion>(
    (item, answers) => {
      if (!session) return;
      setError(null);
      const sent = answers
        ? answerQuestion(session.id, item.request_id, answers)
        : dismissQuestion(session.id, item.request_id);
      sent.catch((cause: unknown) => {
        // Answered in another window, or withdrawn: the transcript already says so.
        if (cause instanceof DaemonError && cause.code === "not_found") return;
        setError(message(cause));
      });
      focusInput();
    },
    [session, focusInput],
  );

  const pickModel = (next: ProviderModels, model: AgentModel | null) => {
    const id = model?.id ?? null;
    pick(tab.id, next.provider, id);
    if (next.provider !== providerId || terminal) {
      // A chat keeps its harness, and a terminal agent is what it is: another
      // pick means a new, empty tab. What is queued was written for the chat
      // it leaves: it waits to be sent on.
      if (draftOf(key).queue.length > 0) setHeld(true);
      leaveChat();
      // After the tab let go of it, which is what takes a chat off the list.
      if (session) keepListed(session.id);
      return;
    }
    // Another model of the same harness. A chat that has ended for good, or
    // none: the next one starts with it. A chat that runs, or can be started
    // again, changes its model in place.
    if (!session || !live) return;
    setError(null);
    setChatModel(session.id, id)
      .then(noteChat)
      .catch((cause: unknown) => {
        pick(tab.id, session.provider, session.requested_model ?? null);
        setError(message(cause));
      });
  };

  /** Another effort level (null: the default): for this chat, and the next ones. */
  const changeEffort = (next: string | null) => {
    if (next === effort) return;
    pickEffort(tab.id, providerId, next);
    if (!session || !live) return;
    setError(null);
    setChatEffort(session.id, next)
      .then(noteChat)
      .catch((cause: unknown) => {
        pickEffort(tab.id, session.provider, askedEffort);
        setError(message(cause));
      });
  };

  const current = { provider: providerId, model: modelId };

  const extra = statusExtra(session);

  const foot = useRef<HTMLDivElement>(null);
  const underTray = useUnderTray(foot);

  return (
    <div
      className={focus ? "ag-root ag-focus" : "ag-root"}
      data-solo={solo}
      data-sel={onBar}
      data-corner={corner}
      data-visible={visible}
      data-mode={chatMode ? "chat" : "terminal"}
    >
      <div className="ag-body" data-sub={sub || flow ? "true" : undefined}>
        {chatMode ? (
          // Stays under a sub-agent's view, so the reader comes back to the same place.
          <Transcript
            key={`${layer.count}:${shown.count}`}
            paneId={paneId}
            items={items}
            loaded={transcript !== null}
            loading={loading}
            pending={pendingShown && pending ? pending.text : null}
            pendingImages={pendingShown && pending ? pending.images : undefined}
            thinking={thinking}
            activity={activity}
            turnTokens={turnTokens}
            error={error}
            harness={name}
            visible={visible && !sub && !flow}
            sent={sent}
            entering={layer.count > 0}
            root={session?.worktree ?? worktree}
            onAnswer={answer}
            onWhole={loadWhole}
            onQuestion={reply}
            onAgent={session ? (id) => showSubagent(session.id, id) : undefined}
            onRetry={again !== null && !busy ? retry : undefined}
            onStopShell={stopCommand}
            onRewind={canRewind ? (id) => void rewindTo(id) : undefined}
            canRewind={(id) => canRewindTo(session, id)}
            after={
              <Queued
                queue={queue}
                editing={editingId}
                turn={turn}
                onEdit={editQueued}
                onSendNow={sendQueuedNow}
                onRemove={(entry) => {
                  takeBack([entry]);
                  editDraft(key, (draft) => ({
                    ...draft,
                    queue: draft.queue.filter((other) => other.id !== entry.id),
                  }));
                  focusInput();
                }}
              />
            }
            afterCount={queue.length}
          />
        ) : provider ? (
          <TerminalAgent
            tabId={tab.id}
            provider={provider}
            model={modelId}
            worktree={worktree}
            session={terminal}
            draft={workspace?.draft !== undefined}
            onStarted={(started) => {
              // The list asked for after the start may have lost to a newer request.
              useAgentData.getState().noteSession(started);
              if (worktree) setFresh(tab.id, worktree, false);
              updateTab(tab.id, { ref: started.id });
            }}
            visible={visible}
            focused={focused}
          />
        ) : null}
        {chatMode && sub && session ? (
          <Transcript
            key={`${layer.count}:${sub.agent.id}`}
            paneId={paneId}
            label={`${sub.agent.name} sub-agent`}
            head={<SubHead item={sub.agent} back={name} onBack={() => closeSubagent(session.id)} />}
            items={sub.items}
            loaded
            pending={null}
            thinking={sub.agent.status === "running" && !subBusy}
            error={null}
            harness={name}
            visible={visible}
            sent={0}
            entering
            root={session.worktree ?? worktree}
            onAnswer={answer}
            onWhole={loadWhole}
          />
        ) : null}
        {chatMode && flow && session ? (
          <WorkflowView
            key={flow.id}
            item={flow}
            chatId={session.id}
            harness={name}
            root={session.worktree ?? worktree}
            visible={visible}
            paneId={paneId}
            head={<SubHead item={flow} back={name} onBack={() => closeSubagent(session.id)} />}
          />
        ) : null}
      </div>
      <div className="ag-foot" ref={foot} data-under-tray={underTray || undefined}>
        {chatMode && session && every ? (
          <SwarmPanel key={session.id} chatId={session.id} items={every} />
        ) : null}
        {chatMode && session ? (
          <ContinueNote session={session} name={name} onSwitch={switchContinue} />
        ) : null}
        {chatMode && paused ? (
          // biome-ignore lint/a11y/useSemanticElements: a line of status with its two buttons, not a form
          <div className="ag-queue-paused" role="group" aria-label="Queue paused">
            <span className="ag-queue-paused-what" role="status">
              {limitStops > 0 ? heldText(queue.length) : "Queue paused"}
            </span>
            <button
              type="button"
              className="ag-queue-act"
              title="Send the first queued message; the rest follow, one per turn"
              onClick={resumeQueue}
            >
              Send
            </button>
            <button
              type="button"
              className="ag-queue-act"
              title="Remove every queued message"
              onClick={clearQueue}
            >
              Clear
            </button>
          </div>
        ) : null}
        {chatMode && adding > 0 ? (
          <div className="ag-adding" role="status">
            {sendAfterAdding === null ? "Adding file…" : "Adding file, then sending…"}
          </div>
        ) : null}
        {chatMode && blind !== null && images.length > 0 ? (
          <div className="ag-adding" role="status">
            {noPictures(blind)}
          </div>
        ) : null}
        {chatMode && asPath ? (
          <div className="ag-adding" role="note">
            {name} cannot be sent pictures here: it gets the path of the file.
          </div>
        ) : null}
        <div className="ag-row">
          <div className="ag-selwrap">
            <button
              type="button"
              className="ag-sel"
              aria-haspopup="menu"
              aria-expanded={menuOpen && menuUp}
              aria-label={`Agent model: ${name}, ${onModel}`}
              title={`${name}\nModel: ${onModel}`}
              data-ag-menu={tab.id}
              tabIndex={onBar ? undefined : -1}
              onClick={() => toggleMenu(tab.id, "bar")}
            >
              <span className="ag-sel-dot" data-status={status} />
              <AgentLogo name={name} />
              <span className="ag-sel-name">{name}</span>
              <span className="ag-sel-model">{onModel}</span>
              <ChevronDown size={12} aria-hidden="true" />
            </button>
            {menuUp ? (
              <ModelMenu
                tabId={tab.id}
                placement="up"
                current={current}
                canChange={canPick}
                onPick={pickModel}
                onDone={focusInput}
              />
            ) : null}
          </div>
          <div className="ag-pills">
            {hasModes ? (
              <button
                type="button"
                className="ag-mode"
                data-mode={otherMode ? "other" : mode}
                aria-label={`Mode: ${otherMode ?? chatModeName(mode)}`}
                data-command={focused && visible ? "agents.cycleMode" : undefined}
                title={
                  otherMode
                    ? `The agent says it is in this mode, which is not one of the app's. A press puts it in ${chatModeName(mode)}.`
                    : `${chatModeDoes(mode)}. ${formatShortcut(MODE_SHORTCUT)} or ${formatShortcut("Shift+Tab")} changes it.`
                }
                onClick={() => {
                  cycleMode();
                  focusInput();
                }}
              >
                <span className="ag-mode-dot" aria-hidden="true" />
                {otherMode ?? chatModeName(mode)}
              </button>
            ) : null}
            {chatMode ? (
              <EffortPick
                levels={levels}
                current={effort}
                inUse={effortInUse}
                onPick={changeEffort}
                onDone={focusInput}
              />
            ) : null}
            {chatMode && !noServers ? <McpNote servers={servers} onOpen={showServers} /> : null}
            {session && stillWorking ? (
              <StillWorking subagents={session.subagents} onStop={stopTurn} />
            ) : null}
            {pullStep ? <PullStepNote step={pullStep} /> : null}
            {neverAsks ? (
              <span
                className="ag-never-asks"
                role="note"
                title="Your own settings for this agent have it run commands and change files without asking. The chat cannot change that."
              >
                Acts without asking
              </span>
            ) : null}
            {chatMode ? <LimitNote limits={session?.limits} /> : null}
            {chatMode ? <ContextNote context={session?.context} /> : null}
            {worktree && chatMode ? (
              <StatusPills
                worktree={worktree}
                {...(session ? { sessionId: session.id } : {})}
                {...(session?.model ? { model: { id: session.model } } : {})}
                {...(extra ? { extra } : {})}
              />
            ) : null}
          </div>
        </div>
        {chatMode ? (
          // A press on the bar's padding goes to its text field.
          // biome-ignore lint/a11y/noStaticElementInteractions: a drop target around the text field, which is the control
          <div
            ref={bar}
            className="ag-bar"
            data-dropping={dropping || undefined}
            data-shell={shell !== null || undefined}
            onDragEnter={(event) => hasFiles(event.dataTransfer) && setDropping(true)}
            onDragLeave={(event) => {
              // Leaving for a child of the bar is not leaving the bar.
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setDropping(false);
              }
            }}
            onDragOver={onDragOver}
            onDrop={onDrop}
            onPointerDown={(event) => {
              if (event.target !== event.currentTarget) return;
              event.preventDefault();
              input.current?.focus();
            }}
          >
            {chatList && workspace ? (
              <ChatHistory
                key={chatList.count}
                id={slashId}
                tabId={tab.id}
                workspace={workspace}
                current={session?.id}
                filter={chatList.filter}
                onOpen={openChat}
                onRename={rename}
                onRemove={deleteChat}
                onClose={closeHistory}
              />
            ) : mcpOpen ? (
              <McpList
                servers={servers}
                provider={session?.provider}
                onRefresh={lookAtServers}
                onClose={(away) => {
                  setMcpOf(null);
                  if (!away) focusInput();
                }}
              />
            ) : rewinding ? (
              <RewindList
                id={slashId}
                messages={rewindPoints(session, items)}
                onPick={(back) => void rewindTo(back.id)}
                onClose={(away) => {
                  setRewinding(false);
                  if (!away) focusInput();
                }}
              />
            ) : chosen ? (
              <SlashMenu
                id={slashId}
                commands={matches}
                active={slashIndex}
                onHover={(index) => setSlashAt({ query: slash, index })}
                onPick={(command) => pickSlash(command, false)}
              />
            ) : choosing && argued ? (
              <ChoiceMenu
                id={slashId}
                command={argued.name}
                choices={choices}
                active={choiceIndex}
                onHover={(index) => setChoiceAt({ key: choiceKey, index })}
                onPick={(choice) => pickChoice(choice, false)}
              />
            ) : mentioned !== undefined ? (
              <MentionMenu
                id={slashId}
                files={found}
                active={mentionIndex}
                onHover={(index) => setMentionAt({ query: mentionText, index })}
                onPick={pickMention}
              />
            ) : hinted?.argument_hint ? (
              <div className="ws-menu ag-slash ag-slash-usage" role="note">
                <span className="ag-slash-name">
                  /{hinted.name}
                  <span className="ag-slash-hint"> {hinted.argument_hint}</span>
                </span>
                <span className="ag-slash-what">{hinted.description}</span>
              </div>
            ) : null}
            {shell !== null ? (
              <span className="ag-shell-label" role="status">
                Shell
              </span>
            ) : null}
            <Pictures images={images} look="bar" onRemove={removePicture} />
            <textarea
              ref={input}
              className="ag-input"
              rows={1}
              value={text}
              placeholder={
                worktree === null
                  ? "Open a repository to start"
                  : editing
                    ? "Change the queued message"
                    : turn
                      ? "Queue a message"
                      : "Ask anything"
              }
              title={
                editing
                  ? "Enter saves the change to the queued message. Escape drops it. Up and Down go to the other queued messages."
                  : shell !== null
                    ? "Enter runs it in the worktree now, also while the agent works. The agent sees it with your next message. Escape makes it a message again; a message that starts with ! needs a space before it."
                    : turn
                      ? `Enter queues it for ${holds ? "the agent's next step" : "when the agent is done"}. ${formatShortcut("Ctrl+Enter")} stops the agent and sends it now. Escape stops the agent.`
                      : undefined
              }
              aria-label="Message"
              aria-autocomplete="list"
              aria-controls={chosen || choosing || mentioned !== undefined ? slashId : undefined}
              aria-activedescendant={
                chosen
                  ? slashOptionId(slashId, slashIndex)
                  : choosing
                    ? choiceIndex >= 0
                      ? slashOptionId(slashId, choiceIndex)
                      : undefined
                    : mentioned !== undefined
                      ? slashOptionId(slashId, mentionIndex)
                      : undefined
              }
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                setText(event.target.value);
                if (session) noteTyping(session);
                setCaretAt(event.target.selectionStart);
                setRecall(null);
              }}
              onSelect={(event) => setCaretAt(event.currentTarget.selectionStart)}
              onPointerDown={() => setRecall(null)}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
              onFocus={() => setFocus(true)}
              onBlur={() => setFocus(false)}
            />
            <input
              ref={picker}
              type="file"
              multiple
              hidden
              aria-label="Files to add"
              onChange={(event) => {
                addFiles(Array.from(event.target.files ?? []));
                // The same file picked again is a change again.
                event.target.value = "";
              }}
            />
            <button
              type="button"
              className="ag-attach"
              aria-label="Add files"
              title="Add pictures or files to the message"
              disabled={worktree === null}
              onClick={() => picker.current?.click()}
            >
              <Paperclip size={15} aria-hidden="true" />
            </button>
            <Dictation
              onText={onSpoken}
              onError={setError}
              disabled={worktree === null}
              shown={visible}
            />
            {turn && shell === null && isTouchOnly() && (editing || written) ? (
              // Return does not queue there (onKeyDown), so a button does, beside Stop.
              <button
                type="button"
                className="ag-send"
                aria-label={editing ? "Save change" : "Queue message"}
                disabled={worktree === null}
                onClick={() => void submit()}
              >
                <ArrowUp size={14} aria-hidden="true" />
              </button>
            ) : null}
            {turn && shell === null ? (
              <button
                type="button"
                className="ag-send"
                data-working="true"
                aria-label="Stop"
                title="Stop the agent (Escape)"
                onClick={stopTurn}
              >
                <ArrowUp size={14} aria-hidden="true" />
                <span className="ag-send-stop" />
              </button>
            ) : (
              <button
                type="button"
                className="ag-send"
                data-working={pendingShown && shell === null}
                aria-label={shell === null ? "Send" : "Run command"}
                disabled={!canSend}
                onClick={() => void submit()}
              >
                <ArrowUp size={14} aria-hidden="true" />
                <span className="ag-send-stop" />
              </button>
            )}
          </div>
        ) : null}
      </div>
      {menuUp ? null : (
        <ModelMenu
          tabId={tab.id}
          placement="down"
          current={current}
          canChange={canPick}
          onPick={pickModel}
          onDone={focusInput}
        />
      )}
    </div>
  );
}
