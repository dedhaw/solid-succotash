import { describe, expect, it } from "vitest";
import { choiceQuery, hintChoices, matchChoices, modelChoices } from "./choices";
import type { ProviderModels } from "./types";

const values = (hint: string | null) => hintChoices(hint).map((choice) => choice.value);

describe("choiceQuery", () => {
  it("is the command and what is typed of its first argument", () => {
    expect(choiceQuery("/effort ")).toEqual({ name: "effort", arg: "" });
    expect(choiceQuery("/Effort hi")).toEqual({ name: "effort", arg: "hi" });
  });

  it("is null while the name is typed, in a second argument, and in a plain message", () => {
    expect(choiceQuery("/effort")).toBeNull();
    expect(choiceQuery("/effort high ")).toBeNull();
    expect(choiceQuery("/mcp disable gh")).toBeNull();
    expect(choiceQuery("/effort\nhigh")).toBeNull();
    expect(choiceQuery("set /effort high")).toBeNull();
  });
});

describe("hintChoices", () => {
  it("reads the values a hint spells out, required or optional", () => {
    expect(hintChoices("[on|off]")).toEqual([{ value: "on" }, { value: "off" }]);
    expect(values("[fable|opus|sonnet|off]")).toEqual(["fable", "opus", "sonnet", "off"]);
    expect(values("<low|medium|high>")).toEqual(["low", "medium", "high"]);
  });

  it("marks a value more is typed after: its own arguments, or the command's next", () => {
    expect(hintChoices("<low|max|ultracode [on|off]>")).toEqual([
      { value: "low" },
      { value: "max" },
      { value: "ultracode", more: true },
    ]);
    expect(hintChoices("[reconnect|enable|disable [<server>|all]]")).toEqual([
      { value: "reconnect" },
      { value: "enable" },
      { value: "disable", more: true },
    ]);
    expect(hintChoices("[low|high] [--fix] [<pr#>|<branch>]")).toEqual([
      { value: "low", more: true },
      { value: "high", more: true },
    ]);
  });

  it("names each value once and leaves placeholders out", () => {
    expect(values("[off|refresh|flow on|off|still]")).toEqual(["off", "refresh", "flow", "still"]);
    expect(values("[a|b|<number>]")).toEqual(["a", "b"]);
  });

  it("is empty when there is nothing to choose between", () => {
    for (const hint of [
      null,
      "",
      "<model>",
      "[name]",
      "key=value",
      "[auto|<tokens>]",
      "[<pr#>|<branch>|<path>]",
      "<optional custom summarization instructions>",
      "[prompt-audit [<path>]]",
      "[interval] [prompt]",
      "[on|off",
    ]) {
      expect(hintChoices(hint), String(hint)).toEqual([]);
    }
  });
});

describe("modelChoices", () => {
  const section: ProviderModels = {
    provider: "claude",
    name: "Claude Code",
    chat: true,
    default_label: "Opus 5.5",
    models: [
      { id: "fable", name: "Fable 5.2", description: "For your toughest challenges" },
      { id: "sonnet", name: "Sonnet 5.5", description: null },
    ],
  };

  it("are the provider's default and its models, with the one in use marked", () => {
    expect(modelChoices([section], "claude", "sonnet")).toEqual([
      { value: "default", label: "Default", note: "Opus 5.5" },
      { value: "fable", label: "Fable 5.2", note: "For your toughest challenges" },
      { value: "sonnet", label: "Sonnet 5.5", current: true },
    ]);
    expect(modelChoices([section], "claude", null)[0]).toMatchObject({ current: true });
  });

  it("leave out a model the menu does not show, unless it is the one in use", () => {
    const more: ProviderModels = {
      ...section,
      models: [...section.models, { id: "old", name: "Old", description: null, shown: false }],
    };
    const values = (current: string | null) =>
      modelChoices([more], "claude", current).map((choice) => choice.value);
    expect(values(null)).toEqual(["default", "fable", "sonnet"]);
    expect(values("old")).toEqual(["default", "fable", "sonnet", "old"]);
  });

  it("are none for a provider without a list, and before the list has come", () => {
    expect(modelChoices([{ ...section, models: [] }], "claude", null)).toEqual([]);
    expect(modelChoices([section], "codex", null)).toEqual([]);
    expect(modelChoices(null, "claude", null)).toEqual([]);
  });
});

describe("matchChoices", () => {
  const all = [
    { value: "low" },
    { value: "xhigh" },
    { value: "high" },
    { value: "fable", label: "Fable 5.2" },
  ];

  it("brings up all for nothing typed, then what starts with it before what has it", () => {
    expect(matchChoices(all, "")).toEqual(all);
    expect(matchChoices(all, "HI").map((choice) => choice.value)).toEqual(["high", "xhigh"]);
    expect(matchChoices(all, "5.2").map((choice) => choice.value)).toEqual(["fable"]);
    expect(matchChoices(all, "zz")).toEqual([]);
  });
});
