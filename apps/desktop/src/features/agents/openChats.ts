/**
 * Tells the daemon which chats this window has open in its tabs, so that
 * none of them counts as unused (docs/features/agents.md, "Deleting chats").
 * It deletes unused chats, if that was switched on, only while windows do so.
 */
import { everyKeptTab, useWorkspace } from "../../app/workspace/store";
import { api, onDaemonChange } from "../../lib/daemon";
import { subscribe } from "../../lib/events";

/** The daemon takes a window that is silent for 12 minutes to be gone. */
export const REPORT_EVERY_MS = 5 * 60_000;

/** What the agent tabs show, on screen or not. A terminal agent's id is none of a chat: the daemon passes over it. */
export function openChats(): string[] {
  const refs = everyKeptTab(useWorkspace.getState()).flatMap((tab) =>
    tab.kind === "agent" && tab.ref !== undefined ? [tab.ref] : [],
  );
  return [...new Set(refs)].sort();
}

export async function reportOpenChats(): Promise<void> {
  await api<void>("/api/agents/open-chats", { method: "POST", body: { chats: openChats() } });
}

/** Reports now, when the open chats change, when the daemon is back, and every five minutes. */
export function watchOpenChats(): () => void {
  // An older daemon has no such route, and deletes nothing.
  const report = () => void reportOpenChats().catch(() => {});
  let last = openChats().join();
  report();
  const timer = setInterval(report, REPORT_EVERY_MS);
  const stopStore = useWorkspace.subscribe((state, previous) => {
    if (state.panes === previous.panes && state.parked === previous.parked) return;
    const now = openChats().join();
    if (now === last) return;
    last = now;
    report();
  });
  const stopDaemon = onDaemonChange(report);
  const stopEvents = subscribe((event) => {
    if (event.kind === "open") report();
  }, "connection");
  return () => {
    clearInterval(timer);
    stopStore();
    stopDaemon();
    stopEvents();
  };
}
