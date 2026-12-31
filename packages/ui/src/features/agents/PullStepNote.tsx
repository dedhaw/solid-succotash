/**
 * The note beside the mode that says what the agent does about a pull
 * request: "Monitoring #532 · 3 of 7 checks left".
 */
import type { PullStep } from "./chat";
import { pullStepSaid, pullStepText, pullStepTitle } from "./pullStep";

export function PullStepNote({ step }: { step: PullStep }) {
  const text = pullStepText(step);
  const look = { className: "ag-still ag-pull-step", title: pullStepTitle(step) };
  if (step.kind !== "monitoring") {
    return (
      <span {...look} role="status">
        {text}
      </span>
    );
  }
  // The counts change every little while: what is announced is apart from
  // what is shown, and changes only when there is news.
  return (
    <span {...look} data-failed={(step.checks?.failed ?? 0) > 0 || undefined}>
      <span>{text}</span>
      <span className="sr-only" role="status">
        {pullStepSaid(step)}
      </span>
    </span>
  );
}
