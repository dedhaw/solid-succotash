/**
 * Puts text another part of the app wrote in the text bar of an agent tab.
 * The person reads it there and sends it: nothing here sends. See
 * docs/features/agents.md, "Text put in the text bar", and ADR-015 for text
 * that somebody else wrote.
 */
import { findTab, type Tab } from "../../app/workspace/model";
import {
  agentsOf,
  chatsOf,
  everyPane,
  everyTab,
  samePath,
  showTab,
  tabRoot,
  tabWorkspace,
  useWorkspace,
  workspaceOfPath,
} from "../../app/workspace/store";
import { harnessFor, useAgentData } from "./agentData";
import { providerSupportsChat } from "./chat";
import { holdsQuote, isCommand, QUOTED } from "./composer";
import { draftKey, draftOf, editDraft } from "./drafts";

type State = ReturnType<typeof useWorkspace.getState>;
type Data = ReturnType<typeof useAgentData.getState>;

const canChat = (data: Data, id: string): boolean =>
  data.providers?.some((provider) => provider.id === id && providerSupportsChat(provider)) === true;

/**
 * An agent tab has a text bar for certain: it shows a chat of its workspace,
 * or none yet and its harness can chat (`chatMode`, AgentView.tsx). A harness
 * that cannot runs in a terminal, and what is put in the tab's draft is seen
 * nowhere. False while the lists that say so have not come.
 */
export function hasTextBar(state: State, data: Data, tab: Tab): boolean {
  const { chats, sessions } = data;
  const workspace = tabWorkspace(state, tab);
  if (!workspace || chats === null || sessions === null) return false;
  const chat = chats.find((each) => each.id === tab.ref);
  if (chat) return chatsOf(workspace, [chat]).length > 0;
  if (sessions.some((session) => session.id === tab.ref)) return false;
  if (!canChat(data, harnessFor(tab.id, data, workspace.harness))) return false;
  if (tab.ws) return true;
  // A tab that follows its stage takes up a terminal agent no tab shows (`agentForTab`).
  const shown = new Set(everyTab(state).map((each) => each.ref));
  return !agentsOf(workspace, { chats: [], sessions }).sessions.some(
    (session) => session.status === "running" && !shown.has(session.id),
  );
}

/** The agent tabs that work in a worktree and have a text bar, the ones in front in their pane first. */
export function agentTabsOf(state: State, data: Data, worktree: string): Tab[] {
  const found = everyPane(state).flatMap((pane) =>
    pane.tabs
      .filter((tab) => {
        const root = tab.kind === "agent" ? tabRoot(state, tab) : null;
        return root !== null && samePath(root, worktree) && hasTextBar(state, data, tab);
      })
      .map((tab) => ({ tab, front: pane.active === tab.id })),
  );
  return [...found.filter((each) => each.front), ...found.filter((each) => !each.front)].map(
    (each) => each.tab,
  );
}

/**
 * The harness of a new agent tab for such text: the one a new tab would have
 * if it can chat, else the first that can. Null: none can, or it is not known.
 */
export function chatHarness(data: Data): string | null {
  const usual = harnessFor("", data);
  if (canChat(data, usual)) return usual;
  const others = data.models
    ? data.models.map((entry) => entry.provider)
    : (data.providers ?? []).filter((each) => each.installed).map((each) => each.id);
  return others.find((id) => canChat(data, id)) ?? null;
}

/** A new agent tab in the worktree, with a harness that can chat. Null when there can be none. */
function newTabIn(worktree: string): Tab | null {
  const workspace = workspaceOfPath(worktree);
  const harness = chatHarness(useAgentData.getState());
  if (!workspace || harness === null) return null;
  if (useWorkspace.getState().workspaceId !== workspace.id) {
    useWorkspace.getState().selectWorkspace(workspace.id);
  }
  const known = new Set(everyTab(useWorkspace.getState()).map((tab) => tab.id));
  useWorkspace.getState().openTab("agent", { ws: workspace.id, wt: worktree, fresh: true });
  const tab = findTab(useWorkspace.getState(), (each) => !known.has(each.id))?.tab;
  if (!tab) return null;
  // For this tab only: the harness the person picked last stays the last pick.
  useAgentData.setState((data) => ({ picked: { ...data.picked, [tab.id]: harness } }));
  return tab;
}

/** What became of the text: only "done" put it anywhere. */
export type PutText = "done" | "no text bar" | "busy" | "command";

/**
 * Puts `text` in the text bar of an agent tab, after what is there, and shows
 * the tab: the person sends the message. `tabId` null: a new agent tab. It is
 * "done" only when a text bar shows it, "busy" while a queued message is
 * being changed in that one, and "command" when that one holds a command:
 * what comes after a `!` is run, so the text would be too.
 *
 * Others may have written the text, so whatever the caller passes, it has a
 * quote in it that keeps it from being run later (`holdsQuote`), and it names
 * no file to be read (`withoutMentions`).
 */
export function putInTextBar(worktree: string, tabId: string | null, text: string): PutText {
  const tab =
    tabId === null
      ? newTabIn(worktree)
      : everyTab(useWorkspace.getState()).find((each) => each.id === tabId);
  const state = useWorkspace.getState();
  const workspace = tab ? tabWorkspace(state, tab) : undefined;
  if (!tab || !workspace || !hasTextBar(state, useAgentData.getState(), tab)) return "no text bar";
  const key = draftKey(tab.id, workspace.id);
  if (draftOf(key).editing) return "busy";
  if (isCommand(draftOf(key).text)) return "command";
  const put = withoutMentions(holdsQuote(text) ? text : fenced(text, "text"));
  if (!showTab(tab.id)) return "no text bar";
  editDraft(key, (draft) => ({
    ...draft,
    text: draft.text.trim() === "" ? put : `${draft.text.trimEnd()}\n\n${put}`,
  }));
  return "done";
}

/**
 * `text` with a backslash before each `@` that could name a file. Claude Code
 * puts the file `@path` names in the message, from anywhere on the disk, also
 * when it stands in a fence. The `@` in an e-mail address names none.
 */
export function withoutMentions(text: string): string {
  return text.replace(/(^|[^\w.%+\\@-])@/g, "$1\\@");
}

/** `text` in a fence longer than any run of backticks it holds, or it could end the fence itself. */
export function fenced(text: string, language: string): string {
  const runs = text.match(/`+/g) ?? [];
  const fence = "`".repeat(Math.max(3, ...runs.map((run) => run.length + 1)));
  return `${fence}${language} ${QUOTED}\n${text}\n${fence}`;
}
