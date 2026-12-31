import { describe, expect, it } from "vitest";
import type { ChatCommand } from "./chat";
import {
  APP_COMMANDS,
  appCommand,
  matchCommands,
  mentionQuery,
  modeNamed,
  needsArguments,
  parseSlash,
  SENT_COMMANDS,
  type SlashCommand,
  slashCommands,
  slashQuery,
} from "./commands";

const command = (name: string, more: Partial<ChatCommand> = {}): ChatCommand => ({
  name,
  description: "",
  argument_hint: null,
  aliases: [],
  ...more,
});
const names = (commands: ChatCommand[]) => commands.map((each) => each.name);

describe("slashQuery", () => {
  it("is what is typed of the name, while the message is one word after a slash", () => {
    expect(slashQuery("/")).toBe("");
    expect(slashQuery("/Co")).toBe("co");
    expect(slashQuery("/anthropic-skills:pdf")).toBe("anthropic-skills:pdf");
  });

  it("is null once arguments follow, and for a message that is not a command", () => {
    expect(slashQuery("")).toBeNull();
    expect(slashQuery("/compact ")).toBeNull();
    expect(slashQuery("/model sonnet")).toBeNull();
    expect(slashQuery("fix /etc/hosts")).toBeNull();
    expect(slashQuery(" /compact")).toBeNull();
    expect(slashQuery("/one\n/two")).toBeNull();
  });
});

describe("matchCommands", () => {
  const all = [
    command("recap"),
    command("compact"),
    command("usage", { aliases: ["cost", "stats"] }),
    command("context"),
    command("co"),
    command("clear", { aliases: ["reset", "new"] }),
  ];

  it("brings up everything for an empty query, in the order given", () => {
    expect(names(matchCommands(all, ""))).toEqual(names(all));
  });

  it("puts the exact name first, then names that start so, aliases, and names that contain it", () => {
    expect(names(matchCommands(all, "co"))).toEqual(["co", "compact", "context", "usage"]);
    expect(names(matchCommands(all, "CA"))).toEqual(["recap"]);
    expect(names(matchCommands(all, "new"))).toEqual(["clear"]);
    expect(names(matchCommands(all, "re"))).toEqual(["recap", "clear"]);
    expect(matchCommands(all, "zzz")).toEqual([]);
  });
});

describe("the app's own commands", () => {
  it("come first and stand in for a provider's of the same name", () => {
    const listed = [command("compact"), command("clear", { description: "The agent's" })];
    const merged = slashCommands(listed);
    expect(names(merged)).toEqual([...names([...APP_COMMANDS]), "monitor-pr", "compact"]);
    expect(merged.find((each) => each.name === "clear")?.app).toBe(true);
  });

  it("leave a provider's own in place where the app's has nothing to act on", () => {
    const merged = slashCommands([command("effort", { description: "The agent's" })], ["effort"]);
    expect(merged.filter((each) => each.name === "effort")).toEqual([
      command("effort", { description: "The agent's" }),
    ]);
  });

  it("are found by name or alias, whatever follows", () => {
    expect(appCommand("/clear")?.name).toBe("clear");
    expect(appCommand("  /NEW  ")?.name).toBe("clear");
    expect(appCommand("/reset the lot")?.name).toBe("clear");
    expect(appCommand("/clearly")).toBeNull();
    expect(appCommand("/compact")).toBeNull();
    expect(appCommand("clear")).toBeNull();
  });
});

describe("/monitor-pr", () => {
  const own = SENT_COMMANDS.find((each) => each.name === "monitor-pr");

  it("is there before the agent has listed its commands, and once when its list has it too", () => {
    expect(slashCommands([]).filter((each) => each.name === "monitor-pr")).toEqual([own]);
    const skill = command("monitor-pr", { description: "The skill's own words" });
    const merged = slashCommands([command("compact"), skill]);
    expect(merged.filter((each) => each.name === "monitor-pr")).toEqual([own]);
  });

  it("is sent, not run by the app, and does without its number", () => {
    expect(appCommand("/monitor-pr 532")).toBeNull();
    expect(own?.app).toBeUndefined();
    expect(needsArguments(own as SlashCommand)).toBe(false);
  });
});

describe("parseSlash", () => {
  it("splits a command into its name and its arguments", () => {
    expect(parseSlash("/model  sonnet ")).toEqual({ name: "model", args: "sonnet" });
    expect(parseSlash("/Compact keep\nthe plan")).toEqual({
      name: "compact",
      args: "keep\nthe plan",
    });
    expect(parseSlash("/usage")).toEqual({ name: "usage", args: "" });
    expect(parseSlash("/")).toBeNull();
    expect(parseSlash("hello /usage")).toBeNull();
  });
});

describe("needsArguments", () => {
  it("is true only when the hint starts with a required argument", () => {
    expect(needsArguments(command("model", { argument_hint: "<model>" }))).toBe(true);
    expect(needsArguments(command("compact", { argument_hint: "[instructions]" }))).toBe(false);
    expect(
      needsArguments(command("compact", { argument_hint: "<optional custom instructions>" })),
    ).toBe(false);
    expect(needsArguments(command("usage"))).toBe(false);
  });
});

describe("modeNamed", () => {
  it("takes a mode however it is written, and by its first letters when they are one mode's", () => {
    expect(modeNamed("plan")).toBe("plan");
    expect(modeNamed("accept-edits")).toBe("accept_edits");
    expect(modeNamed("Accept edits")).toBe("accept_edits");
    expect(modeNamed("acc")).toBe("accept_edits");
    expect(modeNamed("p")).toBe("plan");
    // `a` could be three of them.
    expect(modeNamed("a")).toBeNull();
    expect(modeNamed("sideways")).toBeNull();
    // Only among those the agent has.
    expect(modeNamed("auto", ["ask", "plan"])).toBeNull();
    expect(modeNamed("a", ["ask", "plan"])).toBe("ask");
    expect(modeNamed("")).toBeNull();
  });
});

describe("mentionQuery", () => {
  it("is the word after an @ that ends at the caret, and where the @ is", () => {
    expect(mentionQuery("@", 1)).toEqual({ query: "", start: 0 });
    expect(mentionQuery("see @src/ma", 11)).toEqual({ query: "src/ma", start: 4 });
    expect(mentionQuery("see @src/ma and more", 11)).toEqual({ query: "src/ma", start: 4 });
    expect(mentionQuery("a\n@b", 4)).toEqual({ query: "b", start: 2 });
  });

  it("is null away from such a word, and for an address", () => {
    expect(mentionQuery("see @src/ma and more", 20)).toBeNull();
    expect(mentionQuery("see @src ", 9)).toBeNull();
    expect(mentionQuery("me@example.com", 14)).toBeNull();
    expect(mentionQuery("plain", 5)).toBeNull();
  });
});

describe("the app's commands", () => {
  it("each say what they run, and are found by name or alias", () => {
    expect(APP_COMMANDS.map((each) => [each.name, each.run])).toEqual([
      ["clear", "clear"],
      ["model", "model"],
      ["effort", "effort"],
      ["auto-continue", "continue"],
      ["mcp", "mcp"],
      ["mode", "mode"],
      ["plan", "plan"],
      ["resume", "resume"],
      ["rename", "rename"],
      ["stop", "stop"],
      ["fork", "fork"],
      ["rewind", "rewind"],
    ]);
    expect(appCommand("/history")?.run).toBe("resume");
    expect(appCommand("/chats login")?.run).toBe("resume");
    // `/rename` cannot do without its title; `/resume` can do without a filter.
    expect(needsArguments(appCommand("/rename") as SlashCommand)).toBe(true);
    expect(needsArguments(appCommand("/resume") as SlashCommand)).toBe(false);
    expect(appCommand("/interrupt")?.run).toBe("stop");
    expect(appCommand("/mode plan")?.run).toBe("mode");
    expect(appCommand("/compact")).toBeNull();
  });
});
