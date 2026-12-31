/**
 * What a chat's agent is doing about a pull request (`ChatSession.pull_step`),
 * in words: it has a command running that waits for the checks, or merges.
 */
import type { PullStep } from "./chat";

/** "Waiting on checks of #532", "Merging #532"; without the number when the command names none. */
export function pullStepText(step: PullStep): string {
  const pull = typeof step.number === "number" ? `#${step.number}` : null;
  if (step.kind === "merging") return pull ? `Merging ${pull}` : "Merging a pull request";
  return pull ? `Waiting on checks of ${pull}` : "Waiting on checks";
}

/** What the note's tooltip says: where the app has this from. */
export function pullStepTitle(step: PullStep): string {
  return step.kind === "merging"
    ? "The agent is running a command that merges a pull request."
    : "The agent is running a command that waits for a pull request's checks to finish.";
}
