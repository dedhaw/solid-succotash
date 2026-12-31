/**
 * Beside the status pills, while a sub-agent goes on after the turn is over:
 * says so, and ends it. The chat itself takes messages as usual.
 */
import type { SubagentSummary } from "./chat";

export function StillWorking({
  subagents,
  onStop,
}: {
  subagents: SubagentSummary[];
  onStop: () => void;
}) {
  const count = subagents.filter((sub) => sub.status === "running").length;
  return (
    <span className="ag-still">
      <span role="status">
        {count > 1 ? `${count} sub-agents still work` : "A sub-agent still works"}
      </span>
      <button type="button" title="Interrupt what goes on after the turn (Escape)" onClick={onStop}>
        Interrupt
      </button>
    </span>
  );
}
