import { describe, expect, it } from "vitest";
import { reportedName, runningModel } from "./runningModel";
import type { ProviderModels } from "./types";

const models: ProviderModels[] = [
  {
    provider: "claude",
    name: "Claude Code",
    chat: true,
    default_label: "Opus 5.5",
    models: [
      { id: "opus", name: "Opus 5.5" },
      { id: "sonnet", name: "Sonnet" },
      { id: "claude-listed-1", name: "Listed One" },
    ] as ProviderModels["models"],
  },
];
const said = (model: string | null, running = true) => ({ model, running });
const on = (chat: { model: string | null; running: boolean } | null, picked: string | null) =>
  runningModel(models, "claude", chat, picked);

describe("the name of a reported model", () => {
  it.each([
    ["claude-opus-5-5", "Opus 5.5"],
    ["claude-opus-5-6", "Opus 5.6"],
    ["claude-haiku-5-5-20260101", "Haiku 5.5"],
    ["claude-opus-6", "Opus 6"],
    ["claude-opus-5-20260101", "Opus 5"],
    ["claude-opus-5-5[1m]", "Opus 5.5 (1M)"],
    ["claude-listed-1", "Listed One"],
    ["vendor/some-model", "vendor/some-model"],
  ])("%s is %s", (id, name) => {
    expect(reportedName(models, "claude", id)).toBe(name);
  });
});

describe("the model an agent is on", () => {
  it("is what the agent reports, whatever was asked for", () => {
    expect(on(said("claude-opus-5-5"), null)).toBe("Opus 5.5");
    expect(on(said("claude-opus-5-5"), "sonnet")).toBe("Opus 5.5");
  });

  it("is Default while nothing was reported or asked for", () => {
    expect(on(null, null)).toBe("Default");
    expect(on(said(null), null)).toBe("Default");
  });

  it("is what was asked for until there is a report", () => {
    expect(on(said(null), "sonnet")).toBe("Sonnet");
    expect(on(null, "opus")).toBe("Opus 5.5");
  });

  it("is the next one for a chat whose agent is not running, once another was picked", () => {
    expect(on(said("claude-opus-5-5", false), "sonnet")).toBe("Sonnet");
    // The same model in other words is no other model.
    expect(on(said("claude-sonnet-5-5", false), "sonnet")).toBe("Sonnet 5.5");
    expect(on(said("claude-opus-5-5", false), null)).toBe("Opus 5.5");
  });
});
