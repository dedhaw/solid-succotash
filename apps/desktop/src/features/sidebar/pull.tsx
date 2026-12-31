/**
 * The pull request of a workspace's branch, in the sidebar: the row's hover
 * button and the palette command that open it. The badge itself is
 * features/worktrees/PullBadge.tsx.
 */
import type { Command } from "../../app/commands";
import { useSelectedWorkspace, type Workspace } from "../../app/workspace/store";
import type { PullRequest } from "../worktrees/api";
import { PullIconMark } from "../worktrees/PullBadge";
import { describePull, openPull, pullLink, usePull } from "../worktrees/pulls";

/** How much of a pull request's title the palette shows. */
const TITLE_MAX = 80;

/**
 * What a row's tooltip says, with its pull request on a line of its own. The
 * row is a button named by what it shows (branch and status), so this is
 * also its description: where a screen reader hears of the pull request, once.
 */
export function rowTitle(
  workspace: Workspace,
  opener: string | null,
  pull: PullRequest | undefined,
): string {
  const lines = [workspace.path];
  if (opener) lines.push(`Opened by ${opener}`);
  if (pull) lines.push(`Pull request ${describePull(pull).words}`);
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

/** "Open pull request #108: Title", the title cut to a line the palette can show. */
export function pullCommandTitle(pull: PullRequest): string {
  const { label } = describePull(pull);
  const title = typeof pull.title === "string" ? pull.title.trim() : "";
  if (title === "") return `Open pull request ${label}`;
  const cut = title.length > TITLE_MAX ? `${title.slice(0, TITLE_MAX - 1).trimEnd()}…` : title;
  return `Open pull request ${label}: ${cut}`;
}

/** "Open pull request", for the selected workspace while its branch has one that can be opened. */
export function usePullCommands(): Command[] {
  const selected = useSelectedWorkspace();
  // A draft stands on the main worktree's path and has no branch of its own.
  const pull = usePull(selected && !selected.draft ? selected.path : null);
  if (!selected || !pull || pullLink(pull) === null) return [];
  const { status } = describePull(pull);
  return [
    {
      id: "workspace.openPull",
      title: pullCommandTitle(pull),
      group: "Workspace",
      keywords: ["pr", "github", "review", "merge", "checks", status, selected.branch],
      run: () => openPull(pull),
    },
  ];
}
