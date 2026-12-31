#!/usr/bin/env node
// A stand-in for the `claude` CLI, for scenarios about an agent chat. It is
// put on the PATH of the suite's daemons (scripts/bdd.sh), speaks the few
// messages of the stream-json protocol a chat needs, asks no model, runs no
// command and touches no account.
//
// What it answers depends on the conversation, which it keeps by id under its
// home, as the CLI does. So an answer shows whether a chat was resumed:
//
//   "wait for me"             starts a turn that ends only when it is stopped
//   the daemon's own message
//   after a restart           "Carrying on with: <the message left unanswered>"
//   "what did i say first"    "You first said: <the conversation's first message>"
//   "please run <command>"    asks to be allowed to run it, then says
//                             "Ran: <command>" or "Did not run it: <the reason>"
//   "... outside the sandbox" the same, for a command that leaves the sandbox
//   "please run the long      the same, for a command too long for the app to
//   script"                   show at once; its last line is `echo the very end`
//   anything else             "Noted: <the message>"
//
// It keeps the rules it is given (the app's settings, "always allow") as the
// CLI does: a command they allow is run unasked ("Ran without asking:
// <command>"), unless another rule says to ask.
//
// Every message it is sent is kept word for word, by the folder it works in:
// ~/.fake-claude/heard-<the folder's name>.json.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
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

/** Rules of this conversation: the app's own, and those of the answers to earlier requests. */
const rules = [];

/** Takes rules as the settings write them: `Bash(npm test)`. */
function takeSettings(settings) {
  for (const behavior of ["allow", "ask"]) {
    for (const rule of settings?.permissions?.[behavior] ?? []) {
      const [, toolName, ruleContent] = /^(\w+)\((.*)\)$/s.exec(rule) ?? [];
      if (toolName) rules.push({ toolName, ruleContent, behavior });
    }
  }
}

/** Requests to the person that wait for an answer: what to call with it. */
const waiting = new Map();

/** The command of a message that asks for one, as the input of the CLI's Bash tool. */
function commandIn(text) {
  const asked = /^please run (.+?)( outside the sandbox)?$/s.exec(text);
  if (!asked) return null;
  const command =
    asked[1] === "the long script"
      ? `${"echo one more line of the long script\n".repeat(600)}echo the very end`
      : asked[1];
  return { command, ...(asked[2] ? { dangerouslyDisableSandbox: true } : {}) };
}

/** What the rules say of a call. One that says to ask wins, as in the CLI. */
function ruled(input) {
  const outside = input.dangerouslyDisableSandbox === true;
  const matching = rules.filter(
    ({ ruleContent }) =>
      ruleContent === input.command ||
      (outside && ruleContent === "dangerouslyDisableSandbox:true"),
  );
  return matching.some((rule) => rule.behavior === "ask") || matching.length === 0
    ? "ask"
    : matching[0].behavior;
}

/** Asks the person, and returns their answer. Null: the turn was stopped. */
function ask(input, toolUseId) {
  const requestId = randomUUID();
  out({
    type: "control_request",
    request_id: requestId,
    request: {
      subtype: "can_use_tool",
      tool_name: "Bash",
      input,
      tool_use_id: toolUseId,
      permission_suggestions: [
        {
          type: "addRules",
          rules: [{ toolName: "Bash", ruleContent: input.command }],
          behavior: "allow",
          destination: "localSettings",
        },
      ],
    },
  });
  return new Promise((answer) => waiting.set(requestId, answer));
}

/** Runs a command, as far as the chat can tell. Returns what to say of it; null when stopped. */
async function run(input) {
  const id = `toolu_${randomUUID()}`;
  assistant({ type: "tool_use", id, name: "Bash", input });
  const unasked = ruled(input) === "allow";
  const answer = unasked ? { behavior: "allow", updatedInput: input } : await ask(input, id);
  const allowed = answer?.behavior === "allow";
  for (const update of answer?.updatedPermissions ?? []) {
    // For this conversation only, or it would be written to the person's settings.
    if (update.type !== "addRules" || update.destination !== "session") continue;
    for (const rule of update.rules) rules.push({ ...rule, behavior: update.behavior });
  }
  out({
    type: "user",
    uuid: randomUUID(),
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: id,
          content: allowed ? "ok" : (answer?.message ?? "Stopped."),
          is_error: !allowed,
        },
      ],
    },
  });
  if (answer === null) return null;
  if (!allowed) return `Did not run it: ${answer.message}`;
  const what = answer.updatedInput.command.split("\n").at(-1);
  return `${unasked ? "Ran without asking" : "Ran"}: ${what}`;
}

async function answerTo(text) {
  if (text.startsWith("The app was closed during this turn")) {
    return `Carrying on with: ${said.at(-1)}`;
  }
  said.push(text);
  writeFileSync(file, JSON.stringify(said));
  if (text.startsWith("wait for me")) {
    assistant({ type: "text", text: "Working on it" });
    return new Promise((stop) => waiting.set("me", stop));
  }
  if (text === "what did i say first") return `You first said: ${said[0]}`;
  const input = commandIn(text);
  return input ? run(input) : `Noted: ${text}`;
}

const model = "claude-test-1";

function assistant(block) {
  out({
    type: "assistant",
    uuid: randomUUID(),
    message: {
      id: `msg_${randomUUID()}`,
      type: "message",
      role: "assistant",
      model,
      content: [block],
      usage: {},
    },
  });
}

const heardFile = join(store, `heard-${basename(process.cwd())}.json`);

/** Keeps a message exactly as it came. */
function hear(text) {
  let heard = [];
  try {
    heard = JSON.parse(readFileSync(heardFile, "utf8"));
  } catch {
    // The first one in this folder.
  }
  writeFileSync(heardFile, JSON.stringify([...heard, text]));
}

async function turn(text) {
  out({
    type: "system",
    subtype: "init",
    model,
    cwd: process.cwd(),
    tools: [],
    permissionMode: "default",
  });
  const answer = await answerTo(text.trim());
  const stopped = answer === null;
  if (!stopped) assistant({ type: "text", text: answer });
  out({
    type: "result",
    subtype: stopped ? "error_during_execution" : "success",
    is_error: stopped,
    uuid: randomUUID(),
    duration_ms: 10,
    num_turns: 1,
    total_cost_usd: 0,
    result: answer ?? "",
    usage: {},
  });
}

// A turn may wait for an answer that comes in on the same input.
let turns = Promise.resolve();
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    out({
      type: "control_response",
      response: { subtype: "success", request_id: message.request_id, response: {} },
    });
    if (message.request?.subtype === "apply_flag_settings") takeSettings(message.request.settings);
    if (message.request?.subtype === "interrupt") {
      for (const end of waiting.values()) end(null);
      waiting.clear();
    }
  } else if (message.type === "control_response") {
    const { request_id: requestId, response } = message.response;
    waiting.get(requestId)?.(response);
    waiting.delete(requestId);
  } else if (message.type === "user") {
    const content = message.message.content;
    const text =
      typeof content === "string" ? content : content.map((block) => block.text ?? "").join(" ");
    hear(text);
    turns = turns.then(() => turn(text));
  }
}
// The app let go: a turn that still waits must not keep this alive.
process.exit(0);
