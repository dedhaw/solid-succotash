/**
 * The mark of an agent, drawn before its name wherever the app names one: two
 * letters of its name on a small tile, in the colour of the text around it.
 *
 * It is the app's own neutral mark for every agent, on purpose. None of the
 * makers' terms were found to allow their logo here, at this size, beside a
 * name and a model: docs/features/agents.md, "Agent marks", lists what each
 * one says and where. An official mark that is cleared later goes here.
 */
import "./agentLogo.css";

/** "Claude Code" → "CC", "Codex" → "Co". */
export function initials(name: string): string {
  const words = name.split(/[\s_/-]+/).filter(Boolean);
  const [first = "", second = ""] =
    words.length > 1 ? words.map((word) => [...word][0] ?? "") : [...(words[0] ?? "?")];
  return first.toUpperCase() + (words.length > 1 ? second.toUpperCase() : second.toLowerCase());
}

/** Decoration: the agent's name is always said next to it. */
export function AgentLogo({ name, size = 16 }: { name: string; size?: number }) {
  return (
    <svg
      className="ag-logo"
      viewBox="0 0 16 16"
      width={size}
      height={size}
      aria-hidden="true"
      focusable="false"
    >
      <rect width="16" height="16" rx="4.5" />
      <text x="8" y="11.1" textAnchor="middle">
        {initials(name)}
      </text>
    </svg>
  );
}
