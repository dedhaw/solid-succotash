import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { EffortPick } from "./EffortPick";

const box = (left: number, right: number) =>
  ({ left, right, top: 0, bottom: 0, width: right - left, height: 0 }) as DOMRect;

/** Opens the menu, 220 wide, of a pill that starts at `pill` in a pane from `left` to `right`. */
async function open(pill: number, [left, right]: [number, number]) {
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(220);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.dataset.testid === "pane" ? box(left, right) : box(pill, pill + 63);
  });
  render(
    <div data-testid="pane" style={{ overflowX: "hidden" }}>
      <EffortPick levels={["low", "high"]} current={null} onPick={() => {}} />
    </div>,
  );
  await userEvent.click(screen.getByRole("button", { name: /^Effort/ }));
  return screen.getByRole("menu", { name: "Effort" }).style.left;
}

it("moves the menu to the left where its pane would cut it", async () => {
  // 588 + 220 is 808; the pane ends at 712, and 8 stay free.
  expect(await open(588, [280, 712])).toBe("-104px");
});

it("leaves the menu over its pill where it fits", async () => {
  expect(await open(588, [280, 992])).toBe("");
});

it("makes the menu narrower than its least width in a pane that is narrower still", async () => {
  // 150 wide with 8 free on both sides: from 108 to 242, where the pill starts at 150.
  expect(await open(150, [100, 250])).toBe("-42px");
  expect(screen.getByRole("menu", { name: "Effort" }).style.width).toBe("134px");
});
