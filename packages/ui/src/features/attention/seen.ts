/**
 * Notices that a person looks at a chat that finished, and tells the daemon,
 * which takes the "not looked at yet" mark off it in every window.
 *
 * Looked at means: the chat's tab is in front in its pane, nothing (Settings)
 * covers it, the window is in front, and someone is there. An agent that
 * finishes at night in the tab that was left open keeps its mark until the
 * pointer moves or a key is pressed.
 */
import { useShell } from "../../app/store";
import { useWorkspace } from "../../app/workspace/store";
import { markChatSeen } from "../agents/chat";
import { agentInFront } from "../agents/show";
import { useAttention } from "./store";

/** Someone who did nothing for this long may have left. */
export const PRESENT_MS = 60_000;
/** How long a mark the daemon did not take off is left before it is tried again. */
const RETRY_MS = 10_000;

const SIGNS = ["pointermove", "pointerdown", "keydown", "wheel", "focus"] as const;

/** Starts watching. Returns a function that stops it. */
export function startSeen(): () => void {
  let lastSign = Number.NEGATIVE_INFINITY;
  /** When each chat was last reported, so that one look is told once. */
  const told = new Map<string, number>();

  const look = () => {
    const unseen = useAttention.getState().chats.filter((chat) => chat.unseen);
    if (unseen.length === 0) return;
    const now = Date.now();
    if (now - lastSign > PRESENT_MS) return;
    if (!document.hasFocus() || document.visibilityState === "hidden") return;
    if (useShell.getState().settings !== null || useWorkspace.getState().repo === null) return;
    for (const chat of unseen) {
      const key = `${chat.id}:${chat.updated_at_ms}`;
      if (!agentInFront(chat.id) || now - (told.get(key) ?? -RETRY_MS) < RETRY_MS) continue;
      told.set(key, now);
      markChatSeen(chat.id).catch(() => {
        // Tried again with a later sign of someone there.
      });
    }
  };
  const sign = () => {
    lastSign = Date.now();
    look();
  };

  for (const name of SIGNS) window.addEventListener(name, sign, { capture: true, passive: true });
  document.addEventListener("visibilitychange", look);
  const stops = [
    useAttention.subscribe(look),
    useWorkspace.subscribe(look),
    useShell.subscribe(look),
  ];
  return () => {
    for (const name of SIGNS) window.removeEventListener(name, sign, { capture: true });
    document.removeEventListener("visibilitychange", look);
    for (const stop of stops) stop();
  };
}
