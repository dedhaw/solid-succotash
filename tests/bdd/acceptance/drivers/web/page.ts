import type {
  VerbContext,
  WebClickAction,
  WebFillAction,
  WebGotoAction,
  WebInspectAction,
  WebPressAction,
  WebWaitForAction,
} from "@sageox/attest";

/**
 * Small wrappers over the built-in `web` executor's deterministic actions.
 * Each one is a single dispatch (one row, one screenshot in the report) and
 * throws with its label when the browser could not do it, so a failing step
 * names the user-level thing that did not happen.
 *
 * Selectors are plain CSS and must match exactly one element. Prefer hooks
 * the app already exposes for people: roles, `aria-label`, `title`, labels.
 * When the only stable hook is visible text, use `findByText` to turn it into
 * a selector.
 */

const WAIT_MS = 20_000;

/** A CSS string literal, for attribute selectors: `[title=${q(path)}]`. */
export function q(value: string): string {
  return JSON.stringify(value);
}

function baseUrl(ctx: VerbContext): string {
  const base = ctx.session.baseUrl;
  if (!base) throw new Error("session.baseUrl is not set; run the suite with `make bdd`.");
  return base;
}

/**
 * Loads the app (or `path` under it) and waits until it has drawn something.
 * Also how a scenario reloads the page. A load that leaves the page blank (a
 * script request that was refused) is tried once more.
 */
export async function open(ctx: VerbContext, label: string, path = "/"): Promise<void> {
  const action: WebGotoAction = {
    executor: "web",
    kind: "goto",
    payload: { path: new URL(path, baseUrl(ctx)).href, timeoutMs: 60_000, label },
  };
  for (const attempt of [1, 2]) {
    const outcome = await ctx.dispatch(action);
    if (outcome.status !== "completed") throw new Error(`${label}: the page did not load.`);
    const drawn = await see(ctx, "#root > *", "Workspace draws its window", {
      // A healthy load draws in well under a second; do not wait long to retry.
      timeoutMs: attempt === 1 ? 6_000 : 15_000,
      optional: attempt === 1,
    });
    if (drawn) return;
  }
}

/** Waits until `selector` is visible. Returns false on timeout when `optional`. */
export async function see(
  ctx: VerbContext,
  selector: string,
  label: string,
  options: { timeoutMs?: number; optional?: boolean } = {},
): Promise<boolean> {
  const action: WebWaitForAction = {
    executor: "web",
    kind: "waitFor",
    payload: {
      selector,
      textContains: null,
      hydrated: null,
      gone: null,
      timeoutMs: options.timeoutMs ?? WAIT_MS,
      label,
    },
  };
  const outcome = await ctx.dispatch(action);
  const seen = outcome.status === "completed" && outcome.raw.satisfied;
  if (!seen && !options.optional) throw new Error(`${label}: it never appeared.`);
  return seen;
}

/** Waits until nothing matching `selector` is on screen. */
export async function gone(ctx: VerbContext, selector: string, label: string): Promise<void> {
  const action: WebWaitForAction = {
    executor: "web",
    kind: "waitFor",
    payload: {
      selector: null,
      textContains: null,
      hydrated: null,
      gone: selector,
      timeoutMs: WAIT_MS,
      label,
    },
  };
  const outcome = await ctx.dispatch(action);
  if (outcome.status !== "completed" || !outcome.raw.satisfied) {
    throw new Error(`${label}: it is still on screen.`);
  }
}

export async function click(ctx: VerbContext, selector: string, label: string): Promise<void> {
  const action: WebClickAction = {
    executor: "web",
    kind: "click",
    payload: { selector, timeoutMs: WAIT_MS, label },
  };
  const outcome = await ctx.dispatch(action);
  if (outcome.status !== "completed" || !outcome.raw.clicked) {
    throw new Error(`${label}: could not click it.`);
  }
}

/** Types into an `<input>` or `<textarea>`. The value stays out of the report text. */
export async function fill(
  ctx: VerbContext,
  selector: string,
  value: string,
  label: string,
): Promise<void> {
  const action: WebFillAction = {
    executor: "web",
    kind: "fill",
    payload: { selector, value, timeoutMs: WAIT_MS, label },
  };
  const outcome = await ctx.dispatch(action);
  if (outcome.status !== "completed" || !outcome.raw.filled) {
    throw new Error(`${label}: could not type into it.`);
  }
}

/**
 * Presses keys one at a time on whatever has focus: how to type into things
 * that are not form fields (the terminal, the code editor). The executor
 * accepts lowercase letters, digits, space and named keys (`Enter`, `Tab`,
 * `Escape`, `Backspace`, arrows): no uppercase, punctuation or modifiers, so
 * choose scenario text that needs none.
 */
export async function typeKeys(ctx: VerbContext, text: string, label: string): Promise<void> {
  for (const key of text) await press(ctx, key, `${label}: "${key}"`);
}

export async function press(ctx: VerbContext, key: string, label: string): Promise<void> {
  const action: WebPressAction = {
    executor: "web",
    kind: "press",
    payload: { key, timeoutMs: WAIT_MS, label },
  };
  const outcome = await ctx.dispatch(action);
  if (outcome.status !== "completed" || !outcome.raw.pressed) {
    throw new Error(`${label}: the key press was refused (letters, digits, space, named keys).`);
  }
}

/** Any JSON object: what the page reads return is checked by the caller. */
const ANY_OBJECT = { type: "object", properties: {}, additionalProperties: true };

/**
 * Reads the page, waiting up to `waitMs` for what it reads to be right.
 *
 * `project` is the source of a function `(element) => object`, run in the
 * page on the first element matching `selector`; `done` is the source of a
 * function `(value) => boolean`. The page is asked again every 200 ms until
 * `done` holds or time runs out, in one dispatch (one row, one screenshot).
 * Returns the last value read, or null when the element never appeared: the
 * caller decides what a value that never became right means.
 *
 * Both functions run in the page and must only read it.
 */
export async function read<T extends Record<string, unknown>>(
  ctx: VerbContext,
  selector: string,
  project: string,
  label: string,
  options: { done?: string; waitMs?: number; highlight?: boolean } = {},
): Promise<T | null> {
  const waitMs = options.done ? (options.waitMs ?? 10_000) : 0;
  const watch = `async () => {
    const project = ${project};
    const done = ${options.done ?? "() => true"};
    const deadline = Date.now() + ${waitMs};
    for (;;) {
      const element = document.querySelector(${JSON.stringify(selector)});
      const value = element ? await project(element) : null;
      if ((value !== null && done(value)) || Date.now() >= deadline) return { value };
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }`;
  const action: WebInspectAction = {
    executor: "web",
    kind: "inspect",
    payload: {
      // The root is always there; the watch looks for `selector` itself, so
      // an element that is late or re-rendered is not an error.
      selector: "html",
      project: watch,
      schema: ANY_OBJECT,
      timeoutMs: waitMs + 10_000,
      label,
      // Outlines what was read in the evidence screenshot.
      ...(options.highlight === false ? {} : { highlight: selector }),
    },
  };
  const outcome = await ctx.dispatch(action);
  if (outcome.status !== "completed") throw new Error(`${label}: could not read the page.`);
  return ((outcome.raw.data as { value?: T | null } | null)?.value ?? null) as T | null;
}

const TEXT_OF = `(element) => ({ text: (element.innerText ?? element.textContent ?? "").replace(/\\s+/g, " ").trim() })`;

/** The visible text of one element, with runs of whitespace collapsed; null when absent. */
export async function textOf(
  ctx: VerbContext,
  selector: string,
  label: string,
): Promise<string | null> {
  return (await read<{ text: string }>(ctx, selector, TEXT_OF, label))?.text ?? null;
}

/**
 * The visible text of one element, after waiting for it to contain `wanted`.
 * Returns the last text read, which may not contain it: the caller decides
 * what that means (usually `{ shown: text.includes(wanted) }` for a Then).
 */
export async function textContaining(
  ctx: VerbContext,
  selector: string,
  wanted: string,
  label: string,
): Promise<string> {
  const found = await read<{ text: string }>(ctx, selector, TEXT_OF, label, {
    done: `(value) => value.text.includes(${JSON.stringify(wanted)})`,
  });
  return found?.text ?? "";
}

/**
 * Turns visible text into a selector: among the elements matching
 * `candidates` inside the element matching `within`, finds the one whose text
 * is `text` (or contains it, with `contains`), and returns a CSS path to
 * exactly that element. Waits for it to appear. Use the returned selector at
 * once: it is positional, so a re-render that reorders siblings invalidates it.
 */
export async function findByText(
  ctx: VerbContext,
  target: { within: string; candidates: string; text: string; contains?: boolean },
  label: string,
): Promise<string> {
  const project = `(root) => {
    const wanted = ${JSON.stringify(target.text)};
    const tidy = (value) => (value ?? "").replace(/\\s+/g, " ").trim();
    const hits = Array.from(root.querySelectorAll(${JSON.stringify(target.candidates)})).filter(
      (element) => ${target.contains ? "tidy(element.textContent).includes(wanted)" : "tidy(element.textContent) === wanted"},
    );
    if (hits.length !== 1) return { count: hits.length, path: "" };
    const steps = [];
    for (let node = hits[0]; node && node !== document.body; node = node.parentElement) {
      const index = Array.prototype.indexOf.call(node.parentElement.children, node) + 1;
      steps.unshift(node.tagName.toLowerCase() + ":nth-child(" + index + ")");
    }
    return { count: 1, path: ["body", ...steps].join(" > ") };
  }`;
  const found = await read<{ count: number; path: string }>(ctx, target.within, project, label, {
    done: "(value) => value.count === 1",
    highlight: false,
  });
  if (found?.count === 1 && found.path) return found.path;
  throw new Error(
    (found?.count ?? 0) > 1
      ? `${label}: ${found?.count} elements say "${target.text}"; narrow the search.`
      : `${label}: nothing says "${target.text}".`,
  );
}

/** Finds an element by its text and clicks it. */
export async function clickText(
  ctx: VerbContext,
  target: { within: string; candidates: string; text: string; contains?: boolean },
  label: string,
): Promise<void> {
  await click(ctx, await findByText(ctx, target, label), label);
}

// This module is mostly helpers for the other drivers. It is registered as a
// driver (and so needs a verb) because only registered driver modules travel
// into the session; siblings import it as "./page.js".
export const verbs = {
  /** Reloads Workspace: the window forgets everything it held. */
  async reload(ctx: VerbContext): Promise<{ reloaded: boolean }> {
    await open(ctx, "Reload Workspace");
    return { reloaded: true };
  },
};

export const verbsMeta = {
  reload: { title: "Reload Workspace" },
};
