/**
 * A quiet warning beside the status pills: one of the account's usage limits
 * is close, or reached, and when it starts over. Nothing while all is well.
 */
import { useEffect, useState } from "react";
import type { RateLimit } from "./chat";
import { limitsToShow, limitText } from "./usage";

/** The longest a timer can wait; a later reset is looked at again then. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export function LimitNote({ limits }: { limits: RateLimit[] | undefined }) {
  const now = Date.now();
  const shown = limitsToShow(limits, now);
  const first = shown[0];
  const resets = Math.min(...shown.map((limit) => limit.resets_at_ms ?? Number.POSITIVE_INFINITY));
  const [, setPassed] = useState(0);

  // The window starts over while the chat sits idle: the note goes by itself.
  useEffect(() => {
    if (!Number.isFinite(resets)) return;
    const wait = Math.min(Math.max(0, resets - Date.now()) + 1, MAX_TIMER_MS);
    const timer = setTimeout(() => setPassed((count) => count + 1), wait);
    return () => clearTimeout(timer);
  }, [resets]);

  if (!first) return null;
  return (
    <span
      className="ag-limit"
      role="status"
      data-reached={first.status.startsWith("allowed") ? undefined : ""}
      title={shown.map((limit) => limitText(limit, now)).join("\n")}
    >
      {limitText(first, now)}
    </span>
  );
}
