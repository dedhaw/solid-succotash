/** Draws one line of markdown as DOM, for a table's cells. Never as HTML: text stays text. */
import { markdownLanguage } from "@codemirror/lang-markdown";
import { codeFence } from "./commands";
import { linkTarget } from "./links";

const TAGS: Record<string, string> = {
  StrongEmphasis: "strong",
  Emphasis: "em",
  Strikethrough: "del",
  InlineCode: "code",
};

/** In front of the text, so that a cell saying `- a` or `# a` is not read as a block. */
const LEAD = "a ";

type Node = ReturnType<typeof markdownLanguage.parser.parse>["topNode"];

/** The code span around a range of a cell's text, and the code in it. */
export function codeAround(text: string, from: number, to: number) {
  const tree = markdownLanguage.parser.parse(LEAD + text);
  const found: { from: number; to: number; code: { from: number; to: number } }[] = [];
  tree.iterate({
    enter: (node) => {
      const start = node.from - LEAD.length;
      const end = node.to - LEAD.length;
      if (node.name !== "InlineCode" || start > from || end < to) return;
      const fence = codeFence(text.slice(start, end));
      found.push({ from: start, to: end, code: { from: start + fence, to: end - fence } });
    },
  });
  return found[0] ?? null;
}

export function renderInline(parent: HTMLElement, text: string): void {
  const source = LEAD + text;
  parent.replaceChildren();
  const block = markdownLanguage.parser.parse(source).topNode.firstChild;
  if (!block) return;

  const fill = (into: HTMLElement, node: Node, from: number, to: number) => {
    let at = from;
    const plain = (end: number) => {
      if (end > at) into.append(source.slice(at, end));
    };
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.from < from || child.to > to) continue;
      plain(child.from);
      at = child.to;
      const tag = TAGS[child.name];
      const url = child.name === "Link" ? child.getChild("URL") : null;
      const [open, close] = child.getChildren("LinkMark");
      if (tag) {
        const element = document.createElement(tag);
        fill(element, child, child.from, child.to);
        into.append(element);
      } else if (url && open && close) {
        const link = document.createElement("span");
        link.className = "md-link";
        link.dataset.url = linkTarget(source.slice(url.from, url.to));
        fill(link, child, open.to, close.from);
        into.append(link);
      } else if (child.name === "URL") {
        const link = document.createElement("span");
        link.className = "md-link";
        link.dataset.url = source.slice(child.from, child.to);
        link.textContent = source.slice(child.from, child.to);
        into.append(link);
      } else if (child.name === "Escape") {
        into.append(source.slice(child.from + 1, child.to));
      } else if (!/Mark$/.test(child.name)) {
        into.append(source.slice(child.from, child.to));
      }
    }
    plain(to);
  };
  fill(parent, block, LEAD.length, source.length);
}
