/**
 * Guesses the language of text that has no file name yet (an untitled
 * buffer), from what it says. The answer is one of the keys of `language.ts`
 * (a file extension), or null for plain text. It is a handful of patterns per
 * language, scored: cheap enough to run as the person types, and wrong only
 * in ways a file name fixes on save.
 */

/** Only the start of a long text is read. */
const SAMPLE = 20_000;
/** Below this score the text stays plain. */
const ENOUGH = 3;

type Rule = [pattern: RegExp, points: number];

/** Counts the lines a pattern matches, up to `cap`, times its points. */
function score(lines: string[], rules: Rule[], cap = 4): number {
  let total = 0;
  for (const [pattern, points] of rules) {
    let hits = 0;
    for (const line of lines) {
      if (pattern.test(line)) hits += 1;
      if (hits === cap) break;
    }
    total += hits * points;
  }
  return total;
}

const PYTHON: Rule[] = [
  [/^\s*def \w+\(.*\)\s*(->.+)?:\s*$/, 3],
  [/^\s*class \w+(\(.*\))?:\s*$/, 3],
  [/^\s*(from [\w.]+ )?import [\w.*]+( as \w+)?(, *[\w.]+)*\s*$/, 2],
  [/^\s*(if|elif|while|for|with|try|except|else|finally)\b[^{]*:\s*(#.*)?$/, 2],
  [/^\s*if __name__ == ["']__main__["']:/, 4],
  [/\bself\.\w+/, 1],
  [/^\s*(print|len|range)\(.*\)\s*$/, 1],
  [/^\s*@\w+(\(.*\))?\s*$/, 1],
  [/\b(None|True|False)\b/, 1],
];

const RUST: Rule[] = [
  [/^\s*(pub(\(\w+\))? )?(async )?fn \w+(<.*>)?\(/, 3],
  [/^\s*let mut \w+/, 3],
  [/^\s*(pub )?(struct|enum|trait|impl|mod)\b.*[{;]\s*$/, 2],
  [/^\s*use (std|crate|super|self|\w+)::/, 3],
  [/^\s*#!?\[\w+.*\]\s*$/, 3],
  [/\b(println|format|vec|panic|assert|assert_eq|eprintln)!\s*[([]/, 3],
  [/\b(Option|Result|Vec|String|Box)<|&mut |&str\b|::new\(/, 1],
  [/^\s*match .+\{\s*$/, 1],
];

const SCRIPT: Rule[] = [
  [/^\s*(export )?(const|let|var) [\w${[][^=]*=/, 2],
  [/^\s*(export )?(default )?(async )?function\*? ?\w*\(/, 3],
  [/=>\s*[{(\w"'`[]/, 2],
  [/^\s*import .* from ["'].+["'];?\s*$/, 3],
  [/^\s*import ["'].+["'];?\s*$/, 2],
  [/^\s*export (default|const|function|class|type|interface|\{)/, 2],
  [/\b(console\.\w+|require|document\.\w+|window\.\w+|JSON\.\w+)\(/, 2],
  [/\b(async|await|typeof|undefined|null)\b/, 1],
  [/^\s*\}\s*(else|catch|finally)\b.*\{\s*$/, 1],
  [/===|!==/, 1],
];

/** Signs that a script is TypeScript, not JavaScript. */
const TYPES: Rule[] = [
  [/^\s*(export )?(declare )?(interface \w+|type \w+(<.*>)? =|enum \w+|namespace \w+)/, 3],
  [/^\s*import type\b/, 3],
  [/[\w)\]?]\s*:\s*(string|number|boolean|unknown|void|never|any|\w+\[\]|Record<|Promise<)/, 2],
  [/\bas (const|unknown|any|\w+\[\])\b|\w<\w+(, *\w+)*>\(/, 2],
  [/^\s*(public|private|protected|readonly) \w+/, 2],
];

/** Signs that a script holds JSX. */
const JSX: Rule[] = [
  [/(return|=>|=)\s*\(?\s*<[A-Za-z][\w.]*[\s/>]/, 3],
  [/^\s*<\/?[A-Za-z][\w.]*(\s[^<]*)?\/?>\s*$/, 2],
  [/\b(className|onClick|onChange)=\{?/, 2],
];

const CSS: Rule[] = [
  [/^\s*[.#:@*[\w][^{}();=]*\{\s*$/, 2],
  [/^\s*-{0,2}[a-z][a-z-]*\s*:\s*[^;{}]+;\s*$/, 2],
  [/^\s*@(media|import|font-face|keyframes|supports|layer|container)\b/, 3],
  [/^\s*[.#][\w-]+[^{}();=]*\{[^{}]*\}\s*$/, 3],
  [/\b\d+(px|rem|em|vh|vw|%)\b|#[0-9a-f]{3,8}\b|var\(--/i, 1],
];

const MARKDOWN: Rule[] = [
  [/^#{1,6} \S/, 3],
  [/^\s*([-*+]|\d+\.) \S/, 1],
  [/^\s*[-*+] \[[ xX]\] /, 3],
  [/^(```|~~~)\w*\s*$/, 3],
  [/\[[^\]]+\]\([^)]+\)/, 3],
  [/^> \S/, 2],
  [/(\*\*|__)[^*_\s][^*_]*\1/, 2],
  [/^\|.*\|\s*$/, 1],
  [/^(-{3,}|={3,})\s*$/, 1],
];

const HTML_TAG =
  /<\/?(html|head|body|div|span|p|a|ul|ol|li|h[1-6]|script|style|link|meta|title|table|tr|td|th|form|input|button|img|nav|main|section|article|header|footer|template|label|select|option|textarea|br|hr)(\s[^<>]*)?\/?>/i;

/** Markup is told by how it begins: a tag, a doctype or an XML declaration. */
function markup(text: string, lines: string[]): string | null {
  if (!text.startsWith("<")) return null;
  if (/^<\?xml\b/i.test(text)) return /<svg[\s>]/i.test(text) ? "svg" : "xml";
  if (/^<!doctype html/i.test(text) || /^<html[\s>]/i.test(text)) return "html";
  if (/^<svg[\s>]/i.test(text)) return "svg";
  if (/^<template[\s>]/i.test(text) && /<script[\s>]/i.test(text)) return "vue";
  const tags = lines.filter((line) => HTML_TAG.test(line)).length;
  if (tags > 0 && /^<!--|^<[a-z][\w-]*[\s/>]/i.test(text)) return "html";
  // Tags that are not HTML's, opened and closed: some other XML.
  const open = /^<([A-Za-z_][\w.:-]*)[\s>]/.exec(text);
  if (open && text.includes(`</${open[1]}>`) && !/^[A-Z]/.test(open[1] ?? "")) return "xml";
  return null;
}

/** JSON is told by parsing it, or by how an unfinished object begins. */
function isJson(text: string): boolean {
  const first = text[0];
  if (first !== "{" && first !== "[") return false;
  try {
    const value: unknown = JSON.parse(text);
    // `[]` and `[1, 2]` are as much JavaScript as JSON; an object, or a list of them, is data.
    if (first === "{") return true;
    return Array.isArray(value) && value.some((item) => item !== null && typeof item === "object");
  } catch {
    // Still being typed: `{ "name": ` is enough.
    return (
      /^[[{\s]*\{\s*"[^"\n]*"\s*:/.test(text) &&
      !/^\s*(const|let|var|import|function)\b/m.test(text)
    );
  }
}

/**
 * The language `text` looks like: a key of `language.ts` (`ts`, `py`, `md`,
 * …), or null when it reads as plain text.
 */
export function detectLanguage(text: string): string | null {
  const sample = text.slice(0, SAMPLE).trim();
  if (!sample) return null;
  const lines = sample.split("\n");

  if (isJson(sample)) return "json";
  const marked = markup(sample, lines);
  if (marked) return marked;
  if (/^#!.*\b(python[\d.]*)\b/.test(lines[0] ?? "")) return "py";
  if (/^#!.*\b(node|deno|bun)\b/.test(lines[0] ?? "")) return "js";

  const script = score(lines, SCRIPT);
  const scores: [string, number][] = [
    ["py", score(lines, PYTHON)],
    ["rs", score(lines, RUST)],
    ["js", script],
    ["css", score(lines, CSS)],
    ["md", score(lines, MARKDOWN)],
  ];
  // The first of the best wins a tie, so the order above is the tie-break.
  let best: [string, number] = ["", 0];
  for (const entry of scores) if (entry[1] > best[1]) best = entry;
  if (best[1] < ENOUGH) return null;
  if (best[0] !== "js") return best[0];

  const typed = score(lines, TYPES) >= 2;
  const jsx = score(lines, JSX) >= 3;
  if (typed) return jsx ? "tsx" : "ts";
  return jsx ? "jsx" : "js";
}
