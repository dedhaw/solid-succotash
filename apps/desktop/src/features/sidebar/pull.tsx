/**
 * The pull request of a workspace's branch, in the sidebar: the row's hover
 * button and the palette command that open it. The badge itself is
 * features/worktrees/PullBadge.tsx.
 */
import type { Command } from "../../app/commands";
import { useSelectedWorkspace, type Workspace } from "../../app/workspace/store";
import type { PullRequest } from "../worktrees/api";
import { PullIconMark } from "../worktrees/PullBadge";
import { describePull, openPull, usePull } from "../worktrees/pulls";

/** What a row's tooltip says, with its pull request on a line of its own. */
export function rowTitle(
  workspace: Workspace,
  opener: string | null,
  pull: PullRequest | undefined,
): string {
  const lines = [workspace.path];
  if (opener) lines.push(`Opened by ${opener}`);
  if (pull) lines.push(describePull(pull).words);
  return lines.join("\n");
}

/** The hover button of a workspace row that opens its pull request. */
export function PullAction({ pull, branch }: { pull: PullRequest; branch: string }) {
  const { label, status } = describePull(pull);
  return (
    <button
      type="button"
      className="ws-iconbtn sb-act"
      aria-label={`Open pull request ${label} of ${branch}`}
      title={`Open pull request ${label} (${status})`}
      onClick={() => openPull(pull)}
    >
      <PullIconMark pull={pull} size={13} />
    </button>
  );
}

/** "Open pull request", for the selected workspace while its branch has one. */
export function usePullCommands(): Command[] {
  const selected = useSelectedWorkspace();
  // A draft stands on the main worktree's path and has no branch of its own.
  const pull = usePull(selected && !selected.draft ? selected.path : null);
  if (!selected || !pull) return [];
  const { label, status } = describePull(pull);
  return [
    {
      id: "workspace.openPull",
      title: `Open pull request ${label}: ${pull.title}`,
      group: "Workspace",
      keywords: ["pr", "github", "review", "merge", "checks", status, selected.branch],
      run: () => openPull(pull),
    },
  ];
}
