import { expect, it } from "vitest";
import { reveal, revealFile } from "./unseen";

/** The same as in `crates/core/src/unseen.rs`. */
const UNSEEN = [
  0x00, 0x08, 0x0d, 0x1b, 0x7f, 0x85, 0xa0, 0xad, 0x34f, 0x61c, 0x115f, 0x1680, 0x17b4, 0x180e,
  0x2003, 0x200b, 0x200d, 0x200e, 0x2028, 0x2029, 0x202a, 0x202e, 0x2060, 0x2066, 0x2069, 0x2800,
  0x3000, 0x3164, 0xe000, 0xfe0f, 0xfeff, 0xffa0, 0xe0041, 0xe0100,
];

it("writes what does not show as its code, and leaves the rest", () => {
  for (const point of UNSEEN) {
    const name = point.toString(16).toUpperCase().padStart(4, "0");
    expect(reveal(`lé ${String.fromCodePoint(point)}x`)).toBe(`lé ‹U+${name}›x`);
  }
  const plain = "ls -la\n\techo 'é 日本 שלום 🙂' | sh";
  expect(reveal(plain)).toBe(plain);
});

it("lets a file have Windows line ends, but no other carriage return", () => {
  expect(revealFile("a\r\nb\rc")).toBe("a\nb‹U+000D›c");
  expect(reveal("a\r\nb")).toBe("a‹U+000D›\nb");
});
