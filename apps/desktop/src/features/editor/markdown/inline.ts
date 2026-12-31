/** Draws one line of markdown as DOM, for a table's cells. Never as HTML: text stays text. */
import { markdownLanguage } from "@codemirror/lang-markdown";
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
