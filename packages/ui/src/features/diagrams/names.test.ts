import { describe, expect, it } from "vitest";
import { emptyDiagram, parseDiagram } from "./format";
import { diagramPath, displayName, isDiagramFile, toFileName } from "./names";

describe("diagram names", () => {
  it("adds the extension, once", () => {
    expect(toFileName("  checkout flow ")).toEqual({ ok: true, file: "checkout flow.excalidraw" });
    expect(toFileName("auth.excalidraw")).toEqual({ ok: true, file: "auth.excalidraw" });
    expect(toFileName("v1.2_draft-b")).toEqual({ ok: true, file: "v1.2_draft-b.excalidraw" });
    expect(displayName("auth.excalidraw")).toBe("auth");
  });

  it.each([
    "",
    "   ",
    ".excalidraw",
    "../secrets",
    "a/b",
    "a\\b",
    "..",
    "a..b",
    ".hidden",
    "trailing.",
    "tab\tname",
    "nul\0name",
    "x".repeat(81),
  ])("refuses %j", (input) => {
    expect(toFileName(input).ok).toBe(false);
  });

  it("only builds paths for plain diagram file names", () => {
    expect(diagramPath("auth.excalidraw")).toBe("diagrams/auth.excalidraw");
    for (const name of [
      "../x.excalidraw",
      "a/b.excalidraw",
      "notes.md",
      ".excalidraw",
      ".x.excalidraw",
    ]) {
      expect(isDiagramFile(name)).toBe(false);
      expect(() => diagramPath(name)).toThrow();
    }
  });
});

describe("diagram files", () => {
  it("reads what a new diagram contains, and an empty file", () => {
    expect(parseDiagram(emptyDiagram()).elements).toEqual([]);
    expect(parseDiagram("")).toEqual({ elements: [], appState: {}, files: {} });
  });

  it("explains files that are not diagrams", () => {
    expect(() => parseDiagram("{nope")).toThrow(/not valid JSON/);
    expect(() => parseDiagram('{"type":"excalidrawlib","elements":[]}')).toThrow(
      /not an Excalidraw/,
    );
    expect(() => parseDiagram("[]")).toThrow(/not an Excalidraw/);
  });
});
