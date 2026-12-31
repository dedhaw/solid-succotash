import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Loader, LoaderMark } from "./Loader";

describe("Loader", () => {
  it("announces its label politely and hides the mark from screen readers", () => {
    render(<Loader label="Loading agents…" />);
    const status = screen.getByRole("status");
    expect(status).toHaveAttribute("aria-live", "polite");
    expect(status).toHaveTextContent("Loading agents…");
    expect(status).toHaveAttribute("data-size", "block");
    const mark = status.querySelector(".ws-loader-mark");
    expect(mark).toHaveAttribute("aria-hidden", "true");
    // A trunk and three branches.
    expect(mark?.querySelectorAll(".ws-loader-trunk")).toHaveLength(1);
    expect(mark?.querySelectorAll(".ws-loader-branch")).toHaveLength(3);
  });

  it("keeps a hidden label readable by screen readers", () => {
    render(<Loader label="Opening solid-succotash…" hideLabel />);
    const label = screen.getByText("Opening solid-succotash…");
    expect(label).toHaveClass("sr-only");
    expect(screen.getByRole("status")).toContainElement(label);
  });

  it.each(["inline", "block", "stage"] as const)("draws the %s size", (size) => {
    render(<Loader size={size} label="Waiting…" />);
    const status = screen.getByRole("status");
    expect(status).toHaveAttribute("data-size", size);
    expect(status.querySelector(".ws-loader-mark")).toHaveAttribute("data-size", size);
    // Inline sits in a line of text, so it must not be a block element.
    expect(status.tagName).toBe(size === "inline" ? "SPAN" : "DIV");
  });

  it("waits before showing unless told the wait is long", () => {
    const { rerender } = render(<Loader label="Waiting…" />);
    expect(screen.getByRole("status")).not.toHaveAttribute("data-immediate");
    rerender(<Loader label="Waiting…" immediate />);
    expect(screen.getByRole("status")).toHaveAttribute("data-immediate", "true");
  });

  it("can fill a pane and take a class from its caller", () => {
    render(<Loader label="Waiting…" fill className="mine" />);
    const status = screen.getByRole("status");
    expect(status).toHaveAttribute("data-fill", "true");
    expect(status).toHaveClass("ws-loader", "mine");
  });

  it("offers the mark alone for busy buttons, with no status of its own", () => {
    render(
      <button type="button" disabled>
        <LoaderMark />
        Opening
      </button>,
    );
    expect(screen.getByRole("button", { name: "Opening" })).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});
