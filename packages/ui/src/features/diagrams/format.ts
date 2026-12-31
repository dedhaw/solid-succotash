/**
 * The `.excalidraw` file format, as far as the panel needs it without loading
 * Excalidraw itself. Saving goes through Excalidraw's own `serializeAsJSON`
 * (see `DiagramCanvas.tsx`).
 */

/** The daemon's fs API refuses files larger than this (`MAX_FILE_BYTES` in `crates/core/src/fs`). */
export const MAX_DIAGRAM_BYTES = 5 * 1024 * 1024;

export interface DiagramData {
  elements: unknown[];
  appState: Record<string, unknown>;
  files: Record<string, unknown>;
}

/** What a new diagram file contains. */
export function emptyDiagram(): string {
  const scene = {
    type: "excalidraw",
    version: 2,
    source: "workspace",
    elements: [],
    appState: { viewBackgroundColor: "#ffffff" },
    files: {},
  };
  return `${JSON.stringify(scene, null, 2)}\n`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads the text of a `.excalidraw` file. An empty file is an empty diagram.
 * Throws an `Error` whose message can be shown to the user.
 */
export function parseDiagram(text: string): DiagramData {
  if (!text.trim()) return { elements: [], appState: {}, files: {} };
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("This file is not valid JSON, so it cannot be opened as a diagram.");
  }
  if (
    !isRecord(data) ||
    !Array.isArray(data.elements) ||
    (data.type !== undefined && data.type !== "excalidraw")
  ) {
    throw new Error('This file is not an Excalidraw diagram (it needs an "elements" list).');
  }
  return {
    elements: data.elements,
    appState: isRecord(data.appState) ? data.appState : {},
    files: isRecord(data.files) ? data.files : {},
  };
}

export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function megabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Shown when a diagram cannot be read or written because of the size cap. */
export function tooLargeMessage(bytes: number): string {
  return `This diagram is ${megabytes(bytes)}; files over ${megabytes(MAX_DIAGRAM_BYTES)} cannot be saved or opened here. Embedded images are the usual cause: remove or shrink them.`;
}
