import { describe, expect, it } from "vitest";
import { ago, attentionItems, harnessName, wants } from "./store";
import { chatSession, pendingRequest, waitingChat } from "./testing";

describe("attentionItems", () => {
  it("lists every unanswered request of every chat, oldest first", () => {
    const items = attentionItems([
      waitingChat({
        id: "c1",
        pending: [
          pendingRequest({ request_id: "r2", at_ms: 30 }),
          pendingRequest({ request_id: "r3", at_ms: 10, kind: "edit", target: "lib/auth.ts" }),
        ],
      }),
      chatSession({ id: "c2", status: "working" }),
      chatSession({ id: "c3", status: "done" }),
      waitingChat({ id: "c4", pending: [pendingRequest({ request_id: "r1", at_ms: 20 })] }),
    ]);
    expect(items.map((item) => item.key)).toEqual(["c1:r3", "c4:r1", "c1:r2"]);
    expect(items[0]).toMatchObject({
      sessionId: "c1",
      requestId: "r3",
      title: "Fix the login redirect",
      provider: "codex",
      worktree: "/code/app-login",
      target: "lib/auth.ts",
    });
  });

  it("names the tool when a request has no target", () => {
    const [item] = attentionItems([
      waitingChat({ pending: [pendingRequest({ kind: "other", target: null, tool: "Skill" })] }),
    ]);
    expect(item?.target).toBe("Skill");
    expect(item && wants(item)).toBe("wants approval to use");
  });

  it("still lists an agent that waits without a request, with nothing to answer", () => {
    const [item] = attentionItems([chatSession({ status: "needs", updated_at_ms: 7 })]);
    expect(item).toMatchObject({ key: "c1:needs", requestId: null, target: null, at: 7 });
    expect(item && wants(item)).toBe("needs you");
  });

  it("lists a question once, with its words and nothing to allow or deny", () => {
    const questions = [
      { question: "Which colour?", header: null, options: [], multi_select: false },
      { question: "Which toppings?", header: null, options: [], multi_select: true },
    ];
    const items = attentionItems([
      chatSession({
        status: "needs",
        questions: [{ request_id: "q1", item_id: "i2", questions, at_ms: 9 }],
      }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      key: "c1:q1",
      requestId: null,
      target: "Which colour?",
      at: 9,
    });
    expect(items[0] && wants(items[0])).toBe("asks");
  });
});

describe("wording", () => {
  it("says what the agent wants to do", () => {
    expect(wants({ kind: "command", requestId: "r" })).toBe("wants approval to run");
    expect(wants({ kind: "edit", requestId: "r" })).toBe("wants approval to edit");
    expect(wants({ kind: "fetch", requestId: "r" })).toBe("wants approval to fetch");
    // Codex: a deletion comes as an edit, and the network as a page.
    const items = attentionItems([
      waitingChat({ pending: [pendingRequest({ kind: "edit", tool: "Delete", target: "a.ts" })] }),
      waitingChat({ pending: [pendingRequest({ kind: "fetch", tool: "Network" })] }),
    ]);
    expect(items.map(wants)).toEqual([
      "wants approval to delete",
      "wants approval to let a command reach",
    ]);
  });

  it("says how long ago", () => {
    const now = 10 * 24 * 3_600_000;
    expect(ago(now - 20_000, now)).toBe("now");
    expect(ago(now - 3 * 60_000, now)).toBe("3m ago");
    expect(ago(now - 2 * 3_600_000, now)).toBe("2h ago");
    expect(ago(now - 4 * 24 * 3_600_000, now)).toBe("4d ago");
    // A daemon whose clock is ahead of this device's.
    expect(ago(now + 5_000, now)).toBe("now");
  });

  it("names a provider: what the daemon said, else the built-in name, else its id", () => {
    expect(harnessName("claude")).toBe("Claude Code");
    expect(harnessName("claude", { claude: "Claude" })).toBe("Claude");
    expect(harnessName("mine")).toBe("mine");
  });
});
