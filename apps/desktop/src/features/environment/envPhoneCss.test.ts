import { expect, it } from "vitest";
import mobile from "../../app/mobile.css?raw";

it("makes an agent's row as tall as the 44px buttons in it on a phone", () => {
  const phone = mobile.slice(mobile.indexOf("@media (max-width: 700px)"));
  expect(phone).toMatch(/\.env-arow \{\s*min-height: 44px;/);
  expect(phone).toMatch(/\.env-atoggle,\s*\.env-aclose \{\s*min-width: 44px;/);
});
