/**
 * The line over the text bar about going on by itself after a usage limit:
 * when the agent goes on, with a Cancel; or, while that is off, when the limit
 * resets, with the way to switch it on. Every time in it is the provider's.
 * Without one it says that the chat does not go on.
 */
import { useEffect, useState } from "react";
import type { ChatSession } from "./chat";
import { clockTime } from "./usage";

/** The longest a timer can wait; a later time is looked at again then. */
const MAX_TIMER_MS = 2 ** 31 - 1;

interface Line {
  text: string;
  /** Its button: what it says, and what it switches to. */
  act?: { label: string; title: string; on: boolean };
}

type Told = Pick<ChatSession, "limit_stop" | "continue_at_reset" | "pending" | "questions">;

const CANCEL = { label: "Cancel", title: "Do not go on by itself in this chat", on: false };

/** What there is to say at `now`; null: nothing. */
export function continueLine(session: Told, name: string, now: number): Line | null {
  const { limit_stop: stop, continue_at_reset: on = false } = session;
  if (!stop) {
    return on
      ? {
          text: "Continues by itself after a usage limit",
          act: { label: "Turn off", title: "Do not go on by itself in this chat", on: false },
        }
      : null;
  }
  const { resets_at_ms: resets, continues_at_ms: at } = stop;
  if (at !== null) {
    if (at > now) {
      return { text: `Usage limit reached. Continues at ${clockTime(at, now)}`, act: CANCEL };
    }
    const asked = session.pending.length > 0 || (session.questions?.length ?? 0) > 0;
    return {
      text: asked
        ? "The usage limit has reset. Continues once you have answered the agent"
        : "The usage limit has reset. Continues in a moment",
      act: CANCEL,
    };
  }
  if (resets === null) {
    if (!on) return null;
    return {
      text: `Usage limit reached. This chat does not continue by itself: ${name} gave no reset time`,
      act: { ...CANCEL, label: "Turn off" },
    };
  }
  if (resets <= now) return null;
  return {
    text: `Usage limit reached. Resets at ${clockTime(resets, now)}`,
    act: {
      label: "Continue then",
      title: "Have the agent go on by itself when the limit has reset, now and after later limits",
      on: true,
    },
  };
}

/** Over a queue that a usage limit has stopped: it goes when the person says so. */
export function heldText(count: number): string {
  return count === 1
    ? "Usage limit: 1 message is waiting"
    : `Usage limit: ${count} messages are waiting`;
}

export function ContinueNote({
  session,
  name,
  onSwitch,
}: {
  session: Told;
  /** The agent's name. */
  name: string;
  onSwitch: (on: boolean) => void;
}) {
  const now = Date.now();
  const line = continueLine(session, name, now);
  const next = session.limit_stop?.continues_at_ms ?? session.limit_stop?.resets_at_ms ?? null;
  const [, setPassed] = useState(0);

  // The time comes while the chat sits idle: the line changes by itself.
  useEffect(() => {
    const wait = next === null ? 0 : next - Date.now();
    if (wait <= 0 || next === null) return;
    let timer: ReturnType<typeof setTimeout>;
    const look = () => {
      const left = next - Date.now();
      if (left < 0) setPassed((count) => count + 1);
      else timer = setTimeout(look, Math.min(left + 1, MAX_TIMER_MS));
    };
    look();
    return () => clearTimeout(timer);
  }, [next]);

  if (!line) return null;
  const { act } = line;
  return (
    // biome-ignore lint/a11y/useSemanticElements: a line of status with its button, not a form
    <div className="ag-continue" role="group" aria-label="Usage limit">
      <span className="ag-continue-what" role="status">
        {line.text}
      </span>
      {act ? (
        <button
          type="button"
          className="ag-queue-act"
          title={act.title}
          onClick={() => onSwitch(act.on)}
        >
          {act.label}
        </button>
      ) : null}
    </div>
  );
}
