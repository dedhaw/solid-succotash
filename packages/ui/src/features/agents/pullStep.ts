/**
 * What a chat's agent is doing about a pull request (`ChatSession.pull_step`),
 * in words: it has a command running that waits for the checks, or merges; or
 * it was asked to monitor the pull request (`/monitor-pr`).
 *
 *     pullStepText(step); // "Monitoring #532 · 3 of 7 checks left · 1 failed"
 *     pullStepSaid(step); // "Monitoring #532 · 1 failed", for screen readers
 *     pullWait(step);     // "checks", for the sidebar's line
 *
 * A newer daemon may send a kind this app does not know: it is then only said
 * to work on the pull request.
 */
import type { PullStep, PullStepChecks } from "./chat";

const checksOf = (count: number) => (count === 1 ? "check" : "checks");

/** How a monitored pull request's checks ended. Null while some are left. */
function ended({ total, pending, failed }: PullStepChecks): string | null {
  if (pending > 0) return null;
  if (failed > 0) return `${failed} of ${total} ${checksOf(total)} failed`;
  return total === 1 ? "1 check passed" : `all ${total} checks passed`;
}

/** The counts, when there are any: a pull request without checks has none to tell of. */
const counted = (step: PullStep): PullStepChecks | null =>
  step.kind === "monitoring" && step.checks && step.checks.total > 0 ? step.checks : null;

/** What it does, without how the checks stand. */
function doing(step: PullStep): string {
  const pull = typeof step.number === "number" ? `#${step.number}` : null;
  switch (step.kind) {
    case "checks":
      return pull ? `Waiting on checks of ${pull}` : "Waiting on checks";
    case "merging":
      return `Merging ${pull ?? "a pull request"}`;
    case "monitoring":
      return `Monitoring ${pull ?? "the pull request"}`;
    default:
      return `Working on ${pull ?? "a pull request"}`;
  }
}

/** The whole note: what it does, how many checks are left and how many failed. */
export function pullStepText(step: PullStep): string {
  const checks = counted(step);
  if (!checks) return doing(step);
  const { total, pending, failed } = checks;
  const parts = [doing(step), ended(checks) ?? `${pending} of ${total} ${checksOf(total)} left`];
  if (pending > 0 && failed > 0) parts.push(`${failed} failed`);
  return parts.join(" · ");
}

/**
 * The note as a screen reader announces it: other words only when a check
 * fails or the last one is done, not each time one more passes.
 */
export function pullStepSaid(step: PullStep): string {
  const checks = counted(step);
  const news = checks && (ended(checks) ?? (checks.failed > 0 ? `${checks.failed} failed` : null));
  return news ? `${doing(step)} · ${news}` : doing(step);
}

/** What the note's tooltip says: where the app has this from. */
export function pullStepTitle(step: PullStep): string {
  switch (step.kind) {
    case "checks":
      return "The agent is running a command that waits for a pull request's checks to finish.";
    case "merging":
      return "The agent is running a command that merges a pull request.";
    case "monitoring":
      return "The agent was asked to monitor this pull request with /monitor-pr.";
    default:
      return "The agent is working on a pull request.";
  }
}

/** What the sidebar's line can say an agent waits for. */
export type PullWait = "checks" | "merging";

/** That, for a step; undefined when it waits for neither, and just works. */
export function pullWait(step: PullStep): PullWait | undefined {
  if (step.kind === "merging") return "merging";
  if (step.kind === "checks") return "checks";
  const checks = counted(step);
  return step.kind === "monitoring" && (!checks || checks.pending > 0) ? "checks" : undefined;
}
