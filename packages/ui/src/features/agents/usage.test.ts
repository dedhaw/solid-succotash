import { describe, expect, it } from "vitest";
import type { RateLimit } from "./chat";
import {
  activityText,
  contextText,
  formatCost,
  formatTokens,
  limitsToShow,
  limitText,
  statusExtra,
  turnSummary,
  whenText,
} from "./usage";

const NOW = new Date(2026, 11, 31, 12, 0).getTime();
const HOUR = 3_600_000;
const limit = (more: Partial<RateLimit> = {}): RateLimit => ({
  window: "five_hour",
  utilization: 0.92,
  resets_at_ms: NOW + 2 * HOUR,
  status: "allowed_warning",
  ...more,
});

describe("numbers", () => {
  it("say tokens and dollars in few digits", () => {
    expect([1, 364, 999, 1000, 18_449, 999_949, 999_950, 1_240_000].map(formatTokens)).toEqual([
      "1",
      "364",
      "999",
      "1k",
      "18.4k",
      "999.9k",
      "1M",
      "1.2M",
    ]);
    expect([3.2, 0.42, 0.01, 0.0025, 0.00123, 0.00001].map(formatCost)).toEqual([
      "$3.20",
      "$0.42",
      "$0.01",
      "$0.0025",
      "$0.0012",
      "<$0.0001",
    ]);
  });

  it("sum a turn up from what is known of it", () => {
    expect(turnSummary({ duration_ms: 72_000, output_tokens: 364, cost_usd: 0.0025 })).toBe(
      "1m 12s · 364 tokens · $0.0025",
    );
    expect(turnSummary({ duration_ms: 900 })).toBe("1s");
    // A command that asked nothing of the model.
    expect(turnSummary({ duration_ms: 2000, output_tokens: 0, cost_usd: 0 })).toBe("2s");
    expect(turnSummary({ duration_ms: null })).toBe("");
  });

  it("say what the agent is doing", () => {
    // The dots say that it thinks: only the count is words.
    expect(activityText({ kind: "thinking", tokens: 269 })).toBe("~269 tokens");
    expect(activityText({ kind: "thinking", tokens: null })).toBeNull();
    expect(activityText({ kind: "compacting", tokens: null })).toBe("Compacting the conversation…");
    // What the turn has written is a count, not a guess: it is said in place of the thought's.
    expect(activityText({ kind: "thinking", tokens: 269 }, 171)).toBe("171 tokens");
    expect(activityText(undefined, 1234)).toBe("1.2k tokens");
    expect(activityText(undefined, 1)).toBe("1 token");
    expect(activityText(undefined, 0)).toBeNull();
    expect(activityText(undefined)).toBeNull();
    expect(activityText({ kind: "compacting", tokens: null }, 171)).toBe(
      "Compacting the conversation…",
    );
  });

  it("have no time for a message without one", () => {
    expect(whenText(0)).toBeUndefined();
    expect(whenText(NOW)).toMatch(/2026/);
  });
});

describe("the status line's input", () => {
  it("is nothing until the chat knows something", () => {
    expect(statusExtra(null)).toBeUndefined();
    expect(statusExtra({ cost_usd: null })).toBeUndefined();
  });

  it("has the cost, the context window and the limits as Claude Code names them", () => {
    expect(
      statusExtra({
        cost_usd: 0.42,
        context: { used_tokens: 21_778, max_tokens: 400_000, percent: 5 },
        limits: [limit(), limit({ window: "seven_day", utilization: null })],
      }),
    ).toEqual({
      cost: { total_cost_usd: 0.42 },
      context_window: {
        total_input_tokens: 21_778,
        context_window_size: 400_000,
        used_percentage: 5,
        remaining_percentage: 95,
      },
      rate_limits: {
        five_hour: { used_percentage: 92, resets_at: (NOW + 2 * HOUR) / 1000 },
      },
    });
  });
});

describe("limits", () => {
  it("are worded with their window and when it starts over", () => {
    expect(limitText(limit(), NOW)).toMatch(/^5-hour limit 92% used, resets 2:00\sPM$/);
    expect(
      limitText(
        limit({ window: "seven_day_opus", status: "rejected", resets_at_ms: NOW + 48 * HOUR }),
        NOW,
      ),
    ).toMatch(/^Weekly limit \(opus\) reached, resets Sat/);
    expect(
      limitText(limit({ window: "odd_one", utilization: null, resets_at_ms: null }), NOW),
    ).toBe("Odd one limit nearly reached");
  });

  it("show while there is something to say, those reached first", () => {
    const reached = limit({ window: "seven_day", status: "rejected" });
    expect(limitsToShow([limit(), reached, limit({ status: "allowed" })], NOW)).toEqual([
      reached,
      limit(),
    ]);
    expect(limitsToShow([limit({ resets_at_ms: NOW - 1 })], NOW)).toEqual([]);
    expect(limitsToShow(undefined, NOW)).toEqual([]);
  });
});

describe("the context window", () => {
  const full = (percent: number) => ({ used_tokens: 0, max_tokens: 200_000, percent });
  it("is mentioned only once it is filling up", () => {
    expect(contextText(undefined)).toBeNull();
    expect(contextText(full(59))).toBeNull();
    expect(contextText(full(60))).toBe("Context 60% full");
    expect(contextText(full(91.6))).toBe("Context 92% full");
  });
});
