/**
 * What a language server says about a symbol is Markdown taken from source
 * files, and Markdown may hold any HTML. It is shown inside the app, so only
 * plain formatting is let through: no scripts, no pictures, no attributes,
 * and no links (a click would take the window away from the app).
 */

const KEPT = new Set([
  "p",
  "br",
  "hr",
  "pre",
  "code",
  "em",
  "strong",
  "b",
  "i",
  "del",
  "kbd",
  "span",
  "ul",
  "ol",
  "li",
  "blockquote",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
]);

/** Taken out with everything in them. Anything else unknown keeps its text. */
const DROPPED = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "svg",
  "math",
  "template",
  "noscript",
  "form",
  "input",
  "button",
  "select",
  "textarea",
  "link",
  "meta",
  "base",
  "img",
  "video",
  "audio",
  "source",
  "title",
  "head",
]);

/**
 * Highlighting puts class names on code, and CodeMirror's own are not ASCII
 * (`ͼb`). Letters, digits and spaces: nothing else about an element is kept.
 */
const CLASS = /^[\p{L}\p{N}_ -]*$/u;

function clean(parent: Element): void {
  for (const child of [...parent.children]) {
    const tag = child.tagName.toLowerCase();
    if (DROPPED.has(tag)) {
      child.remove();
      continue;
    }
    clean(child);
    if (!KEPT.has(tag)) {
      child.replaceWith(...child.childNodes);
      continue;
    }
    for (const attribute of [...child.attributes]) {
      const fine = attribute.name === "class" && CLASS.test(attribute.value);
      if (!fine) child.removeAttribute(attribute.name);
    }
  }
}

export function sanitizeHTML(html: string): string {
  const parsed = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  clean(parsed.body);
  return parsed.body.innerHTML;
}
