/**
 * What is written in an agent tab's text bar and not sent yet: the text, and
 * the messages that wait in the queue. One draft for each tab in each
 * workspace, so text typed for one workspace stays there when the tab moves
 * to another and is back when the tab returns.
 *
 * Kept in localStorage (by the first workspace window, whose tabs are the
 * ones remembered): a draft is still there after a reload. It is renamed
 * when a workspace without a worktree becomes its worktree, goes with a tab
 * that follows its agent into another workspace (`moveDraft`), and is removed
 * when its tab is closed.
 *
 *     const key = draftKey(tab.id, workspace.id);
 *     const draft = useDrafts((state) => state.drafts[key]) ?? EMPTY_DRAFT;
 *     editDraft(key, (now) => ({ ...now, text: "Fix the login" }));
 *     editDraft(key, (now) => ({ ...now, queue: [...now.queue, queuedMessage("And the tests")] }));
 */
import { create } from "zustand";
import { windowRole } from "../../app/store";
import { draftBecame, everyTab, isDraftId, useWorkspace } from "../../app/workspace/store";
import type { MessageImage } from "./messageImages";

const STORAGE_KEY = "agents.drafts";

/** A message that waits for the agent's turn to end. */
export interface QueuedMessage {
  /** Unique among every queued message of this window. */
  id: number;
  text: string;
  /** Missing: none. With pictures `text` may be empty. */
  images?: MessageImage[] | undefined;
  /**
   * The id it was given to a daemon under (`sendChatMessage`'s `queueId`),
   * once it was. A message sent again under its id is still one message.
   */
  sent?: string | undefined;
}

export interface Draft {
  /** What is in the text bar. */
  text: string;
  /** The pictures in the text bar: they go with `text`. Missing: none. */
  images?: MessageImage[] | undefined;
  /** Oldest first: each is sent when the turn before it ends. */
  queue: QueuedMessage[];
  /**
   * The queue is paused: nothing of it is sent until the person says so.
   * Set when the turn was stopped, or a queued message could not be sent.
   */
  held: boolean;
  /**
   * A queued message is in the text bar to be changed (Up, or a press on
   * it). It keeps its place in the queue, and is not sent, until the change
   * is saved (Enter) or dropped (Escape). `typed` and `images`: what was in
   * the text bar before, which is back once the change is done.
   */
  editing?: { id: number; typed: string; images?: MessageImage[] | undefined } | null;
}

export const EMPTY_DRAFT: Draft = Object.freeze({ text: "", queue: [], held: false });

/** The draft of a tab in a workspace (`Workspace.id`). */
export const draftKey = (tabId: string, workspaceId: string | null): string =>
  `${tabId}\n${workspaceId ?? ""}`;

const partsOf = (key: string): [tabId: string, workspaceId: string] => {
  const at = key.indexOf("\n");
  return at < 0 ? [key, ""] : [key.slice(0, at), key.slice(at + 1)];
};

const isImages = (value: unknown): boolean =>
  value === undefined ||
  (Array.isArray(value) &&
    value.every((image) => typeof image?.path === "string" && typeof image.name === "string"));

function isDraft(value: unknown): value is Draft {
  const draft = value as Partial<Draft> | null;
  return (
    typeof draft === "object" &&
    draft !== null &&
    typeof draft.text === "string" &&
    typeof draft.held === "boolean" &&
    Array.isArray(draft.queue) &&
    isImages(draft.images) &&
    draft.queue.every(
      (entry) =>
        typeof entry?.id === "number" &&
        typeof entry.text === "string" &&
        isImages(entry.images) &&
        (entry.sent === undefined || typeof entry.sent === "string"),
    ) &&
    (draft.editing == null ||
      (typeof draft.editing.id === "number" &&
        typeof draft.editing.typed === "string" &&
        isImages(draft.editing.images)))
  );
}

function load(): Record<string, Draft> {
  const drafts: Record<string, Draft> = {};
  // Only the first workspace window's tabs are remembered, so only its drafts are.
  if (windowRole() !== "main") return drafts;
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as unknown;
    if (typeof saved !== "object" || saved === null) return drafts;
    for (const [key, value] of Object.entries(saved)) {
      // A workspace without a worktree does not outlive the window, nor does its draft.
      if (isDraft(value) && !isDraftId(partsOf(key)[1])) drafts[key] = value;
    }
  } catch {
    // Storage is unavailable or holds something else: start without drafts.
  }
  return drafts;
}

function save(drafts: Record<string, Draft>): void {
  if (windowRole() !== "main") return;
  try {
    if (Object.keys(drafts).length === 0) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(drafts));
  } catch {
    // Storage is unavailable or full: the drafts last for this window.
  }
}

interface Drafts {
  /** By `draftKey`. A draft with no text, no pictures and no queue is not kept. */
  drafts: Record<string, Draft>;
}

export const useDrafts = create<Drafts>(() => ({ drafts: load() }));

function put(drafts: Record<string, Draft>): void {
  useDrafts.setState({ drafts });
  save(drafts);
}

let lastId = Math.max(
  0,
  ...Object.values(useDrafts.getState().drafts).flatMap((draft) =>
    draft.queue.map((entry) => entry.id),
  ),
);

/** A message for a queue, with an id of its own. */
export function queuedMessage(text: string, images: MessageImage[] = []): QueuedMessage {
  lastId += 1;
  return images.length > 0 ? { id: lastId, text, images } : { id: lastId, text };
}

/** A UUID for `QueuedMessage.sent`. */
export function queueId(): string {
  // Not there on a page that was not loaded safely (a phone, over plain HTTP).
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The draft as it is now, not as the last render saw it. */
export function draftOf(key: string): Draft {
  return useDrafts.getState().drafts[key] ?? EMPTY_DRAFT;
}

/**
 * Changes one draft. An empty queue is never paused; an empty draft is
 * dropped. A message being changed that has left the queue (removed, the
 * queue cleared) takes the change with it: the text bar has what was there
 * before it again.
 */
export function editDraft(key: string, change: (draft: Draft) => Draft): void {
  const all = useDrafts.getState().drafts;
  const before = all[key] ?? EMPTY_DRAFT;
  let changed = change(before);
  if (changed === before) return;
  const { editing } = changed;
  if (editing && !changed.queue.some((entry) => entry.id === editing.id)) {
    changed = { ...changed, text: editing.typed, images: editing.images, editing: null };
  }
  if (changed.editing === null) {
    const { editing: _gone, ...rest } = changed;
    changed = rest;
  }
  const after = changed.queue.length === 0 && changed.held ? { ...changed, held: false } : changed;
  const next = { ...all };
  if (isEmpty(after) && after.queue.length === 0) delete next[key];
  else next[key] = after;
  put(next);
}

/** True when there is nothing in the text bar: no words and no pictures. */
const isEmpty = (draft: Draft): boolean => draft.text === "" && !draft.images?.length;

/** Forgets every draft of a tab: the tab was closed. */
export function dropTabDrafts(tabId: string): void {
  const all = useDrafts.getState().drafts;
  const kept = Object.entries(all).filter(([key]) => partsOf(key)[0] !== tabId);
  if (kept.length < Object.keys(all).length) put(Object.fromEntries(kept));
}

/**
 * A tab went with its agent from one workspace to another (the agent moved
 * into a worktree it made): what was typed for that agent goes along. One
 * that is already there wins.
 */
export function moveDraft(tabId: string, from: string, to: string): void {
  const all = useDrafts.getState().drafts;
  const source = draftKey(tabId, from);
  const target = draftKey(tabId, to);
  const draft = all[source];
  if (draft === undefined || source === target || target in all) return;
  const next = { ...all, [target]: draft };
  delete next[source];
  put(next);
}

/**
 * A workspace without a worktree became its worktree: its drafts go with it,
 * under the worktree's name. One that is already there under that name wins.
 */
function followResolvedDrafts(): void {
  const all = useDrafts.getState().drafts;
  let next: Record<string, Draft> | null = null;
  for (const [key, draft] of Object.entries(all)) {
    const [tabId, workspaceId] = partsOf(key);
    const became = draftBecame(workspaceId);
    if (became === undefined) continue;
    next ??= { ...all };
    delete next[key];
    const target = draftKey(tabId, became);
    if (!(target in next)) next[target] = draft;
  }
  if (next) put(next);
}

// The workspace store says when a tab is closed and when a draft workspace
// gets its worktree. Both are seen here, before any view draws again.
useWorkspace.subscribe((state, before) => {
  if (Object.keys(useDrafts.getState().drafts).length === 0) return;
  followResolvedDrafts();
  // A tab that was in a pane and is in none now was closed. Opening another
  // repository swaps the panes too, but closes nothing.
  // Selecting another workspace parks its tabs and closes none: a tab is open
  // while any stage holds it.
  if (state.repo?.id !== before.repo?.id) return;
  if (state.panes === before.panes && state.parked === before.parked) return;
  const open = new Set(everyTab(state).map((tab) => tab.id));
  const gone = everyTab(before).filter((tab) => tab.kind === "agent" && !open.has(tab.id));
  for (const tab of gone) dropTabDrafts(tab.id);
});

/**
 * The draft with the change to the queued message in the text bar saved:
 * the message has the text bar's text and pictures (an emptied one leaves the queue),
 * and the text bar has what was typed before. Unchanged when none is.
 */
export function saveEdit(draft: Draft): Draft {
  const { editing } = draft;
  if (!editing) return draft;
  const changed = draft.text.trim();
  return {
    ...draft,
    text: editing.typed,
    images: editing.images,
    editing: null,
    queue:
      changed === "" && !draft.images?.length
        ? draft.queue.filter((entry) => entry.id !== editing.id)
        : draft.queue.map((entry) =>
            entry.id === editing.id ? { ...entry, text: changed, images: draft.images } : entry,
          ),
  };
}

/** The draft with the change to the queued message in the text bar dropped. */
export function dropEdit(draft: Draft): Draft {
  const { editing } = draft;
  return editing ? { ...draft, text: editing.typed, images: editing.images, editing: null } : draft;
}

/** For tests. */
export function resetDrafts(): void {
  lastId = 0;
  useDrafts.setState({ drafts: {} });
}
