#!/usr/bin/env node
// A stand-in for the `claude` CLI, for scenarios about an agent chat. It is
// put on the PATH of the suite's daemons (scripts/bdd.sh), speaks the few
// messages of the stream-json protocol a chat needs, asks no model, runs no
// command but the one that only waits, and touches no account. The files it
// says it changes it does change.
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
//   "please run the slow job" asks to run a command that takes a while and
//                             really runs it: it writes "started" and at the end
//                             "finished" to the file `slow-job.log`. Told to
//                             carry on after a restart, it runs it again. Says
//                             "The slow job is done"
//   "please ask which kettle" asks one question, then says "You chose: <the
//                             answer>" or "You chose nothing"
//   "please ask what to       asks two, the second with any number of answers:
//   order"                    "You chose: <the first>; <the second>, <...>"
//   "please plan the move"    asks to carry out a plan, then says "Carrying out
//                             the plan" or "Planning again: <the reason>"
//   "please change the        asks to edit the file `greeting` ("greetings"
//   greeting"                 becomes "good morning"), edits it, then says
//                             "Changed greeting" or "Left it: <the reason>"
//   "please change the        the same the other way round
//   greeting back"
//   "please write a list"     asks to write the new file `shopping.txt`, writes
//                             it, then says "Wrote shopping.txt" or "Left it: ..."
//   "please tell the long     says a long story at once: forty chapters of
//   story"                    paragraphs, lists and code, and reads a file
//                             before each (nothing is read). Its last words:
//                             "That is the whole story"
//   "please tell it slowly"   says a story a few words at a time, for about
//                             twenty seconds, as a model writes. Its last
//                             words: "That was all of it"
//   anything else             "Noted: <the message>"
//   "take notes while you     does what the rest of the message says, and in
//   <any of the above>"       that turn holds the messages it is sent, as the
//                             CLI does (it says so in `init`:
//                             `msg_lifecycle_v1`). It gives one back when
//                             asked (`cancel_async_message`). What it still
//                             holds when its answer is ready it reads in the
//                             same turn, and says after the answer
//                             "Read meanwhile: <the message>" for each.
//                             Stopped, it answers them one by one afterwards.
//                             In any other turn a message sent meanwhile
//                             waits for the turn to end and gets a turn of
//                             its own.
//
// It keeps the rules it is given (the app's settings, "always allow") as the
// CLI does: a command they allow is run unasked ("Ran without asking:
// <command>"), unless another rule says to ask. Once edits are allowed for the
// chat it makes them unasked ("Changed greeting without asking").
//
// Every message it is sent is kept word for word, by the folder it works in:
// ~/.fake-claude/heard-<the folder's name>.json.
import { spawn } from "node:child_process";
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

/** What the agent may do unasked: "acceptEdits" lets it change files. */
let mode = args.includes("--permission-mode")
  ? args[args.indexOf("--permission-mode") + 1]
  : "default";

/** Takes what an answer allows from now on, for this conversation only. */
function takeUpdates(updates) {
  for (const update of updates ?? []) {
    // Anything else would be written to the person's settings.
    if (update.destination !== "session") continue;
    if (update.type === "setMode") mode = update.mode;
    if (update.type !== "addRules") continue;
    for (const rule of update.rules) rules.push({ ...rule, behavior: update.behavior });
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
function ask(tool, input, toolUseId, suggestions = []) {
  const requestId = randomUUID();
  out({
    type: "control_request",
    request_id: requestId,
    request: {
      subtype: "can_use_tool",
      tool_name: tool,
      input,
      tool_use_id: toolUseId,
      permission_suggestions: suggestions,
    },
  });
  return new Promise((answer) => waiting.set(requestId, answer));
}

/** Ends a tool call with what came of it. */
function result(toolUseId, content, isError) {
  out({
    type: "user",
    uuid: randomUUID(),
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: toolUseId, content, is_error: isError }],
    },
  });
}

const KETTLE = {
  question: "Which kettle should I order?",
  header: "Kettle",
  options: [{ label: "the blue one" }, { label: "the red one" }],
  multiSelect: false,
};
const WITH_IT = {
  question: "What goes with it?",
  header: "Extras",
  options: [{ label: "cups" }, { label: "spoons" }, { label: "a tray" }],
  multiSelect: true,
};

/** Puts questions to the person. Returns what to say of the answer; null when stopped. */
async function question(questions) {
  const id = `toolu_${randomUUID()}`;
  const input = { questions };
  assistant({ type: "tool_use", id, name: "AskUserQuestion", input });
  const answer = await ask("AskUserQuestion", input, id);
  const answered = answer?.behavior === "allow";
  result(id, answered ? "Answered." : (answer?.message ?? "Stopped."), !answered);
  if (answer === null) return null;
  if (!answered) return "You chose nothing";
  // By the text of the question: a label, or a list where there may be several.
  const given = questions.map(({ question, multiSelect }) => {
    const one = answer.updatedInput.answers[question];
    if (Array.isArray(one) !== multiSelect) return "an answer of the wrong kind";
    return multiSelect ? one.join(", ") : one;
  });
  return `You chose: ${given.join("; ")}`;
}

const PLAN = "# Move the kettle\n\n1. Empty the kettle\n2. Carry it to the top shelf";

/** Asks to carry out a plan. Returns what to say of the answer; null when stopped. */
async function plan() {
  const id = `toolu_${randomUUID()}`;
  const input = { plan: PLAN };
  assistant({ type: "tool_use", id, name: "ExitPlanMode", input });
  const answer = await ask("ExitPlanMode", input, id);
  const approved = answer?.behavior === "allow";
  result(id, approved ? "Approved." : (answer?.message ?? "Stopped."), !approved);
  if (answer === null) return null;
  return approved ? "Carrying out the plan" : `Planning again: ${answer.message}`;
}

/** The command that runs, with its shell, while it runs. */
let job = null;
const SLOW_JOB = "echo started >> slow-job.log; sleep 12; echo finished >> slow-job.log";

/** Really runs a command that takes a while. Null: it was ended. */
function runSlowJob() {
  // A group of its own, as the CLI gives its commands: it does not go with the agent.
  job = spawn("/bin/sh", ["-c", SLOW_JOB], { detached: true, stdio: "ignore" });
  return new Promise((over) =>
    job.on("exit", (code) => {
      job = null;
      over(code === 0 ? "The slow job is done" : null);
    }),
  );
}

/** Leaves as the CLI does: it ends its command first, which takes it a moment. */
async function leave() {
  if (job) {
    await new Promise((later) => setTimeout(later, 100));
    if (job) process.kill(-job.pid, "SIGTERM");
  }
  process.exit(0);
}
process.on("SIGTERM", leave);

/** Runs a command, as far as the chat can tell. Returns what to say of it; null when stopped. */
async function run(input) {
  const id = `toolu_${randomUUID()}`;
  assistant({ type: "tool_use", id, name: "Bash", input });
  const unasked = ruled(input) === "allow";
  const answer = unasked
    ? { behavior: "allow", updatedInput: input }
    : await ask("Bash", input, id, [
        {
          type: "addRules",
          rules: [{ toolName: "Bash", ruleContent: input.command }],
          behavior: "allow",
          destination: "localSettings",
        },
      ]);
  const allowed = answer?.behavior === "allow";
  takeUpdates(answer?.updatedPermissions);
  result(id, allowed ? "ok" : (answer?.message ?? "Stopped."), !allowed);
  if (answer === null) return null;
  if (!allowed) return `Did not run it: ${answer.message}`;
  const what = answer.updatedInput.command.split("\n").at(-1);
  return `${unasked ? "Ran without asking" : "Ran"}: ${what}`;
}

/** Changes a file with one of the CLI's tools. Returns what to say of it; null when stopped. */
async function change(tool, input, made, write) {
  const id = `toolu_${randomUUID()}`;
  assistant({ type: "tool_use", id, name: tool, input });
  const unasked = mode === "acceptEdits";
  const answer = unasked
    ? { behavior: "allow", updatedInput: input }
    : await ask(tool, input, id, [
        { type: "setMode", mode: "acceptEdits", destination: "session" },
      ]);
  const allowed = answer?.behavior === "allow";
  takeUpdates(answer?.updatedPermissions);
  if (allowed) write(answer.updatedInput);
  result(id, allowed ? "ok" : (answer?.message ?? "Stopped."), !allowed);
  if (answer === null) return null;
  if (!allowed) return `Left it: ${answer.message}`;
  return unasked ? `${made} without asking` : made;
}

function changeGreeting(from, to) {
  const path = join(process.cwd(), "greeting");
  const input = { file_path: path, old_string: from, new_string: to };
  return change("Edit", input, "Changed greeting", ({ old_string, new_string }) =>
    writeFileSync(path, readFileSync(path, "utf8").replace(old_string, new_string)),
  );
}

function writeList() {
  const path = join(process.cwd(), "shopping.txt");
  const input = { file_path: path, content: "a kettle and two cups\n" };
  return change("Write", input, "Wrote shopping.txt", ({ content }) =>
    writeFileSync(path, content),
  );
}

/** One chapter of the story: a heading, paragraphs, a list and some code. */
function chapter(n) {
  const line = `In chapter ${n} the kettle was carried from one shelf to the next, and nothing was spilled on the way. `;
  return [
    `## Chapter ${n}`,
    line.repeat(4).trim(),
    `- the kettle of chapter ${n}\n- its lid, which rattles\n- the shelf it stands on, ${"which is long and made of oak and holds a good many things besides ".repeat(3).trim()}`,
    `\`\`\`sh\n# chapter ${n}\nfor shelf in top middle bottom; do\n  echo "move the kettle to the $shelf shelf"\ndone\n\`\`\``,
    line.repeat(3).trim(),
  ].join("\n\n");
}

const CHAPTERS = 40;

/** Says the long story at once, reading a file before each chapter. */
function tellLongStory() {
  for (let n = 1; n <= CHAPTERS; n++) {
    const id = `toolu_${randomUUID()}`;
    const path = join(process.cwd(), `chapter-${n}.md`);
    assistant({ type: "tool_use", id, name: "Read", input: { file_path: path } });
    result(id, `the notes for chapter ${n}`, false);
    assistant({ type: "text", text: chapter(n) });
  }
  return "That is the whole story";
}

const pause = (ms) => new Promise((later) => setTimeout(later, ms));

/** Says a story a few words at a time, as the CLI prints what a model writes. Null: stopped. */
async function tellSlowly() {
  let stopped = false;
  waiting.set("me", () => {
    stopped = true;
  });
  const event = (body) => out({ type: "stream_event", parent_tool_use_id: null, event: body });
  const text = Array.from({ length: 12 }, (_, at) => chapter(at + 1)).join("\n\n");
  const words = text.split(/(?<=\s)/);
  event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  for (let at = 0; at < words.length && !stopped; at += 4) {
    const delta = { type: "text_delta", text: words.slice(at, at + 4).join("") };
    event({ type: "content_block_delta", index: 0, delta });
    await pause(25);
  }
  event({ type: "content_block_stop", index: 0 });
  waiting.delete("me");
  if (stopped) return null;
  assistant({ type: "text", text });
  return "That was all of it";
}

async function answerTo(text) {
  if (text.startsWith("The app was closed during this turn")) {
    if (said.at(-1) === "please run the slow job") return runSlowJob();
    return `Carrying on with: ${said.at(-1)}`;
  }
  said.push(text);
  writeFileSync(file, JSON.stringify(said));
  if (text.startsWith("wait for me")) {
    assistant({ type: "text", text: "Working on it" });
    return new Promise((stop) => waiting.set("me", stop));
  }
  if (text === "what did i say first") return `You first said: ${said[0]}`;
  if (text === "please ask which kettle") return question([KETTLE]);
  if (text === "please ask what to order") return question([KETTLE, WITH_IT]);
  if (text === "please plan the move") return plan();
  if (text === "please change the greeting") return changeGreeting("greetings", "good morning");
  if (text === "please change the greeting back") {
    return changeGreeting("good morning", "greetings");
  }
  if (text === "please write a list") return writeList();
  if (text === "please tell the long story") return tellLongStory();
  if (text === "please tell it slowly") return tellSlowly();
  if (text === "please run the slow job") {
    return (await run({ command: SLOW_JOB }))?.startsWith("Ran") ? runSlowJob() : null;
  }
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

const NOTES = "take notes while you ";
/** The messages held in the turn that runs, oldest first. Null: this turn holds none. */
let held = null;

const lifecycle = (uuid, state) => out({ type: "command_lifecycle", command_uuid: uuid, state });

async function turn(text) {
  const notes = text.trim().startsWith(NOTES);
  if (notes) held = [];
  out({
    type: "system",
    subtype: "init",
    model,
    cwd: process.cwd(),
    tools: [],
    permissionMode: mode,
    ...(notes ? { capabilities: ["msg_lifecycle_v1"] } : {}),
  });
  const answer = await answerTo((notes ? text.trim().slice(NOTES.length) : text).trim());
  const stopped = answer === null;
  const kept = held ?? [];
  held = null;
  // Read in this turn, after the call that ran. A stopped turn reads none.
  const read = stopped ? [] : kept;
  for (const { uuid } of read) lifecycle(uuid, "started");
  if (!stopped) assistant({ type: "text", text: answer });
  for (const message of read) assistant({ type: "text", text: `Read meanwhile: ${message.text}` });
  if (stopped) for (const message of kept) turns = turns.then(() => turn(message.text));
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
    let response = {};
    if (message.request?.subtype === "cancel_async_message") {
      const uuid = message.request.message_uuid;
      const at = (held ?? []).findIndex((one) => one.uuid === uuid);
      if (at >= 0) {
        held.splice(at, 1);
        lifecycle(uuid, "cancelled");
      }
      response = at >= 0 ? { cancelled: true, message_uuid: uuid } : { cancelled: false };
    }
    out({
      type: "control_response",
      response: { subtype: "success", request_id: message.request_id, response },
    });
    if (message.request?.subtype === "apply_flag_settings") takeSettings(message.request.settings);
    if (message.request?.subtype === "set_permission_mode") mode = message.request.mode;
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
    if (held !== null && typeof message.uuid === "string") {
      held.push({ uuid: message.uuid, text });
      lifecycle(message.uuid, "queued");
    } else {
      turns = turns.then(() => turn(text));
    }
  }
}
// The app let go: a turn that still waits must not keep this alive.
await leave();
