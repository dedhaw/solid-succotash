import type { VerbContext } from "@sageox/attest";
import { daemonCall } from "./api.js";

// `/api/models` over HTTP: checking what the daemon has saved.

interface Config {
  speech_to_text?: {
    selected?: string | null;
    backends?: { name?: string; args?: string[] }[];
  };
}

export const verbs = {
  /** The saved arguments of one speech-to-text model; `known` is false when there is none by that name. */
  async saved(
    ctx: VerbContext,
    body: { name: string },
  ): Promise<{
    known: boolean;
    selected: boolean;
    separate: boolean;
    args: string[];
  }> {
    const answer = await daemonCall(ctx, "GET", "/api/models/config");
    const stt = ((answer.json ?? {}) as Config).speech_to_text ?? {};
    const backend = (stt.backends ?? []).find((entry) => entry.name === body.name);
    const args = backend?.args ?? [];
    return {
      known: backend !== undefined,
      selected: stt.selected === body.name,
      // More than one, and none of them still holding two.
      separate: args.length > 1 && args.every((arg) => /^\S+$/.test(arg)),
      args,
    };
  },
};

export const verbsMeta = {
  saved: { title: "Ask the daemon for a saved local model" },
};
