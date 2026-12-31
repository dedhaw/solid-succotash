import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { FRAME_POLICY, framed, HtmlPreview, isWholePage } from "./HtmlPreview";
import { localPath, locateFile, type RichContext, renderHtml, safeUrl } from "./html";
import { Markdown } from "./Markdown";

const context: RichContext = { root: null, openFile: () => {} };

function drawn(html: string) {
  return render(<div>{renderHtml(html, context, "t")}</div>).container;
}

const ATTRIBUTES = new Set([
  "alt",
  "class",
  "colspan",
  "data-tray-whole",
  "decoding",
  "height",
  "href",
  "loading",
  "media",
  "open",
  "referrerpolicy",
  "rel",
  "rowspan",
  "src",
  "srcset",
  "start",
  "style",
  "title",
  "type",
  "width",
]);
const ELEMENTS =
  /^(a|abbr|b|blockquote|br|button|caption|center|cite|code|dd|del|details|div|dl|dt|em|figcaption|figure|h[3-6]|hr|i|img|ins|kbd|li|mark|ol|p|picture|pre|q|s|samp|small|source|span|strike|strong|sub|summary|sup|table|tbody|td|tfoot|th|thead|time|tr|u|ul|var|wbr)$/;

/** Fails if anything in `root` could run, load from an odd place, or restyle the app. */
function expectHarmless(root: Element) {
  for (const node of Array.from(root.querySelectorAll("*"))) {
    expect(node.localName, node.outerHTML).toMatch(ELEMENTS);
    for (const attribute of Array.from(node.attributes)) {
      expect(ATTRIBUTES.has(attribute.name), `${attribute.name} on ${node.localName}`).toBe(true);
      const value = attribute.value;
      if (attribute.name === "href") expect(value).toMatch(/^(https?:\/\/|#$)/);
      if (attribute.name === "src") expect(value).toMatch(/^https?:\/\//);
      if (attribute.name === "srcset") expect(value).toMatch(/^https?:\/\//);
      // The only classes are ours; the only style is an alignment.
      if (attribute.name === "class") expect(value).toMatch(/^ag-[a-z-]+( ag-[a-z-]+)?$/);
      if (attribute.name === "style") expect(value).toMatch(/^(text|vertical)-align: \w+;$/);
    }
  }
}

const HOSTILE = [
  "<script>alert(1)</script>after",
  '<div><script src="https://evil.example/x.js"></script><p>kept</p></div>',
  '<img src=x onerror="alert(1)">',
  '<img src="https://example.com/a.png" onerror="alert(1)" onload="alert(2)" style="position:fixed;inset:0">',
  '<a href="javascript:alert(1)">x</a>',
  '<a href="JaVaScRiPt:alert(1)">x</a>',
  '<a href=" javascript:alert(1)">x</a>',
  '<a href="java\tscript:alert(1)">x</a>',
  '<a href="&#106;avascript:alert(1)">x</a>',
  '<a href="data:text/html,<script>alert(1)</script>">x</a>',
  '<a href="vbscript:msgbox(1)">x</a><a href="file:///etc/passwd">y</a><a href="//evil.example">z</a>',
  '<a href="https://example.com" onclick="alert(1)" target="_top" style="color:red" class="x" id="y" name="z">ok</a>',
  '<img src="javascript:alert(1)"><img src="data:image/svg+xml,<svg onload=alert(1)>">',
  '<picture><source srcset="javascript:alert(1)"><source srcset="https://ok.example/a.png 2x, data:x 3x"><img src="https://ok.example/a.png"></picture>',
  '<iframe src="https://evil.example" srcdoc="<script>parent.location=1</script>"></iframe>',
  "<iframe src=\"javascript:parent.postMessage(1,'*')\">inside</iframe>",
  '<object data="https://evil.example"></object><embed src="https://evil.example"><applet></applet>',
  '<svg onload="alert(1)"><a xlink:href="javascript:alert(1)"><text>s</text></a><script>alert(1)</script></svg>',
  '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=alert(1)&gt;">',
  '<noscript><p title="</noscript><img src=x onerror=alert(1)>">',
  "<svg><style><img src=x onerror=alert(1)></style></svg>",
  '<form action="https://evil.example"><input name="q" onfocus="alert(1)" autofocus><button formaction="javascript:alert(1)">go</button></form>',
  '<style>*{display:none}</style><link rel="stylesheet" href="https://evil.example/x.css">',
  '<meta http-equiv="refresh" content="0;url=https://evil.example"><base href="https://evil.example/">',
  '<div style="background:url(https://evil.example)" onmouseover="alert(1)" contenteditable="true" draggable="true">x</div>',
  '<details ontoggle="alert(1)" open><summary onclick="alert(1)">s</summary>body</details>',
  '<table background="https://evil.example"><tr><td colspan="99999999" onclick="x">c</td></tr></table>',
  "<template><script>alert(1)</script></template><video src=x onerror=alert(1)></video><audio src=x onerror=alert(1)>",
  "<body onload=alert(1)><html onclick=alert(1)><frameset onload=alert(1)>",
  "<xmp><script>alert(1)</script></xmp><plaintext><script>alert(1)</script>",
  "<custom-element onclick=alert(1)>kept text</custom-element>",
  "<b><i><u>never closed <table><tr><td>cell <a href='https://example.com'>link",
  "</div></b></p>stray closers",
  "<div <b <script>> broken",
  `<img src="x" title='a" onerror="alert(1)'>`,
];

describe("the HTML allowlist", () => {
  it("draws nothing that can run, load or restyle, whatever it is given", () => {
    for (const html of HOSTILE) {
      const container = drawn(html);
      expectHarmless(container.firstElementChild as Element);
    }
    // All of it at once, nested inside itself.
    const container = drawn(HOSTILE.map((html) => `<div>${html}`).join(""));
    expectHarmless(container.firstElementChild as Element);
  });

  it("gives the same answer when the tags stand in running text", () => {
    for (const html of HOSTILE) {
      const { container, unmount } = render(
        <div>
          <Markdown text={`Before ${html} after`} />
        </div>,
      );
      expectHarmless(container.firstElementChild as Element);
      unmount();
    }
  });

  it("keeps the words of what it leaves out, except for code and frames", () => {
    expect(drawn("<custom-element>kept text</custom-element>").textContent).toBe("kept text");
    expect(drawn("<script>alert(1)</script>after").textContent).toBe("after");
    expect(drawn("<iframe src='https://x.example'>inside</iframe>").textContent).toBe("");
    expect(drawn("<style>p{}</style><p>shown</p>").textContent).toBe("shown");
  });

  it("draws the tags it knows, with the few attributes it keeps", () => {
    const container = drawn(
      [
        '<h1 title="Top">Title</h1>',
        '<p>One <kbd>K</kbd> <a href="https://example.com/a?b=1">link</a></p>',
        '<table><tr><th align="center" colspan="2">H</th></tr><tr><td>a</td><td rowspan="2">b</td></tr></table>',
        '<ol start="4"><li>four</li></ol>',
        "<details open><summary>More</summary><pre><code>x &lt; y</code></pre></details>",
        '<img src="https://example.com/a.png" alt="A" width="40" height="20">',
      ].join(""),
    );
    expectHarmless(container.firstElementChild as Element);
    // Never above the app's own headings.
    expect(container.querySelector("h1")).toBeNull();
    expect(container.querySelector("h3")).toHaveAttribute("title", "Top");
    expect(screen.getByRole("link", { name: "link" })).toHaveAttribute(
      "href",
      "https://example.com/a?b=1",
    );
    expect(container.querySelector("th")).toHaveAttribute("colspan", "2");
    expect(container.querySelector("th")).toHaveStyle({ textAlign: "center" });
    expect(container.querySelector("td[rowspan]")).toHaveAttribute("rowspan", "2");
    expect(container.querySelector("ol")).toHaveAttribute("start", "4");
    expect(container.querySelector("details")).toHaveAttribute("open");
    expect(container.querySelector("pre code")).toHaveTextContent("x < y");
    const image = screen.getByAltText("A");
    expect(image).toHaveAttribute("width", "40");
    expect(image).toHaveAttribute("referrerpolicy", "no-referrer");
  });

  it("survives very deep and very large markup", () => {
    const deep = drawn(`${"<div>".repeat(3000)}bottom`);
    expect(deep.textContent).toContain("bottom");
    expect(deep.querySelectorAll("div").length).toBeLessThan(40);
    const wide = drawn("<b>x</b>".repeat(5000));
    expect(wide.querySelectorAll("b").length).toBeLessThanOrEqual(2000);
  });

  it("follows web addresses and worktree paths only", () => {
    expect(safeUrl("https://example.com/a")).toBe("https://example.com/a");
    for (const url of [
      "javascript:alert(1)",
      "data:text/html,x",
      "file:///etc/passwd",
      "//example.com",
      "https://exa mple.com",
      'https://example.com/"onclick="x',
      "tauri://localhost",
      "",
    ]) {
      expect(safeUrl(url), url).toBeNull();
    }
    expect(localPath("docs/plan.html#top")).toBe("docs/plan.html");
    expect(localPath("/abs/dir/a b.png")).toBe("/abs/dir/a b.png");
    for (const path of [
      "javascript:alert(1)",
      "data:x",
      "file:///x",
      "//host/x",
      "~/x",
      "a\\b",
      "#x",
    ]) {
      expect(localPath(path), path).toBeNull();
    }
    expect(locateFile("./docs/a.html", "/repo/wt/")).toEqual({
      root: "/repo/wt",
      path: "docs/a.html",
    });
    expect(locateFile("/repo/wt/docs/a.html", "/repo/wt")).toEqual({
      root: "/repo/wt",
      path: "docs/a.html",
    });
    expect(locateFile("/tmp/out/a.html", "/repo/wt")).toEqual({ root: "/tmp/out", path: "a.html" });
    // A relative path with no worktree to be relative to.
    expect(locateFile("docs/a.html", null)).toBeNull();
  });
});

describe("HtmlPreview", () => {
  const page =
    "<!DOCTYPE html>\n<html><head><script>parent.document.body.remove()</script></head><body>Hi</body></html>";

  it("puts a page in a frame that can reach nothing", () => {
    const { container } = render(<HtmlPreview html={page} label="HTML" />);
    const frame = container.querySelector("iframe") as HTMLIFrameElement;
    // No allow-scripts, no allow-same-origin, nothing: every restriction is on.
    expect(frame.getAttribute("sandbox")).toBe("");
    expect(frame).not.toHaveAttribute("src");
    expect(frame).not.toHaveAttribute("allow");
    const source = frame.getAttribute("srcdoc") ?? "";
    // The policy comes before anything of the page's own, after its doctype.
    expect(source.startsWith(`<!DOCTYPE html><meta http-equiv="Content-Security-Policy"`)).toBe(
      true,
    );
    expect(source.indexOf("Content-Security-Policy")).toBeLessThan(source.indexOf("<script>"));
    // The page is never part of the app's own document.
    expect(container.querySelector("script")).toBeNull();
    expect(document.body.textContent).not.toContain("Hi");
  });

  it("lets a page load pictures and styles and nothing that runs or calls out", () => {
    expect(FRAME_POLICY).toContain("default-src 'none'");
    expect(FRAME_POLICY).toContain("form-action 'none'");
    for (const allowed of ["script-src", "connect-src", "frame-src", "unsafe-eval", "*"]) {
      expect(FRAME_POLICY).not.toContain(allowed);
    }
    expect(framed("<p>x</p>")).toMatch(
      /^<meta http-equiv="Content-Security-Policy"[^>]*><base target="_blank"><p>x<\/p>$/,
    );
  });

  it("switches between the page and its source", () => {
    const { container } = render(<HtmlPreview html={page} label="HTML" />);
    fireEvent.click(screen.getByRole("button", { name: "Source" }));
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector("pre")).toHaveTextContent("parent.document.body.remove()");
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(container.querySelector("iframe")).not.toBeNull();
  });

  it("starts a snippet on its source", () => {
    expect(isWholePage(page)).toBe(true);
    expect(isWholePage('<div class="card">x</div>')).toBe(false);
    const { container } = render(<HtmlPreview html={'<div class="card">x</div>'} label="HTML" />);
    expect(container.querySelector("iframe")).toBeNull();
    expect(screen.getByRole("button", { name: "Source" })).toHaveAttribute("aria-pressed", "true");
  });
});
