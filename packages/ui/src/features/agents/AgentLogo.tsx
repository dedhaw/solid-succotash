/**
 * The mark of an agent, drawn before its name wherever the app names one, on
 * desktop and on the phone.
 *
 * Claude Code, Codex and Antigravity get their maker's own mark, on the
 * maker's own background. The files come from each maker's brand page;
 * docs/features/agents.md, "Agent marks", says which file, from where, and
 * what each maker's terms say. Every other agent, a provider of your own
 * included, gets the app's neutral mark: two letters of its name on a small
 * tile, in the colour of the text around it.
 */
import "./agentLogo.css";
import antigravityMark from "./logos/antigravity.svg";
import claudeMark from "./logos/claude.svg";

/** "Claude Code" → "CC", "Codex" → "Co". */
export function initials(name: string): string {
  const words = name.split(/[\s_/-]+/).filter(Boolean);
  const [first = "", second = ""] =
    words.length > 1 ? words.map((word) => [...word][0] ?? "") : [...(words[0] ?? "?")];
  return first.toUpperCase() + (words.length > 1 ? second.toUpperCase() : second.toLowerCase());
}

export type Brand = "claude" | "codex" | "antigravity";

/** The maker whose mark stands for this agent; a name or a provider id. */
export function brandOf(name: string): Brand | null {
  switch (
    name
      .trim()
      .toLowerCase()
      .replace(/[\s_-]+/g, " ")
  ) {
    case "claude":
    case "claude code":
      return "claude";
    case "codex":
      return "codex";
    case "antigravity":
    case "agy":
      return "antigravity";
    default:
      return null;
  }
}

/** The OpenAI Blossom, as drawn in the Codex lockup of OpenAI's logo pack. */
const BLOSSOM =
  "M252.696 108.76C289.08 99.0102 326.139 110.262 351.012 135.082C384.964 126.023 422.686 134.81 449.319 161.442C475.953 188.076 484.738 225.801 475.679 259.75V259.753C500.503 284.626 511.752 321.686 502.005 358.069C492.257 394.45 463.982 420.921 430.049 430.052C420.92 463.983 394.451 492.258 358.068 502.006C321.687 511.753 284.624 500.5 259.752 475.68C225.799 484.74 188.077 475.954 161.445 449.321C134.812 422.688 126.024 384.963 135.084 351.014C110.261 326.14 99.0114 289.081 108.759 252.697C118.506 216.317 146.783 189.845 180.714 180.715C189.843 146.784 216.313 118.508 252.696 108.76ZM374.148 406.988C374.148 411.112 371.948 414.926 368.375 416.987L283.614 465.922C302.37 480.4 327.428 486.272 352.081 479.667C386.848 470.35 409.91 439.142 410.396 404.85V317.594C410.396 314.958 408.967 312.501 406.686 311.183L374.148 292.396V406.988ZM251.77 415.736C248.2 417.798 243.798 417.798 240.225 415.736L155.466 366.801C152.307 390.285 159.749 414.92 177.797 432.969H177.794C203.246 458.417 241.803 462.784 271.745 446.06L347.315 402.431C349.6 401.113 351.012 398.647 351.012 396.011V358.441L251.77 415.736ZM368.459 220.543C366.178 219.225 363.333 219.234 361.052 220.552L328.514 239.339L427.756 296.634C431.33 298.696 433.529 302.51 433.529 306.634V404.505C455.446 395.501 473.061 376.736 479.666 352.083C488.98 317.319 473.485 281.741 444.029 264.172L368.459 220.543ZM177.234 206.261C155.317 215.265 137.703 234.031 131.098 258.683C121.784 293.447 137.278 329.026 166.734 346.593L242.304 390.223C244.586 391.541 247.429 391.533 249.711 390.215L282.249 371.428L183.008 314.132C179.435 312.069 177.234 308.257 177.234 304.133V206.261ZM259.749 279.037V331.73L305.382 358.075L351.015 331.73V279.037L305.382 252.692L259.749 279.037ZM327.15 144.844C308.393 130.367 283.335 124.495 258.682 131.1C223.916 140.416 200.854 171.625 200.367 205.916V293.173C200.368 295.809 201.797 298.266 204.079 299.584L236.616 318.37V203.777C236.616 199.654 238.816 195.84 242.389 193.779L327.15 144.844ZM432.97 177.798C407.517 152.348 368.961 147.981 339.018 164.705L263.448 208.335C261.164 209.653 259.752 212.12 259.752 214.755V252.326L358.993 195.029C362.563 192.967 366.966 192.967 370.539 195.029L455.297 243.966C458.458 220.482 451.015 195.847 432.967 177.798H432.97Z";

/** Decoration: the agent's name is always said next to it. */
export function AgentLogo({ name, size = 16 }: { name: string; size?: number }) {
  const brand = brandOf(name);
  const frame = {
    width: size,
    height: size,
    focusable: false,
    "data-brand": brand ?? undefined,
  } as const;
  switch (brand) {
    case "claude":
      // Anthropic's Claude icon, whole: the ivory spark on its clay tile.
      return (
        <svg className="ag-logo ag-logo-brand" viewBox="0 0 128 128" aria-hidden="true" {...frame}>
          <image href={claudeMark} width="128" height="128" />
        </svg>
      );
    case "codex":
      // Black and white are the two colours the logo pack has; the tile takes
      // the one that stands out from the theme (agentLogo.css).
      return (
        <svg
          className="ag-logo ag-logo-brand"
          viewBox="15.4 15.4 580 580"
          aria-hidden="true"
          {...frame}
        >
          <rect className="ag-logo-tile" x="15.4" y="15.4" width="580" height="580" rx="136" />
          <path className="ag-logo-glyph" fillRule="evenodd" clipRule="evenodd" d={BLOSSOM} />
        </svg>
      );
    case "antigravity":
      // The full-colour symbol on white, as on Antigravity's own app icon.
      return (
        <svg
          className="ag-logo ag-logo-brand"
          viewBox="-14 -14 235 235"
          aria-hidden="true"
          {...frame}
        >
          <rect x="-14" y="-14" width="235" height="235" rx="55" fill="#fff" />
          <rect className="ag-logo-edge" x="-10" y="-10" width="227" height="227" rx="51" />
          <image href={antigravityMark} width="207" height="207" />
        </svg>
      );
    default:
      return (
        <svg className="ag-logo" viewBox="0 0 16 16" aria-hidden="true" {...frame}>
          <rect width="16" height="16" rx="4.5" />
          <text x="8" y="11.1" textAnchor="middle">
            {initials(name)}
          </text>
        </svg>
      );
  }
}
