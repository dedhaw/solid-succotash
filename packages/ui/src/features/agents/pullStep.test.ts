import { describe, expect, it } from "vitest";
import { pullStepText, pullStepTitle } from "./pullStep";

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
