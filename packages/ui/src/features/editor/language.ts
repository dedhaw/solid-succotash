import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { rust } from "@codemirror/lang-rust";
import type { Extension } from "@codemirror/state";

const byExtension: Record<string, () => Extension> = {
  js: () => javascript(),
  mjs: () => javascript(),
  cjs: () => javascript(),
  jsx: () => javascript({ jsx: true }),
  ts: () => javascript({ typescript: true }),
  mts: () => javascript({ typescript: true }),
  cts: () => javascript({ typescript: true }),
  tsx: () => javascript({ typescript: true, jsx: true }),
  json: json,
  jsonc: json,
  css: css,
  html: () => html(),
  htm: () => html(),
  svg: () => html(),
  xml: () => html(),
  vue: () => html(),
  md: () => markdown(),
  markdown: () => markdown(),
  mdx: () => markdown(),
  py: python,
  pyi: python,
  rs: rust,
};

/** What the header calls each language. */
const LABELS: Record<string, string> = {
  js: "JavaScript",
  mjs: "JavaScript",
  cjs: "JavaScript",
  jsx: "JSX",
  ts: "TypeScript",
  mts: "TypeScript",
  cts: "TypeScript",
  tsx: "TSX",
  json: "JSON",
  jsonc: "JSON",
  css: "CSS",
  html: "HTML",
  htm: "HTML",
  svg: "SVG",
  xml: "XML",
  vue: "Vue",
  md: "Markdown",
  markdown: "Markdown",
  mdx: "MDX",
  py: "Python",
  pyi: "Python",
  rs: "Rust",
};

/** The name to show for a language key (`languageName`, `detectLanguage`). */
export function languageLabel(key: string): string {
  return LABELS[key] ?? key;
}

/** Name of the language used for a path, or null for plain text. */
export function languageName(path: string): string | null {
  const name = path.split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return null;
  const extension = name.slice(dot + 1).toLowerCase();
  return extension in byExtension ? extension : null;
}

/** Syntax support for a path, chosen by file extension. Plain text if unknown. */
export function languageFor(path: string): Extension {
  const key = languageName(path);
  return (key && byExtension[key]?.()) || [];
}

/** Syntax support for a language key (a file extension). Plain text if null or unknown. */
export function languageByName(key: string | null): Extension {
  return (key && byExtension[key]?.()) || [];
}
