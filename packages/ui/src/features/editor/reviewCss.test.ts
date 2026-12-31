import { expect, it } from "vitest";
import sheet from "./review.css?raw";

it("wraps the comment bar and a comment's buttons in a very narrow pane", () => {
  const narrow = sheet.slice(sheet.indexOf("@container rv (max-width: 280px)"));
  expect(narrow).toMatch(/\.rv-notes-bar,\s*\.rv-note-acts \{\s*flex-wrap: wrap;/);
});
