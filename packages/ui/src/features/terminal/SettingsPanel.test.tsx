import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
import { useOptionKey } from "./optionKey";
import { SettingsPanel } from "./SettingsPanel";

it("turns Option as Meta on and off", async () => {
  useOptionKey.setState({ meta: false });
  render(<SettingsPanel />);
  const box = screen.getByRole("checkbox", { name: "Use Option as Meta" });
  expect(box).not.toBeChecked();
  await userEvent.click(box);
  expect(useOptionKey.getState().meta).toBe(true);
  await userEvent.click(box);
  expect(useOptionKey.getState().meta).toBe(false);
});
