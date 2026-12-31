/**
 * One agent tab: one chat in one workspace. The transcript, the line of
 * status pills, the mode switch, the text bar and the model selector; or,
 * for a provider that cannot chat, its terminal.
 *
 * The chat is bound to the tab by `tab.ref` (the chat's id), which survives
 * moves, splits and reloads for as long as the daemon keeps the chat.
 */
import { ArrowUp, ChevronDown, ChevronLeft, X } from "lucide-react";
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
import { useUnderTray } from "../../app/shell/useUnderTray";
import { paneRects, type Tab } from "../../app/workspace/model";
import {
  draftBecame,
  tabWorkspace,
  useSolo,
  useWorkspace,
  type Workspace,
  worksIn,
} from "../../app/workspace/store";
import { DaemonError } from "../../lib/daemon";
import { dropFailure, filesOf, hasFiles, keepFiles } from "../../lib/drops";
import { StatusPills } from "../statusline/StatusPills";
import type { TabViewProps } from "../tabs";
import {
  freshKey,
  harnessFor,
  modelFor,
  modelName,
  providerName,
  useAgentData,
  useAgentFeed,
} from "./agentData";
import {
  answerPermission,
  type ChatMode,
  type ChatSession,
  type ChatTranscript,
  chatModeDoes,
  chatModeName,
  DEFAULT_CHAT_MODE,
  interruptChat,
  nextChatMode,
  type PermissionDecision,
  type PermissionItem,
  providerSupportsChat,
  sendChatMessage,
  setChatMode,
  setChatModel,
  startChat,
  stopChat,
  watchChat,
} from "./chat";
import { type Choice, choiceQuery, hintChoices, matchChoices, modelChoices } from "./choices";
import {
  appCommand,
  matchCommands,
  needsArguments,
  type SlashCommand,
  slashCommands,
  slashQuery,
} from "./commands";
import { ModelMenu } from "./ModelMenu";
import { ChoiceMenu, SlashMenu, slashOptionId, useChatCommands } from "./SlashMenu";
import { closeSubagent, mainItems, showSubagent, subagentView, useSubagentView } from "./subagent";
import { runningSession, TerminalAgent } from "./TerminalAgent";
import { Transcript } from "./Transcript";
import type { AgentModel, ProviderModels } from "./types";
import "./agent.css";

/** Changes the focused chat's mode. Shift+Tab does too, in the text bar. */
const MODE_SHORTCUT = "Mod+Shift+M";

/** The text bar grows with its text up to this height, then scrolls. */
const INPUT_MAX_PX = 160;

function message(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "Something went wrong.";
}

/** Chat ids the other agent tabs show: a tab does not take another tab's chat. */
function takenChats(exceptTabId: string): Set<string> {
  const taken = new Set<string>();
  for (const pane of useWorkspace.getState().panes) {
    for (const other of pane.tabs) {
      if (other.kind === "agent" && other.id !== exceptTabId && other.ref) taken.add(other.ref);
    }
  }
  return taken;
}

/**
 * The chat a tab shows for a worktree: the one it is bound to; else, for the
 * tab that follows the selected workspace, the newest chat of that worktree
 * that no other tab shows (so going back to a workspace goes back to its
 * chat); else none. A tab opened for one workspace (`ws`) starts empty: it
 * never takes up an older chat nobody asked it to show.
 *
 * A chat is of the worktree it started in and of every worktree it created,
 * so the tab keeps its chat when the selection moves to a workspace that
 * agent opened.
 */
export function chatForTab(
  tab: Pick<Tab, "id" | "ref" | "ws">,
  worktree: string,
  chats: ChatSession[],
  taken: Set<string>,
  fresh: boolean,
): string | undefined {
  const bound = tab.ref ? chats.find((chat) => chat.id === tab.ref) : undefined;
  if (bound && worksIn(bound, worktree)) return bound.id;
  if (fresh || tab.ws) return undefined;
  return chats
    .filter((chat) => worksIn(chat, worktree) && !taken.has(chat.id))
    .sort((a, b) => b.updated_at_ms - a.updated_at_ms)[0]?.id;
}

/**
 * Keeps `tab.ref` on the right chat, and that chat's transcript current.
 *
 * A draft workspace stands on the main worktree's path until it has a
 * worktree of its own, but it is not the main workspace: only the chats that
 * were started in it are its chats.
 */
function useTabChat(tab: Tab, workspace: Workspace | undefined) {
  const worktree = workspace?.path ?? null;
  const all = useAgentData((state) => state.chats);
  const own = workspace?.draft?.chats;
  const chats = useMemo(
    () => (all && own ? all.filter((chat) => own.includes(chat.id)) : all),
    [all, own],
  );
  const fresh = useAgentData((state) =>
    worktree ? state.fresh[freshKey(tab.id, worktree)] === true : false,
  );
  const dropChat = useAgentData((state) => state.dropChat);
  const updateTab = useWorkspace((state) => state.updateTab);
  const [loaded, setLoaded] = useState<ChatTranscript | null>(null);
  const chatId = tab.ref;

  useEffect(() => {
    if (chats === null || !worktree) return;
    const next = chatForTab(tab, worktree, chats, takenChats(tab.id), fresh);
    if (next !== tab.ref) updateTab(tab.id, { ref: next });
  }, [chats, worktree, tab, fresh, updateTab]);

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

  const here = (session: ChatSession) => worktree !== null && worksIn(session, worktree);
  const transcript = loaded && loaded.session.id === chatId && here(loaded.session) ? loaded : null;
  const listed = chatId ? chats?.find((chat) => chat.id === chatId && here(chat)) : undefined;
  return {
    transcript,
    /** The session as far as it is known: from the transcript, else from the list. */
    session: transcript?.session ?? listed ?? null,
    /** A chat is bound and its transcript has not come yet. */
    loading: chatId !== undefined && transcript === null,
    clear: () => setLoaded(null),
  };
}

export function AgentView({ tab, paneId, visible, focused }: TabViewProps) {
  useAgentFeed();
  const workspace = useWorkspace((state) => tabWorkspace(state, tab));
  const solo = useSolo();
  /** The pane reaches the stage's bottom-left corner, where the sidebar's pill sits. */
  const corner = useWorkspace((state) => {
    const rect = paneRects(state.tree)[paneId];
    return !rect || (rect.x < 0.001 && rect.y + rect.h > 0.999);
  });
  const updateTab = useWorkspace((state) => state.updateTab);
  const providers = useAgentData((state) => state.providers);
  const models = useAgentData((state) => state.models);
  const sessions = useAgentData((state) => state.sessions);
  const picked = useAgentData((state) => state.picked);
  const pickedModel = useAgentData((state) => state.pickedModel);
  const menuOpen = useAgentData((state) => state.menu === tab.id);
  const { toggleMenu, pick, noteModel, setFresh, noteChat } = useAgentData.getState();

  const worktree = workspace?.path ?? null;
  /** What the tab shows the chat of: a draft shares its path with the main worktree. */
  const scope = workspace?.id ?? null;
  const { transcript, session, loading, clear } = useTabChat(tab, workspace);

  const [text, setText] = useState("");
  /** A message on its way: shown until the transcript has more user messages than `after`. */
  const [pending, setPending] = useState<{ text: string; after: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  /**
   * Messages written while the agent was working, oldest first: each is sent
   * when the turn before it ends. Kept by this view only, not by the daemon.
   */
  const [queue, setQueue] = useState<{ id: number; text: string }[]>([]);
  const queued = useRef(0);
  /** A queued message could not be sent: the rest wait until the next message goes. */
  const [held, setHeld] = useState(false);
  const [sent, setSent] = useState(0);
  const [focus, setFocus] = useState(false);
  /** Files are being dragged over the text bar. */
  const [dropping, setDropping] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);

  // The tab moved on to another workspace: what was typed for the last one stays there.
  const [layer, setLayer] = useState({ scope, count: 0 });
  if (layer.scope !== scope) {
    if (scope !== null && draftBecame(layer.scope) === scope) {
      // The draft got its worktree: the same workspace and the same chat, under its name.
      setLayer({ scope, count: layer.count });
    } else {
      setLayer({ scope, count: layer.count + 1 });
      setPending(null);
      setError(null);
      setQueue([]);
      setHeld(false);
    }
  }

  const providerId =
    session?.provider ?? harnessFor(tab.id, { providers, models, picked }, workspace?.harness);
  const provider = providers?.find((candidate) => candidate.id === providerId);
  const name = providerName(providers, providerId);
  const chatMode = session !== null || !provider || providerSupportsChat(provider);
  const alive = session?.running === true;

  // The model. A chat's own is the daemon's (`requested_model`); it is kept
  // for the tab too, so a pick shows at once and the tab's next chat starts
  // with it. A terminal agent that runs has the one it started with.
  const asked = session?.requested_model;
  const chatId = session?.id;
  const chatProvider = session?.provider;
  useLayoutEffect(() => {
    if (chatId && chatProvider && asked !== undefined) noteModel(tab.id, chatProvider, asked);
  }, [chatId, chatProvider, asked, tab.id, noteModel]);
  const inTerminal = chatMode ? undefined : runningSession(sessions, providerId, worktree);
  const modelId = inTerminal
    ? (inTerminal.model ?? null)
    : alive && asked === undefined
      ? // A daemon from before models: the chat is on its harness's default.
        null
      : modelFor(tab.id, providerId, { models, picked, pickedModel }, !alive);
  /** What the selector says: the model, or the harness when the model is its default. */
  const selected = modelId === null ? name : modelName(models, providerId, modelId);

  // What its sub-agents say is shown with each of them, not in the chat.
  const every = transcript?.items;
  const items = useMemo(() => mainItems(every ?? []), [every]);
  /** The sub-agent on show in place of the chat, after a click on it. */
  const subId = useSubagentView((state) => (chatId ? state.open[chatId] : undefined));
  const sub = useMemo(() => (every && subId ? subagentView(every, subId) : null), [every, subId]);
  const userCount = useMemo(
    () => items.reduce((count, item) => count + (item.type === "user" ? 1 : 0), 0),
    [items],
  );
  const pendingShown = pending !== null && userCount <= pending.after;
  useEffect(() => {
    if (pending !== null && !pendingShown) setPending(null);
  }, [pending, pendingShown]);

  // The mode switch. A running chat's mode is the daemon's; it is kept here
  // too, so a press shows at once and the next chat of this tab starts in it.
  const [mode, setMode] = useState<ChatMode>(DEFAULT_CHAT_MODE);
  const liveMode = alive ? session?.mode : undefined;
  useEffect(() => {
    if (liveMode) setMode(liveMode);
  }, [liveMode]);
  // A running chat without a mode: its provider has none, or the daemon is older.
  const hasModes = chatMode && worktree !== null && (alive ? liveMode != null : true);
  const cycleMode = () => {
    if (!hasModes) return;
    const next = nextChatMode(mode);
    setMode(next);
    if (!session || !alive) return;
    setError(null);
    setChatMode(session.id, next).catch((cause: unknown) => {
      setMode(session.mode ?? DEFAULT_CHAT_MODE);
      setError(message(cause));
    });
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
  ]);

  const turn = session?.status === "working" || session?.status === "needs";
  const busy = turn || pendingShown;
  const last = items[items.length - 1];
  const thinking =
    pendingShown ||
    (session?.status === "working" &&
      !(last?.type === "tool" && last.status === "running") &&
      !(last?.type === "assistant" && last.streaming && last.text !== ""));
  /** A call of the sub-agent on show is running: its row says that it works. */
  const subLast = sub?.items[sub.items.length - 1];
  const subBusy = subLast?.type === "tool" && subLast.status === "running";
  const ended = session?.status === "done" || session?.status === "failed";
  const status =
    session && turn ? session.status : pendingShown ? "working" : ended ? "done" : "idle";
  const ready = worktree !== null && !loading;
  const canSend = ready && !busy && text.trim() !== "";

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
  const matches = useMemo(
    () => (slashWanted ? matchCommands(slashCommands(listed), slash ?? "") : []),
    [slashWanted, listed, slash],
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
        ? (slashCommands(listed).find((command) =>
            [command.name, ...command.aliases].some((name) => name.toLowerCase() === argument.name),
          ) ?? null)
        : null,
    [choiceWanted, argument, listed],
  );
  const ofModel = argued?.name === "model";
  const choices = useMemo(() => {
    if (!argued || !argument) return [];
    const all = ofModel
      ? modelChoices(models, providerId, modelId)
      : hintChoices(argued.argument_hint);
    return matchChoices(all, argument.arg);
  }, [argued, argument, ofModel, models, providerId, modelId]);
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
    if (focused && chatMode) input.current?.focus({ preventScroll: true });
  }, [focused, chatMode, paneId]);

  /** Sends one message now: to the running chat, else as the first of a new one. True when it went. */
  const send = async (value: string): Promise<boolean> => {
    if (!worktree) return false;
    // The message goes to the agent itself: back to where its answer comes.
    if (session) closeSubagent(session.id);
    setError(null);
    setSent((count) => count + 1);
    try {
      if (session?.running) {
        setPending({ text: value, after: userCount });
        await sendChatMessage(session.id, value);
      } else {
        // The first message starts the chat. So does one after the agent has gone.
        clear();
        setPending({ text: value, after: 0 });
        // In a workspace with no worktree yet the agent is asked to make one.
        const draft = workspace?.draft ? workspace.id : null;
        const started = await startChat({
          provider: providerId,
          worktree,
          prompt: value,
          ...(hasModes ? { mode } : {}),
          ...(draft ? { make_worktree: true } : {}),
          ...(modelId ? { model: modelId } : {}),
        });
        // Before the tab is bound to it: in a draft only the draft's own chats show.
        if (draft) useWorkspace.getState().noteDraftChat(draft, started.id);
        noteChat(started);
        updateTab(tab.id, { ref: started.id });
      }
      return true;
    } catch (cause) {
      setPending(null);
      setText((current) => current || value);
      setError(message(cause));
      return false;
    }
  };

  /**
   * Enter. With the agent idle the message goes at once. While it works the
   * message waits in the queue for the turn to end; `now` (Control+Enter)
   * puts it first and stops the turn, so it goes as soon as the agent lets go.
   */
  const submit = async (now = false, typed?: string) => {
    const value = (typed ?? text).trim();
    if (!ready || value === "") return;
    // The app's own commands act on the tab at once and are never sent.
    if (appCommand(value)) {
      setText("");
      newChat();
      return;
    }
    setHeld(false);
    if (!busy && queue.length === 0) {
      setText("");
      await send(value);
      return;
    }
    setText("");
    setError(null);
    const entry = { id: ++queued.current, text: value };
    setQueue((current) => (now ? [entry, ...current] : [...current, entry]));
    if (now && turn && session) {
      interruptChat(session.id).catch((cause: unknown) => setError(message(cause)));
    }
  };

  // The turn is over: the oldest queued message goes, then the next after its turn.
  const next = queue[0];
  const sendNext = useRef(send);
  sendNext.current = send;
  useEffect(() => {
    if (!next || busy || !ready || held) return;
    setQueue((current) => current.filter((entry) => entry.id !== next.id));
    void sendNext.current(next.text).then((went) => {
      if (!went) setHeld(true);
    });
  }, [next, busy, ready, held]);

  /**
   * `/clear`: the tab is an empty chat again, with the same harness. The chat
   * it showed stays on the daemon; its agent is stopped unless it is in the
   * middle of a turn, which it finishes.
   */
  const newChat = () => {
    setError(null);
    setPending(null);
    setQueue([]);
    setHeld(false);
    if (!session || !worktree) return;
    // Already gone is as good as stopped.
    if (session.running && !turn) stopChat(session.id).catch(() => {});
    setFresh(tab.id, worktree, true);
    updateTab(tab.id, { ref: undefined });
  };

  /**
   * A row of the slash menu was chosen. `complete` (Tab) writes its name
   * into the text bar for its arguments to follow; otherwise it runs, unless
   * it cannot do without arguments.
   */
  const pickSlash = (command: SlashCommand, complete: boolean, now = false) => {
    if (complete || needsArguments(command)) {
      setText(`/${command.name} `);
      input.current?.focus({ preventScroll: true });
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
      if (busy) {
        setError("The model can be changed when the agent is done.");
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

  const stopTurn = () => {
    if (!session) return;
    interruptChat(session.id).catch((cause: unknown) => setError(message(cause)));
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (chosen && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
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
        pickSlash(chosen, event.key === "Tab", event.ctrlKey || event.metaKey);
        return;
      }
    }
    if (choosing && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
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
    if (event.key === "Tab" && event.shiftKey && hasModes) {
      event.preventDefault();
      cycleMode();
      return;
    }
    if (event.key !== "Enter" || event.shiftKey) return;
    // The Return that picks a word while typing Japanese or Chinese. Safari
    // reports it as not composing, with key code 229.
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    event.preventDefault();
    // Control+Enter (Command+Enter too) does not wait for the agent to finish.
    void submit(event.ctrlKey || event.metaKey);
  };

  /**
   * A file dropped or pasted into the message goes in as its path, which is
   * how the agent is given a file: it reads the path with its own tools. The
   * daemon keeps the file first, so the path is one the agent can read.
   */
  const addFiles = (files: File[]) => {
    if (files.length === 0) return;
    const node = input.current;
    const at = node ? { start: node.selectionStart, end: node.selectionEnd } : null;
    setError(null);
    keepFiles(files)
      .then((kept) => {
        // In quotes when it has a space, so the agent reads it as one path.
        const paths = kept
          .map((file) => (/\s/.test(file.path) ? `"${file.path}"` : file.path))
          .join(" ");
        setText((current) => {
          const start = Math.min(at?.start ?? current.length, current.length);
          const end = Math.min(at?.end ?? current.length, current.length);
          const before = current.slice(0, start);
          const lead = before && !/\s$/.test(before) ? " " : "";
          return `${before}${lead}${paths} ${current.slice(end)}`;
        });
        input.current?.focus({ preventScroll: true });
      })
      .catch((cause: unknown) => setError(dropFailure(cause)));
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
    addFiles(filesOf(event.dataTransfer));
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
    (item: PermissionItem, decision: PermissionDecision) => {
      if (!session) return;
      setError(null);
      answerPermission(session.id, item.request_id, decision).catch((cause: unknown) => {
        // Answered in another window, or withdrawn: the transcript already says so.
        if (cause instanceof DaemonError && cause.code === "not_found") return;
        setError(message(cause));
      });
    },
    [session],
  );

  const pickModel = (next: ProviderModels, model: AgentModel | null) => {
    const id = model?.id ?? null;
    pick(tab.id, next.provider, id);
    if (next.provider !== providerId) {
      if (!session || !worktree) return;
      // A chat keeps its harness: another one means a new, empty chat.
      setFresh(tab.id, worktree, true);
      updateTab(tab.id, { ref: undefined });
      return;
    }
    // Another model of the same harness. A chat that has ended, or none: the
    // next one starts with it. A chat that runs changes its model in place.
    if (!session || !alive) return;
    setError(null);
    setChatModel(session.id, id)
      .then(noteChat)
      .catch((cause: unknown) => {
        pick(tab.id, session.provider, session.requested_model ?? null);
        setError(message(cause));
      });
  };

  // The menu's item had the focus and goes away with it: typing goes on in the text bar.
  const focusInput = () => input.current?.focus({ preventScroll: true });

  const current = { provider: providerId, model: modelId };

  const foot = useRef<HTMLDivElement>(null);
  const underTray = useUnderTray(foot);

  return (
    <div
      className={focus ? "ag-root ag-focus" : "ag-root"}
      data-solo={solo}
      data-corner={corner}
      data-visible={visible}
      data-mode={chatMode ? "chat" : "terminal"}
    >
      <div className="ag-body" data-sub={sub ? "true" : undefined}>
        {chatMode ? (
          // Stays under a sub-agent's view, so the reader comes back to the same place.
          <Transcript
            key={layer.count}
            paneId={paneId}
            items={items}
            loaded={transcript !== null}
            loading={loading}
            pending={pendingShown && pending ? pending.text : null}
            thinking={thinking}
            error={error}
            harness={name}
            visible={visible && !sub}
            sent={sent}
            entering={layer.count > 0}
            root={session?.worktree ?? worktree}
            onAnswer={answer}
            onAgent={session ? (id) => showSubagent(session.id, id) : undefined}
          />
        ) : provider ? (
          <TerminalAgent
            provider={provider}
            model={modelId}
            worktree={worktree}
            visible={visible}
            focused={focused}
          />
        ) : null}
        {chatMode && sub && session ? (
          <Transcript
            key={`${layer.count}:${sub.agent.id}`}
            paneId={paneId}
            label={`${sub.agent.name} sub-agent`}
            head={
              <div className="ag-subhead" data-status={sub.agent.status}>
                <button
                  type="button"
                  className="ag-back"
                  aria-label={`Back to ${name}`}
                  onClick={() => closeSubagent(session.id)}
                >
                  <ChevronLeft size={14} aria-hidden="true" />
                  <span>{name}</span>
                </button>
                <span className="ag-subhead-dot" aria-hidden="true" />
                <span className="ag-subhead-name">{sub.agent.name}</span>
                {sub.agent.description ? (
                  <span className="ag-subhead-what" title={sub.agent.description}>
                    {sub.agent.description}
                  </span>
                ) : null}
              </div>
            }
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
          />
        ) : null}
      </div>
      <div className="ag-foot" ref={foot} data-under-tray={underTray || undefined}>
        {chatMode && queue.length > 0 ? (
          <ul className="ag-queue" aria-label="Queued messages">
            {queue.map((entry) => (
              <li key={entry.id} className="ag-queued">
                <span className="ag-queued-tag">Queued</span>
                <span className="ag-queued-text">{entry.text}</span>
                <button
                  type="button"
                  className="ag-queued-x"
                  aria-label={`Remove queued message: ${entry.text}`}
                  onClick={() => setQueue((current) => current.filter((other) => other !== entry))}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="ag-row">
          <div className="ag-selwrap">
            <button
              type="button"
              className="ag-sel"
              aria-haspopup="menu"
              aria-expanded={menuOpen && solo}
              aria-label={`Agent model: ${name}, ${modelId === null ? "Default" : selected}`}
              data-ag-menu={tab.id}
              tabIndex={solo ? undefined : -1}
              onClick={() => toggleMenu(tab.id)}
            >
              <span className="ag-sel-dot" data-status={status} />
              <span className="ag-sel-name">{selected}</span>
              <ChevronDown size={12} aria-hidden="true" />
            </button>
            {solo ? (
              <ModelMenu
                tabId={tab.id}
                placement="up"
                current={current}
                canChange={!busy}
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
                data-mode={mode}
                aria-label={`Mode: ${chatModeName(mode)}`}
                title={`${chatModeDoes(mode)}. ${formatShortcut(MODE_SHORTCUT)} or ${formatShortcut("Shift+Tab")} changes it.`}
                onClick={cycleMode}
              >
                <span className="ag-mode-dot" aria-hidden="true" />
                {chatModeName(mode)}
              </button>
            ) : null}
            {worktree && chatMode ? (
              <StatusPills
                worktree={worktree}
                {...(session ? { sessionId: session.id } : {})}
                {...(session?.model ? { model: { id: session.model } } : {})}
                {...(session && session.cost_usd !== null
                  ? { extra: { cost: { total_cost_usd: session.cost_usd } } }
                  : {})}
              />
            ) : null}
          </div>
        </div>
        {chatMode ? (
          // A press on the bar's padding goes to its text field.
          // biome-ignore lint/a11y/noStaticElementInteractions: a drop target around the text field, which is the control
          <div
            className="ag-bar"
            data-dropping={dropping || undefined}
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
            {chosen ? (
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
            ) : null}
            <textarea
              ref={input}
              className="ag-input"
              rows={1}
              value={text}
              placeholder={turn ? "Queue a message" : "Ask anything"}
              title={
                turn
                  ? `Enter queues it for when the agent is done. ${formatShortcut("Ctrl+Enter")} stops the agent and sends it now.`
                  : undefined
              }
              aria-label="Message"
              aria-autocomplete="list"
              aria-controls={chosen || choosing ? slashId : undefined}
              aria-activedescendant={
                chosen
                  ? slashOptionId(slashId, slashIndex)
                  : choosing && choiceIndex >= 0
                    ? slashOptionId(slashId, choiceIndex)
                    : undefined
              }
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
              onFocus={() => setFocus(true)}
              onBlur={() => setFocus(false)}
            />
            {turn ? (
              <button
                type="button"
                className="ag-send"
                data-working="true"
                aria-label="Stop"
                onClick={stopTurn}
              >
                <ArrowUp size={14} aria-hidden="true" />
                <span className="ag-send-stop" />
              </button>
            ) : (
              <button
                type="button"
                className="ag-send"
                data-working={pendingShown}
                aria-label="Send"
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
      {solo ? null : (
        <ModelMenu
          tabId={tab.id}
          placement="down"
          current={current}
          canChange={!busy}
          onPick={pickModel}
          onDone={focusInput}
        />
      )}
    </div>
  );
}
