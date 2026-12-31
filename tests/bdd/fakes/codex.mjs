#!/usr/bin/env node
// A stand-in for the `codex` CLI: what `codex app-server` says to a chat (as
// crates/core/src/agents/chat/codex.rs recorded it from 0.179.0), and a program
// that waits when it is started in a terminal. It asks no model, runs nothing
// and touches no account; the file it is allowed to change it does change. What it answers: conversation.mjs.
import { conversation, messages, out, waitInTerminal } from "./conversation.mjs";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  // scripts/bdd.sh stops the run when a CLI does not say this.
  console.log("codex-cli 0.179.0 (stand-in)");
} else if (args[0] === "login") {
  console.log("Logged in using a stand-in");
} else if (args[0] === "debug") {
  console.log(JSON.stringify({ models: [] }));
} else if (args[0] === "app-server") {
  await serve();
} else {
  waitInTerminal("Codex");
}

async function serve() {
  let chat = null;
  let turn = null;
  let last = 0;
  /** Our requests that wait for an answer: what to call with it. */
  const asked = new Map();
  const tell = (method, params) => out({ method, params: { threadId: chat.id, ...params } });

  function say(text) {
    const item = { type: "agentMessage", id: `msg-${++last}`, text };
    tell("item/started", { item: { ...item, text: "" } });
    tell("item/agentMessage/delta", { itemId: item.id, delta: text });
    tell("item/completed", { item });
  }

  /** Asks to be allowed `what`. Null when it is, else the reason why not. */
  async function ask(what, method, params) {
    const item = { ...what, id: `exec-${++last}`, status: "inProgress" };
    tell("item/started", { item });
    const id = ++last;
    const mine = turn;
    // A reason comes after the "no", as a message that joins the turn, if one was given.
    const reason = new Promise((given) => {
      mine.steer = given;
    });
    const none = () => new Promise((given) => setTimeout(given, 3_000, "it was denied"));
    const answered = new Promise((answer) => asked.set(id, answer));
    out({
      method,
      id,
      params: {
        threadId: chat.id,
        turnId: mine.id,
        itemId: item.id,
        startedAtMs: Date.now(),
        ...params,
      },
    });
    const { result } = await answered;
    tell("serverRequest/resolved", { requestId: id });
    const allowed = result?.decision === "accept";
    tell("item/completed", { item: { ...item, status: allowed ? "completed" : "declined" } });
    return allowed ? null : Promise.race([reason, none()]);
  }

  function run(line) {
    const command = `/bin/zsh -lc '${line}'`;
    return ask({ type: "commandExecution", command }, "item/commandExecution/requestApproval", {
      kind: "command",
      environmentId: "local",
      command,
      cwd: process.cwd(),
      commandActions: [{ type: "unknown", command: line }],
      availableDecisions: ["accept", "cancel"],
    });
  }

  /** For files of one line. */
  function change(path, old, now) {
    const diff = `@@ -1 +1 @@\n-${old}+${now}`;
    const changes = [{ path, kind: { type: "update", move_path: null }, diff }];
    return ask({ type: "fileChange", changes }, "item/fileChange/requestApproval", {
      reason: null,
      grantRoot: null,
    });
  }

  async function take(params) {
    const mine = { id: `turn-${++last}` };
    const stopped = new Promise((stop) => {
      mine.stop = stop;
    });
    turn = mine;
    tell("turn/started", { turn: { id: mine.id, status: "inProgress" } });
    const text = params.input.map((part) => part.text ?? "").join("");
    const answer = await chat.answer(text.trim(), { run, change, say, stopped });
    // One that was stopped has had its end.
    if (turn !== mine) return;
    if (answer !== null) say(answer);
    turn = null;
    tell("turn/completed", { turn: { id: mine.id, status: "completed", error: null } });
  }

  const methods = {
    initialize: () => ({ userAgent: "stand-in/0.179.0" }),
    "thread/start": () => {
      chat = conversation("Codex");
      return { thread: { id: chat.id }, model: "codex-test-1" };
    },
    "thread/resume": ({ threadId }) => {
      chat = conversation("Codex", threadId);
      return chat && { thread: { id: chat.id }, model: "codex-test-1" };
    },
    "turn/start": (params) => {
      // Its turn begins once this is answered.
      setImmediate(() => take(params));
      return { turn: { id: `turn-${last + 1}` } };
    },
    "turn/steer": ({ expectedTurnId, input }) => {
      if (turn?.id !== expectedTurnId || !turn.steer) return null;
      turn.steer(input[0].text);
      return {};
    },
    "turn/interrupt": ({ turnId }) => {
      if (turn?.id !== turnId) return null;
      const { stop } = turn;
      turn = null;
      setImmediate(() => {
        tell("turn/completed", { turn: { id: turnId, status: "interrupted", error: null } });
        stop();
      });
      return {};
    },
    "thread/backgroundTerminals/clean": () => ({}),
    "skills/list": () => ({ data: [] }),
  };

  for await (const { id, method, params, ...answer } of messages()) {
    if (!method) {
      asked.get(id)?.(answer);
      asked.delete(id);
    } else if (id !== undefined) {
      const result = methods[method]?.(params) ?? null;
      const error = { code: -32600, message: `the stand-in cannot do ${method} now` };
      out(result ? { id, result } : { id, error });
    }
  }
}
