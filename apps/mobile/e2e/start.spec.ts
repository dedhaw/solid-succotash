import { expect, test } from "./fixtures";

test("a repository opens on its agent, ready for a message", async ({ phone }) => {
  await phone.openRepo();
  await expect(phone.page.getByRole("textbox", { name: "Message" })).toBeVisible();
  await expect(phone.page.getByRole("status").first()).toHaveText("Connected");
});
