import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ChatItem } from "./chat";
import { Transcript } from "./Transcript";

function transcript(items: ChatItem[]) {
  return render(
    <Transcript
      items={items}
      loaded
      pending={null}
      thinking={false}
      error={null}
      harness="Claude Code"
      visible
      sent={0}
      entering={false}
      onAnswer={() => {}}
    />,
  );
}

describe("notices", () => {
  it("shows what a hook says to the person as a quiet row of plain text", () => {
    const { container } = transcript([
      {
        id: "i1",
        at_ms: 1,
        type: "notice",
        level: "info",
        text: "Claude Code is being enhanced by team context from SageOx.\nThis session is being recorded.",
      },
      {
        id: "i2",
        at_ms: 2,
        type: "notice",
        level: "warning",
        text: 'UserPromptSubmit operation blocked by hook:\n<img src=x onerror="alert(1)"> **no**',
      },
    ]);
    const rows = container.querySelectorAll(".ag-notice");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveAttribute("data-level", "info");
    expect(rows[0]).toHaveTextContent("This session is being recorded.");
    expect(rows[1]).toHaveAttribute("data-level", "warning");
    // A hook's words are text, not markdown and not markup.
    expect(rows[1]).toHaveTextContent('<img src=x onerror="alert(1)"> **no**');
    expect(container.querySelector("img, strong")).toBeNull();
    expect(screen.getByRole("log")).toContainElement(rows[0] as HTMLElement);
  });
});
