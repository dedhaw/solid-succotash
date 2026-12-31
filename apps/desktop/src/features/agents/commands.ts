/**
 * Slash commands of the chat's text bar: a message that is `/name` or
 * `/name arguments`.
 *
 * Most are the provider's own. The daemon lists them (`fetchChatCommands`)
 * and the message is sent as it stands: the provider's CLI runs it. A few are
 * the app's (`APP_COMMANDS`): they act on the tab and are never sent.
 *
 *     const all = slashCommands(listed);
 *     const query = slashQuery(text);            // "co" for "/co"; null for "fix /co"
 *     const shown = query === null ? [] : matchCommands(all, query);
 *     const own = appCommand(text);              // "/new" -> the app's `clear`
 */
import type { ChatCommand } from "./chat";

export interface SlashCommand extends ChatCommand {
  /** The app runs it; it is not sent to the agent. */
  app?: true;
  /**
   * It throws work away (the chat on screen, the queue): Enter does not run
   * it from the list before a letter of its name is typed.
   */
  discards?: true;
}

/** Commands the app runs itself. They win over a provider's of the same name. */
export const APP_COMMANDS: readonly SlashCommand[] = [
  {
    name: "clear",
    description: "Start a new chat in this tab",
    argument_hint: null,
    aliases: ["new", "reset"],
    app: true,
    discards: true,
  },
];

/** The app's commands, then the provider's that the app does not have. */
export function slashCommands(listed: readonly ChatCommand[]): SlashCommand[] {
  const own = new Set(APP_COMMANDS.map((command) => command.name));
  return [...APP_COMMANDS, ...listed.filter((command) => !own.has(command.name))];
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
