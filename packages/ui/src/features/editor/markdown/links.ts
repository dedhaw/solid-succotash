/** Where a link in a markdown file leads. */

/** A link's address as written, without the `<…>` that may hold it. */
export const linkTarget = (raw: string) => raw.replace(/^<|>$/g, "");

export type Destination =
  | { kind: "web"; url: string }
  | { kind: "heading"; slug: string }
  | { kind: "file"; path: string; outside: boolean };

function decode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    // A stray `%`: take it as written.
    return text;
  }
}

/**
 * Reads a link found in the file `path` of `root`. A file inside the root
 * comes back relative to it, any other as an absolute path. Null for what is
 * not opened (`mailto:`, `javascript:` …).
 */
export function destination(target: string, root: string, path: string): Destination | null {
  if (/^https?:\/\/[^\s<>"]+$/i.test(target)) return { kind: "web", url: target };
  if (/^www\.[^\s<>"]+$/i.test(target)) return { kind: "web", url: `https://${target}` };
  if (/^[a-z][a-z\d+.-]*:/i.test(target) || target.startsWith("//")) return null;
  if (target.startsWith("#")) {
    return { kind: "heading", slug: decode(target.slice(1)).toLowerCase() };
  }
  // Cut before decoding: a `%23` is part of the file's name.
  const file = decode(target.replace(/[?#].*$/, ""));
  if (!file) return null;
  const base = root.replace(/\/+$/, "");
  const parts: string[] = [];
  const from = file.startsWith("/") ? file : `${base}/${path}/../${file}`;
  for (const part of from.split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  const absolute = `/${parts.join("/")}`;
  if (absolute.startsWith(`${base}/`)) {
    return { kind: "file", path: absolute.slice(base.length + 1), outside: false };
  }
  return { kind: "file", path: absolute, outside: true };
}

/** A heading's anchor, as GitHub makes it. */
export const slugOf = (heading: string) =>
  heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .trim()
    .replace(/\s/g, "-");
