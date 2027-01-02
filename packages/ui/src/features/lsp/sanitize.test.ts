import { describe, expect, it } from "vitest";
import { sanitizeHTML } from "./sanitize";

describe("what a language server says about a symbol", () => {
  it("keeps plain formatting and the classes that colour code", () => {
    const html = '<p>Returns <code class="tok-keyword ͼb">true</code> when <em>done</em>.</p>';
    expect(sanitizeHTML(html)).toBe(html);
    expect(sanitizeHTML("<pre><code>let a = 1;\n</code></pre>")).toBe(
      "<pre><code>let a = 1;\n</code></pre>",
    );
  });

  it("runs nothing and loads nothing", () => {
    const cleaned = sanitizeHTML(
      '<p onclick="steal()">a</p><script>steal()</script><img src=x onerror="steal()">' +
        '<iframe src="https://example.com"></iframe><svg><script>steal()</script></svg>' +
        '<style>body{display:none}</style><form action="/x"><input name="q"></form>',
    );
    expect(cleaned).toBe("<p>a</p>");
  });

  it("shows a link as its text, so a click cannot take the window away", () => {
    expect(sanitizeHTML('<p>See <a href="javascript:steal()">the <b>docs</b></a>.</p>')).toBe(
      "<p>See the <b>docs</b>.</p>",
    );
    expect(sanitizeHTML('<a href="https://example.com">docs</a>')).toBe("docs");
  });

  it("drops every attribute but a plain class, also inside what it unwraps", () => {
    expect(
      sanitizeHTML(
        '<div style="position:fixed"><span class="a b" id="x" style="color:red">t</span></div>',
      ),
    ).toBe('<span class="a b">t</span>');
    expect(sanitizeHTML('<span class="a&quot; onmouseover=&quot;x">t</span>')).toBe(
      "<span>t</span>",
    );
  });
});
