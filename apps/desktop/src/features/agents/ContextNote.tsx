/**
 * A quiet note beside the status pills once the chat's context window is
 * filling up, as Claude Code has one. It needs no status line command of the
 * user's. Nothing while there is plenty of room.
 */
import type { ContextUsage } from "./chat";
import { contextText, formatTokens } from "./usage";

export function ContextNote({ context }: { context: ContextUsage | null | undefined }) {
  const text = contextText(context);
  if (!context || !text) return null;
  const used = `${formatTokens(context.used_tokens)} of ${formatTokens(context.max_tokens)} tokens`;
  return (
    <span className="ag-limit" title={`${used} used. /compact makes room.`}>
      {text}
    </span>
  );
}
