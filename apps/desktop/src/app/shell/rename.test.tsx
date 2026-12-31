import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { focusedTab } from "../workspace/model";
import { resetWorkspace, useWorkspace } from "../workspace/store";
import { endRename, RenameField, startRename, stopRename, useRenaming } from "./rename";

const store = () => useWorkspace.getState();
const front = () => {
  const tab = focusedTab(store());
  if (!tab) throw new Error("no tab");
  return tab;
};
const type = (draft: string) => useRenaming.setState({ draft });
const REPO = { id: "r1", name: "app", path: "/code/app" };

beforeEach(() => {
  stopRename();
  resetWorkspace();
});

describe("where a tab's name can be typed", () => {
  it("is nowhere for a tab that is gone, or a lone tab with no repository", () => {
    expect(startRename("gone")).toBe(false);
    // No strip on a pane with one tab, and no sidebar on the welcome screen.
    expect(startRename(front().id)).toBe(false);
    expect(startRename(front().id, "sidebar")).toBe(false);
    expect(useRenaming.getState().tabId).toBeNull();
  });

  it("is the strip when there is one, else the sidebar, which opens for it", () => {
    useWorkspace.setState({ repo: REPO });
    store().setSidebarOpen(false);
    expect(startRename(front().id)).toBe(true);
    expect(useRenaming.getState().place).toBe("sidebar");
    expect(store().sidebarOpen).toBe(true);
    store().openTab("term");
    expect(startRename(front().id)).toBe(true);
    expect(useRenaming.getState().place).toBe("strip");
  });
});

describe("what was typed", () => {
  beforeEach(() => {
    store().openTab("term", { ref: "t1" });
    store().updateTab(front().id, { title: "zsh" });
  });

  it("is the tab's name; the automatic one typed back is none", () => {
    startRename(front().id);
    type("  server ");
    endRename(true);
    expect(front().name).toBe("server");

    startRename(front().id);
    type("");
    endRename(true);
    expect(front().name).toBeUndefined();
  });

  it("does not freeze an automatic name that changed while the field was open", () => {
    startRename(front().id);
    type("vi");
    store().updateTab(front().id, { title: "vim" });
    type("vim");
    endRename(true);
    // Typed out, it says what the tab says by itself: the tab goes on naming itself.
    expect(front().name).toBeUndefined();
    store().updateTab(front().id, { title: "zsh" });
    startRename(front().id);
    store().updateTab(front().id, { title: "vim" });
    type("zsh");
    endRename(true);
    expect(front().name).toBeUndefined();
  });

  it("is kept when the field goes with its strip, and forgotten when the tab closes", () => {
    const pane = store().panes[0];
    const agent = pane?.tabs[0]?.id ?? "";
    const term = front().id;
    startRename(term);
    type("server");
    store().closeTab(pane?.id ?? "", agent);
    expect(useRenaming.getState().tabId).toBeNull();
    expect(front().name).toBe("server");

    store().openTab("browser");
    const page = front().id;
    startRename(page);
    type("docs");
    store().closeTab(pane?.id ?? "", page);
    expect(useRenaming.getState()).toMatchObject({ tabId: null, draft: null });
    expect(store().panes[0]?.tabs.map((tab) => tab.name)).toEqual(["server"]);
  });

  it("stays in the field on a double-click, which selects a word there", async () => {
    let renames = 0;
    const tab = front();
    startRename(tab.id);
    render(
      // biome-ignore lint/a11y/noStaticElementInteractions: stands in for the tab around the field.
      <div onDoubleClick={() => renames++}>
        <RenameField tab={tab} className="" placeholder="zsh" />
      </div>,
    );
    const field = screen.getByRole("textbox", { name: "Name for zsh" });
    // Typed over the old name, which starts out selected.
    await userEvent.keyboard("my server");
    await userEvent.dblClick(field);
    expect(renames).toBe(0);
    await userEvent.keyboard("{Enter}");
    expect(front().name).toBe("my server");
  });
});
