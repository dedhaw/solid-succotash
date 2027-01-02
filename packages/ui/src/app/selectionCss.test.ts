import { expect, it } from "vitest";
import agent from "../features/agents/agent.css?raw";
import review from "../features/editor/review.css?raw";
import shell from "./shell.css?raw";

const rule = (sheet: string, selector: string) =>
  sheet.match(new RegExp(`(?:^|\\n)${selector.replace(/[.*[\]()]/g, "\\$&")} \\{[^}]*\\}`))?.[0] ??
  "";

it("selects nothing by default, so a drag paints no labels", () => {
  const body = rule(shell, "body");
  expect(body).toMatch(/[^-]user-select: none;/);
  // The desktop app is a WKWebView, which reads only the prefixed name.
  expect(body).toMatch(/-webkit-user-select: none;/);
});

it("keeps what is typed selectable: WebKit takes no typing in a field that is not", () => {
  const fields = shell.match(/input,\ntextarea,[^{]*\{[^}]*\}/)?.[0] ?? "";
  expect(fields).toMatch(/-webkit-user-select: text;/);
});

it("selects nothing at all while something is dragged", () => {
  const drag = shell.match(/\.st-dragging,[^{]*\{[^}]*\}/)?.[0] ?? "";
  for (const state of [".st-dragging *", ".st-dnd *", "html.sb-dragging *"])
    expect(drag).toContain(state);
  expect(drag).toMatch(/-webkit-user-select: none !important;/);
});

it("leaves what is read selectable: the transcript and a diff", () => {
  expect(rule(agent, ".ag-chat")).toMatch(/-webkit-user-select: text;/);
  expect(rule(review, ".rv-diff")).toMatch(/-webkit-user-select: text;/);
});
