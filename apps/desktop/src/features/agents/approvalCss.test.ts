import { afterEach, expect, it } from "vitest";
import css from "./agent.css?raw";

afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

it("lets a long Always allow button grow with its text", () => {
  const sheet = document.createElement("style");
  sheet.textContent = css;
  document.head.append(sheet);
  document.body.innerHTML = `<button class="ag-btn ag-btn-quiet">Always allow</button><button class="ag-btn">Deny</button>`;
  const [quiet, plain] = [...document.querySelectorAll("button")].map((b) => getComputedStyle(b));
  expect(quiet?.height).toBe("auto");
  expect(quiet?.minHeight).toBe("26px");
  expect(plain?.height).toBe("30px");
});
