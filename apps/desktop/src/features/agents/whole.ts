/**
 * Whether a request can be allowed from a list (the bell's, the Environment
 * tray's), which shows only its target. The chat's card shows all of it.
 *
 *     showsWhole(request) ? <Allow /> : <GoToChat />
 *
 * When in doubt it is false: going to the chat costs a click, allowing
 * something unseen can cost more.
 */
import { reveal } from "../../lib/unseen";
import type { PendingPermission } from "./chat";

/** The daemon cuts a target here (`MAX_TARGET_CHARS`), without a sign. */
const MAX_CHARS = 2000;
/** More lines than this are not taken in at a glance. */
const MAX_LINES = 10;

export function showsWhole({
  kind,
  target,
  detail,
}: Pick<PendingPermission, "kind" | "target" | "detail">): boolean {
  // `detail` is what the target does not say: the rest of a long command, a
  // file's new text, what a tool is given.
  if (detail || !target) return false;
  // Any other call takes more than its target, even if the daemon did not say what.
  if (kind !== "command" && kind !== "read") return false;
  if (target.length >= MAX_CHARS || reveal(target) !== target) return false;
  const lines = target.split("\n");
  return lines.length <= MAX_LINES && lines.every((line) => line.trim() !== "");
}
