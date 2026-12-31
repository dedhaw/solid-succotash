import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useShell } from "../../app/store";
import { decodeEntity, element, locateFile, type RichContext, renderHtml, safeUrl } from "./html";
import { Markdown } from "./Markdown";

const readImage = vi.hoisted(() => vi.fn());
vi.mock("./files", async (original) => ({
  ...(await original<typeof import("./files")>()),
  readImage,
}));

const openFile = vi.fn();
const context: RichContext = { root: "/repo/wt", openFile };

const drawn = (html: string) => render(<div>{renderHtml(html, context, "t")}</div>).container;

/** The addresses the browser tab was asked to open. */
const opened: string[] = [];
const onOpen = (event: Event) => opened.push((event as CustomEvent<{ url: string }>).detail.url);

beforeEach(() => {
  opened.length = 0;
  openFile.mockReset();
  readImage.mockReset();
  useShell.setState({ activeMain: "terminal" });
  window.addEventListener("workspace:open-url", onOpen);
});

afterEach(() => window.removeEventListener("workspace:open-url", onOpen));

describe("a tag whose name every object has", () => {
  // `<constructor>` in a sentence about code must not take the transcript down.
  it("is left out, and the words inside it stay", () => {
    expect(drawn("<div>The <constructor>pattern</constructor> here</div>").textContent).toBe(
      "The pattern here",
    );
  });

  it("draws a message that has one in a block of HTML", () => {
    const { container } = render(<Markdown text={"<div>See <constructor>x</constructor></div>"} />);
    expect(container).toHaveTextContent("See x");
  });

  it("gives nothing for one asked for by name", () => {
    expect(element("constructor", () => null, "x", context, "k")).toBeNull();
  });
});

describe("a link in a block of HTML", () => {
  it("opens a web address in the browser tab and never moves the app's own page", () => {
    drawn('<p><a href="https://example.com/a" target="_top">the site</a></p>');
    const link = screen.getByRole("link", { name: "the site" });
    expect(link).toHaveAttribute("rel", "noreferrer noopener");
    expect(link).not.toHaveAttribute("target");
    // False: the default, following the link, was prevented.
    expect(fireEvent.click(link)).toBe(false);
    expect(opened).toEqual(["https://example.com/a"]);
    expect(useShell.getState().activeMain).toBe("browser");
  });

  it("opens a file of the worktree from a button, which has no address", () => {
    const container = drawn('<p><a href="docs/plan.md#top" title="Plan">the plan</a></p>');
    expect(container.querySelector("a")).toBeNull();
    const button = screen.getByRole("button", { name: "the plan" });
    expect(button).toHaveAttribute("title", "Plan");
    fireEvent.click(button);
    expect(openFile).toHaveBeenCalledExactlyOnceWith("docs/plan.md");
    expect(opened).toEqual([]);
  });

  it.each([
    "javascript:alert(1)",
    "&#x6A;avascript:alert(1)",
    "java&Tab;script:alert(1)",
    "\u0001javascript:alert(1)",
    "data:text/html;base64,PHNjcmlwdD4=",
    "blob:https://example.com/1",
    "tauri://localhost/index.html",
    "file:///etc/passwd",
    "//evil.example/x",
    "\\\\evil.example\\share",
    `https://example.com/${"a".repeat(2000)}`,
    "",
  ])("leaves only the words of a link to %j", (href) => {
    const container = drawn(`<p><a href="${href}">words</a></p>`);
    expect(container).toHaveTextContent("words");
    expect(container.querySelector("a, button")).toBeNull();
    fireEvent.click(screen.getByText("words"));
    expect(opened).toEqual([]);
    expect(openFile).not.toHaveBeenCalled();
  });
});

describe("an image in a block of HTML", () => {
  it("says what an image was of when its address is not loaded, and nothing when it does not say", () => {
    const blocked = drawn('<img src="data:image/svg+xml,<svg/>" alt="A chart">');
    expect(blocked.querySelector("img")).toBeNull();
    expect(blocked.querySelector(".ag-img-alt")).toHaveTextContent("A chart");
    expect(drawn('<img src="javascript:alert(1)">').querySelector("div")).toBeEmptyDOMElement();
    expect(readImage).not.toHaveBeenCalled();
  });

  it("keeps sizes that make sense, an alignment it knows, and a bounded title", () => {
    drawn(
      `<img src="https://example.com/a.png" alt="A" width="99999" height="1e3" align="MIDDLE" title="${"t".repeat(400)}">` +
        '<img src="https://example.com/b.png" alt="B" width=" 80 " height="0" align="expression(1)">',
    );
    const first = screen.getByAltText("A");
    expect(first).not.toHaveAttribute("width");
    expect(first).not.toHaveAttribute("height");
    expect(first).toHaveStyle({ verticalAlign: "middle" });
    expect(first.title).toHaveLength(300);
    const second = screen.getByAltText("B");
    expect(second).toHaveAttribute("width", "80");
    expect(second).not.toHaveAttribute("height");
    expect(second).not.toHaveAttribute("style");
  });

  it("keeps a picture's sources only when every address in the set is a web one", () => {
    const sources = (srcset: string | null) =>
      drawn(
        `<picture><source ${srcset === null ? "" : `srcset="${srcset}"`} media="(min-width: 1px)" type="image/png"></picture>`,
      ).querySelector("source");
    const kept = sources("https://a.example/1.png 1x, https://a.example/2.png 2.5x");
    expect(kept).toHaveAttribute(
      "srcset",
      "https://a.example/1.png 1x, https://a.example/2.png 2.5x",
    );
    expect(kept).toHaveAttribute("media", "(min-width: 1px)");
    expect(kept).toHaveAttribute("type", "image/png");
    expect(sources("https://a.example/1.png 1x, javascript:alert(1) 2x")).toBeNull();
    expect(sources("https://a.example/1.png calc(1px)")).toBeNull();
    expect(sources(" , ")).toBeNull();
    expect(sources(`https://a.example/${"a".repeat(2000)}`)).toBeNull();
    expect(sources(null)).toBeNull();
    // Outside a picture it means nothing.
    expect(
      drawn('<p><source srcset="https://a.example/1.png"></p>').querySelector("source"),
    ).toBeNull();
  });
});

describe("an image in the worktree", () => {
  const createObjectURL = vi.fn();
  const revokeObjectURL = vi.fn();
  beforeEach(() => {
    // jsdom has neither.
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    createObjectURL.mockReset().mockReturnValue("blob:shot");
    revokeObjectURL.mockReset();
  });
  afterEach(() => {
    Reflect.deleteProperty(URL, "createObjectURL");
    Reflect.deleteProperty(URL, "revokeObjectURL");
  });

  it("is fetched through the daemon, and let go of when it leaves the screen", async () => {
    const blob = new Blob(["png"]);
    readImage.mockResolvedValue(blob);
    const { container, unmount } = render(
      <div>
        {renderHtml('<img src="./docs/shot.png" alt="The page" width="40">', context, "t")}
      </div>,
    );
    // What it is of, until it is here.
    expect(container.querySelector(".ag-img-alt")).toHaveTextContent("The page");
    const image = await screen.findByRole("img", { name: "The page" });
    expect(readImage).toHaveBeenCalledExactlyOnceWith("/repo/wt", "docs/shot.png");
    expect(createObjectURL).toHaveBeenCalledWith(blob);
    expect(image).toHaveAttribute("src", "blob:shot");
    expect(image).toHaveAttribute("width", "40");
    expect(revokeObjectURL).not.toHaveBeenCalled();
    unmount();
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:shot");
  });

  it("stays the words, or the path, when it cannot be read", async () => {
    readImage.mockRejectedValue(new Error("no such file"));
    const container = drawn('<img src="a/gone.png" alt="Gone"><img src="a/unnamed.png">');
    await waitFor(() => expect(readImage).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(container.querySelector("img")).toBeNull();
    expect([...container.querySelectorAll(".ag-img-alt")].map((node) => node.textContent)).toEqual([
      "Gone",
      "a/unnamed.png",
    ]);
  });

  it("makes nothing of an image that comes after its message has gone", async () => {
    let arrive: (blob: Blob) => void = () => {};
    readImage.mockReturnValue(
      new Promise<Blob>((resolve) => {
        arrive = resolve;
      }),
    );
    const { unmount } = render(<div>{renderHtml('<img src="a/b.png">', context, "t")}</div>);
    unmount();
    await act(async () => arrive(new Blob(["png"])));
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(revokeObjectURL).not.toHaveBeenCalled();
  });
});

describe("the small readers", () => {
  it("follow an address up to a length, whatever its case", () => {
    expect(safeUrl("HTTPS://Example.com")).toBe("HTTPS://Example.com");
    expect(safeUrl(`https://e.co/${"a".repeat(1987)}`)).not.toBeNull();
    expect(safeUrl(`https://e.co/${"a".repeat(1988)}`)).toBeNull();
  });

  it("find a file at the root of the disk, and none in a folder's own path", () => {
    expect(locateFile("/a.txt", null)).toEqual({ root: "/", path: "a.txt" });
    expect(locateFile("/tmp/", "/repo")).toBeNull();
    // Another folder whose name only starts the same is not the worktree.
    expect(locateFile("/repo/wt-2/a.txt", "/repo/wt")).toEqual({
      root: "/repo/wt-2",
      path: "a.txt",
    });
  });

  it("decode an entity to text, and leave anything else as it is", () => {
    expect(decodeEntity("&amp;")).toBe("&");
    expect(decodeEntity("&#60;")).toBe("<");
    // From memory the second time, and still the same.
    expect(decodeEntity("&#60;")).toBe("<");
    expect(decodeEntity("&nosuchentity;")).toBe("&nosuchentity;");
    expect(decodeEntity("&lt;<script>")).toBe("&lt;<script>");
  });
});
