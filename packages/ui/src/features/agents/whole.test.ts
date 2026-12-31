import { expect, it } from "vitest";
import type { PendingPermission } from "./chat";
import { showsWhole } from "./whole";

type Request = Pick<PendingPermission, "kind" | "target" | "detail">;
const command = (target: string): Request => ({ kind: "command", target });

it("is true for a command or a file to read that the target says whole", () => {
  expect(showsWhole(command("npm test"))).toBe(true);
  expect(showsWhole(command("cd app\nnpm test"))).toBe(true);
  expect(showsWhole({ kind: "read", target: "/etc/hosts" })).toBe(true);
});

it("is false when there is more than the target, or could be", () => {
  const text = "x";
  const unsaid: Request[] = [
    { ...command("echo a"), detail: { type: "command", text } },
    { kind: "write", target: "a.sh", detail: { type: "content", path: "a.sh", text } },
    { kind: "edit", target: "a.sh", detail: { type: "diff", path: "a.sh", hunks: [] } },
    { kind: "other", target: null, detail: { type: "json", text } },
    { kind: "fetch", target: "https://a.example", detail: { type: "json", text } },
    // No detail, but the kind takes one.
    { kind: "write", target: "a.sh" },
    { kind: "other", target: null },
    command("x".repeat(2000)),
  ];
  for (const request of unsaid) expect(showsWhole(request), JSON.stringify(request)).toBe(false);
});

it("is false when the end is pushed out of sight, or the text is not what it looks like", () => {
  for (const target of [`ls${"\n".repeat(12)}rm x`, "ls\n \nrm x", "a\n".repeat(10), "a \u202eb"])
    expect(showsWhole(command(target)), JSON.stringify(target)).toBe(false);
});
