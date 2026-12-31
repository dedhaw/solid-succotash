/**
 * The effort level of a chat: how hard the agent thinks. Which levels there
 * are depends on the model (`effort_levels`); a model without any, or a
 * daemon from before them, has no picker and no `/effort` of the app.
 */
import type { Choice } from "./choices";
import type { ProviderModels } from "./types";

/** The levels of a model of a provider, least first. A null model is the provider's default. */
export function effortLevels(
  models: readonly ProviderModels[] | null,
  providerId: string,
  model: string | null,
): readonly string[] {
  const section = models?.find((entry) => entry.provider === providerId);
  const levels =
    model === null
      ? section?.default_effort_levels
      : section?.models.find((entry) => entry.id === model)?.effort_levels;
  return levels ?? NONE;
}

const NONE: readonly string[] = [];

/** What a level is called: `xhigh` is "Extra high", any other its own word. */
export function effortName(level: string): string {
  if (level === "xhigh") return "Extra high";
  return level.charAt(0).toUpperCase() + level.slice(1);
}

/** What `/effort` and the picker choose from: the default, then each level. */
export function effortChoices(
  levels: readonly string[],
  current: string | null,
  inUse?: string,
): Choice[] {
  if (levels.length === 0) return [];
  const base: Choice = { value: "default", label: "Default" };
  // Only while the default is in use is it known which level that is.
  if (current === null && inUse) base.note = effortName(inUse);
  return [
    current === null ? { ...base, current: true } : base,
    ...levels.map((level) => {
      const choice: Choice = { value: level, label: effortName(level) };
      return level === current ? { ...choice, current: true as const } : choice;
    }),
  ];
}
