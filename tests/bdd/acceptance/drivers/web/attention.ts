import type { VerbContext } from "@sageox/attest";
import { click, read, see } from "./page.js";
import { rowAt, SHELL, tabView, workspaces } from "./shell.js";
import { SCREEN_TEXT } from "./terminal.js";

// An agent that waits for a person, wherever the person is: the line under
// its workspace in the sidebar, and its row behind the bell
// (apps/desktop/src/features/attention), which leads to it.

const BELL = `${SHELL} button[aria-label^="Needs your attention"]`;
const LIST = `${SHELL} [role="dialog"][aria-label="Needs your attention"]`;

export const verbs = {
  /** Whether the sidebar says under a workspace that its agent needs the person. */
  async inSidebar(
    ctx: VerbContext,
    body: { repo: string; branch: string },
  ): Promise<{ needs: boolean; says: string; elsewhere: boolean }> {
    const listed = await workspaces(ctx, body.branch, `Find ${body.branch} in the sidebar`);
    const row = `${rowAt(listed.path)} .sb-sub`;
    const found = await read<{ says: string }>(
      ctx,
      row,
      '(line) => ({ says: line.textContent ?? "" })',
      `Read what the sidebar says of ${body.branch}`,
      { done: '(value) => value.says.includes("needs you")', highlight: false },
    );
    const says = found?.says ?? "";
    // It is only news while the person is in another workspace.
    return { needs: says.includes("needs you"), says, elsewhere: listed.selected !== listed.path };
  },

  /**
   * Finds what the agent of `repo` asks behind the bell, among those of the
   * other scenarios, and goes from its row to the agent: `branch` is then the
   * selected workspace, with the agent's own terminal in front.
   */
  async goFromBell(
    ctx: VerbContext,
    body: { repo: string; branch: string; question: string },
  ): Promise<{ listed: boolean; counted: boolean; there: boolean; row: string; screen: string }> {
    await click(ctx, BELL, "Open the bell");
    const project = `(list) => {
      const row = Array.from(list.querySelectorAll(".at-item:not([inert])")).find((one) =>
        one.querySelector(".at-where")?.textContent.includes(${JSON.stringify(body.repo)}),
      );
      const badge = document.querySelector(${JSON.stringify(`${BELL} .at-badge.at-on`)});
      return {
        session: row?.dataset.session ?? "",
        text: row?.textContent ?? "",
        count: Number(badge?.textContent ?? 0),
      };
    }`;
    const row = await read<{ session: string; text: string; count: number }>(
      ctx,
      LIST,
      project,
      `Find the agent of ${body.repo} in the bell`,
      { done: '(value) => value.session !== ""', highlight: false },
    );
    if (!row?.session) return { listed: false, counted: false, there: false, row: "", screen: "" };
    const at = `${LIST} .at-item[data-session="${row.session}"] .at-body`;
    await click(ctx, at, "Go to the agent from its row");
    const { path } = await workspaces(ctx, body.branch, `Find ${body.branch} in the sidebar`);
    const selected = await see(
      ctx,
      `${rowAt(path)}[aria-current="true"]`,
      `${body.branch} is the selected workspace`,
      { optional: true },
    );
    const line = `standin agent tidied ${body.repo}`;
    const terminal = await read<{ text: string }>(
      ctx,
      `${tabView("Agent")} .xterm-rows`,
      SCREEN_TEXT,
      "Read the agent's terminal in front",
      { done: `(value) => value.text.includes(${JSON.stringify(line)})` },
    );
    const screen = (terminal?.text ?? "").trimEnd();
    return {
      listed: row.text.includes(body.question),
      counted: row.count > 0,
      there: selected && screen.includes(line),
      row: row.text,
      screen,
    };
  },
};

export const verbsMeta = {
  inSidebar: { title: "Read in the sidebar that an agent needs the user" },
  goFromBell: { title: "Go to an agent from its row in the bell" },
};
