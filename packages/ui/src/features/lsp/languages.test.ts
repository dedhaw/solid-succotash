import { describe, expect, it } from "vitest";
import { fileUri, pathOfUri, targetFor } from "./languages";

describe("which server looks after a file", () => {
  it("goes by the extension, whatever its case", () => {
    expect(targetFor("src/main.rs")).toEqual({ server: "rust", languageId: "rust" });
    expect(targetFor("a/b/App.TSX")).toEqual({
      server: "typescript",
      languageId: "typescriptreact",
    });
    expect(targetFor("x.mjs")).toEqual({ server: "typescript", languageId: "javascript" });
    expect(targetFor("tool.pyi")?.server).toBe("python");
  });

  it("is nobody for a file without a known extension", () => {
    for (const path of ["README.md", "Makefile", ".rs", "notes.txt", "folder.rs/file"]) {
      expect(targetFor(path), path).toBeNull();
    }
  });
});

describe("a file's address", () => {
  it("is the path on the daemon's machine, with what an address cannot hold written out", () => {
    expect(fileUri("/work/repo", "src/main.rs")).toBe("file:///work/repo/src/main.rs");
    expect(fileUri("/work/repo/")).toBe("file:///work/repo/");
    expect(fileUri("/work/my repo", "a#b/ü.rs")).toBe("file:///work/my%20repo/a%23b/%C3%BC.rs");
  });

  it("reads back as the path, however the server wrote it", () => {
    expect(pathOfUri(fileUri("/work/my repo", "a#b/ü.rs"))).toBe("/work/my repo/a#b/ü.rs");
    expect(pathOfUri("file:///work/%5Bid%5D/page.tsx")).toBe("/work/[id]/page.tsx");
    expect(pathOfUri("untitled:Untitled-1")).toBeNull();
    expect(pathOfUri("file:///bad/%E0%A4%A")).toBeNull();
  });
});
