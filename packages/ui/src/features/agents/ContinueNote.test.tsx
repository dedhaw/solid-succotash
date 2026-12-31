/** The line about going on by itself after a usage limit. */
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContinueNote, continueLine } from "./ContinueNote";
import type { ChatSession, LimitStop } from "./chat";
import { clockTime } from "./usage";

const NOW = new Date(2026, 11, 31, 14, 0).getTime();
const MINUTE = 60_000;
const RESETS = NOW + 100 * MINUTE;

const told = (stop?: LimitStop, on = false, more: Partial<ChatSession> = {}) => ({
  pending: [],
  ...(stop ? { limit_stop: stop } : {}),
  ...(on ? { continue_at_reset: true } : {}),
  ...more,
});
const waits: LimitStop = { resets_at_ms: RESETS, continues_at_ms: RESETS + MINUTE };
const holds: LimitStop = { resets_at_ms: RESETS, continues_at_ms: null };
const untold: LimitStop = { resets_at_ms: null, continues_at_ms: null };
const line = (session: ReturnType<typeof told>, now = NOW) =>
  continueLine(session, "Claude Code", now);

afterEach(() => vi.useRealTimers());

describe("the line after a usage limit", () => {
  it("says nothing of a chat that neither waits nor could", () => {
    expect(line(told())).toBeNull();
    // Off, and no time to offer.
    expect(line(told(untold))).toBeNull();
    // It has reset meanwhile.
    expect(line(told(holds), RESETS)).toBeNull();
  });

  it("offers to go on at the time the provider gave, and says when it will", () => {
    expect(line(told(holds))?.text).toBe(
      `Usage limit reached. Resets at ${clockTime(RESETS, NOW)}`,
    );
    expect(line(told(holds))?.act).toMatchObject({ label: "Continue then", on: true });
    expect(line(told(waits, true))?.text).toBe(
      `Usage limit reached. Continues at ${clockTime(RESETS + MINUTE, NOW)}`,
    );
    expect(line(told(waits, true))?.act).toMatchObject({ label: "Cancel", on: false });
  });

  it("names no time when there is none", () => {
    const said = line(told(untold, true));
    expect(said?.text).toBe(
      "Usage limit reached. This chat does not continue by itself: Claude Code gave no reset time",
    );
    expect(said?.act).toMatchObject({ label: "Turn off", on: false });
  });

  it("shows that it is on, with no limit in the way", () => {
    expect(line(told(undefined, true))).toMatchObject({
      text: "Continues by itself after a usage limit",
      act: { label: "Turn off", on: false },
    });
  });

  it("says why nothing happens once the time has come", () => {
    const after = RESETS + MINUTE;
    expect(line(told(waits, true), after)?.text).toContain("Continues in a moment");
    const questions = [{ request_id: "q", item_id: "i", at_ms: 1, questions: [] }];
    expect(line(told(waits, true, { questions }), after)?.text).toContain(
      "once you have answered the agent",
    );
  });

  it("changes by itself when the time comes", () => {
    vi.useFakeTimers({ now: NOW });
    render(<ContinueNote session={told(waits, true)} name="Claude Code" onSwitch={() => {}} />);
    expect(screen.getByRole("status")).toHaveTextContent("Continues at");
    act(() => vi.advanceTimersByTime(101 * MINUTE + 10));
    expect(screen.getByRole("status")).toHaveTextContent("Continues in a moment");
  });

  it("switches with its button", async () => {
    const onSwitch = vi.fn();
    const at = Date.now() + MINUTE;
    const shown = { resets_at_ms: at, continues_at_ms: null };
    const props = { name: "Claude Code", onSwitch };
    const view = render(<ContinueNote session={told(shown)} {...props} />);
    await userEvent.click(screen.getByRole("button", { name: "Continue then" }));
    expect(onSwitch).toHaveBeenLastCalledWith(true);
    view.rerender(
      <ContinueNote session={told({ ...shown, continues_at_ms: at }, true)} {...props} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onSwitch).toHaveBeenLastCalledWith(false);
  });
});
