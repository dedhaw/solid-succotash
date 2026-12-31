/**
 * "New terminal in worktree…" and "New agent in worktree…": in a workspace
 * that holds several worktrees, a new tab in a worktree other than the
 * current one, chosen from a palette list of the selected workspace's
 * worktrees. Hidden while it holds one.
 */
import {
  type Command,
  openPalette,
  type PaletteMode,
  rank,
  useCommands,
  usePaletteMode,
} from "../commands";
import { useShell } from "../store";
import {
  samePath,
  selectWorkspace,
  useWorkspace,
  type WorkspaceWorktree,
} from "../workspace/store";

/** What the palette's input starts with while it lists worktrees for a new terminal. */
export const TERMINAL_IN_PREFIX = "@terminal ";
/** What the palette's input starts with while it lists worktrees for a new agent tab. */
export const AGENT_IN_PREFIX = "@agent ";

/** The selected workspace's worktrees, when it holds more than one; else none. */
function choices(): {
  workspaceId: string;
  current: string;
  worktrees: WorkspaceWorktree[];
} | null {
  const workspace = selectWorkspace(useWorkspace.getState());
  if (!workspace || workspace.draft || workspace.worktrees.length < 2) return null;
  return { workspaceId: workspace.id, current: workspace.path, worktrees: workspace.worktrees };
}

/** Opens a new tab of `kind` in the worktree at `path` of the selected workspace. */
export function openInWorktree(kind: "term" | "agent", path: string): void {
  const state = useWorkspace.getState();
  useShell.getState().dismissWelcome();
  if (kind === "agent") state.openTab("agent", { ws: state.workspaceId, fresh: true, wt: path });
  else state.openTab("term", { fresh: true, wt: path });
}

function worktreeMode(
  id: string,
  prefix: string,
  kind: "term" | "agent",
  what: string,
): PaletteMode {
  return {
    id,
    prefix,
    placeholder: `New ${what} in worktree: pick a branch`,
    empty: "No matching worktree.",
    search: (query) => {
      const found = choices();
      if (!found) return [];
      return rank(found.worktrees, query, (worktree) => [worktree.branch, worktree.path]).map(
        (worktree) => ({
          id: `${id}:${worktree.path}`,
          title: worktree.branch,
          detail: samePath(worktree.path, found.current)
            ? "current"
            : (worktree.path.split(/[\\/]/).filter(Boolean).pop() ?? worktree.path),
          run: () => openInWorktree(kind, worktree.path),
        }),
      );
    },
  };
}

export const terminalInMode = worktreeMode("terminal-in", TERMINAL_IN_PREFIX, "term", "terminal");
export const agentInMode = worktreeMode("agent-in", AGENT_IN_PREFIX, "agent", "agent");

export function WorktreeCommands() {
  usePaletteMode(terminalInMode);
  usePaletteMode(agentInMode);
  const several = useWorkspace((state) => {
    const workspace = selectWorkspace(state);
    return workspace !== undefined && !workspace.draft && workspace.worktrees.length > 1;
  });
  const commands: Command[] = [
    {
      id: "terminal.newInWorktree",
      title: "New terminal in worktree…",
      group: "Terminal",
      keywords: ["shell", "console", "open", "tab", "branch"],
      enabled: several,
      run: () => openPalette(TERMINAL_IN_PREFIX),
    },
    {
      id: "agents.newInWorktree",
      title: "New agent in worktree…",
      group: "Agents",
      keywords: ["chat", "conversation", "open", "tab", "branch"],
      enabled: several,
      run: () => openPalette(AGENT_IN_PREFIX),
    },
  ];
  useCommands(commands);
  return null;
}
