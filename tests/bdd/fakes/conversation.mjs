// What the stand-ins for `codex` and `agy` have in common (codex.mjs, agy.mjs):
// the conversations they keep, and what they answer. Each speaks the protocol
// of its own CLI and leaves the words to this file.
//
// An answer names the CLI, so it shows who gave it, and depends on the
// conversation, which is kept by id under the home, so it shows whether a chat
// was resumed. With <CLI> being "Codex" or "Antigravity":
//
//   "wait for me ..."         "<CLI> is at it", then a turn that ends only when
//                             it is stopped
//   the daemon's own message
//   after a restart           "<CLI> carries on with: <the message left unanswered>"
//   "what did i say first"    "<CLI> first heard: <the conversation's first message>"
//   "please run <command>"    asks to be allowed to run it, then says "<CLI> ran:
//                             <command>" or "<CLI> did not run it: <the reason>".
//                             Nothing is run
//   "please change the        asks to change the file `greeting` ("greetings"
//   greeting"                 becomes "good morning"), changes it, then says
//                             "<CLI> changed greeting" or "<CLI> left it: <the
//                             reason>"
//   anything else             "<CLI> noted: <the message>"
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

/** The conversation `id`, or a new one without it. Null: there is none by that id. */
export function conversation(cli, id) {
  const store = join(homedir(), `.fake-${cli.toLowerCase()}`);
  mkdirSync(store, { recursive: true });
  const own = id ?? randomUUID();
  const file = join(store, `${own}.json`);
  let said = [];
  if (id) {
    try {
      said = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return null;
    }
  }
  const keep = () => writeFileSync(file, JSON.stringify(said));
  if (!id) keep();
  return {
    id: own,
    /**
     * Answers a message. `run` asks for a command, and `change` to replace a
     * file's text with another: both give null when it is allowed, else the
     * reason. `say` says something at once; `stopped` ends
     * when the turn is stopped. Null: there is nothing more to say.
     */
    async answer(text, { run, change, say, stopped }) {
      if (text.startsWith("The app was closed during this turn")) {
        return `${cli} carries on with: ${said.at(-1)}`;
      }
      said.push(text);
      keep();
      if (text.startsWith("wait for me")) {
        say(`${cli} is at it`);
        await stopped;
        return null;
      }
      if (text === "what did i say first") return `${cli} first heard: ${said[0]}`;
      if (text === "please change the greeting") {
        const file = join(process.cwd(), "greeting");
        const old = readFileSync(file, "utf8");
        const now = old.replace("greetings", "good morning");
        const refused = await change(file, old, now);
        if (refused !== null) return `${cli} left it: ${refused}`;
        writeFileSync(file, now);
        return `${cli} changed greeting`;
      }
      const command = /^please run (.+)$/s.exec(text)?.[1];
      if (!command) return `${cli} noted: ${text}`;
      const refused = await run(command);
      return refused === null ? `${cli} ran: ${command}` : `${cli} did not run it: ${refused}`;
    },
  };
}

/** Sends a message: one line of JSON. */
export const out = (message) => console.log(JSON.stringify(message));

/** The messages that come in, one a line. */
export async function* messages() {
  for await (const line of createInterface({ input: process.stdin })) {
    if (line.trim()) yield JSON.parse(line);
  }
}

/** In a terminal it says who it is and then waits, as the CLI does for a first message. */
export function waitInTerminal(cli) {
  console.log(`${cli} stand-in at work in a terminal`);
  process.stdin.resume();
}
