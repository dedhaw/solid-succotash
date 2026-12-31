import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AgentLogo, brandOf, initials } from "./AgentLogo";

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

  it.each([
    ["Claude Code", "claude"],
    ["Claude", "claude"],
    ["claude", "claude"],
    ["Codex", "codex"],
    ["Antigravity", "antigravity"],
    ["agy", "antigravity"],
    ["opencode", null],
    ["Gemini CLI", null],
    ["Claude Proxy", null],
  ])("takes the maker's mark for %j: %j", (name, brand) => {
    expect(brandOf(name)).toBe(brand);
  });

  it("draws a maker's mark in place of the letters", () => {
    for (const name of ["Claude Code", "Codex", "Antigravity"]) {
      const { container } = render(<AgentLogo name={name} />);
      const svg = container.querySelector("svg.ag-logo");
      expect(svg).toHaveAttribute("data-brand", brandOf(name) ?? "");
      expect(svg).toHaveAttribute("aria-hidden", "true");
      expect(svg?.querySelector("text")).toBeNull();
      expect(svg?.querySelector("image, path")).not.toBeNull();
    }
  });

  it("is decoration: the name beside it is what is read out", () => {
    const { container } = render(<AgentLogo name="opencode" size={14} />);
    const svg = container.querySelector("svg");
    expect(svg).toHaveAttribute("aria-hidden", "true");
    expect(svg).toHaveAttribute("width", "14");
    expect(svg).not.toHaveAttribute("data-brand");
    expect(svg).toHaveTextContent("Op");
  });
});
