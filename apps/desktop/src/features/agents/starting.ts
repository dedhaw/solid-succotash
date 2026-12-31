/**
 * The agents this window's tabs are starting. The daemon announces a new chat
 * (or terminal session) before it answers the request that started it, so for
 * a moment it is an agent no tab shows, and a tab that follows the workspace
 * would take it up. Until the answer has come, one that may be the one being
 * started is held back from every other tab.
 *
 * Which one it is only the answer says. So an agent somebody starts elsewhere
 * (another window, the phone) in that same moment, in the same place and with
 * the same harness, waits too, and can be taken up once the answer is here.
 */
import { create } from "zustand";
import { samePath } from "../../app/workspace/store";

/** What a chat and a terminal session both say of themselves. */
interface Started {
  id: string;
  provider: string;
  worktree: string;
}

interface Start {
  tabId: string;
  provider: string;
  worktree: string;
  /** The agents there were before it: none of them is the one being started. */
  before: ReadonlySet<string>;
}

export const useStarting = create<{ starts: readonly Start[] }>(() => ({ starts: [] }));

/**
 * A tab asks for a new agent. `known`: the agents the lists hold now. Call the
 * result once the tab is bound to the agent, or the start has failed.
 */
export function beginStart(
  tabId: string,
  { provider, worktree }: { provider: string; worktree: string },
  known: readonly { id: string }[],
): () => void {
  const start: Start = {
    tabId,
    provider,
    worktree,
    before: new Set(known.map((agent) => agent.id)),
  };
  useStarting.setState(({ starts }) => ({ starts: [...starts, start] }));
  return () =>
    useStarting.setState(({ starts }) => ({ starts: starts.filter((other) => other !== start) }));
}

/** The agents of `list` that another tab than `tabId` may be starting right now. */
export function startingElsewhere(
  tabId: string,
  starts: readonly Start[],
  list: readonly Started[],
): string[] {
  const others = starts.filter((start) => start.tabId !== tabId);
  if (others.length === 0) return [];
  return list
    .filter((agent) =>
      others.some(
        (start) =>
          start.provider === agent.provider &&
          samePath(start.worktree, agent.worktree) &&
          !start.before.has(agent.id),
      ),
    )
    .map((agent) => agent.id);
}
