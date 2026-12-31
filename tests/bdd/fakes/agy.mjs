#!/usr/bin/env node
// A stand-in for the `agy` CLI (Antigravity): what `agy acp` says to a chat,
// which is the Agent Client Protocol (as crates/core/src/agents/chat/acp
// recorded it from 1.6.7), and a program that waits when it is started in a
// terminal. It asks no model, runs nothing and touches no account; the file it
// is allowed to change it does change. What it answers: conversation.mjs.
import { conversation, messages, out, waitInTerminal } from "./conversation.mjs";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  // scripts/bdd.sh stops the run when a CLI does not say this.
  console.log("1.6.7 (stand-in)");
} else if (args[0] === "login") {
  console.log("Signed in to a stand-in");
} else if (args[0] === "models") {
  console.log("agy-test-1\tStand-in model");
} else if (args[0] === "usage") {
  // No limits: the chat shows none.
  console.log(JSON.stringify({ command: { data: { groups: [] } } }));
} else if (args[0] === "acp") {
  await serve();
} else {
  waitInTerminal("Antigravity");
}

async function serve() {
  const jsonrpc = "2.0";
  let chat = null;
  let stop = null;
  let last = 0;
  let mode = "default";
  /** Our requests that wait for an answer: what to call with it. */
  const asked = new Map();
  const tell = (update) =>
    out({ jsonrpc, method: "session/update", params: { sessionId: chat.id, update } });

  function say(text) {
    const content = { type: "text", text };
    tell({ sessionUpdate: "agent_message_chunk", messageId: `msg-${++last}`, content });
  }

  /** Asks to be allowed a call. Null when it is. */
  async function ask(what) {
    const call = { toolCallId: `call-${++last}`, ...what };
    tell({ sessionUpdate: "tool_call", status: "in_progress", ...call });
    const id = `ask-${++last}`;
    const answered = new Promise((answer) => asked.set(id, answer));
    out({
      jsonrpc,
      method: "session/request_permission",
      params: {
        sessionId: chat.id,
        toolCall: { sessionUpdate: "tool_call", status: "pending", ...call },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      },
      id,
    });
    const { result } = await answered;
    const allowed = result?.outcome?.optionId === "allow";
    tell({ sessionUpdate: "tool_call_update", status: allowed ? "completed" : "failed", ...call });
    return allowed ? null : "it was denied";
  }

  function run(command) {
    const rawInput = { CommandLine: command };
    return ask({ name: "run_command", kind: "execute", title: command, rawInput });
  }

  function change(path, old, now) {
    const [Target, Replacement] = [old.trimEnd(), now.trimEnd()];
    return ask({
      name: "edit_file",
      kind: "edit",
      title: path,
      locations: [{ path }],
      rawInput: { Path: path, Target, Replacement },
      content: [{ type: "diff", path, oldText: Target, newText: Replacement }],
    });
  }

  /** Answers a message. The answer to the request is the end of the turn. */
  async function take(id, { prompt }) {
    let cancelled = false;
    const stopped = new Promise((end) => {
      stop = () => {
        cancelled = true;
        end();
      };
    });
    const text = prompt.map((part) => part.text ?? "").join("");
    const answer = await chat.answer(text.trim(), { run, change, say, stopped });
    if (answer !== null && !cancelled) say(answer);
    stop = null;
    out({ jsonrpc, result: { stopReason: cancelled ? "cancelled" : "end_turn" }, id });
  }

  const opened = () =>
    chat && {
      sessionId: chat.id,
      modes: { currentModeId: mode },
      models: { currentModelId: "agy-test-1" },
    };
  const methods = {
    initialize: () => ({ protocolVersion: 1 }),
    "session/new": () => {
      chat = conversation("Antigravity");
      return opened();
    },
    "session/resume": ({ sessionId }) => {
      chat = conversation("Antigravity", sessionId);
      return opened();
    },
    "session/set_mode": ({ modeId }) => {
      mode = modeId;
      return {};
    },
    "session/set_model": () => ({}),
  };

  for await (const { id, method, params, ...answer } of messages()) {
    if (!method) {
      asked.get(id)?.(answer);
      asked.delete(id);
    } else if (method === "session/cancel") {
      stop?.();
    } else if (method === "session/prompt") {
      take(id, params);
    } else if (id !== undefined) {
      const result = methods[method]?.(params) ?? null;
      const error = { code: -32601, message: `the stand-in cannot do ${method}` };
      out(result ? { jsonrpc, result, id } : { jsonrpc, error, id });
    }
  }
}
