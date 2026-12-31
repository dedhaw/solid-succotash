/**
 * A sub-agent's own view: what it was asked, what it says and what it calls,
 * read out of its chat's transcript. A click on a sub-agent (its row in the
 * transcript, or in Environment > Agents) opens it in the chat's agent tab.
 *
 *     showSubagent(chat.id, item.id);            // open it
 *     const open = useSubagentView((state) => state.open[chat.id]);
 *     const view = open ? subagentView(transcript.items, open) : null;
 *     // view.items goes to <Transcript>; mainItems(items) is the chat itself.
 */
import { create } from "zustand";
import type { ChatItem, PermissionItem, SubagentItem, ToolItem, WorkflowItem } from "./chat";

interface SubagentViewState {
  /** What is on show, by chat id: the id of a `subagent` or `workflow` item. */
  open: Record<string, string>;
}

export const useSubagentView = create<SubagentViewState>(() => ({ open: {} }));

/** Shows a sub-agent in its chat's tab. */
export function showSubagent(chatId: string, itemId: string): void {
  useSubagentView.setState((state) =>
    state.open[chatId] === itemId ? state : { open: { ...state.open, [chatId]: itemId } },
  );
}

/** Back to the chat itself. */
export function closeSubagent(chatId: string): void {
  useSubagentView.setState((state) => {
    if (!(chatId in state.open)) return state;
    const { [chatId]: _, ...open } = state.open;
    return { open };
  });
}

/**
 * True if `item` is a call that `request` asks to allow: one it names, or,
 * when it names none, one of the same tool for the same thing.
 */
export function isCallOf(request: PermissionItem, item: ChatItem): item is ToolItem {
  if (item.type !== "tool") return false;
  if (request.calls?.length) return request.calls.includes(item.id);
  return item.tool === request.tool && item.target === request.target;
}

/** The chat without what its sub-agents said: that is shown with each of them. */
export function mainItems(items: ChatItem[]): ChatItem[] {
  if (!items.some((item) => item.type === "assistant" && item.subagent)) return items;
  return items.filter((item) => !(item.type === "assistant" && item.subagent));
}

export interface SubagentView {
  agent: SubagentItem;
  /**
   * Its transcript: the task as a message, then its words and its calls in
   * the order they came, then how it ended.
   */
  items: ChatItem[];
}

/**
 * An item as the sub-agent's own view has it: by the agent on show, so a
 * plain row. The same object each time, so a row is not drawn again for it.
 */
const owned = new WeakMap<ChatItem, ChatItem>();
function own(item: ToolItem | SubagentItem): ChatItem {
  let mine = owned.get(item);
  if (!mine) {
    if (item.type === "tool") mine = { ...item, subagent: null };
    else {
      const { subagent: _, ...rest } = item;
      mine = rest;
    }
    owned.set(item, mine);
  }
  return mine;
}

/** The workflow on show, when what is on show is one. */
export function workflowShown(items: ChatItem[], id: string): WorkflowItem | null {
  const item = items.find((each) => each.id === id);
  return item?.type === "workflow" ? item : null;
}

/** The transcript of one sub-agent. Null when the chat no longer has its item. */
export function subagentView(items: ChatItem[], id: string): SubagentView | null {
  const agent = items.find((item) => item.id === id);
  if (agent?.type !== "subagent") return null;
  const out: ChatItem[] = [];
  const prompt = agent.prompt?.trim() || agent.description?.trim();
  if (prompt) out.push({ id: `${id}:task`, at_ms: agent.at_ms, type: "user", text: prompt });
  /** The sub-agent, and those it started, and those they started. */
  const inside = new Set([id]);
  for (const [index, item] of items.entries()) {
    if (item.type === "assistant" && item.subagent === id) out.push(item);
    else if (item.type === "tool" || item.type === "subagent") {
      if (!item.subagent || !inside.has(item.subagent)) continue;
      if (item.type === "subagent") inside.add(item.id);
      // Its own calls are plain rows here; those of a sub-agent it started stay under that one.
      out.push(item.subagent === id ? own(item) : item);
    } else if (item.type === "permission") {
      // A request follows the call it is about: the nearest one for the same thing.
      for (let at = index - 1; at >= 0; at -= 1) {
        const call = items[at];
        if (!call || !isCallOf(item, call)) continue;
        if (call.subagent && inside.has(call.subagent)) out.push(item);
        break;
      }
    }
  }
  if (agent.status === "done") {
    out.push({
      id: `${id}:end`,
      at_ms: agent.at_ms,
      type: "result",
      ok: true,
      interrupted: false,
      error: null,
      duration_ms: null,
    });
  } else if (agent.status !== "running") {
    out.push({
      id: `${id}:end`,
      at_ms: agent.at_ms,
      type: "error",
      message: agent.status === "denied" ? "It was not allowed to run." : "It did not finish.",
    });
  }
  return { agent, items: out };
}
