/**
 * The agent's text, drawn as markdown: paragraphs, headings, nested and task
 * lists, tables, quotes, rules, fenced and inline code, emphasis, links and
 * images, and the HTML agents mix into it (`<details>`, `<kbd>`, `<img>` …).
 *
 * Everything becomes React elements. The agent's HTML is never put into the
 * page as markup: a short list of tags is rebuilt by `html.tsx`, the rest is
 * shown as the text it is, and a whole page gets a sandboxed frame
 * (`HtmlPreview.tsx`). Text that is still streaming may end mid-construct (an
 * open fence, an open `**`, half a tag): what is not closed yet is shown as
 * it stands.
 */
import { memo, type ReactNode, useCallback, useMemo, useState } from "react";
import { openFile } from "../editor/open";
import { FilePreview, HtmlPreview } from "./HtmlPreview";
import {
  decodeEntity,
  element,
  headingTag,
  INLINE_TAGS,
  isHtmlPath,
  localPath,
  locateFile,
  openLink,
  type RichContext,
  renderHtml,
  safeUrl,
  tagAttributes,
  VOID_TAGS,
} from "./html";

export type Align = "left" | "center" | "right" | null;

export interface ListItem {
  /** A task's box: ticked or not. Null: not a task. */
  checked: boolean | null;
  blocks: Block[];
}

export type Block =
  | { type: "p"; text: string }
  | { type: "h"; level: number; text: string }
  /** `closed` is false while the fence is still open (the text is streaming). */
  | { type: "code"; lang: string; text: string; closed: boolean }
  | { type: "list"; ordered: boolean; start: number; items: ListItem[] }
  | { type: "quote"; blocks: Block[] }
  | { type: "hr" }
  | { type: "table"; align: Align[]; head: string[]; rows: string[][] }
  | { type: "details"; summary: string; open: boolean; blocks: Block[] }
  /** A run of HTML tags, drawn through the allowlist. */
  | { type: "html"; text: string }
  /** A whole HTML page written straight into the text. */
  | { type: "page"; text: string; closed: boolean };

/**
 * The line that opens a fence. The first word after the marks is the
 * language; the rest of the line (```` ```ts title="a.ts" ````) is allowed
 * and not used.
 */
const FENCE = /^\s{0,3}(```+|~~~+)[ \t]*([^\s`]*)(?:[ \t]+[^`]*)?$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*)$/;
const BULLET = /^(\s*)[-*+](\s+)(.*)$/;
const NUMBER = /^(\s*)(\d{1,9})[.)](\s+)(.*)$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const TASK = /^\[([ xX])\]\s+(.*)$/;
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const PAGE = /^\s*(?:<!doctype\s+html|<html[\s>])/i;
const DETAILS = /^\s{0,3}<details(?:\s[^<>]*)?>/i;
/** Tags that start a block of HTML when a line begins with one. */
const HTML_BLOCK =
  /^\s{0,3}<(div|p|table|center|h[1-6]|ul|ol|dl|blockquote|pre|hr|figure|section|article|header|footer|nav|aside|main)(?=[\s/>])/i;
/** Deeper nesting (quotes in lists in quotes …) is shown as plain text. */
const MAX_NESTING = 8;

function indentOf(line: string): number {
  let width = 0;
  for (const char of line) {
    if (char === " ") width += 1;
    else if (char === "\t") width += 4;
    else break;
  }
  return width;
}

interface Marker {
  indent: number;
  ordered: boolean;
  start: number;
  /** How far in the item's own text begins. */
  offset: number;
  text: string;
}

function marker(line: string): Marker | null {
  const bullet = BULLET.exec(line);
  if (bullet) {
    const indent = indentOf(bullet[1] ?? "");
    const gap = Math.min((bullet[2] ?? " ").length, 4);
    return { indent, ordered: false, start: 1, offset: indent + 1 + gap, text: bullet[3] ?? "" };
  }
  const number = NUMBER.exec(line);
  if (number) {
    const indent = indentOf(number[1] ?? "");
    const digits = (number[2] ?? "1").length;
    const gap = Math.min((number[3] ?? " ").length, 4);
    return {
      indent,
      ordered: true,
      start: Number(number[2] ?? 1),
      offset: indent + digits + 1 + gap,
      text: number[4] ?? "",
    };
  }
  return null;
}

/** The cells of one table row. A `|` in code or after a backslash is not a divider. */
function cells(line: string): string[] {
  const out: string[] = [];
  let cell = "";
  let inCode = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === "\\" && line[index + 1] === "|") {
      cell += "|";
      index += 1;
    } else if (char === "|" && !inCode) {
      out.push(cell.trim());
      cell = "";
    } else {
      if (char === "`") inCode = !inCode;
      cell += char;
    }
  }
  out.push(cell.trim());
  // The dividers at both edges are optional.
  if (out[0] === "") out.shift();
  if (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out;
}

function alignOf(cell: string): Align {
  const left = cell.startsWith(":");
  const right = cell.endsWith(":");
  if (left && right) return "center";
  return right ? "right" : left ? "left" : null;
}

/**
 * The index of the line that closes the tag opened on line `from`: the same
 * tag may nest. -1 if it is never closed (still streaming, or not a tag at
 * all but a sentence that starts with one).
 */
function closingLine(lines: string[], from: number, tag: string): number {
  const tags = new RegExp(`<(/?)${tag}(?=[\\s/>])[^<>]*>`, "gi");
  let depth = 0;
  for (let index = from; index < lines.length; index += 1) {
    for (const match of (lines[index] ?? "").matchAll(tags)) {
      depth += match[1] ? -1 : 1;
      if (depth <= 0) return index;
    }
  }
  return -1;
}

/** Splits text into blocks. Pure, and total: any string gives some blocks. */
export function parseBlocks(source: string, nesting = 0): Block[] {
  if (nesting > MAX_NESTING) return source.trim() ? [{ type: "p", text: source }] : [];
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length > 0) blocks.push({ type: "p", text: paragraph.join("\n") });
    paragraph = [];
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const fence = FENCE.exec(line);
    if (fence) {
      flush();
      const mark = fence[1] ?? "```";
      const body: string[] = [];
      let closed = false;
      index += 1;
      // An unclosed fence (still streaming) runs to the end.
      for (; index < lines.length; index += 1) {
        const inner = lines[index] ?? "";
        if (inner.trim().startsWith(mark) && inner.trim().replace(/[`~]/g, "") === "") {
          closed = true;
          break;
        }
        body.push(inner);
      }
      blocks.push({ type: "code", lang: fence[2] ?? "", text: body.join("\n"), closed });
      continue;
    }
    if (line.trim() === "") {
      flush();
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      flush();
      blocks.push({ type: "h", level: (heading[1] ?? "#").length, text: heading[2] ?? "" });
      continue;
    }
    if (RULE.test(line)) {
      flush();
      blocks.push({ type: "hr" });
      continue;
    }
    if (QUOTE.test(line)) {
      flush();
      const inner: string[] = [];
      for (; index < lines.length; index += 1) {
        const quoted = QUOTE.exec(lines[index] ?? "");
        if (!quoted) break;
        inner.push(quoted[1] ?? "");
      }
      index -= 1;
      blocks.push({ type: "quote", blocks: parseBlocks(inner.join("\n"), nesting + 1) });
      continue;
    }
    if (line.trimStart().startsWith("<!--")) {
      // A comment is for whoever reads the source, not for the reader here.
      let end = index;
      while (end < lines.length && !(lines[end] ?? "").includes("-->")) end += 1;
      // One that is never closed is not a comment: it is text like any other.
      if (end < lines.length) {
        flush();
        index = end;
        const after = (lines[index] ?? "").split("-->").slice(1).join("-->");
        if (after.trim()) {
          lines[index] = after;
          index -= 1;
        }
        continue;
      }
    }
    if (PAGE.test(line)) {
      flush();
      const body: string[] = [];
      let closed = false;
      for (; index < lines.length; index += 1) {
        const inner = lines[index] ?? "";
        body.push(inner);
        if (/<\/html\s*>/i.test(inner)) {
          closed = true;
          break;
        }
      }
      blocks.push({ type: "page", text: body.join("\n"), closed });
      continue;
    }
    if (DETAILS.test(line)) {
      flush();
      const closes = closingLine(lines, index, "details");
      // Not closed yet (still streaming): everything so far is inside it.
      const end = closes < 0 ? lines.length - 1 : closes;
      const whole = lines.slice(index, end + 1).join("\n");
      index = end;
      const opening = DETAILS.exec(whole)?.[0] ?? "";
      let body = whole.slice(opening.length);
      const close = body.toLowerCase().lastIndexOf("</details");
      // What follows the closing tag on its line is dropped with it.
      if (close >= 0 && closingTagEnds(body, close)) body = body.slice(0, close);
      const summary = /^\s*<summary(?:\s[^<>]*)?>([\s\S]*?)(?:<\/summary\s*>|$)/i.exec(body);
      if (summary) body = body.slice(summary[0].length);
      blocks.push({
        type: "details",
        summary: (summary?.[1] ?? "").trim(),
        open: tagAttributes("details", opening)("open") !== null,
        blocks: parseBlocks(body, nesting + 1),
      });
      continue;
    }
    const html = HTML_BLOCK.exec(line);
    if (html) {
      flush();
      const tag = (html[1] ?? "").toLowerCase();
      let end = tag === "hr" ? index : closingLine(lines, index, tag);
      if (end < 0) {
        // Never closed: it ends at the next blank line, not at the end of the message.
        end = index;
        while (end + 1 < lines.length && (lines[end + 1] ?? "").trim() !== "") end += 1;
      }
      blocks.push({ type: "html", text: lines.slice(index, end + 1).join("\n") });
      index = end;
      continue;
    }
    const first = marker(line);
    if (first) {
      flush();
      const items: string[][] = [];
      let offset = first.offset;
      for (; index < lines.length; index += 1) {
        const current = lines[index] ?? "";
        const next = marker(current);
        if (next && next.ordered === first.ordered && next.indent <= first.indent + 1) {
          offset = next.offset;
          items.push([next.text]);
        } else if (current.trim() === "") {
          // A blank line stays in the list only if the list goes on after it.
          let ahead = index + 1;
          while (ahead < lines.length && (lines[ahead] ?? "").trim() === "") ahead += 1;
          const after = lines[ahead];
          const following = after === undefined ? null : marker(after);
          const goesOn =
            after !== undefined &&
            (indentOf(after) > first.indent + 1 ||
              (following !== null &&
                following.ordered === first.ordered &&
                following.indent <= first.indent + 1));
          if (!goesOn) break;
          items[items.length - 1]?.push("");
        } else if (indentOf(current) > first.indent) {
          // An indented line belongs to the item above it: more of its text, or a list inside it.
          items[items.length - 1]?.push(current.replace(new RegExp(`^\\s{0,${offset}}`), ""));
        } else {
          break;
        }
      }
      index -= 1;
      blocks.push({
        type: "list",
        ordered: first.ordered,
        start: first.start,
        items: items.map((itemLines) => {
          const task = TASK.exec(itemLines[0] ?? "");
          if (task) itemLines[0] = task[2] ?? "";
          return {
            checked: task ? task[1] !== " " : null,
            blocks: parseBlocks(itemLines.join("\n"), nesting + 1),
          };
        }),
      });
      continue;
    }
    const rule = lines[index + 1];
    if (line.includes("|") && rule?.includes("-") && TABLE_RULE.test(rule)) {
      const head = cells(line);
      const align = cells(rule).map(alignOf);
      if (head.length > 0 && head.length === align.length) {
        flush();
        const rows: string[][] = [];
        for (index += 2; index < lines.length; index += 1) {
          const row = lines[index] ?? "";
          if (row.trim() === "" || !row.includes("|")) break;
          const found = cells(row);
          // Every row is as wide as the head.
          rows.push(head.map((_, column) => found[column] ?? ""));
        }
        index -= 1;
        blocks.push({ type: "table", align, head, rows });
        continue;
      }
    }
    paragraph.push(line);
  }
  flush();
  return blocks;
}

/** True if the `</details` at `at` is a whole closing tag. */
function closingTagEnds(text: string, at: number): boolean {
  return /^<\/details\s*>/i.test(text.slice(at));
}

// Code first, so nothing inside backticks is read as anything else.
const INLINE = [
  /(?<tick>`+)(?<code>[^`]|[^`][\s\S]*?[^`])\k<tick>(?!`)/,
  /!\[(?<alt>[^\]]*)\]\((?<src>[^)\s]+)(?:\s+"[^"]*")?\)/,
  /\[(?<label>(?:!\[[^\]]*\]\([^)]*\)|[^\]])+)\]\((?<href>[^)\s]+)(?:\s+"[^"]*")?\)/,
  /\*\*\*(?<both>[^*\s](?:[^*]*?[^*\s])?)\*\*\*(?!\*)/,
  /\*\*(?<bold>(?:[^*]|\*(?!\*))+?)\*\*/,
  /\*(?<em>[^*\s][^*]*?)\*/,
  // Underscores mark emphasis only around whole words: `snake_case_name` and
  // `pkg/__init__.py` are names, not emphasis.
  /(?<![\w/.\\-])__(?<ubold>[^_\s](?:(?:[^_]|_(?!_))*?[^_\s])?)__(?![\w/]|[.-]\w)/,
  /(?<![\w/.\\-])_(?<uem>[^_\s](?:[^_]*?[^_\s])?)_(?![\w/]|[.-]\w)/,
  /~~(?<strike>[^~]+?)~~/,
  /(?<comment><!--[\s\S]*?-->)/,
  /<(?<auto>https?:\/\/[^\s<>]+)>/,
  /(?<url>\bhttps?:\/\/[^\s<>`"']+)/,
  /<(?<close>\/)?(?<tag>[a-zA-Z][a-zA-Z0-9]*)(?<attrs>(?:\s[^<>]*)?)>/,
  /(?<entity>&(?:[a-zA-Z][a-zA-Z0-9]{1,31}|#\d{1,7}|#[xX][0-9a-fA-F]{1,6});)/,
  /\\(?<escaped>[!-/:-@[-`{-~])/,
  /(?<file>(?:\.{0,2}\/)?(?:[\w@+.-]+\/)+[\w@+.-]+\.html?)(?![\w/])/,
]
  .map((part) => part.source)
  .join("|");

/** What a real tag's attributes look like. `a<b && c>d` is not a tag. */
const ATTRIBUTES = /^(?:\s+[a-zA-Z_:][-\w:.]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?$/;
/** Deeper nesting of emphasis and tags is shown as plain text. */
const MAX_INLINE_DEPTH = 16;

/** Where the tag opened just before `from` is closed: the same tag may nest. */
function closingTag(text: string, from: number, tag: string): { start: number; end: number } {
  const tags = new RegExp(`<(/?)${tag}(?=[\\s/>])[^<>]*>`, "gi");
  tags.lastIndex = from;
  let depth = 1;
  for (let match = tags.exec(text); match; match = tags.exec(text)) {
    depth += match[1] ? -1 : 1;
    if (depth === 0) return { start: match.index, end: match.index + match[0].length };
  }
  // Never closed (still streaming): it runs to the end.
  return { start: text.length, end: text.length };
}

/** A bare address ends before the punctuation of the sentence around it. */
function trimUrl(url: string): string {
  let end = url.length;
  while (end > 0) {
    const last = url[end - 1] ?? "";
    if (/[.,;:!?*_~\]}]/.test(last)) end -= 1;
    else if (last === ")" && !url.slice(0, end).includes("(")) end -= 1;
    else break;
  }
  return url.slice(0, end);
}

function fileLink(path: string, children: ReactNode, context: RichContext, key: string) {
  return (
    <button
      key={key}
      type="button"
      className="ag-link ag-file"
      onClick={() => context.openFile(path)}
    >
      {children}
    </button>
  );
}

function inline(text: string, keyBase: string, context: RichContext, depth = 0): ReactNode[] {
  if (depth > MAX_INLINE_DEPTH) return [text];
  const out: ReactNode[] = [];
  const pattern = new RegExp(INLINE, "g");
  let at = 0;
  let count = 0;
  const nested = (inner: string, key: string) => inline(inner, key, context, depth + 1);

  while (at < text.length) {
    pattern.lastIndex = at;
    const match = pattern.exec(text);
    if (!match) break;
    const groups = match.groups ?? {};
    const key = `${keyBase}.${count}`;
    count += 1;
    if (match.index > at) out.push(text.slice(at, match.index));
    let end = match.index + match[0].length;

    if (groups.code !== undefined) {
      const code = (
        <code key={key} className="ag-code">
          {groups.code}
        </code>
      );
      // A page the agent names in backticks can be opened from there.
      const path = isHtmlPath(groups.code) ? localPath(groups.code) : null;
      out.push(path ? fileLink(path, code, context, key) : code);
    } else if (groups.src !== undefined) {
      const src = groups.src;
      const drawn = element(
        "img",
        (name) => (name === "src" ? src : name === "alt" ? (groups.alt ?? "") : null),
        null,
        context,
        key,
      );
      out.push(drawn ?? match[0]);
    } else if (groups.href !== undefined) {
      const label = nested(groups.label ?? "", key);
      const url = safeUrl(groups.href);
      const path = url ? null : localPath(groups.href);
      if (url) {
        out.push(
          <a
            key={key}
            href={url}
            className="ag-link"
            onClick={(event) => {
              event.preventDefault();
              openLink(url);
            }}
          >
            {label}
          </a>,
        );
      } else if (path) {
        out.push(fileLink(path, label, context, key));
      } else {
        out.push(match[0]);
      }
    } else if (groups.both !== undefined) {
      out.push(
        <strong key={key}>
          <em>{nested(groups.both, key)}</em>
        </strong>,
      );
    } else if (groups.bold !== undefined || groups.ubold !== undefined) {
      out.push(<strong key={key}>{nested(groups.bold ?? groups.ubold ?? "", key)}</strong>);
    } else if (groups.em !== undefined || groups.uem !== undefined) {
      out.push(<em key={key}>{nested(groups.em ?? groups.uem ?? "", key)}</em>);
    } else if (groups.strike !== undefined) {
      out.push(<del key={key}>{nested(groups.strike, key)}</del>);
    } else if (groups.comment !== undefined) {
      // Not for the reader.
    } else if (groups.auto !== undefined || groups.url !== undefined) {
      const raw = groups.auto ?? trimUrl(groups.url ?? "");
      if (groups.auto === undefined) end = match.index + raw.length;
      const url = safeUrl(raw);
      out.push(
        url ? (
          <a
            key={key}
            href={url}
            className="ag-link"
            onClick={(event) => {
              event.preventDefault();
              openLink(url);
            }}
          >
            {raw}
          </a>
        ) : (
          text.slice(match.index, end)
        ),
      );
    } else if (groups.tag !== undefined) {
      const tag = groups.tag.toLowerCase();
      const attrs = groups.attrs ?? "";
      if (!INLINE_TAGS.has(tag) || !ATTRIBUTES.test(attrs)) {
        // Not a tag we draw (`Vec<String>`, `<script>`): the text it is.
        out.push(match[0]);
      } else if (groups.close) {
        // A closing tag with nothing open: nothing to show.
      } else {
        const attr = tagAttributes(tag, `<${tag}${attrs.replace(/\/\s*$/, "")}>`);
        if (VOID_TAGS.has(tag)) {
          out.push(element(tag, attr, null, context, key));
        } else {
          const close = closingTag(text, end, tag);
          out.push(element(tag, attr, nested(text.slice(end, close.start), key), context, key));
          end = close.end;
        }
      }
    } else if (groups.entity !== undefined) {
      out.push(decodeEntity(groups.entity));
    } else if (groups.escaped !== undefined) {
      out.push(groups.escaped);
    } else if (groups.file !== undefined) {
      const before = match.index > 0 ? (text[match.index - 1] ?? "") : "";
      const path = /[\w/.:@~-]/.test(before) ? null : localPath(groups.file);
      out.push(path ? fileLink(path, groups.file, context, key) : match[0]);
    }
    at = end;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

/**
 * While text streams in, half a tag at its end (`<a href="htt`) is not shown
 * yet, and neither is a comment that is still being written.
 */
function withoutOpenTag(text: string): string {
  const comment = text.lastIndexOf("<!--");
  if (comment >= 0 && !text.includes("-->", comment)) return text.slice(0, comment);
  const open = /<\/?([a-zA-Z][a-zA-Z0-9]*)(?:\s[^<>]*)?$/.exec(text);
  return open && INLINE_TAGS.has((open[1] ?? "").toLowerCase()) ? text.slice(0, open.index) : text;
}

function blocksOf(blocks: Block[], keyBase: string, context: RichContext): ReactNode[] {
  return blocks.map((block, index) => {
    // Blocks only ever grow at the end while text streams in, so the index is a stable key.
    const key = `${keyBase}${index}`;
    switch (block.type) {
      case "code":
        // A page is shown as one once it is all there; until then, and for a snippet, its source.
        if (block.closed && /^html?$/i.test(block.lang) && block.text.trim() !== "") {
          return <HtmlPreview key={key} html={block.text} label="HTML" />;
        }
        return (
          <pre key={key} className="ag-pre">
            <code>{block.text}</code>
          </pre>
        );
      case "page":
        if (block.closed) return <HtmlPreview key={key} html={block.text} label="HTML" />;
        return (
          <pre key={key} className="ag-pre">
            <code>{block.text}</code>
          </pre>
        );
      case "h": {
        const Heading = headingTag(block.level);
        return (
          <Heading key={key} className="ag-h">
            {inline(block.text, key, context)}
          </Heading>
        );
      }
      case "hr":
        return <hr key={key} className="ag-hr" />;
      case "quote":
        return (
          <blockquote key={key} className="ag-quote">
            {blocksOf(block.blocks, `${key}.`, context)}
          </blockquote>
        );
      case "details":
        return (
          <details key={key} className="ag-details" open={block.open || undefined}>
            <summary>{inline(block.summary || "Details", `${key}.s`, context)}</summary>
            {blocksOf(block.blocks, `${key}.`, context)}
          </details>
        );
      case "html":
        return (
          <div key={key} className="ag-rich">
            {renderHtml(block.text, context, key)}
          </div>
        );
      case "table":
        return (
          <div key={key} className="ag-table-wrap" data-tray-whole="">
            <table className="ag-table">
              <thead>
                <tr>
                  {block.head.map((cell, column) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: columns do not move
                    <th key={column} style={alignStyle(block.align[column])}>
                      {inline(cell, `${key}.h${column}`, context)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, rowIndex) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: rows only grow at the end
                  <tr key={rowIndex}>
                    {row.map((cell, column) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: columns do not move
                      <td key={column} style={alignStyle(block.align[column])}>
                        {inline(cell, `${key}.${rowIndex}.${column}`, context)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case "list": {
        const items = block.items.map((item, itemIndex) => {
          const [first, ...rest] = item.blocks;
          const itemKey = `${key}.${itemIndex}`;
          // The item's own line is not a paragraph of its own.
          const lead = first?.type === "p" ? inline(first.text, itemKey, context) : null;
          const below = blocksOf(lead ? rest : item.blocks, `${itemKey}.`, context);
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: list items only grow at the end
            <li key={itemIndex} className={item.checked === null ? undefined : "ag-task"}>
              {item.checked === null ? null : (
                <input type="checkbox" checked={item.checked} disabled readOnly />
              )}
              {lead}
              {below}
            </li>
          );
        });
        return block.ordered ? (
          <ol key={key} className="ag-list" start={block.start}>
            {items}
          </ol>
        ) : (
          <ul key={key} className="ag-list">
            {items}
          </ul>
        );
      }
      default:
        return (
          <p key={key} className="ag-p">
            {inline(block.text, key, context)}
          </p>
        );
    }
  });
}

function alignStyle(align: Align | undefined) {
  return align ? { textAlign: align } : undefined;
}

export interface MarkdownProps {
  text: string;
  /** More text is still arriving. */
  streaming?: boolean;
  /** The chat's worktree: where the files and images the text names are. */
  root?: string | null;
}

export const Markdown = memo(function Markdown({
  text,
  streaming = false,
  root = null,
}: MarkdownProps) {
  /** The pages the reader opened from this message, shown under it. */
  const [previews, setPreviews] = useState<{ root: string; path: string }[]>([]);
  const openLocal = useCallback(
    (path: string) => {
      const file = locateFile(path, root);
      if (!file) return;
      if (!isHtmlPath(file.path)) {
        openFile(file.root, file.path);
        return;
      }
      setPreviews((open) =>
        open.some((other) => other.root === file.root && other.path === file.path)
          ? open
          : [...open, file],
      );
    },
    [root],
  );
  const context = useMemo<RichContext>(() => ({ root, openFile: openLocal }), [root, openLocal]);
  const blocks = useMemo(() => {
    const parsed = parseBlocks(text);
    const last = parsed[parsed.length - 1];
    if (streaming && last?.type === "p") last.text = withoutOpenTag(last.text);
    return parsed;
  }, [text, streaming]);
  return (
    <>
      {blocksOf(blocks, "", context)}
      {previews.map((file) => (
        <FilePreview
          key={`preview:${file.root}:${file.path}`}
          root={file.root}
          path={file.path}
          onClose={() => setPreviews((open) => open.filter((other) => other !== file))}
        />
      ))}
    </>
  );
});
