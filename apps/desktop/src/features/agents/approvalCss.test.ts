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

it("keeps the line breaks of what is always allowed, and grows on a phone", () => {
  const sheet = document.createElement("style");
  // As the rules for a phone say it: one class, after all the others.
  sheet.textContent = `${css}\n.ag-btn-quiet { min-height: 44px; }`;
  document.head.append(sheet);
  document.body.innerHTML = `<button class="ag-btn ag-btn-quiet">Always allow <code>a\nb</code></button>`;
  const button = document.querySelector("button") as HTMLElement;
  expect(getComputedStyle(button).whiteSpace).toBe("pre-wrap");
  expect(getComputedStyle(button).height).toBe("auto");
  expect(getComputedStyle(button).minHeight).toBe("44px");
});
