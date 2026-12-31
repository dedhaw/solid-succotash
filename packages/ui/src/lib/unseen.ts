/**
 * Characters that make a text look like something else than it is: they do not
 * show, look like a space without being one, or change the order others are
 * shown in. What a person approves must look like what will run, so there they
 * are written as their codes.
 *
 *     reveal(command) // "echo a U+202E" with the code in angle quotes
 *
 * The daemon has the same set in `crates/core/src/unseen.rs`, and both are
 * tested with the same samples: change them together.
 */

// `C`: controls, format characters, and what has no meaning (yet). `Z`: every
// space. U+2800: a Braille pattern without dots.
const UNSEEN = /(?![ \n\t])[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu;

const code = (char: string) =>
  `‹U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}›`;

/** `text` with each such character as its code: "‹U+202E›". */
export function reveal(text: string): string {
  return text.replace(UNSEEN, code);
}

/** The same for the text of a file, where a Windows line end is nothing to point out. */
export function revealFile(text: string): string {
  return reveal(text.replace(/\r\n/g, "\n"));
}
