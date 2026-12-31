#!/usr/bin/env node
// A stand-in for the `claude` CLI, for scenarios about an agent chat. It is
// put on the PATH of the suite's spare daemons only (scripts/bdd.sh), speaks
// the few messages of the stream-json protocol a chat needs, asks no model
// and touches no account.
//
// What it answers depends on the conversation, which it keeps by id under its
// home, as the CLI does. So an answer shows whether a chat was resumed:
//
//   "wait for me"             starts a turn and never ends it
//   the daemon's own message
//   after a restart           "Carrying on with: <the message left unanswered>"
//   "what did i say first"    "You first said: <the conversation's first message>"
//   anything else             "Noted: <the message>"
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  // scripts/bdd.sh stops the run when a CLI does not say this.
  console.log("2.1.352 (stand-in for Claude Code)");
  process.exit(0);
}
if (!args.includes("stream-json")) process.exit(0);

const resumed = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : undefined;
const id = resumed ?? randomUUID();
const store = join(homedir(), ".fake-claude");
const file = join(store, `${id}.json`);
mkdirSync(store, { recursive: true });

let said = [];
if (resumed) {
  try {
    said = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    console.error(`No conversation found with session ID: ${id}`);
    process.exit(1);
  }
}

const out = (message) => console.log(JSON.stringify({ session_id: id, ...message }));

function answerTo(text) {
  if (text.startsWith("The app was closed during this turn")) {
    return `Carrying on with: ${said.at(-1)}`;
  }
  said.push(text);
  writeFileSync(file, JSON.stringify(said));
  if (text.startsWith("wait for me")) return null;
  if (text === "what did i say first") return `You first said: ${said[0]}`;
  return `Noted: ${text}`;
}

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    out({
      type: "control_response",
      response: { subtype: "success", request_id: message.request_id, response: {} },
    });
    continue;
  }
  if (message.type !== "user") continue;
  const content = message.message.content;
  const text =
    typeof content === "string" ? content : content.map((block) => block.text ?? "").join(" ");
  const answer = answerTo(text.trim());
  const model = "claude-test-1";
  out({
    type: "system",
    subtype: "init",
    model,
    cwd: process.cwd(),
    tools: [],
    permissionMode: "default",
  });
  out({
    type: "assistant",
    uuid: randomUUID(),
    message: {
      id: `msg_${randomUUID()}`,
      type: "message",
      role: "assistant",
      model,
      content: [{ type: "text", text: answer ?? "Working on it" }],
      usage: {},
    },
  });
  if (answer === null) continue;
  out({
    type: "result",
    subtype: "success",
    is_error: false,
    uuid: randomUUID(),
    duration_ms: 10,
    num_turns: 1,
    total_cost_usd: 0,
    result: answer,
    usage: {},
  });
}
