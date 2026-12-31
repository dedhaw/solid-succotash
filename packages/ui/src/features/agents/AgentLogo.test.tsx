import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AgentLogo, initials } from "./AgentLogo";

describe("AgentLogo", () => {
  it.each([
    ["Claude Code", "CC"],
    ["Codex", "Co"],
    ["opencode", "Op"],
    ["Antigravity", "An"],
    ["Gemini CLI", "GC"],
    ["my-agent", "MA"],
    ["q", "Q"],
    ["", "?"],
  ])("draws %j as %j", (name, mark) => {
    expect(initials(name)).toBe(mark);
  });

  it("is decoration: the name beside it is what is read out", () => {
    const { container } = render(<AgentLogo name="Codex" size={14} />);
    const svg = container.querySelector("svg");
    expect(svg).toHaveAttribute("aria-hidden", "true");
    expect(svg).toHaveAttribute("width", "14");
    expect(svg).toHaveTextContent("Co");
  });
});
