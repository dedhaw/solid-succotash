import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { ContextNote } from "./ContextNote";

it("shows once the context window is filling up, with the counts in its tooltip", () => {
  const context = { used_tokens: 40_000, max_tokens: 200_000, percent: 20 };
  const { container, rerender } = render(<ContextNote context={context} />);
  expect(container).toBeEmptyDOMElement();

  rerender(<ContextNote context={{ ...context, used_tokens: 144_000, percent: 72 }} />);
  expect(screen.getByText("Context 72% full")).toHaveAttribute(
    "title",
    "144k of 200k tokens used. /compact makes room.",
  );

  rerender(<ContextNote context={undefined} />);
  expect(container).toBeEmptyDOMElement();
});
