import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandLayer, listCommands, runCommand } from "../../app/commands";
import { useOverlays } from "../../app/overlays";
import { useShell } from "../../app/store";
import { activeTab, type Tab } from "../../app/workspace/model";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import { tabKind } from "../tabKinds";
import { BrowserBackground } from "./Background";
import { browserTabLabel, browserTabUrl } from "./pages";
import tab from "./tab";

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  handlers: new Map<string, (event: { payload: unknown }) => void>(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: tauri.listen }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "main" }) }));

/** The stage in small: every browser tab's view stays mounted, the active ones show. */
function Views() {
  const panes = useWorkspace((state) => state.panes);
  const focusedPane = useWorkspace((state) => state.focusedPane);
  return (
    <>
      {panes.flatMap((pane) =>
        pane.tabs
          .filter((candidate) => candidate.kind === "browser")
          .map((candidate) => {
            const visible = activeTab(pane)?.id === candidate.id;
            return (
              <div key={candidate.id} data-tab={candidate.id} hidden={!visible}>
                <tab.View
                  tab={candidate}
                  paneId={pane.id}
                  visible={visible}
                  focused={visible && pane.id === focusedPane}
                />
              </div>
            );
          }),
      )}
      <BrowserBackground />
      <CommandLayer />
    </>
  );
}

/** One pane holding these tabs, the last one in front. */
function show(...tabs: Tab[]) {
  act(() => {
    useWorkspace.setState({
      layout: "single",
      tree: { type: "pane", id: "p1" },
      panes: [{ id: "p1", tabs, active: tabs[tabs.length - 1]?.id ?? "" }],
      focusedPane: "p1",
    });
  });
}

const browserTabs = () =>
  useWorkspace
    .getState()
    .panes.flatMap((pane) => pane.tabs)
    .filter((candidate) => candidate.kind === "browser");
const focused = () => {
  const state = useWorkspace.getState();
  const pane = state.panes.find((candidate) => candidate.id === state.focusedPane);
  return pane ? activeTab(pane) : undefined;
};

function address(): HTMLInputElement {
  return screen.getByRole("textbox", { name: "Address" });
}

async function visit(text: string) {
  await userEvent.clear(address());
  await userEvent.type(address(), `${text}{Enter}`);
}

function frames(): HTMLIFrameElement[] {
  return Array.from(document.querySelectorAll("iframe"));
}

function ask(url: unknown) {
  act(() => {
    window.dispatchEvent(new CustomEvent("workspace:open-url", { detail: { url } }));
  });
}

const commandIds = () => listCommands().map((command) => command.id);

async function run(id: string) {
  let found = false;
  await act(async () => {
    found = runCommand(id);
  });
  expect(found, `command ${id} is not available`).toBe(true);
}

beforeEach(() => {
  tauri.handlers.clear();
  tauri.invoke.mockReset().mockResolvedValue(null);
  tauri.listen.mockReset().mockImplementation((event, handler) => {
    tauri.handlers.set(event, handler);
    return Promise.resolve(() => tauri.handlers.delete(event));
  });
  resetWorkspace();
  useShell.setState({ settings: null, activeWorktree: null, welcomeDismissed: true });
  useOverlays.setState({ toasts: [], confirm: null });
});

afterEach(() => {
  vi.restoreAllMocks();
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
});

describe("browser tab kind", () => {
  it("is the registered kind, with a view and a label of its own", () => {
    expect(tabKind("browser")).toBe(tab);
    expect(tab).toMatchObject({ kind: "browser", feature: "browser", label: "Browser" });
    expect(tab.Label).toBeDefined();
  });

  it("is named after its page's host", () => {
    const Label = tab.Label as NonNullable<typeof tab.Label>;
    const { rerender } = render(<Label tab={{ id: "b1", kind: "browser" }} active />);
    expect(screen.getByText("New tab")).toBeInTheDocument();

    rerender(
      <Label tab={{ id: "b1", kind: "browser", ref: "http://localhost:5173/checkout" }} active />,
    );
    expect(screen.getByText("localhost:5173")).toHaveAttribute(
      "title",
      "http://localhost:5173/checkout",
    );
    expect(browserTabLabel({ ref: "https://docs.rs/tauri" })).toBe("docs.rs");
  });

  it("treats a ref that is not a loadable address as an empty tab", () => {
    for (const ref of [undefined, "web1", "localhost:5173", "javascript:alert(1)", "file:///x"]) {
      expect(browserTabUrl({ ref })).toBe("");
      expect(browserTabLabel({ ref })).toBe("New tab");
    }
  });

  it("keeps the tab's ref on the page it shows", async () => {
    render(<Views />);
    show({ id: "b1", kind: "browser" });
    expect(frames()).toHaveLength(0);

    await visit("localhost:5173/cart");
    // The address, and the host as the tab's name: what the sidebar lists.
    expect(browserTabs()).toEqual([
      { id: "b1", kind: "browser", ref: "http://localhost:5173/cart", title: "localhost:5173" },
    ]);
    await visit("example.com");
    expect(browserTabs()[0]).toMatchObject({ ref: "https://example.com/", title: "example.com" });
    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(browserTabs()[0]?.ref).toBe("http://localhost:5173/cart");
  });

  it("comes back on the page it was left on", () => {
    render(<Views />);
    show({
      id: "b1",
      kind: "browser",
      ref: "http://localhost:5173/checkout",
      title: "storefront",
      sub: "localhost:5173",
    });
    expect(frames()[0]).toHaveAttribute("src", "http://localhost:5173/checkout");
    expect(address()).toHaveValue("http://localhost:5173/checkout");
    // The last known document title stays until the page says otherwise.
    expect(browserTabs()[0]).toMatchObject({ title: "storefront", sub: "localhost:5173" });
  });

  it("reads a tab saved when the host led its name", () => {
    render(<Views />);
    show({
      id: "b1",
      kind: "browser",
      ref: "http://localhost:5173/checkout",
      title: "localhost:5173",
      sub: "storefront",
    });
    expect(browserTabs()[0]).toMatchObject({ title: "storefront", sub: "localhost:5173" });
  });

  it("shows the name the user gave a tab in its label", () => {
    const Label = tab.Label;
    if (!Label) throw new Error("the browser kind has a label");
    const named: Tab = {
      id: "b1",
      kind: "browser",
      ref: "http://localhost:5173/",
      title: "storefront",
      name: "Shop preview",
    };
    render(<Label tab={named} active />);
    expect(screen.getByText("Shop preview")).toBeInTheDocument();
  });

  it("names a tab that was opened on a page, and empties one whose address is not allowed", () => {
    render(<Views />);
    show({ id: "b1", kind: "browser", ref: "http://localhost:5173/" });
    expect(browserTabs()[0]).toMatchObject({ title: "localhost:5173" });

    show({ id: "b2", kind: "browser", ref: "file:///etc/passwd", title: "old", sub: "old" });
    expect(browserTabs()).toEqual([{ id: "b2", kind: "browser" }]);
    expect(frames()).toHaveLength(0);
  });

  it("shows several pages at once, each in its own tab", async () => {
    render(<Views />);
    act(() => {
      useWorkspace.setState({
        layout: "cols2",
        tree: {
          type: "split",
          id: "s1",
          dir: "row",
          ratio: 0.5,
          a: { type: "pane", id: "p1" },
          b: { type: "pane", id: "p2" },
        },
        panes: [
          {
            id: "p1",
            tabs: [
              { id: "b1", kind: "browser", ref: "http://localhost:5173/" },
              { id: "b2", kind: "browser", ref: "http://localhost:4000/" },
            ],
            active: "b1",
          },
          { id: "p2", tabs: [{ id: "b3", kind: "browser" }], active: "b3" },
        ],
        focusedPane: "p2",
      });
    });
    // Two panes in front, one tab behind: all three stay mounted.
    expect(frames().map((frame) => frame.getAttribute("src"))).toEqual([
      "http://localhost:5173/",
      "http://localhost:4000/",
    ]);
    expect(screen.getAllByRole("textbox", { name: "Address" })).toHaveLength(2);

    // Typing goes to the focused pane's page, and only its tab changes.
    await waitFor(() =>
      expect(document.querySelector('[data-tab="b3"] input')).toBe(document.activeElement),
    );
    await userEvent.keyboard("localhost:5000{Enter}");
    expect(browserTabs().map((candidate) => candidate.ref)).toEqual([
      "http://localhost:5173/",
      "http://localhost:4000/",
      "http://localhost:5000/",
    ]);
  });

  it("closes its pane tab on Mod+W, when it is the focused one", async () => {
    render(<Views />);
    show({ id: "a1", kind: "agent" }, { id: "b1", kind: "browser", ref: "http://localhost:5173/" });
    await userEvent.keyboard("{Control>}w{/Control}");
    await waitFor(() => expect(browserTabs()).toEqual([]));
    expect(focused()?.id).toBe("a1");
  });

  it("names the tab after the document title with the host beneath, and opens a page's new-window request as a tab beside it", async () => {
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    const rect = { x: 10, y: 10, width: 800, height: 600 };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
      ...rect,
      top: rect.y,
      left: rect.x,
      right: rect.x + rect.width,
      bottom: rect.y + rect.height,
      toJSON: () => rect,
    }));
    const opens = () =>
      tauri.invoke.mock.calls
        .filter(([, payload]) => payload?.action === "open")
        .map(([, payload]) => payload.args as { id: string; url: string });

    render(<Views />);
    show({ id: "b1", kind: "browser", ref: "http://localhost:5173/" });
    await waitFor(() => expect(opens()).toHaveLength(1));
    const id = opens()[0]?.id ?? "";
    expect(id).toMatch(/^b1-[A-Za-z0-9]{1,16}$/);

    act(() => tauri.handlers.get("browser:title")?.({ payload: { id, title: "storefront" } }));
    expect(browserTabs()[0]).toMatchObject({ title: "storefront", sub: "localhost:5173" });
    expect(listCommands().map((command) => command.title)).toContain(
      "Switch to browser tab: storefront",
    );

    act(() =>
      tauri.handlers.get("browser:new-tab")?.({ payload: { id, url: "https://example.com/docs" } }),
    );
    expect(browserTabs().map((candidate) => candidate.ref)).toEqual([
      "http://localhost:5173/",
      "https://example.com/docs",
    ]);
    expect(focused()?.ref).toBe("https://example.com/docs");
    await waitFor(() => expect(opens()).toHaveLength(2));

    // Another page: the old title goes with the old page.
    act(() =>
      tauri.handlers.get("browser:page")?.({
        payload: { id, url: "http://localhost:5173/cart", loading: true },
      }),
    );
    const first = browserTabs()[0];
    expect(first).toMatchObject({ ref: "http://localhost:5173/cart", title: "localhost:5173" });
    expect(first?.sub).toBeUndefined();
  });
});

describe("browser tabs from anywhere in the window", () => {
  it("opens a new, empty browser tab with the caret in its address row", async () => {
    render(<Views />);
    act(() => useShell.setState({ welcomeDismissed: false }));
    expect(commandIds()).toEqual(["browser.newTab"]);

    await run("browser.newTab");
    expect(browserTabs()).toHaveLength(1);
    expect(browserTabs()[0]?.ref).toBeUndefined();
    expect(focused()?.kind).toBe("browser");
    expect(useShell.getState().welcomeDismissed).toBe(true);
    await waitFor(() => expect(address()).toHaveFocus());

    // Always another tab, never a jump to the one already open.
    await run("browser.newTab");
    expect(browserTabs()).toHaveLength(2);
  });

  it("opens workspace:open-url in a new tab, or shows the tab already there", () => {
    render(<Views />);
    ask("http://localhost:4000/preview");
    expect(browserTabs().map((candidate) => candidate.ref)).toEqual([
      "http://localhost:4000/preview",
    ]);
    expect(focused()?.ref).toBe("http://localhost:4000/preview");
    expect(frames()[0]).toHaveAttribute("src", "http://localhost:4000/preview");

    ask("localhost:5000");
    expect(browserTabs().map((candidate) => candidate.ref)).toEqual([
      "http://localhost:4000/preview",
      "http://localhost:5000/",
    ]);

    ask("http://localhost:4000/preview");
    expect(browserTabs()).toHaveLength(2);
    expect(focused()?.ref).toBe("http://localhost:4000/preview");
  });

  it("uses an empty tab for the request, as when the shell just opened one for it", () => {
    render(<Views />);
    // Another feature asks for the Browser panel, then for the page (windows/intents.ts).
    act(() => useShell.getState().setActiveMain("browser"));
    expect(browserTabs()).toHaveLength(1);
    ask("http://localhost:4000/");
    expect(browserTabs().map((candidate) => candidate.ref)).toEqual(["http://localhost:4000/"]);
    expect(frames()[0]).toHaveAttribute("src", "http://localhost:4000/");

    // Asked for before its view exists: the tab starts on the page.
    act(() => {
      useWorkspace.getState().openTab("browser", { fresh: true });
      window.dispatchEvent(
        new CustomEvent("workspace:open-url", { detail: { url: "http://localhost:6000/" } }),
      );
    });
    expect(browserTabs().map((candidate) => candidate.ref)).toEqual([
      "http://localhost:4000/",
      "http://localhost:6000/",
    ]);
    expect(frames()[1]).toHaveAttribute("src", "http://localhost:6000/");
  });

  it("says why it will not open an address, and ignores malformed requests", () => {
    render(<Views />);
    ask(undefined);
    ask(42);
    expect(browserTabs()).toHaveLength(0);
    expect(useOverlays.getState().toasts).toEqual([]);

    ask("file:///etc/passwd");
    expect(browserTabs()).toHaveLength(0);
    expect(useOverlays.getState().toasts.map((toast) => toast.text)).toEqual([
      expect.stringContaining("Only http and https"),
    ]);
  });

  it("offers each tab with a page, and steps between browser tabs", async () => {
    render(<Views />);
    show(
      { id: "b1", kind: "browser", ref: "http://localhost:5173/" },
      { id: "a1", kind: "agent" },
      { id: "b2", kind: "browser" },
      { id: "b3", kind: "browser", ref: "https://example.com/docs" },
    );
    const shows = () => listCommands().filter((item) => item.id.startsWith("browser.show."));
    // The empty tab is not offered.
    expect(shows().map((item) => item.title)).toEqual([
      "Switch to browser tab: localhost:5173",
      "Switch to browser tab: example.com",
    ]);
    await run("browser.show.b1");
    expect(focused()?.id).toBe("b1");

    await run("browser.previousTab");
    expect(focused()?.id).toBe("b3");
    await run("browser.nextTab");
    expect(focused()?.id).toBe("b1");
    await run("browser.nextTab");
    expect(focused()?.id).toBe("b2");

    // Not while another kind of tab is in front.
    act(() => useWorkspace.getState().activateTab("p1", "a1"));
    expect(commandIds()).not.toContain("browser.nextTab");
    expect(commandIds()).not.toContain("browser.reload");
    expect(commandIds()).toContain("browser.newTab");
  });
});
