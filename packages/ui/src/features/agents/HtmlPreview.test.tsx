import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonError } from "../../lib/daemon";
import { FilePreview, framed, HtmlPreview } from "./HtmlPreview";

const { readText, openFile } = vi.hoisted(() => ({ readText: vi.fn(), openFile: vi.fn() }));
vi.mock("./files", () => ({ readText }));
vi.mock("../editor/open", () => ({ openFile }));

const frame = () => document.querySelector("iframe");

beforeEach(() => {
  readText.mockReset();
  openFile.mockReset();
});

describe("FilePreview", () => {
  it("says what it opens, then shows the file as a page with every restriction on", async () => {
    let answer: (html: string) => void = () => {};
    readText.mockReturnValue(
      new Promise<string>((resolve) => {
        answer = resolve;
      }),
    );
    render(<FilePreview root="/repo" path="docs/plan.html" onClose={() => {}} />);
    expect(screen.getByText("Opening docs/plan.html…")).toBeInTheDocument();
    expect(frame()).toBeNull();

    // A snippet too: the reader asked for this file as a page.
    await act(async () => answer("<p>The plan</p><script>parent.x = 1</script>"));
    expect(readText).toHaveBeenCalledExactlyOnceWith("/repo", "docs/plan.html");
    expect(frame()).toHaveAttribute("sandbox", "");
    expect(frame()).toHaveAttribute("title", "docs/plan.html");
    expect(frame()?.getAttribute("srcdoc")).toBe(
      framed("<p>The plan</p><script>parent.x = 1</script>"),
    );
    expect(document.querySelector("script")).toBeNull();
  });

  it("opens the file in the editor, and closes", async () => {
    readText.mockResolvedValue("<p>Hi</p>");
    const onClose = vi.fn();
    render(<FilePreview root="/repo" path="a.html" onClose={onClose} />);
    fireEvent.click(await screen.findByRole("button", { name: "Open file" }));
    expect(openFile).toHaveBeenCalledExactlyOnceWith("/repo", "a.html");
    fireEvent.click(screen.getByRole("button", { name: "Close preview" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("says why a file cannot be shown, and can be closed", async () => {
    readText.mockRejectedValue(new DaemonError(404, "not_found", "No such file: a.html"));
    const onClose = vi.fn();
    render(<FilePreview root="/repo" path="a.html" onClose={onClose} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("No such file: a.html");
    expect(frame()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close preview" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("has words for a failure that brings none", async () => {
    readText.mockRejectedValue("gone");
    render(<FilePreview root="/repo" path="a.html" onClose={() => {}} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("The file could not be read.");
  });

  it("shows the file it is on, not a slower answer for the one before", async () => {
    const answers = new Map<string, (html: string) => void>();
    readText.mockImplementation(
      (_root: string, path: string) =>
        new Promise<string>((resolve) => {
          answers.set(path, resolve);
        }),
    );
    const { rerender } = render(<FilePreview root="/repo" path="old.html" onClose={() => {}} />);
    rerender(<FilePreview root="/repo" path="new.html" onClose={() => {}} />);
    await act(async () => answers.get("new.html")?.("<p>New</p>"));
    await act(async () => answers.get("old.html")?.("<p>Old</p>"));
    expect(frame()?.getAttribute("srcdoc")).toContain("<p>New</p>");
  });
});

describe("HtmlPreview", () => {
  it("shows a page that is too large as its source only", () => {
    const html = `<!doctype html>${"x".repeat(2_000_000)}`;
    render(<HtmlPreview html={html} label="HTML" start="page" />);
    expect(frame()).toBeNull();
    expect(screen.getByRole("button", { name: "Preview" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Source" })).toHaveAttribute("aria-pressed", "true");
  });

  it("puts its policy before anything of a page that tries to get in front of it", () => {
    for (const html of [
      '<!doctype html "><script>1</script>',
      "<!-- <!doctype html> --><script>1</script>",
      '<meta http-equiv="Content-Security-Policy" content="script-src *"><script>1</script>',
    ]) {
      const page = framed(html);
      const parsed = new DOMParser().parseFromString(page, "text/html");
      const first = parsed.querySelector("meta, script, base");
      expect(first?.getAttribute("content"), html).toContain("default-src 'none'");
    }
  });
});
