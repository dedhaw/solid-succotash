import type { VerbContext } from "@sageox/attest";
import { fill, press, read, see } from "./page.js";
import { showTab, tabView } from "./shell.js";

// Scrolling through an agent's conversation in the agent tab
// (packages/ui/src/features/agents/Transcript.tsx). The agent is the stand-in
// for the `claude` CLI (tests/bdd/fakes/claude.mjs), which tells a long story
// at once ("please tell the long story") or a few words at a time ("please
// tell it slowly").
//
// The executor has no wheel, so the page is told to scroll its conversation,
// a step each frame, which sends the app the same scroll events. Beside the
// `shortcut` of ./page.ts this is the suite's only input that is not a key
// press or a click. Everything else here only reads: where the rows are on
// screen, frame by frame, which is what a person's eyes follow.

const VIEW = tabView("Agent");
const FIELD = `${VIEW} textarea[aria-label="Message"]`;
/** The conversation's scrolling element. */
const SCROLLER = `${VIEW} .ag-scroll`;

/** How far a step of the wheel moves the conversation, in pixels. */
const STEP = 60;
/** A row may be drawn a pixel off where it was: fractions of a pixel round either way. */
const SLACK = 1.5;

/**
 * Helpers for the functions that run in the page. `rows` gives every row of
 * the conversation a number that stays its own; `edge` is the line under the
 * Environment tray while it floats over the conversation (the rows beside the
 * tray end to its left and are wrapped again as they pass it), else the top
 * of the conversation.
 */
const IN_PAGE = `
  const ids = (window.__scrollIds ??= new WeakMap());
  const counter = (window.__scrollCount ??= { next: 0 });
  const idOf = (row) => {
    if (!ids.has(row)) ids.set(row, counter.next++);
    return ids.get(row);
  };
  const edgeOf = (node) => {
    const box = node.getBoundingClientRect();
    const tray = document.querySelector("#tray .env-tray");
    const over = tray?.getBoundingClientRect();
    const floats = over && over.height > 0 && over.left < box.right && over.right > box.left
      && over.bottom > box.top && over.top < box.bottom;
    return { edge: floats ? over.bottom + 12 : box.top, floats: !!floats };
  };
  const frameOf = (node) => {
    const box = node.getBoundingClientRect();
    const { edge, floats } = edgeOf(node);
    const rows = {};
    // A row, and each paragraph, list or piece of code of what the agent said.
    for (const row of node.querySelectorAll(".ag-chat > *, .ag-chat > .ag-say > *")) {
      const rect = row.getBoundingClientRect();
      if (rect.height === 0 || rect.bottom <= box.top || rect.top >= box.bottom) continue;
      rows[idOf(row)] = Math.round(rect.top * 10) / 10;
    }
    return {
      top: node.scrollTop,
      below: node.scrollHeight - node.scrollTop - node.clientHeight,
      height: node.scrollHeight,
      edge,
      floats,
      rows,
    };
  };
  const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
`;

/** One look at the conversation: where it is scrolled to and where its rows are on screen. */
interface Frame {
  top: number;
  /** How much of the conversation is under what is on screen. */
  below: number;
  height: number;
  /** The rows with their top under this line (viewport y) are clear of the tray. */
  edge: number;
  /** The Environment tray floats over the conversation. */
  floats: boolean;
  /** Each row on screen, by its number: its top on screen. */
  rows: Record<string, number>;
}

/** Scrolls by `step` pixels a frame, `steps` times, and looks at every frame. */
const scrollBy = (step: number, steps: number) => `async (node) => {
  ${IN_PAGE}
  const frames = [frameOf(node)];
  for (let at = 0; at < ${steps}; at += 1) {
    node.scrollBy(0, ${step});
    await nextFrame();
    frames.push(frameOf(node));
  }
  // What comes a moment later (a second layout, a glide) counts too.
  for (let at = 0; at < 12; at += 1) {
    await nextFrame();
    frames.push({ ...frameOf(node), rest: true });
  }
  return { frames };
}`;

/**
 * What went wrong between frames, in words. `step` is how far the page was
 * told to scroll each frame (0: it was left alone). The rows under the tray's
 * edge in both frames must all have moved up by just that.
 */
function jumps(frames: (Frame & { rest?: boolean })[], step: number): string[] {
  const found: string[] = [];
  for (let at = 1; at < frames.length; at += 1) {
    const before = frames[at - 1];
    const after = frames[at];
    if (!before || !after) continue;
    const moved = after.rest ? 0 : step;
    if (step >= 0 && after.top < before.top - 0.5) {
      found.push(`frame ${at}: the conversation went back up, from ${before.top} to ${after.top}`);
    }
    // At the end there is less left than a step.
    const short = moved > 0 && before.below < moved;
    const edge = Math.max(before.edge, after.edge);
    const deltas: number[] = [];
    for (const [row, top] of Object.entries(after.rows)) {
      const was = before.rows[row];
      if (was === undefined || was < edge || top < edge) continue;
      deltas.push(top - was);
    }
    if (deltas.length === 0) continue;
    const least = Math.min(...deltas);
    const most = Math.max(...deltas);
    if (most - least > SLACK) {
      found.push(`frame ${at}: rows moved apart, by ${least.toFixed(1)} to ${most.toFixed(1)} px`);
    } else if (most > SLACK) {
      found.push(`frame ${at}: what was on screen moved down by ${most.toFixed(1)} px`);
    } else if (!short && Math.abs(most + moved) > SLACK) {
      found.push(
        `frame ${at}: scrolled ${moved} px, but what was on screen moved ${(-most).toFixed(1)} px`,
      );
    }
  }
  return found;
}

async function send(ctx: VerbContext, message: string): Promise<void> {
  await showTab(ctx, "Agent");
  await see(ctx, FIELD, "The agent tab has a field for a message");
  await fill(ctx, FIELD, message, "Type the message");
  await press(ctx, "Enter", "Send it");
}

/** What the conversation says last and how much of it there is. */
interface Told extends Record<string, unknown> {
  said: boolean;
  /** How much more there is than fits on screen, in pixels. */
  more: number;
}

const told = (text: string) => `(view) => {
  const node = view.querySelector(".ag-scroll");
  return {
    said: Array.from(view.querySelectorAll(".ag-say")).some((one) =>
      (one.innerText ?? "").includes(${JSON.stringify(text)})),
    more: node ? node.scrollHeight - node.clientHeight : 0,
  };
}`;

interface Scrolled extends Record<string, unknown> {
  frames: (Frame & { rest?: boolean })[];
}

async function scroll(
  ctx: VerbContext,
  step: number,
  steps: number,
  label: string,
): Promise<(Frame & { rest?: boolean })[]> {
  const found = await read<Scrolled>(ctx, SCROLLER, scrollBy(step, steps), label);
  if (!found || found.frames.length === 0) throw new Error(`${label}: there is no conversation.`);
  return found.frames;
}

/** What a scenario keeps of its scrolling, for its Then. */
const JUMPS_KEY = "scrolling.jumps";
const WATCH_KEY = "scrolling.watch";

interface End extends Record<string, unknown> {
  /** The last words of the conversation are on screen, all of them. */
  onScreen: boolean;
  /** "Jump to latest" is offered. */
  offered: boolean;
  below: number;
}

const END = (text: string) => `(view) => {
  const node = view.querySelector(".ag-scroll");
  const box = node.getBoundingClientRect();
  const last = Array.from(view.querySelectorAll(".ag-say")).filter((one) =>
    (one.innerText ?? "").includes(${JSON.stringify(text)})).pop();
  const rect = last?.getBoundingClientRect();
  return {
    onScreen: !!rect && rect.height > 0 && rect.top >= box.top && rect.bottom <= box.bottom + 1,
    offered: view.querySelector(".ag-latest") !== null,
    below: node.scrollHeight - node.scrollTop - node.clientHeight,
  };
}`;

/** The newest words count as in view this far under the screen: a code block of a few lines. */
const FOLLOW_PX = 160;

export const verbs = {
  /** Has the agent tell its long story, and waits for its last words. */
  async hearLongStory(ctx: VerbContext): Promise<{ heard: boolean; more: number }> {
    await send(ctx, "please tell the long story");
    const now = await read<Told>(
      ctx,
      VIEW,
      told("That is the whole story"),
      "Wait for the story",
      {
        // Far more than fits on screen, or there is nothing to scroll through.
        done: "(value) => value.said && value.more > 8000",
        waitMs: 40_000,
      },
    );
    return { heard: (now?.said ?? false) && (now?.more ?? 0) > 8000, more: now?.more ?? 0 };
  },

  /** Has the agent tell a story a few words at a time, and waits until there is a good deal of it. */
  async hearSlowStory(ctx: VerbContext): Promise<{ writing: boolean; more: number }> {
    await send(ctx, "please tell it slowly");
    const now = await read<Told>(ctx, VIEW, told("That was all of it"), "Wait for some of it", {
      done: "(value) => value.more > 1200",
      waitMs: 30_000,
    });
    return { writing: (now?.more ?? 0) > 1200 && now?.said === false, more: now?.more ?? 0 };
  },

  /** Scrolls a long way back up, far from the end. */
  async goBackUp(ctx: VerbContext): Promise<{ up: boolean; below: number }> {
    const frames = await scroll(ctx, -300, 20, "Scroll back up in the conversation");
    const below = frames.at(-1)?.below ?? 0;
    return { up: below > 5000, below };
  },

  /** Scrolls down, a step of the wheel each frame, and keeps what moved how. */
  async scrollDown(
    ctx: VerbContext,
  ): Promise<{ scrolled: boolean; far: number; trayFloats: boolean }> {
    const frames = await scroll(ctx, STEP, 80, "Scroll down through the conversation");
    const first = frames[0];
    const last = frames.at(-1);
    ctx.state.set(JUMPS_KEY, jumps(frames, STEP));
    const far = (last?.top ?? 0) - (first?.top ?? 0);
    return { scrolled: far > 3000, far, trayFloats: frames.some((frame) => frame.floats) };
  },

  /** What the scrolling of this scenario showed: every jump, in words. */
  async stayedStill(ctx: VerbContext): Promise<{ still: boolean; jumps: string[]; count: number }> {
    const found = ctx.state.get(JUMPS_KEY);
    if (!Array.isArray(found)) throw new Error("This scenario has not scrolled yet.");
    return { still: found.length === 0, jumps: found.slice(0, 12) as string[], count: found.length };
  },

  /** Scrolls down until there is nothing more under what is on screen. */
  async scrollToEnd(ctx: VerbContext): Promise<{ atEnd: boolean; below: number }> {
    let below = Number.POSITIVE_INFINITY;
    for (let tries = 0; tries < 8 && below > 1; tries += 1) {
      const frames = await scroll(ctx, 400, 30, "Scroll down to the end of the conversation");
      below = frames.at(-1)?.below ?? below;
    }
    return { atEnd: below <= 1, below };
  },

  /** Whether the conversation's last words are on screen and nothing offers a way to them. */
  async atEnd(ctx: VerbContext, body: { text: string }): Promise<End & { there: boolean }> {
    const now = await read<End>(ctx, VIEW, END(body.text), "Look at the end of the conversation", {
      done: "(value) => value.onScreen && !value.offered",
      waitMs: 5_000,
    });
    const end = now ?? { onScreen: false, offered: false, below: -1 };
    return { there: end.onScreen && !end.offered, ...end };
  },

  /** Scrolls up a little while the agent writes. */
  async scrollUp(ctx: VerbContext): Promise<{ up: boolean; below: number }> {
    const frames = await scroll(ctx, -STEP, 12, "Scroll up in the conversation");
    const below = frames.at(-1)?.below ?? 0;
    // Away from the end, which is what matters here. A step may be lost: the
    // agent's next words can pull the conversation back before the app has
    // seen that it was scrolled.
    return { up: below > 100, below };
  },

  /**
   * Watches the conversation for two seconds without touching it: whether the
   * rows on screen stayed where they were, while more was written under them.
   */
  async staysPut(
    ctx: VerbContext,
  ): Promise<{ still: boolean; grew: boolean; offered: boolean; jumps: string[] }> {
    const watch = `async (node) => {
      ${IN_PAGE}
      const frames = [frameOf(node)];
      const until = performance.now() + 2000;
      while (performance.now() < until) {
        await nextFrame();
        frames.push(frameOf(node));
      }
      return { frames, offered: document.querySelector(${JSON.stringify(`${VIEW} .ag-latest`)}) !== null };
    }`;
    const found = await read<Scrolled & { offered: boolean }>(
      ctx,
      SCROLLER,
      watch,
      "Watch the conversation while the agent writes",
    );
    if (!found) throw new Error("There is no conversation.");
    const frames = found.frames;
    const first = frames[0];
    const last = frames.at(-1);
    // Every row on screen, the ones beside the tray too: nothing was scrolled.
    const all = frames.map((frame) => ({ ...frame, edge: Number.NEGATIVE_INFINITY }));
    const moved = jumps(all, 0);
    if (first && last && last.top !== first.top) {
      moved.unshift(`the conversation scrolled by itself, from ${first.top} to ${last.top}`);
    }
    return {
      still: moved.length === 0,
      grew: (last?.height ?? 0) > (first?.height ?? 0),
      offered: found.offered,
      jumps: moved.slice(0, 12),
    };
  },

  /**
   * Watches, without touching anything, until the agent has said `text`: how
   * far the newest words were from the bottom of the screen at each look.
   */
  async watchToEnd(
    ctx: VerbContext,
    body: { text: string },
  ): Promise<{ ended: boolean; looks: number }> {
    // Called again and again by `read`; what it has seen so far stays in the page.
    const look = `(view) => {
      const node = view.querySelector(".ag-scroll");
      const seen = (window.__scrollWatch ??= { below: [], tops: [], heights: [] });
      seen.below.push(Math.round(node.scrollHeight - node.scrollTop - node.clientHeight));
      seen.tops.push(Math.round(node.scrollTop));
      seen.heights.push(node.scrollHeight);
      const over = Array.from(view.querySelectorAll(".ag-say")).some((one) =>
        (one.innerText ?? "").includes(${JSON.stringify(body.text)}));
      return { ...seen, over, offered: view.querySelector(".ag-latest") !== null };
    }`;
    const seen = await read<{
      below: number[];
      tops: number[];
      heights: number[];
      over: boolean;
      offered: boolean;
    }>(ctx, VIEW, look, "Watch the agent write to the end", {
      done: "(value) => value.over",
      waitMs: 60_000,
    });
    if (!seen) throw new Error("There is no conversation.");
    ctx.state.set(WATCH_KEY, seen);
    return { ended: seen.over, looks: seen.below.length };
  },

  /** Whether the newest words were in view at every look of `watchToEnd`. */
  async followed(ctx: VerbContext): Promise<{
    followed: boolean;
    furthest: number;
    wentBack: boolean;
    grew: boolean;
    offered: boolean;
    looks: number;
  }> {
    const seen = ctx.state.get(WATCH_KEY) as
      | { below: number[]; tops: number[]; heights: number[]; offered: boolean }
      | undefined;
    if (!seen) throw new Error("This scenario has not watched the agent write yet.");
    // A new row glides into view, and a code block that lands is followed a
    // frame later: for a moment a few lines are under the screen.
    const furthest = Math.max(...seen.below);
    const wentBack = seen.tops.some((top, at) => at > 0 && top < (seen.tops[at - 1] ?? 0) - 1);
    const grew = (seen.heights.at(-1) ?? 0) > (seen.heights[0] ?? 0) + 1000;
    // The last words are a new row too: where the view is once it has come to rest.
    const rest = await read<{ below: number }>(
      ctx,
      VIEW,
      `(view) => {
        const node = view.querySelector(".ag-scroll");
        return { below: Math.round(node.scrollHeight - node.scrollTop - node.clientHeight) };
      }`,
      "See where the conversation comes to rest",
      { done: "(value) => value.below <= 2", waitMs: 3_000 },
    );
    const last = rest?.below ?? Number.POSITIVE_INFINITY;
    return {
      followed: furthest <= FOLLOW_PX && last <= 2 && !wentBack && grew && !seen.offered,
      furthest,
      wentBack,
      grew,
      offered: seen.offered,
      looks: seen.below.length,
    };
  },
};

export const verbsMeta = {
  hearLongStory: { title: "Have the agent tell its long story" },
  hearSlowStory: { title: "Have the agent tell a story slowly" },
  goBackUp: { title: "Scroll a long way back up" },
  scrollDown: { title: "Scroll down through the conversation" },
  stayedStill: { title: "Check that nothing jumped while scrolling" },
  scrollToEnd: { title: "Scroll down to the end" },
  atEnd: { title: "Look at the end of the conversation" },
  scrollUp: { title: "Scroll up a little" },
  staysPut: { title: "Watch what is on screen while the agent writes" },
  watchToEnd: { title: "Watch the agent write to the end" },
  followed: { title: "Check that the newest words stayed in view" },
};
