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
import type { ChatItem, SubagentItem } from "./chat";

interface SubagentViewState {
  /** The sub-agent on show, by chat id: the id of its `subagent` item. */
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

/** The transcript of one sub-agent. Null when the chat no longer has its item. */
export function subagentView(items: ChatItem[], id: string): SubagentView | null {
  const agent = items.find((item) => item.id === id);
  if (agent?.type !== "subagent") return null;
  const out: ChatItem[] = [];
  const prompt = agent.prompt?.trim() || agent.description?.trim();
  if (prompt) out.push({ id: `${id}:task`, at_ms: agent.at_ms, type: "user", text: prompt });
  for (const [index, item] of items.entries()) {
    if (item.type === "assistant" && item.subagent === id) out.push(item);
    // Its own calls are plain rows here, not rows under a sub-agent.
    else if (item.type === "tool" && item.subagent === id) out.push({ ...item, subagent: null });
    else if (item.type === "permission") {
      // A request follows the call it is about: the nearest one for the same thing.
      for (let at = index - 1; at >= 0; at -= 1) {
        const call = items[at];
        if (call?.type !== "tool" || call.tool !== item.tool || call.target !== item.target)
          continue;
        if (call.subagent === id) out.push(item);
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
