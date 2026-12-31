import { describe, expect, it } from "vitest";
import type { PullStep } from "./chat";
import { pullStepSaid, pullStepText, pullStepTitle, pullWait } from "./pullStep";

describe("pullStepText", () => {
  it("says what the agent does about the pull request, with its number when known", () => {
    expect(pullStepText({ kind: "checks", number: 532 })).toBe("Waiting on checks of #532");
    expect(pullStepText({ kind: "checks" })).toBe("Waiting on checks");
    expect(pullStepText({ kind: "merging", number: 7 })).toBe("Merging #7");
    expect(pullStepText({ kind: "merging" })).toBe("Merging a pull request");
  });

  it("has a tooltip that says where it is from", () => {
    expect(pullStepTitle({ kind: "checks" })).toMatch(/waits for a pull request's checks/);
    expect(pullStepTitle({ kind: "merging" })).toMatch(/merges a pull request/);
  });
});

/** A monitored #532 with these counts: total, pending, failed. */
const monitoring = (total: number, pending: number, failed = 0): PullStep => ({
  kind: "monitoring",
  number: 532,
  checks: { total, pending, failed },
});
/** A kind this app does not know, of a newer daemon. */
const unknown = (number?: number) =>
  ({ kind: "reviewing", ...(number ? { number } : {}) }) as unknown as PullStep;

describe("a monitored pull request", () => {
  it("is said without the counts or the number while they are not known", () => {
    expect(pullStepText({ kind: "monitoring", number: 532 })).toBe("Monitoring #532");
    expect(pullStepText({ kind: "monitoring" })).toBe("Monitoring the pull request");
    expect(pullStepText(monitoring(0, 0))).toBe("Monitoring #532");
    expect(pullStepText({ kind: "monitoring", checks: { total: 7, pending: 3, failed: 0 } })).toBe(
      "Monitoring the pull request · 3 of 7 checks left",
    );
  });

  it("is said with the checks that are left and those that failed", () => {
    expect(pullStepText(monitoring(7, 3))).toBe("Monitoring #532 · 3 of 7 checks left");
    expect(pullStepText(monitoring(7, 1))).toBe("Monitoring #532 · 1 of 7 checks left");
    expect(pullStepText(monitoring(1, 1))).toBe("Monitoring #532 · 1 of 1 check left");
    expect(pullStepText(monitoring(7, 3, 1))).toBe(
      "Monitoring #532 · 3 of 7 checks left · 1 failed",
    );
  });

  it("is said with how the checks ended, once none is left", () => {
    expect(pullStepText(monitoring(7, 0))).toBe("Monitoring #532 · all 7 checks passed");
    expect(pullStepText(monitoring(1, 0))).toBe("Monitoring #532 · 1 check passed");
    expect(pullStepText(monitoring(7, 0, 2))).toBe("Monitoring #532 · 2 of 7 checks failed");
    expect(pullStepText(monitoring(1, 0, 1))).toBe("Monitoring #532 · 1 of 1 check failed");
  });

  it("is announced in other words only when a check fails or the last is done", () => {
    expect(pullStepSaid({ kind: "monitoring", number: 532 })).toBe("Monitoring #532");
    expect(pullStepSaid(monitoring(7, 6))).toBe("Monitoring #532");
    expect(pullStepSaid(monitoring(7, 3))).toBe("Monitoring #532");
    expect(pullStepSaid(monitoring(7, 2, 1))).toBe("Monitoring #532 · 1 failed");
    expect(pullStepSaid(monitoring(7, 0))).toBe("Monitoring #532 · all 7 checks passed");
    expect(pullStepSaid(monitoring(7, 0, 1))).toBe("Monitoring #532 · 1 of 7 checks failed");
  });

  it("is said to be monitored in the sidebar, whatever its checks say", () => {
    expect(pullWait({ kind: "monitoring" })).toBe("monitoring");
    expect(pullWait(monitoring(7, 3))).toBe("monitoring");
    expect(pullWait(monitoring(7, 0))).toBe("monitoring");
    expect(pullWait({ kind: "checks" })).toBe("checks");
    expect(pullWait({ kind: "merging" })).toBe("merging");
  });

  it("has a tooltip that says where this is from", () => {
    expect(pullStepTitle({ kind: "monitoring" })).toMatch(/\/monitor-pr/);
  });
});

it("says no more of a kind it does not know than that the agent works on the pull request", () => {
  expect(pullStepText(unknown(532))).toBe("Working on #532");
  expect(pullStepText(unknown())).toBe("Working on a pull request");
  expect(pullStepTitle(unknown())).toBe("The agent is working on a pull request.");
  expect(pullWait(unknown())).toBeUndefined();
});
