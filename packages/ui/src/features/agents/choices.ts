/**
 * The choices of a slash command's first argument, for the list that opens
 * over the text bar once the command's name is typed in full (`/effort `).
 *
 * Most come from the command's own argument hint, when the CLI writes the
 * values out (`<low|medium|high>`, `[on|off]`). `/model` has the models the
 * model menu lists instead: its hint is only `<model>`.
 *
 *     const at = choiceQuery("/effort hi");        // { name: "effort", arg: "hi" }
 *     const all = hintChoices("<low|medium|high>"); // low, medium, high
 *     const shown = matchChoices(all, at.arg);      // high
 */
import { menuModels, type ProviderModels } from "./types";

export interface Choice {
  /** What goes after the command's name. */
  value: string;
  /** What the row says, when that is not the value: a model's name. */
  label?: string;
  /** A few words beside it. */
  note?: string;
  /** More is typed after it (`/mcp disable <server>`): choosing it writes it, and does not send. */
  more?: true;
  /** The one in use. */
  current?: true;
}

/**
 * The command and what is typed of its first argument: the message is a
 * command's name, white space, and at most one word. Null otherwise: the name
 * is still being typed, or a second argument has begun.
 */
export function choiceQuery(text: string): { name: string; arg: string } | null {
  const match = /^\/(\S+)[^\S\n]+(\S*)$/.exec(text);
  return match ? { name: (match[1] ?? "").toLowerCase(), arg: match[2] ?? "" } : null;
}

const OPENS = "<[";
const CLOSES = ">]";

/**
 * The values a hint spells out for the first argument: `[on|off]` gives `on`
 * and `off`. A part that is a placeholder (`<tokens>`) is left out. Empty
 * when the hint names fewer than two values: there is nothing to choose.
 */
export function hintChoices(hint: string | null): Choice[] {
  const text = (hint ?? "").trim();
  if (!OPENS.includes(text.charAt(0)) || text === "") return [];
  // The first group, to the bracket that closes it; its parts are split at
  // the bars that are not inside a group of their own.
  const parts: string[] = [];
  let depth = 0;
  let from = 1;
  let end = -1;
  for (let at = 0; at < text.length; at += 1) {
    const char = text.charAt(at);
    if (OPENS.includes(char)) depth += 1;
    else if (CLOSES.includes(char)) depth -= 1;
    else if (char === "|" && depth === 1) {
      parts.push(text.slice(from, at));
      from = at + 1;
    }
    if (depth === 0) {
      end = at;
      break;
    }
  }
  if (end < 0 || parts.length === 0) return [];
  parts.push(text.slice(from, end));
  const follows = text.slice(end + 1).trim() !== "";

  const choices: Choice[] = [];
  for (const part of parts) {
    const [value = "", ...rest] = part.trim().split(/\s+/);
    if (!/^[a-z0-9][\w.:-]*$/i.test(value)) continue;
    if (choices.some((choice) => choice.value === value)) continue;
    choices.push(rest.length > 0 || follows ? { value, more: true } : { value });
  }
  return choices.length < 2 ? [] : choices;
}

/**
 * The models `/model` chooses from: the provider's default, then each model
 * the model menu shows. `current` is the model in use (null:
 * the default). Empty for a provider that lists no models.
 */
export function modelChoices(
  models: readonly ProviderModels[] | null,
  provider: string,
  current: string | null,
): Choice[] {
  const section = models?.find((entry) => entry.provider === provider);
  if (!section || section.models.length === 0) return [];
  const mark = (choice: Choice, id: string | null): Choice =>
    id === current ? { ...choice, current: true } : choice;
  return [
    mark(
      {
        value: "default",
        label: "Default",
        ...(section.default_label ? { note: section.default_label } : {}),
      },
      null,
    ),
    ...menuModels(section, current).map((model) =>
      mark(
        {
          value: model.id,
          label: model.name,
          ...(model.description ? { note: model.description } : {}),
        },
        model.id,
      ),
    ),
  ];
}

/**
 * The choices what is typed brings up: those whose value or label starts
 * with it, then those that have it further in. Nothing typed brings up all.
 */
export function matchChoices(choices: readonly Choice[], typed: string): Choice[] {
  const wanted = typed.toLowerCase();
  if (wanted === "") return [...choices];
  const groups: Choice[][] = [[], []];
  for (const choice of choices) {
    const names = [choice.value, choice.label ?? ""].map((name) => name.toLowerCase());
    const rank = names.some((name) => name.startsWith(wanted))
      ? 0
      : names.some((name) => name.includes(wanted))
        ? 1
        : -1;
    groups[rank]?.push(choice);
  }
  return groups.flat();
}
