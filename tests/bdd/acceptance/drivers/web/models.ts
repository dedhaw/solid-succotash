import type { VerbContext } from "@sageox/attest";
import { click, clickText, fill, gone, q, read, see, textContaining } from "./page.js";
import { openSettings } from "./shell.js";

// Settings -> Local models (apps/desktop/src/features/models/ModelsPanel.tsx).

const PANEL = ".models";
const FORM = `${PANEL} form[aria-label="Add backend"]`;
const ARGUMENTS = `${FORM} textarea`;
const WARNING = `${FORM} .models-warning`;

/** Opens the form for a new speech-to-text model and types its arguments. */
async function startAdding(ctx: VerbContext, args: string): Promise<void> {
  await openSettings(ctx, "Local models");
  await clickText(
    ctx,
    { within: PANEL, candidates: "button", text: "Add a backend" },
    "Start adding a local model",
  );
  await see(ctx, FORM, "The form for a new local model opens");
  await fill(ctx, ARGUMENTS, args, "Type the arguments on one line");
}

/** The row of one model in the list, found by the name on its Test button. */
const row = (name: string) =>
  `${PANEL} .models-list li:has(button[aria-label=${q(`Test ${name}`)}])`;

export const verbs = {
  async writeArgumentsOnOneLine(
    ctx: VerbContext,
    body: { args: string },
  ): Promise<{ written: boolean }> {
    await startAdding(ctx, body.args);
    return { written: true };
  },

  async startModelWithOneLineArguments(
    ctx: VerbContext,
    body: { name: string; program: string; args: string },
  ): Promise<{ written: boolean }> {
    await startAdding(ctx, body.args);
    await fill(ctx, `${FORM} input[placeholder="whisper.cpp"]`, body.name, "Name the local model");
    await fill(
      ctx,
      `${FORM} input[placeholder="whisper-cli"]`,
      body.program,
      "Say which program it runs",
    );
    return { written: true };
  },

  /** Whether the form warns that this text would reach the program as one argument. */
  async warnsAboutOneLine(
    ctx: VerbContext,
    body: { args: string },
  ): Promise<{ warned: boolean; offersSplit: boolean; warning: string }> {
    const warning = await textContaining(
      ctx,
      WARNING,
      "single argument",
      "Read the warning under the arguments",
    );
    const warned = warning.includes(body.args) && warning.includes("single argument");
    return {
      warned,
      offersSplit: warning.includes("Split into one per line"),
      warning,
    };
  },

  /** Takes the offer to split the arguments, then saves the model. */
  async splitAndSave(
    ctx: VerbContext,
  ): Promise<{ split: boolean; saved: boolean; lines: string[] }> {
    await click(ctx, `${WARNING} button`, "Split the arguments into one per line");
    await gone(ctx, WARNING, "The warning goes away");
    const found = await read<{ lines: string[] }>(
      ctx,
      ARGUMENTS,
      `(box) => ({ lines: box.value.split("\\n") })`,
      "Read the arguments after the split",
    );
    const lines = found?.lines ?? [];
    await click(ctx, `${FORM} button[type="submit"]`, "Save the local model");
    await gone(ctx, FORM, "The form closes once the model is saved");
    return {
      split: lines.length > 1 && lines.every((line) => /^\S+$/.test(line)),
      saved: true,
      lines,
    };
  },

  /** Runs the model's own test from the list and reads what Workspace says about it. */
  async testWorks(
    ctx: VerbContext,
    body: { name: string },
  ): Promise<{ works: boolean; result: string }> {
    await click(ctx, `${PANEL} button[aria-label=${q(`Test ${body.name}`)}]`, `Test ${body.name}`);
    const project = `(result) => ({ text: (result.textContent ?? "").replace(/\\s+/g, " ").trim() })`;
    const found = await read<{ text: string }>(
      ctx,
      `${row(body.name)} .models-result`,
      project,
      "Read the test's result",
      {
        done: `(value) => value.text.startsWith("Works.") || value.text.startsWith("Failed") || value.text.startsWith("Could not")`,
        waitMs: 30_000,
      },
    );
    const result = found?.text ?? "";
    return { works: result.startsWith("Works."), result };
  },

  /** Removes a model from the list and waits for it to leave. */
  async remove(ctx: VerbContext, body: { name: string }): Promise<{ removed: boolean }> {
    const button = `${PANEL} button[aria-label=${q(`Remove ${body.name}`)}]`;
    await click(ctx, button, `Remove ${body.name}`);
    await gone(ctx, button, `${body.name} leaves the list`);
    return { removed: true };
  },
};

export const verbsMeta = {
  writeArgumentsOnOneLine: {
    title: "Type a new local model's arguments on one line",
  },
  startModelWithOneLineArguments: {
    title: "Fill in a new local model with its arguments on one line",
  },
  warnsAboutOneLine: {
    title: "Look for the one-line warning under the arguments",
  },
  splitAndSave: {
    title: "Split the arguments one per line and save the model",
  },
  testWorks: { title: "Test a local model from the list" },
  remove: { title: "Remove a local model" },
};
