/**
 * HTML an agent wrote, drawn safely inside the transcript.
 *
 * The agent's markup never reaches the page as markup. It is parsed into an
 * inert document (`DOMParser`: no script runs, nothing loads), and React
 * elements are built from that for a short list of tags, each with a short
 * list of attributes. Everything else is left out: unknown tags keep only
 * what is inside them, and scripts, styles, frames, forms and the like are
 * dropped whole. No `style`, `class`, `id` or `on…` attribute survives, and a
 * URL is kept only if it is plain http(s) or a file in the worktree.
 *
 * A whole page (a fenced `html` block, an `.html` file) is not drawn this
 * way: see `HtmlPreview.tsx`.
 */
import {
  type CSSProperties,
  createElement,
  type MouseEvent,
  type ReactNode,
  useEffect,
  useState,
} from "react";
import { useShell } from "../../app/store";
import { readImage } from "./files";

/** A place in a file. Both numbers count from 1. */
export interface FilePosition {
  line: number;
  column?: number;
}

export interface RichContext {
  /** The chat's worktree: what a relative path is relative to. Null: none known. */
  root: string | null;
  /**
   * Shows a local file: a page as a preview, anything else in the editor,
   * with the cursor at `position` when one is given.
   */
  openFile: (path: string, position?: FilePosition) => void;
}

/** Tags that are drawn, and the attributes each may keep besides `title`. */
const TAGS: Record<string, readonly string[]> = {
  a: ["href"],
  abbr: [],
  b: [],
  blockquote: [],
  br: [],
  caption: [],
  center: [],
  cite: [],
  code: [],
  dd: [],
  del: [],
  details: ["open"],
  div: [],
  dl: [],
  dt: [],
  em: [],
  figcaption: [],
  figure: [],
  h1: [],
  h2: [],
  h3: [],
  h4: [],
  h5: [],
  h6: [],
  hr: [],
  i: [],
  img: ["src", "alt", "width", "height", "align"],
  ins: [],
  kbd: [],
  li: [],
  mark: [],
  ol: ["start"],
  p: [],
  picture: [],
  pre: [],
  q: [],
  s: [],
  samp: [],
  small: [],
  source: ["srcset", "media", "type"],
  span: [],
  strike: [],
  strong: [],
  sub: [],
  summary: [],
  sup: [],
  table: [],
  tbody: [],
  td: ["colspan", "rowspan", "align"],
  tfoot: [],
  th: ["colspan", "rowspan", "align"],
  thead: [],
  time: [],
  tr: [],
  u: [],
  ul: [],
  var: [],
  wbr: [],
};

/** Tags that may stand in running text (the markdown reads these itself). */
export const INLINE_TAGS = new Set([
  "a",
  "abbr",
  "b",
  "br",
  "cite",
  "code",
  "del",
  "em",
  "i",
  "img",
  "ins",
  "kbd",
  "mark",
  "picture",
  "q",
  "s",
  "samp",
  "small",
  "source",
  "span",
  "strike",
  "strong",
  "sub",
  "sup",
  "time",
  "u",
  "var",
  "wbr",
]);

export const VOID_TAGS = new Set(["br", "hr", "img", "source", "wbr"]);

/** Left out together with everything inside them. */
const DROPPED = new Set([
  "applet",
  "audio",
  "base",
  "button",
  "canvas",
  "dialog",
  "embed",
  "form",
  "frame",
  "frameset",
  "head",
  "iframe",
  "input",
  "link",
  "listing",
  "math",
  "meta",
  "noembed",
  "noframes",
  "noscript",
  "object",
  "option",
  "plaintext",
  "portal",
  "script",
  "select",
  "slot",
  "style",
  "svg",
  "template",
  "textarea",
  "title",
  "video",
  "xmp",
]);

const XHTML = "http://www.w3.org/1999/xhtml";
/** Deeper nesting than this is drawn as its text only. */
const MAX_DEPTH = 24;
/** A block of HTML with more elements than this is cut short. */
const MAX_NODES = 2000;
const MAX_ATTR_CHARS = 300;
const MAX_URL_CHARS = 2000;

/** Only web links are followed; anything else stays plain text. */
export function safeUrl(url: string): string | null {
  return url.length <= MAX_URL_CHARS && /^https?:\/\/[^\s<>"]+$/i.test(url) ? url : null;
}

/**
 * The file a link or an image names, when it names one on this machine: an
 * absolute path, or one relative to the worktree. Null for anything with a
 * scheme (`javascript:`, `data:`, `file:` …), a host, or odd characters.
 */
export function localPath(target: string): string | null {
  const path = target.trim().replace(/[?#].*$/, "");
  if (path === "" || path.length > 1000 || path.startsWith("//")) return null;
  // No scheme, no `~user`, nothing a path does not need.
  if (!/^(?:\.{0,2}\/)?[\w@+.,()[\] -]+(?:\/[\w@+.,()[\] -]+)*$/.test(path)) return null;
  return path;
}

export function isHtmlPath(path: string): boolean {
  return /\.html?$/i.test(path);
}

export function openLink(url: string) {
  // The browser feature listens for this, as it does for links in a terminal.
  window.dispatchEvent(new CustomEvent("workspace:open-url", { detail: { url } }));
  useShell.getState().setActiveMain("browser");
}

/** Where an absolute or relative path is, as the daemon wants it. */
export function locateFile(
  path: string,
  worktree: string | null,
): { root: string; path: string } | null {
  const base = worktree?.replace(/\/+$/, "") ?? null;
  if (!path.startsWith("/")) {
    const relative = path.replace(/^\.\//, "");
    return base && relative ? { root: base, path: relative } : null;
  }
  if (base && path.startsWith(`${base}/`)) return { root: base, path: path.slice(base.length + 1) };
  const cut = path.lastIndexOf("/");
  const name = path.slice(cut + 1);
  return name ? { root: path.slice(0, cut) || "/", path: name } : null;
}

function wholeNumber(value: string | null, max: number): number | undefined {
  if (value === null || !/^\d{1,5}$/.test(value.trim())) return undefined;
  const number = Number(value.trim());
  return number >= 1 && number <= max ? number : undefined;
}

function bounded(value: string | null): string | undefined {
  return value === null ? undefined : value.slice(0, MAX_ATTR_CHARS);
}

/** Every image a `srcset` names must be a web address, or the set is refused. */
function safeSrcset(value: string | null): string | undefined {
  if (value === null || value.length > MAX_URL_CHARS) return undefined;
  const parts = value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const safe = parts.every((part) => {
    const [url = "", size = ""] = part.split(/\s+/);
    return safeUrl(url) !== null && /^(?:\d+(?:\.\d+)?[wx])?$/.test(size);
  });
  return safe && parts.length > 0 ? parts.join(", ") : undefined;
}

/** An image in the worktree, fetched through the daemon. */
function LocalImage({
  root,
  path,
  alt,
  ...rest
}: {
  root: string;
  path: string;
  alt: string;
  width?: number;
  height?: number;
  style?: CSSProperties;
  title?: string;
}) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    let made: string | null = null;
    readImage(root, path).then(
      (blob) => {
        if (!live) return;
        made = URL.createObjectURL(blob);
        setUrl(made);
      },
      () => {},
    );
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [root, path]);
  // Until it is here, and if it never comes: what it is of.
  if (!url) return <span className="ag-img-alt">{alt || path}</span>;
  return <img className="ag-img" src={url} alt={alt} {...rest} />;
}

const ALIGN: Record<string, CSSProperties["verticalAlign"]> = {
  middle: "middle",
  top: "top",
  bottom: "bottom",
};

function image(attr: (name: string) => string | null, context: RichContext, key: string) {
  const source = (attr("src") ?? "").trim();
  const alt = bounded(attr("alt")) ?? "";
  const vertical = ALIGN[(attr("align") ?? "").toLowerCase()];
  const rest = {
    width: wholeNumber(attr("width"), 2000),
    height: wholeNumber(attr("height"), 2000),
    title: bounded(attr("title")),
    style: vertical ? { verticalAlign: vertical } : undefined,
  };
  const url = safeUrl(source);
  if (url) {
    return (
      <img
        key={key}
        className="ag-img"
        src={url}
        alt={alt}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        {...rest}
      />
    );
  }
  const path = localPath(source);
  const file = path ? locateFile(path, context.root) : null;
  if (file) return <LocalImage key={key} root={file.root} path={file.path} alt={alt} {...rest} />;
  // An address that is not loaded: what the image was of, as text.
  return alt ? (
    <span key={key} className="ag-img-alt">
      {alt}
    </span>
  ) : null;
}

function link(
  attr: (name: string) => string | null,
  children: ReactNode,
  context: RichContext,
  key: string,
) {
  const target = (attr("href") ?? "").trim();
  const title = bounded(attr("title"));
  const url = safeUrl(target);
  const path = url ? null : localPath(target);
  if (!url && !path) {
    // Nowhere this app goes: the words stay, the link does not.
    return <span key={key}>{children}</span>;
  }
  if (!url) {
    // A file has no address the page could go to: it is opened, not followed.
    return (
      <button
        key={key}
        type="button"
        className="ag-link ag-file"
        title={title}
        onClick={() => path && context.openFile(path)}
      >
        {children}
      </button>
    );
  }
  return (
    <a
      key={key}
      href={url}
      className="ag-link"
      title={title}
      rel="noreferrer noopener"
      onClick={(event: MouseEvent) => {
        event.preventDefault();
        openLink(url);
      }}
    >
      {children}
    </a>
  );
}

const HEADINGS = ["h3", "h4", "h5", "h6"] as const;

/** Never above the app's own headings. */
export function headingTag(level: number): (typeof HEADINGS)[number] {
  return HEADINGS[Math.min(Math.max(level, 1), 4) - 1] ?? "h6";
}

const CLASSES: Record<string, string> = {
  blockquote: "ag-quote",
  details: "ag-details",
  hr: "ag-hr",
  kbd: "ag-kbd",
  ol: "ag-list",
  p: "ag-hp",
  pre: "ag-pre",
  ul: "ag-list",
};

/**
 * One allowed element. `attr` reads an attribute of the agent's tag; only
 * the ones `TAGS` lists for the tag are asked for.
 */
export function element(
  tag: string,
  attr: (name: string) => string | null,
  children: ReactNode,
  context: RichContext,
  key: string,
  inPre = false,
): ReactNode {
  // Its own entries only: `<constructor>` is no tag, but every object has one.
  const allowed = Object.hasOwn(TAGS, tag) ? TAGS[tag] : undefined;
  if (!allowed) return null;
  const read = (name: string) => (allowed.includes(name) || name === "title" ? attr(name) : null);
  if (tag === "img") return image(read, context, key);
  if (tag === "a") return link(read, children, context, key);
  const title = bounded(read("title"));

  if (tag === "source") {
    const srcSet = safeSrcset(read("srcset"));
    if (!srcSet) return null;
    return (
      <source
        key={key}
        srcSet={srcSet}
        media={bounded(read("media"))}
        type={bounded(read("type"))}
      />
    );
  }
  if (/^h[1-6]$/.test(tag)) {
    return createElement(headingTag(Number(tag[1])), { key, className: "ag-h", title }, children);
  }
  if (tag === "table") {
    return (
      <div key={key} className="ag-table-wrap" data-tray-whole="">
        <table className="ag-table" title={title}>
          {children}
        </table>
      </div>
    );
  }
  if (tag === "td" || tag === "th") {
    const align = (read("align") ?? "").toLowerCase();
    const textAlign = align === "left" || align === "center" || align === "right" ? align : null;
    return createElement(
      tag,
      {
        key,
        title,
        colSpan: wholeNumber(read("colspan"), 50),
        rowSpan: wholeNumber(read("rowspan"), 50),
        style: textAlign ? { textAlign } : undefined,
      },
      children,
    );
  }
  const props: Record<string, unknown> = { key, title };
  const className = tag === "code" ? (inPre ? undefined : "ag-code") : CLASSES[tag];
  if (className) props.className = className;
  if (tag === "ol") props.start = wholeNumber(read("start"), 99999);
  // Uncontrolled, so the reader can fold it and it stays folded.
  if (tag === "details" && read("open") !== null) props.open = true;
  return VOID_TAGS.has(tag) ? createElement(tag, props) : createElement(tag, props, children);
}

/** The attributes of one start tag (`<a href="…">`), read by the HTML parser. */
export function tagAttributes(tag: string, source: string): (name: string) => string | null {
  const parsed = new DOMParser().parseFromString(source, "text/html").body.firstElementChild;
  const found = parsed && parsed.localName === tag && parsed.namespaceURI === XHTML ? parsed : null;
  return (name) => found?.getAttribute(name) ?? null;
}

/**
 * A block of HTML as React elements. Total: any string gives something, and
 * nothing in it can run or change the page around it.
 */
export function renderHtml(html: string, context: RichContext, keyBase: string): ReactNode[] {
  const body = new DOMParser().parseFromString(html, "text/html").body;
  let nodes = 0;

  const walk = (parent: Node, depth: number, base: string, inPre: boolean): ReactNode[] => {
    const out: ReactNode[] = [];
    let index = 0;
    for (const child of Array.from(parent.childNodes)) {
      const key = `${base}.${index}`;
      index += 1;
      if (child.nodeType === Node.TEXT_NODE) {
        out.push(child.nodeValue ?? "");
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const node = child as Element;
      const tag = node.localName;
      if (node.namespaceURI !== XHTML || DROPPED.has(tag)) continue;
      nodes += 1;
      if (nodes > MAX_NODES) break;
      if (depth >= MAX_DEPTH) {
        out.push(node.textContent ?? "");
        continue;
      }
      const children = VOID_TAGS.has(tag) ? [] : walk(node, depth + 1, key, inPre || tag === "pre");
      if (!Object.hasOwn(TAGS, tag)) {
        // Not a tag we draw: what is inside it still is.
        out.push(...children);
        continue;
      }
      // `<source>` only means something for a picture.
      if (tag === "source" && parent.nodeName !== "PICTURE") continue;
      out.push(element(tag, (name) => node.getAttribute(name), children, context, key, inPre));
    }
    return out;
  };

  return walk(body, 0, keyBase, false);
}

const ENTITY = /^&(?:[a-zA-Z][a-zA-Z0-9]{1,31}|#\d{1,7}|#[xX][0-9a-fA-F]{1,6});$/;
const entities = new Map<string, string>();

/** `&nbsp;`, `&#39;` and the like as the character they stand for. */
export function decodeEntity(token: string): string {
  if (!ENTITY.test(token)) return token;
  const known = entities.get(token);
  if (known !== undefined) return known;
  // The token holds no `<`, so this parses as text and nothing else.
  const text = new DOMParser().parseFromString(token, "text/html").body.textContent ?? token;
  if (entities.size < 500) entities.set(token, text);
  return text;
}
