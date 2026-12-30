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
