import type { VerbContext } from "@sageox/attest";
import { daemonCall } from "./api.js";

// `/api/notify` over HTTP: raising a notification for a `Given`, and acting
// as a second device that shares the daemon with the page under test.

interface Entry {
  id: string;
  title: string;
  read: boolean;
}

/** The daemon's entry with this title, if it has one. */
async function find(ctx: VerbContext, title: string): Promise<Entry | undefined> {
  const answer = await daemonCall(ctx, "GET", "/api/notify");
  const listed = (answer.json as { notifications?: Entry[] } | null)?.notifications ?? [];
  return listed.find((entry) => entry.title === title);
}

export const verbs = {
  /** Raises a notification the way a script or a cloud agent would. */
  async raise(ctx: VerbContext, body: { title: string }): Promise<{ raised: boolean }> {
    const answer = await daemonCall(ctx, "POST", "/api/notify", { body: { title: body.title } });
    return { raised: answer.ok };
  },

  /** Another device marks one notification read. */
  async markRead(ctx: VerbContext, body: { title: string }): Promise<{ read: boolean }> {
    const entry = await find(ctx, body.title);
    if (!entry) throw new Error(`The daemon has no notification titled "${body.title}".`);
    const answer = await daemonCall(ctx, "POST", `/api/notify/${entry.id}/read`);
    return { read: answer.ok && (await find(ctx, body.title))?.read === true };
  },

  /** Another device uses "Mark all read". */
  async markAllRead(ctx: VerbContext): Promise<{ marked: boolean }> {
    const answer = await daemonCall(ctx, "POST", "/api/notify/read");
    return { marked: answer.ok };
  },
};

export const verbsMeta = {
  raise: { title: "Raise a notification through the daemon" },
  markRead: { title: "Mark one notification read from another device" },
  markAllRead: { title: "Mark every notification read from another device" },
};
