/**
 * The agent's text, drawn as modest markdown: paragraphs, headings, lists,
 * tables, fenced and inline code, bold, italic and links. Everything becomes React
 * elements, so nothing the agent writes is ever parsed as HTML. Text that is
 * still streaming may end mid-construct (an open fence, an open `**`): what
 * is not closed yet is shown as it stands.
 */
import { memo, type ReactNode } from "react";
import { useShell } from "../../app/store";

export type Block =
  | { type: "p"; text: string }
  | { type: "h"; level: number; text: string }
  | { type: "code"; lang: string; text: string }
  | { type: "list"; ordered: boolean; start: number; items: string[] }
  | { type: "table"; head: string[]; rows: string[][] };

const FENCE = /^\s{0,3}(```+|~~~+)\s*([^\s`]*)\s*$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*)$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const NUMBER = /^\s*(\d{1,9})[.)]\s+(.*)$/;

/** The line under a table's head: `|---|:--:|`. */
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

/** The cells of one table row. A `\|` is a bar inside a cell. */
function tableCells(line: string): string[] {
  const inner = line
    .trim()
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|$/, "");
  return inner.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));
}

/** Splits text into blocks. Pure, and total: any string gives some blocks. */
export function parseBlocks(source: string): Block[] {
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
      const marker = fence[1] ?? "```";
      const body: string[] = [];
      index += 1;
      // An unclosed fence (still streaming) runs to the end.
      for (; index < lines.length; index += 1) {
        const inner = lines[index] ?? "";
        if (inner.trim().startsWith(marker) && inner.trim().replace(/[`~]/g, "") === "") break;
        body.push(inner);
      }
      blocks.push({ type: "code", lang: fence[2] ?? "", text: body.join("\n") });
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
    const rule = lines[index + 1] ?? "";
    if (line.includes("|") && rule.includes("|") && TABLE_RULE.test(rule)) {
      flush();
      const head = tableCells(line);
      const rows: string[][] = [];
      index += 2;
      for (; index < lines.length; index += 1) {
        const current = lines[index] ?? "";
        if (current.trim() === "" || !current.includes("|")) break;
        rows.push(tableCells(current));
      }
      index -= 1;
      blocks.push({ type: "table", head, rows });
      continue;
    }
    const bullet = BULLET.exec(line);
    const number = bullet ? null : NUMBER.exec(line);
    if (bullet || number) {
      flush();
      const ordered = !bullet;
      const item = ordered ? NUMBER : BULLET;
      const items: string[] = [];
      for (; index < lines.length; index += 1) {
        const current = lines[index] ?? "";
        const match = item.exec(current);
        if (match) {
          items.push(match[ordered ? 2 : 1] ?? "");
        } else if (/^\s+\S/.test(current) && items.length > 0) {
          // An indented line continues the item above it.
          items[items.length - 1] += `\n${current.trim()}`;
        } else {
          break;
        }
      }
      index -= 1;
      blocks.push({ type: "list", ordered, start: Number(number?.[1] ?? 1), items });
      continue;
    }
    paragraph.push(line);
  }
  flush();
  return blocks;
}

/** Only web links are followed; anything else stays plain text. */
function safeUrl(url: string): string | null {
  return /^https?:\/\/[^\s<>"]+$/i.test(url) ? url : null;
}

function openLink(url: string) {
  // The browser feature listens for this, as it does for links in a terminal.
  window.dispatchEvent(new CustomEvent("workspace:open-url", { detail: { url } }));
  useShell.getState().setActiveMain("browser");
}

// Code first, so nothing inside backticks is read as emphasis.
const INLINE =
  /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)|\*\*([^*]+?)\*\*|\*([^*\s][^*]*?)\*|\[([^\]]+)\]\(([^)\s]+)\)/;

function inline(text: string, keyBase: string): ReactNode[] {
  const out: ReactNode[] = [];
  let rest = text;
  let count = 0;
  while (rest.length > 0) {
    const match = INLINE.exec(rest);
    if (!match) {
      out.push(rest);
      break;
    }
    if (match.index > 0) out.push(rest.slice(0, match.index));
    const key = `${keyBase}.${count}`;
    count += 1;
    if (match[2] !== undefined) {
      out.push(
        <code key={key} className="ag-code">
          {match[2]}
        </code>,
      );
    } else if (match[3] !== undefined) {
      out.push(<strong key={key}>{inline(match[3], key)}</strong>);
    } else if (match[4] !== undefined) {
      out.push(<em key={key}>{inline(match[4], key)}</em>);
    } else {
      const url = safeUrl(match[6] ?? "");
      const label = match[5] ?? "";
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
            {label}
          </a>
        ) : (
          match[0]
        ),
      );
    }
    rest = rest.slice(match.index + match[0].length);
  }
  return out;
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return parseBlocks(text).map((block, index) => {
    // Blocks only ever grow at the end while text streams in, so the index is a stable key.
    const key = String(index);
    switch (block.type) {
      case "code":
        return (
          <pre key={key} className="ag-pre">
            <code>{block.text}</code>
          </pre>
        );
      case "h": {
        // Never above the app's own headings.
        const Heading = (["h3", "h4", "h5", "h6"] as const)[Math.min(block.level, 4) - 1] ?? "h6";
        return (
          <Heading key={key} className="ag-h">
            {inline(block.text, key)}
          </Heading>
        );
      }
      case "list": {
        const items = block.items.map((item, itemIndex) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: list items only grow at the end
          <li key={itemIndex}>{inline(item, `${key}.${itemIndex}`)}</li>
        ));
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
      case "table":
        return (
          // Wider than the pane: it scrolls sideways by itself.
          <div key={key} className="ag-table-wrap">
            <table className="ag-table">
              <thead>
                <tr>
                  {block.head.map((cell, column) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: columns keep their place
                    <th key={column}>{inline(cell, `${key}.h${column}`)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, rowIndex) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: rows only grow at the end
                  <tr key={rowIndex}>
                    {block.head.map((_, column) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: columns keep their place
                      <td key={column}>
                        {inline(row[column] ?? "", `${key}.${rowIndex}.${column}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      default:
        return (
          <p key={key} className="ag-p">
            {inline(block.text, key)}
          </p>
        );
    }
  });
});
