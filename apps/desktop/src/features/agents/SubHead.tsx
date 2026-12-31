/** Who is on show in place of the chat, and the way back. Stays at the top while it scrolls. */
import { ChevronLeft } from "lucide-react";
import type { SubagentItem, ToolStatus, WorkflowItem } from "./chat";

export function SubHead({
  item,
  back,
  onBack,
}: {
  item: SubagentItem | WorkflowItem | { name: string; status: ToolStatus; what: string | null };
  /** The agent whose chat it is. */
  back: string;
  onBack: () => void;
}) {
  // A workflow says what it is for under the bar.
  const what = "what" in item ? item.what : item.type === "subagent" ? item.description : null;
  return (
    <div className="ag-subhead" data-status={item.status}>
      <button type="button" className="ag-back" aria-label={`Back to ${back}`} onClick={onBack}>
        <ChevronLeft size={14} aria-hidden="true" />
        <span>{back}</span>
      </button>
      <span className="ag-subhead-dot" aria-hidden="true" />
      <span className="ag-subhead-name">{item.name}</span>
      {what ? (
        <span className="ag-subhead-what" title={what}>
          {what}
        </span>
      ) : null}
    </div>
  );
}
