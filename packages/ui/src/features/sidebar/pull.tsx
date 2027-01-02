/**
 * The pull request of a workspace's branch, in the sidebar: the row's hover
 * button, and the palette commands that open it or hand what GitHub says about
 * it to an agent (features/worktrees/PullFeedback.tsx). The badge itself is
 * features/worktrees/PullBadge.tsx.
 */
import { MessageSquareText, Wrench } from "lucide-react";
import type { Command } from "../../app/commands";
import { useSelectedWorkspace, type Workspace } from "../../app/workspace/store";
import type { PullRequest } from "../worktrees/api";
import {
  askFeedback,
  FEEDBACK_LABEL,
  type FeedbackKind,
  feedbackKinds,
} from "../worktrees/feedback";
import { PullIconMark } from "../worktrees/PullBadge";
import { describePull, openPull, pullLink, usePull } from "../worktrees/pulls";
import { RowMenu, type RowMenuItem } from "./RowMenu";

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
  // The row says a title read from the branch: the branch itself is here.
  if (!workspace.draft && workspace.worktrees.length < 2 && workspace.branch !== workspace.name) {
    lines.push(`Branch ${workspace.branch}`);
  }
  if (opener) lines.push(`Opened by ${opener}`);
  if (pull) lines.push(`Pull request ${describePull(pull).words}`);
  return lines.join("\n");
}

const FEEDBACK_ICON: Record<FeedbackKind, typeof Wrench> = {
  checks: Wrench,
  comments: MessageSquareText,
};

/** What can be done about a pull request: open it and, while it is open, hand what it says to an agent. */
export function pullItems(pull: PullRequest, worktree: string, open: string): RowMenuItem[] {
  return [
    {
      key: "open",
      icon: <PullIconMark pull={pull} size={13} />,
      label: open,
      run: () => openPull(pull),
    },
    ...feedbackKinds(pull).map((kind) => {
      const Icon = FEEDBACK_ICON[kind];
      return {
        key: kind,
        icon: <Icon size={13} strokeWidth={1.7} aria-hidden="true" />,
        label: FEEDBACK_LABEL[kind],
        run: () => askFeedback({ worktree, pull, kind }),
      };
    }),
  ];
}

/**
 * The hover button of a workspace row for its pull request. While that is open:
 * a menu to open it, or to hand its failed checks or comments to an agent.
 * Afterwards it opens it.
 */
export function PullAction({
  pull,
  branch,
  worktree,
}: {
  pull: PullRequest;
  branch: string;
  worktree: string;
}) {
  const { label, status } = describePull(pull);
  if (feedbackKinds(pull).length > 0) {
    return (
      <RowMenu
        label={`Pull request ${label} of ${branch}`}
        title={`Pull request ${label} (${status})`}
        menuLabel={`Pull request ${label}`}
        icon={<PullIconMark pull={pull} size={13} />}
        items={pullItems(pull, worktree, "Open on GitHub")}
      />
    );
  }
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

/**
 * "Open pull request", "Fix failing checks" and "Address comments", for the
 * selected workspace while its branch has a pull request they fit.
 */
export function usePullCommands(): Command[] {
  const selected = useSelectedWorkspace();
  // A draft stands on the main worktree's path and has no branch of its own.
  const pull = usePull(selected && !selected.draft ? selected.path : null);
  if (!selected || !pull || pullLink(pull) === null) return [];
  const { label, status } = describePull(pull);
  const worktree = selected.path;
  return [
    {
      id: "workspace.openPull",
      title: pullCommandTitle(pull),
      group: "Workspace",
      keywords: ["pr", "github", "review", "merge", "checks", status, selected.branch],
      run: () => openPull(pull),
    },
    ...feedbackKinds(pull).map((kind) => ({
      id: kind === "checks" ? "workspace.fixChecks" : "workspace.addressComments",
      title: `${kind === "checks" ? "Fix failing checks of" : "Address comments on"} pull request ${label}`,
      group: "Workspace",
      keywords: ["pr", "github", "review", "ci", "log", "agent", selected.branch],
      run: () => askFeedback({ worktree, pull, kind }),
    })),
  ];
}
