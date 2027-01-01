import { afterEach, expect, it } from "vitest";
import css from "./agent.css?raw";

afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

it("puts a sent message's Copy under the bubble, with room for it before the next row", () => {
  const sheet = document.createElement("style");
  sheet.textContent = css;
  document.head.append(sheet);
  document.body.innerHTML = `<div class="ag-chat">
    <div class="ag-msg ag-user-box"><div class="ag-user">Hi</div>
      <div class="ag-user-foot"><div class="ag-user-acts"><button class="ag-copy"></button></div></div></div>
    <div class="ag-msg ag-say">Hello</div></div>`;
  const style = (selector: string) =>
    getComputedStyle(document.querySelector(selector) as HTMLElement);
  const foot = style(".ag-user-foot");
  // Under the bubble's right end: never beside it, where a wide bubble leaves no room.
  expect([foot.position, foot.top, foot.right]).toEqual(["absolute", "100%", "0px"]);
  // As wide as the bubble with no gap between: the buttons stay while the pointer goes to them.
  expect([foot.left, foot.marginTop || "0px"]).toEqual(["0px", "0px"]);
  const room = Number.parseInt(foot.paddingTop, 10) + Number.parseInt(style(".ag-copy").height, 10);
  expect(Number.parseInt(style(".ag-say").marginTop, 10)).toBeGreaterThanOrEqual(room);
});
