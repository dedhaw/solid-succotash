import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatItem } from "./chat";
import {
  fitPicture,
  fitted,
  keepPictures,
  MAX_BYTES,
  picturesSaid,
  saidText,
  sortFiles,
  withPaths,
} from "./messageImages";

const keepFiles = vi.hoisted(() => vi.fn());
vi.mock("../../lib/drops", () => ({ keepFiles }));

const png = (name: string, size = 3) =>
  new File([new Uint8Array(size)], name, { type: "image/png" });

/** A browser that reads every picture as this large, and draws one as `answer` says. */
function browser(
  width: number,
  height: number,
  answer: (type: string, width: number) => Blob | null = (type) => new Blob(["x"], { type }),
) {
  const close = vi.fn();
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(async () => ({ width, height, close })),
  );
  const context = { fillRect: vi.fn(), drawImage: vi.fn() };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as never);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (
    this: HTMLCanvasElement,
    done,
    type,
  ) {
    done(answer(type ?? "", this.width));
  });
  return { close, context };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  keepFiles.mockReset();
});

describe("what goes as a picture", () => {
  it("is what a model can see; anything else is a file", () => {
    const shot = png("shot.png");
    const drawing = new File(["<svg/>"], "a.svg", { type: "image/svg+xml" });
    const notes = new File(["x"], "notes.txt", { type: "text/plain" });
    expect(sortFiles([notes, shot, drawing])).toEqual({
      pictures: [shot],
      others: [notes, drawing],
    });
  });
});

describe("making a picture fit", () => {
  it("scales the longer side down and never up", () => {
    expect(fitted(800, 600)).toEqual({ width: 800, height: 600 });
    expect(fitted(5152, 1000)).toEqual({ width: 2576, height: 500 });
    expect(fitted(1, 9000)).toEqual({ width: 1, height: 2576 });
  });

  it("leaves a small one as it is", async () => {
    const { close, context } = browser(800, 600);
    const shot = png("shot.png");
    expect(await fitPicture(shot)).toEqual({ file: shot, width: 800, height: 600 });
    expect(context.drawImage).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
  });

  it("draws a large one smaller, as PNG", async () => {
    browser(5152, 1000);
    const fit = await fitPicture(new File(["x"], "wide.webp", { type: "image/webp" }));
    expect(fit).toMatchObject({ width: 2576, height: 500 });
    expect(fit?.file).toMatchObject({ name: "wide.png", type: "image/png" });
  });

  it("makes a heavy one a JPEG, smaller until it fits", async () => {
    // PNG is too large, and so is the first JPEG.
    const { context } = browser(1000, 500, (type, width) =>
      type === "image/png" || width === 1000
        ? new Blob([new Uint8Array(MAX_BYTES + 1)], { type })
        : new Blob(["x"], { type }),
    );
    const fit = await fitPicture(png("photo.png", MAX_BYTES + 1));
    expect(fit).toMatchObject({ width: 700, height: 350 });
    expect(fit?.file).toMatchObject({ name: "photo.jpg", type: "image/jpeg" });
    // See-through parts are white, not black.
    expect(context.fillRect).toHaveBeenCalledWith(0, 0, 700, 350);
  });

  it("sends it as it is when it cannot be drawn: the daemon has the last word", async () => {
    browser(9000, 100, () => null);
    const wide = png("wide.png");
    expect(await fitPicture(wide)).toEqual({ file: wide, width: 9000, height: 100 });
  });

  it("gives a file with no ending the one it needs to be shown", async () => {
    expect((await fitPicture(png("shot")))?.file.name).toBe("shot.png");
    expect((await fitPicture(png("SHOT.PNG")))?.file.name).toBe("SHOT.PNG");
  });
});

describe("keeping pictures", () => {
  it("names each by where the daemon has it, and tells which could not be read", async () => {
    browser(8, 6);
    const broken = png("broken.png");
    vi.mocked(createImageBitmap).mockImplementationOnce(async () => {
      throw new Error("not a picture");
    });
    keepFiles.mockImplementation(async (files: File[]) =>
      files.map((file) => ({ path: `/d/${file.name}`, name: file.name, size: 3 })),
    );
    expect(await keepPictures([broken, png("a.png")])).toEqual({
      images: [{ path: "/d/a.png", name: "a.png", width: 8, height: 6 }],
      unreadable: [broken],
    });
  });
});

describe("a message with pictures in words", () => {
  const image = (path: string) => ({ path, name: "a.png" });

  it("has their paths for an agent that cannot see them", () => {
    expect(withPaths("What is it?", [image("/d/a.png"), image("/d/b c.png")])).toBe(
      '/d/a.png "/d/b c.png"\nWhat is it?',
    );
    expect(withPaths("", [image("/d/a.png")])).toBe("/d/a.png");
    expect(withPaths("Hi", [])).toBe("Hi");
  });

  it("is called by its text, else by how many there are", () => {
    expect(saidText("Hi", [image("/a")])).toBe("Hi");
    expect(saidText("", [image("/a")])).toBe("1 picture");
    expect(saidText("", [image("/a"), image("/b")])).toBe("2 pictures");
    expect(saidText("")).toBe("");
  });

  it("brings back the pictures of the newest message with that text", () => {
    const said = (id: string, text: string, ...paths: string[]): ChatItem => ({
      id,
      at_ms: 1,
      type: "user",
      text,
      images: paths.map((path) => ({
        ...image(path),
        media_type: "image/png",
        width: 1,
        height: 1,
      })),
    });
    const items = [said("a", "Look", "/1"), said("b", "Look", "/2"), said("c", "Other")];
    expect(picturesSaid(items, "Look")).toMatchObject([{ path: "/2" }]);
    expect(picturesSaid(items, "Never said")).toEqual([]);
  });
});
