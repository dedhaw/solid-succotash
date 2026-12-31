/**
 * Diagram file names. This is the only place that turns a name (typed by the
 * user, or reported by the daemon) into a path, so nothing else can build a
 * path that leaves the `diagrams/` folder.
 */

/** Folder at the root of a worktree that holds its diagrams. */
export const DIAGRAMS_DIR = "diagrams";
export const EXTENSION = ".excalidraw";

/** Longest name the user may type, without the extension. */
export const MAX_NAME_LENGTH = 80;

export type NameResult = { ok: true; file: string } | { ok: false; message: string };

// Starts with a letter or digit; then letters, digits, spaces, dots, dashes, underscores.
const TYPED_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u;

/** Turns what the user typed into a file name such as `checkout-flow.excalidraw`. */
export function toFileName(input: string): NameResult {
  let stem = input.trim();
  if (stem.toLowerCase().endsWith(EXTENSION)) stem = stem.slice(0, -EXTENSION.length).trim();
  if (!stem) return { ok: false, message: "Give the diagram a name." };
  if (stem.length > MAX_NAME_LENGTH) {
    return { ok: false, message: `Use ${MAX_NAME_LENGTH} characters or fewer.` };
  }
  if (/[/\\]/.test(stem)) {
    return { ok: false, message: "A name cannot contain / or \\." };
  }
  if (stem.includes("..") || stem.endsWith(".")) {
    return { ok: false, message: 'A name cannot contain ".." or end with a dot.' };
  }
  if (!TYPED_NAME.test(stem)) {
    return {
      ok: false,
      message: "Start with a letter or digit; then use letters, digits, spaces, dots, - and _.",
    };
  }
  return { ok: true, file: `${stem}${EXTENSION}` };
}

/**
 * True for a plain `<name>.excalidraw` file name. Looser than `toFileName`
 * (an agent may have picked the name) but still never a path.
 */
export function isDiagramFile(name: string): boolean {
  if (name.length <= EXTENSION.length || name.length > 255) return false;
  if (!name.endsWith(EXTENSION) || name.startsWith(".")) return false;
  for (const char of name) {
    if (char === "/" || char === "\\" || char.charCodeAt(0) < 0x20) return false;
  }
  return true;
}

/** Path of a diagram relative to the worktree root. Refuses anything that is not a plain file name. */
export function diagramPath(file: string): string {
  if (!isDiagramFile(file)) throw new Error(`"${file}" is not a diagram file name`);
  return `${DIAGRAMS_DIR}/${file}`;
}

/** The name without its extension, for showing to the user. */
export function displayName(file: string): string {
  return file.endsWith(EXTENSION) ? file.slice(0, -EXTENSION.length) : file;
}
