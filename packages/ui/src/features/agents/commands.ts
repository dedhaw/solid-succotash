/**
 * Slash commands of the chat's text bar: a message that is `/name` or
 * `/name arguments`.
 *
 * Most are the provider's own. The daemon lists them (`fetchChatCommands`)
 * and the message is sent as it stands: the provider's CLI runs it. A few are
 * the app's (`APP_COMMANDS`): they act on the tab and are never sent. Those
 * the daemon knows for every provider (`SENT_COMMANDS`) are sent like the
 * provider's own, and are listed without asking the CLI.
 *
 *     const all = slashCommands(listed);
 *     const query = slashQuery(text);            // "co" for "/co"; null for "fix /co"
 *     const shown = query === null ? [] : matchCommands(all, query);
 *     const own = appCommand(text);              // "/new" -> the app's `clear`
 *     const at = mentionQuery("see @src/ma", 11); // { query: "src/ma", start: 4 }
 *
 * To add a command of the app: an entry in `APP_COMMANDS` with a new `run`
 * id, and a case for that id where the view runs them (`runApp`,
 * AgentView.tsx).
 */
import { CHAT_MODES, type ChatCommand, type ChatMode } from "./chat";

/** What a command of the app does. The view switches on it. */
export type AppRun =
  | "clear"
  | "continue"
  | "model"
  | "effort"
  | "mcp"
  | "mode"
  | "plan"
  | "rename"
  | "resume"
  | "stop"
  | "fork"
  | "rewind";

export interface SlashCommand extends ChatCommand {
  /** The app runs it; it is not sent to the agent. */
  app?: true;
  /** What it does, for a command of the app. */
  run?: AppRun;
  /**
   * It throws work away (the chat on screen, the queue): Enter does not run
   * it from the list before a letter of its name is typed.
   */
  discards?: true;
  /**
   * Its arguments are optional and worth a thought: choosing it before its
   * name is typed in full writes it into the text bar, to add to or send.
   */
  offers?: true;
}

/** Commands the app runs itself. They win over a provider's of the same name. */
export const APP_COMMANDS: readonly SlashCommand[] = [
  {
    name: "clear",
    description: "Start a new chat in this tab",
    argument_hint: null,
    aliases: ["new", "reset"],
    app: true,
    run: "clear",
    discards: true,
  },
  {
    name: "model",
    description: "Change the model",
    argument_hint: "<model>",
    aliases: [],
    app: true,
    run: "model",
  },
  {
    name: "effort",
    description: "Change how hard the agent thinks",
    argument_hint: "<level>",
    aliases: [],
    app: true,
    run: "effort",
  },
  {
    name: "auto-continue",
    description: "Go on by itself when a usage limit that stopped the agent has reset",
    argument_hint: "[on|off]",
    aliases: [],
    app: true,
    run: "continue",
  },
  {
    name: "mcp",
    description: "Show this chat's MCP servers",
    argument_hint: null,
    aliases: [],
    app: true,
    run: "mcp",
  },
  {
    name: "mode",
    description: "Change how much the agent does without asking",
    argument_hint: "<auto|ask|accept-edits|plan>",
    aliases: [],
    app: true,
    run: "mode",
  },
  {
    name: "plan",
    description: "Plan mode: the agent reads and plans, and changes nothing",
    argument_hint: null,
    aliases: [],
    app: true,
    run: "plan",
  },
  {
    name: "resume",
    description: "Show this workspace's chats: open, rename or delete one",
    argument_hint: "[title]",
    aliases: ["history", "chats"],
    app: true,
    run: "resume",
  },
  {
    name: "rename",
    description: "Give this chat another title",
    argument_hint: "<title>",
    aliases: [],
    app: true,
    run: "rename",
  },
  {
    name: "stop",
    description: "Stop the agent's turn",
    argument_hint: null,
    aliases: ["interrupt"],
    app: true,
    run: "stop",
  },
  {
    name: "fork",
    description: "Copy this chat into a new tab, to go on from here two ways",
    argument_hint: null,
    aliases: ["branch"],
    app: true,
    run: "fork",
  },
  {
    name: "rewind",
    description: "Go back to an earlier message and say something else",
    argument_hint: null,
    aliases: ["checkpoint"],
    app: true,
    run: "rewind",
  },
];

/**
 * Commands sent to the agent as any message is, which work with every
 * provider: the daemon sees to it. Listed also before the CLI has listed its
 * own, in place of its own of the same name (the skill the app installs).
 */
export const SENT_COMMANDS: readonly SlashCommand[] = [
  {
    name: "monitor-pr",
    description: "Watch a pull request's checks and look into the ones that fail",
    argument_hint: "[number]",
    aliases: [],
    offers: true,
  },
];

/**
 * The app's commands, those sent for every provider, then the provider's
 * that are not among them.
 * `without`: commands of the app that have nothing to act on in this chat
 * (`effort` for a model without levels, `fork` for a chat that cannot be
 * copied); the provider's own is listed then.
 */
export function slashCommands(
  listed: readonly ChatCommand[],
  without: readonly AppRun[] = [],
): SlashCommand[] {
  const apps = APP_COMMANDS.filter((command) => !command.run || !without.includes(command.run));
  const first = [...apps, ...SENT_COMMANDS];
  const own = new Set(first.map((command) => command.name));
  return [...first, ...listed.filter((command) => !own.has(command.name))];
}

/**
 * What is typed of a command's name: the text after the slash while the
 * message is one word that starts with a slash. Null otherwise: the message
 * is not a command, or its name is complete and its arguments are being typed.
 */
export function slashQuery(text: string): string | null {
  return /^\/\S*$/.test(text) ? text.slice(1).toLowerCase() : null;
}

/**
 * The commands a query brings up, best first: the one named exactly so (by
 * name or alias), then names that start with it, then commands with an alias
 * that does, then names that have it further in. Each group keeps the order
 * of `commands`. An empty query brings up all of them.
 */
export function matchCommands<T extends ChatCommand>(commands: readonly T[], query: string): T[] {
  const wanted = query.toLowerCase();
  if (wanted === "") return [...commands];
  const groups: T[][] = [[], [], [], []];
  for (const command of commands) {
    const name = command.name.toLowerCase();
    const aliases = command.aliases.map((alias) => alias.toLowerCase());
    const rank =
      name === wanted || aliases.includes(wanted)
        ? 0
        : name.startsWith(wanted)
          ? 1
          : aliases.some((alias) => alias.startsWith(wanted))
            ? 2
            : name.includes(wanted)
              ? 3
              : -1;
    groups[rank]?.push(command);
  }
  return groups.flat();
}

/** The name and the arguments of a message that is a slash command. */
export function parseSlash(text: string): { name: string; args: string } | null {
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  return match ? { name: (match[1] ?? "").toLowerCase(), args: (match[2] ?? "").trim() } : null;
}

/** The app's own command a message asks for, by name or alias, if it is one. */
export function appCommand(text: string): SlashCommand | null {
  const parsed = parseSlash(text);
  if (!parsed) return null;
  return (
    APP_COMMANDS.find(
      (command) => command.name === parsed.name || command.aliases.includes(parsed.name),
    ) ?? null
  );
}

/**
 * True when a command cannot run without arguments: its hint starts with a
 * `<required>` one. Claude Code also writes `<optional ...>` for one that is not.
 */
export function needsArguments(command: ChatCommand): boolean {
  return /^\s*<(?!optional\b)/i.test(command.argument_hint ?? "");
}

const plain = (word: string) => word.toLowerCase().replace(/[\s_-]+/g, "");

/**
 * The mode a word names, as `/mode` takes it: `accept-edits`, `accept_edits`
 * and `Accept edits` are one mode, and the first letters are enough when
 * only one mode starts with them. Null when it names none.
 */
export function modeNamed(word: string, modes: readonly ChatMode[] = CHAT_MODES): ChatMode | null {
  const wanted = plain(word);
  if (wanted === "") return null;
  const exact = modes.find((mode) => plain(mode) === wanted);
  if (exact) return exact;
  const starts = modes.filter((mode) => plain(mode).startsWith(wanted));
  return starts.length === 1 ? (starts[0] ?? null) : null;
}

/**
 * The file being named at the caret: the word that starts with `@` and ends
 * at the caret, when the `@` begins the text or follows white space (so an
 * e-mail address is not one). `start` is where the `@` is. Null otherwise.
 */
export function mentionQuery(text: string, caret: number): { query: string; start: number } | null {
  const match = /(?:^|\s)@([^\s@]*)$/.exec(text.slice(0, caret));
  if (!match) return null;
  const query = match[1] ?? "";
  return { query, start: caret - query.length - 1 };
}
