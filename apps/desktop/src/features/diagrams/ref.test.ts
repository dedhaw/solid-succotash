import { beforeEach, describe, expect, it } from "vitest";
import { useShell } from "../../app/store";
import type { Tab } from "../../app/workspace/model";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import { openDiagram } from "./ref";

const BILLING = "diagrams/billing.excalidraw";
const draw = (id: string, ref?: string): Tab => ({ id, kind: "draw", ref });
const term = (id: string): Tab => ({ id, kind: "term", ref: id });

/** Two panes side by side, the left one focused, each with its first tab in front. */
function split(left: Tab[], right: Tab[]) {
  useWorkspace.setState({
    tree: {
      type: "split",
      id: "s1",
      dir: "row",
      ratio: 0.5,
      a: { type: "pane", id: "left" },
      b: { type: "pane", id: "right" },
    } as never,
    panes: [
      { id: "left", tabs: left, active: left[0]?.id ?? "" },
      { id: "right", tabs: right, active: right[0]?.id ?? "" },
    ],
    focusedPane: "left",
  });
}

const pane = (id: string) => useWorkspace.getState().panes.find((each) => each.id === id);
const drawTabs = () =>
  useWorkspace
    .getState()
    .panes.flatMap((each) => each.tabs)
    .filter((tab) => tab.kind === "draw");

beforeEach(() => {
  resetWorkspace();
  useShell.setState({ activeWorktree: "/repo", welcomeDismissed: true });
});

describe("openDiagram", () => {
  it("opens a Diagrams tab on the file when there is none", () => {
    openDiagram("/repo/diagrams/billing.excalidraw");
    expect(drawTabs().map((tab) => tab.ref)).toEqual([BILLING]);
  });

  it("only opens the Diagrams tab for a path that is not a diagram", () => {
    openDiagram("/repo/src/main.rs");
    expect(drawTabs().map((tab) => tab.ref)).toEqual([undefined]);
  });

  it("changes the diagram that is on screen before one behind another tab", () => {
    split([term("t1"), draw("hidden", "diagrams/auth.excalidraw")], [draw("shown")]);
    openDiagram("billing.excalidraw");
    expect(drawTabs()).toMatchObject([
      { id: "hidden", ref: "diagrams/auth.excalidraw" },
      { id: "shown", ref: BILLING },
    ]);
    expect(pane("left")?.active).toBe("t1");
  });

  it("brings a Diagrams tab that is behind another one to the front", () => {
    split([term("t1")], [term("t2"), draw("hidden", "diagrams/auth.excalidraw")]);
    openDiagram("billing.excalidraw");
    expect(drawTabs()).toMatchObject([{ id: "hidden", ref: BILLING }]);
    expect(pane("right")?.active).toBe("hidden");
  });
});
