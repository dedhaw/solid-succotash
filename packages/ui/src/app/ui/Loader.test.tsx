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
    // The block size draws the frog's face: two eyes, a mouth and a nose.
    expect(mark).toHaveAttribute("data-variant", "froak");
    expect(mark?.querySelectorAll(".ws-loader-eye")).toHaveLength(2);
    expect(mark?.querySelectorAll(".ws-loader-mouth")).toHaveLength(1);
    expect(mark?.querySelectorAll(".ws-loader-nose")).toHaveLength(2);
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

  it.each([
    ["inline", "boxes"],
    ["block", "froak"],
    ["stage", "peek"],
  ] as const)("draws %s as %s unless told otherwise", (size, variant) => {
    const { rerender } = render(<Loader size={size} label="Waiting…" />);
    const mark = () => screen.getByRole("status").querySelector(".ws-loader-mark");
    expect(mark()).toHaveAttribute("data-variant", variant);
    rerender(<Loader size={size} variant="blink" label="Waiting…" />);
    expect(mark()).toHaveAttribute("data-variant", "blink");
  });

  it("draws four boxes, and the frog behind the big box for blink and peek", () => {
    const { container, rerender } = render(<LoaderMark />);
    expect(container.querySelectorAll(".ws-loader-box")).toHaveLength(4);
    for (const variant of ["blink", "peek"] as const) {
      rerender(<LoaderMark size="block" variant={variant} />);
      expect(container.querySelectorAll(".ws-loader-box")).toHaveLength(0);
      expect(container.querySelectorAll(".ws-loader-rise .ws-loader-eye")).toHaveLength(2);
      expect(container.querySelectorAll(".ws-loader-big")).toHaveLength(1);
    }
  });

  it("has no ids, so many can be on a page", () => {
    const { container } = render(
      <>
        <LoaderMark variant="boxes" />
        <LoaderMark variant="froak" />
        <LoaderMark variant="blink" />
        <LoaderMark variant="peek" />
      </>,
    );
    expect(container.querySelectorAll("[id]")).toHaveLength(0);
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
