/**
 * Which model an agent is on, in words: what the agent's CLI reports, not
 * only what was asked for. The tab and the selector on the text bar say it.
 */
import { modelName } from "./agentData";
import type { ChatSession } from "./chat";
import type { ProviderModels } from "./types";

/** What an agent on no known model is said to be on: its CLI's own default. */
export const DEFAULT_MODEL = "Default";

/**
 * A reported id in words: the provider's name for it if it lists that id,
 * else, for the full ids Claude Code reports ("claude-opus-5-5-20260101"),
 * the family and version ("Opus 5.5"). Any other id is said as it is.
 */
export function reportedName(
  models: ProviderModels[] | null,
  providerId: string,
  id: string,
): string {
  const listed = modelName(models, providerId, id);
  if (listed !== id) return listed;
  const parts = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/.exec(id);
  if (!parts) return id;
  const [, family = "", major, minor, long] = parts;
  const name = `${family.charAt(0).toUpperCase()}${family.slice(1)} ${major}`;
  return `${name}${minor ? `.${minor}` : ""}${long ? " (1M)" : ""}`;
}

/**
 * The model of a tab's agent. `picked` is the one asked for (null: the CLI's
 * default): it is said only while there is no report to go by, and for a chat
 * whose agent is not running and starts with another model next time.
 */
export function runningModel(
  models: ProviderModels[] | null,
  providerId: string,
  chat: Pick<ChatSession, "model" | "running"> | null | undefined,
  picked: string | null,
): string {
  const asked = picked === null ? null : modelName(models, providerId, picked);
  const reported = chat?.model;
  if (!reported) return asked ?? DEFAULT_MODEL;
  const name = reportedName(models, providerId, reported);
  if (chat.running || picked === null || asked === null) return name;
  // "sonnet" was asked for and "claude-sonnet-5-5" reported: the same model.
  const same = asked === name || reported.includes(picked.replace(/\[1m\]$/, ""));
  return same ? name : asked;
}
