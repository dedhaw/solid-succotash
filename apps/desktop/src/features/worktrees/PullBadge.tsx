/**
 * The pull request of a worktree's branch, small: a mark for its state,
 * coloured by how it is going, and its number. The sidebar's workspace rows
 * and the Worktrees settings page both draw it.
 */
import { GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft } from "lucide-react";
import type { PullRequest } from "./api";
import { describePull, type PullIcon } from "./pulls";
import "./pulls.css";

const ICONS: Record<PullIcon, typeof GitPullRequest> = {
  open: GitPullRequest,
  draft: GitPullRequestDraft,
  merged: GitMerge,
  closed: GitPullRequestClosed,
};

/** The mark alone, for a place that carries its own label (a button). */
export function PullIconMark({ pull, size = 11 }: { pull: PullRequest; size?: number }) {
  const Icon = ICONS[describePull(pull).icon];
  return <Icon size={size} strokeWidth={1.8} aria-hidden="true" />;
}

/**
 * "#108" with its mark. Not interactive, so it can sit inside a button; what
 * it says is also there for a screen reader (", pull request #108, checks
 * passing").
 */
export function PullBadge({ pull, className }: { pull: PullRequest; className?: string }) {
  const { tone, label, status } = describePull(pull);
  return (
    <span className={className ? `wt-pr ${className}` : "wt-pr"} data-tone={tone}>
      <PullIconMark pull={pull} />
      <span className="wt-pr-n" aria-hidden="true">
        {label}
      </span>
      <span className="sr-only">
        , pull request {label}, {status}
      </span>
    </span>
  );
}
