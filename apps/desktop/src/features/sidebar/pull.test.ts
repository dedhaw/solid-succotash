import { describe, expect, it } from "vitest";
import type { Workspace } from "../../app/workspace/store";
import type { PullRequest } from "../worktrees/api";
import { pullCommandTitle, rowTitle } from "./pull";

const pull = (over: Partial<PullRequest> = {}): PullRequest => ({
  number: 108,
  title: "Sign in with a passkey",
  url: "https://github.com/acme/app/pull/108",
  state: "open",
  draft: false,
  checks: "passing",
  auto_merge: false,
  conflicts: false,
  review: null,
  ...over,
});

describe("pullCommandTitle", () => {
  it("names the pull request by number and title", () => {
    expect(pullCommandTitle(pull())).toBe("Open pull request #108: Sign in with a passkey");
    expect(pullCommandTitle(pull({ title: "  Sign in  " }))).toBe(
      "Open pull request #108: Sign in",
    );
  });

  it("leaves out the colon with a title that is empty", () => {
    expect(pullCommandTitle(pull({ title: "" }))).toBe("Open pull request #108");
    expect(pullCommandTitle(pull({ title: " \n " }))).toBe("Open pull request #108");
    expect(pullCommandTitle({ ...pull(), title: null } as unknown as PullRequest)).toBe(
      "Open pull request #108",
    );
  });

  it("cuts a long title to 80 characters, the ellipsis included", () => {
    const exact = "x".repeat(80);
    expect(pullCommandTitle(pull({ title: exact }))).toBe(`Open pull request #108: ${exact}`);

    const long = `${"word ".repeat(15)}and then a great deal more than a palette row can show`;
    const shown = pullCommandTitle(pull({ title: long })).replace("Open pull request #108: ", "");
    expect(shown.length).toBeLessThanOrEqual(80);
    expect(shown.endsWith("…")).toBe(true);
    expect(long.startsWith(shown.slice(0, -1))).toBe(true);
    // No space is left before the ellipsis.
    expect(pullCommandTitle(pull({ title: `${"y".repeat(78)} ${"z".repeat(9)}` }))).toBe(
      `Open pull request #108: ${"y".repeat(78)}…`,
    );
  });
});

describe("rowTitle", () => {
  const workspace: Workspace = {
    id: "/code/app-login",
    branch: "feat/login",
    name: "feat/login",
    worktrees: [],
    path: "/code/app-login",
    harness: null,
    status: "idle",
    main: false,
  };

  it("starts with the path, which is all of it for a workspace with nothing more to say", () => {
    expect(rowTitle(workspace, null, undefined)).toBe("/code/app-login");
  });

  it("adds who opened it and its pull request, each on a line of its own", () => {
    expect(rowTitle(workspace, "Claude Code", pull({ review: "approved" })).split("\n")).toEqual([
      "/code/app-login",
      "Opened by Claude Code",
      "Pull request #108 Sign in with a passkey — checks passing, approved",
    ]);
  });
});
