/**
 * The chats a tab left because another harness was picked in it. Such a chat
 * has ended, but the person did not close it: the Environment's Agents tab
 * lists it until its X is pressed, or until the tab that shows it again is
 * closed. Kept in localStorage, so a restart does not lose it.
 */
import { create } from "zustand";

const KEY = "workspace.leftChats";
/** The oldest go first: the history (`/resume`) has them all. */
const MOST = 50;

function stored(): string[] {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export const useLeftChats = create<{ ids: string[] }>(() => ({ ids: stored() }));

function save(ids: string[]): void {
  useLeftChats.setState({ ids });
  try {
    localStorage.setItem(KEY, JSON.stringify(ids));
  } catch {
    // Private mode: they stay listed until the window is closed.
  }
}

/** The tab let go of this chat for another harness: it stays listed. */
export function keepListed(id: string): void {
  const { ids } = useLeftChats.getState();
  save([...ids.filter((each) => each !== id), id].slice(-MOST));
}

/** The person closed it: it is history. */
export function stopListing(id: string): void {
  const { ids } = useLeftChats.getState();
  if (ids.includes(id)) save(ids.filter((each) => each !== id));
}
