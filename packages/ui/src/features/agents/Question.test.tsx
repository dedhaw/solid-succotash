import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { QuestionItem } from "./chat";
import { QuestionRow } from "./Question";

const COLOUR = {
  question: "Which colour?",
  header: "Colour",
  options: [
    { label: "red", description: "Like a tomato" },
    { label: "blue", description: null },
  ],
  multi_select: false,
};
const TOPPINGS = {
  question: "Which toppings?",
  header: null,
  options: [
    { label: "ham", description: null },
    { label: "cheese", description: null },
  ],
  multi_select: true,
};

const asks = (more: Partial<QuestionItem> = {}): QuestionItem => ({
  id: "q",
  at_ms: 0,
  type: "question",
  request_id: "ask-1",
  questions: [COLOUR, TOPPINGS],
  answers: {},
  status: "pending",
  ...more,
});

function draw(item: QuestionItem) {
  const onAnswer = vi.fn();
  const row = (next: QuestionItem) => (
    <QuestionRow item={next} fresh={false} harness="Claude" onAnswer={onAnswer} />
  );
  const { rerender } = render(row(item));
  return { onAnswer, redraw: (next: QuestionItem) => rerender(row(next)) };
}

const answer = () => screen.getByRole("button", { name: "Answer" });
const own = (question: string) =>
  screen.getByRole("textbox", { name: `Your own answer: ${question}` });

describe("a question of the agent", () => {
  it("is answered once every question has an answer", async () => {
    const keys = userEvent.setup();
    const item = asks();
    const { onAnswer } = draw(item);
    expect(screen.getByRole("form", { name: "Claude asks some questions" })).toBeInTheDocument();
    expect(screen.getByText("Like a tomato")).toBeInTheDocument();
    expect(answer()).toBeDisabled();

    await keys.click(screen.getByRole("radio", { name: "red" }));
    await keys.click(screen.getByRole("radio", { name: "blue" }));
    expect(screen.getByRole("radio", { name: "red" })).not.toBeChecked();
    expect(answer()).toBeDisabled();
    await keys.click(screen.getByRole("checkbox", { name: "cheese" }));
    await keys.click(screen.getByRole("checkbox", { name: "ham" }));
    await keys.click(answer());
    // In the order they are offered; a list only where several may be chosen.
    expect(onAnswer.mock.calls).toEqual([
      [item, { "Which colour?": "blue", "Which toppings?": ["ham", "cheese"] }],
    ]);
  });

  it("takes the person's own words, in place of a choice or beside some", async () => {
    const keys = userEvent.setup();
    const item = asks();
    const { onAnswer } = draw(item);
    await keys.click(screen.getByRole("radio", { name: "red" }));
    // Writing picks Other.
    await keys.type(own("Which colour?"), "  teal, please ");
    expect(screen.getByRole("radio", { name: "red" })).not.toBeChecked();
    await keys.click(screen.getByRole("checkbox", { name: "ham" }));
    // Other with nothing written is not an answer yet: it is not dropped in silence.
    await keys.click(screen.getByRole("checkbox", { name: "Other" }));
    expect(own("Which toppings?")).toHaveFocus();
    expect(answer()).toBeDisabled();
    await keys.keyboard("olives{Enter}");
    expect(onAnswer.mock.calls).toEqual([
      [item, { "Which colour?": "teal, please", "Which toppings?": ["ham", "olives"] }],
    ]);
  });

  it("works from the keyboard alone, and does not take it by itself", async () => {
    const keys = userEvent.setup();
    const item = asks({ questions: [TOPPINGS] });
    const { onAnswer } = draw(item);
    expect(document.body).toHaveFocus();
    await keys.tab();
    expect(screen.getByRole("checkbox", { name: "ham" })).toHaveFocus();
    await keys.keyboard(" ");
    await keys.tab();
    await keys.tab();
    await keys.tab();
    expect(own("Which toppings?")).toHaveFocus();
    await keys.tab();
    expect(screen.getByRole("button", { name: "Skip" })).toHaveFocus();
    await keys.tab();
    expect(answer()).toHaveFocus();
    await keys.keyboard("{Enter}");
    expect(onAnswer).toHaveBeenLastCalledWith(item, { "Which toppings?": ["ham"] });
  });

  it("can always be skipped, and answered when it offers no choices", async () => {
    const keys = userEvent.setup();
    const item = asks({ questions: [{ ...COLOUR, options: [] }] });
    const { onAnswer } = draw(item);
    await keys.click(screen.getByRole("button", { name: "Skip" }));
    expect(onAnswer).toHaveBeenLastCalledWith(item, null);
    await keys.type(own("Which colour?"), "green{Enter}");
    expect(onAnswer).toHaveBeenLastCalledWith(item, { "Which colour?": "green" });
  });

  it("is its questions and answers once answered, or says that it was not", () => {
    const { redraw } = draw(asks());
    redraw(
      asks({
        status: "answered",
        answers: { "Which colour?": ["blue"], "Which toppings?": ["ham", "cheese"] },
      }),
    );
    const rows = () =>
      [...document.querySelectorAll(".ag-answered")].map((row) => row.textContent?.trim());
    expect(rows()).toEqual(["Which colour? blue", "Which toppings? ham, cheese"]);
    expect(within(document.body).queryByRole("form")).toBeNull();
    redraw(asks({ status: "cancelled", questions: [COLOUR] }));
    expect(rows()).toEqual(["Which colour? Not answered"]);
  });
});
