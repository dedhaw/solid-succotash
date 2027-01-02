/** Which language server looks after a file, and what the protocol calls the file's language. */
export interface Target {
  /** A server id of the daemon's (`crates/core/src/lsp/mod.rs`). */
  server: string;
  languageId: string;
}

const byExtension: Record<string, Target> = {
  rs: { server: "rust", languageId: "rust" },
  ts: { server: "typescript", languageId: "typescript" },
  mts: { server: "typescript", languageId: "typescript" },
  cts: { server: "typescript", languageId: "typescript" },
  tsx: { server: "typescript", languageId: "typescriptreact" },
  js: { server: "typescript", languageId: "javascript" },
  mjs: { server: "typescript", languageId: "javascript" },
  cjs: { server: "typescript", languageId: "javascript" },
  jsx: { server: "typescript", languageId: "javascriptreact" },
  py: { server: "python", languageId: "python" },
  pyi: { server: "python", languageId: "python" },
  go: { server: "go", languageId: "go" },
  json: { server: "json", languageId: "json" },
  jsonc: { server: "json", languageId: "jsonc" },
  css: { server: "css", languageId: "css" },
  html: { server: "html", languageId: "html" },
  htm: { server: "html", languageId: "html" },
};

/** The server for a path, by its extension, or null when no server knows the language. */
export function targetFor(path: string): Target | null {
  const name = path.split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return null;
  return byExtension[name.slice(dot + 1).toLowerCase()] ?? null;
}

/** The address a language server knows a file on the daemon's machine by. */
export function fileUri(root: string, path?: string): string {
  const whole = path === undefined ? root : `${root.replace(/\/+$/, "")}/${path}`;
  return `file://${whole.split("/").map(encodeURIComponent).join("/")}`;
}

/** The absolute path a `file://` address names, or null for any other address. */
export function pathOfUri(uri: string): string | null {
  if (!uri.startsWith("file://")) return null;
  try {
    return decodeURIComponent(uri.slice("file://".length));
  } catch {
    return null;
  }
}
