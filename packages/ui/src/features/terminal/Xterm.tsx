/**
 * The only file that touches xterm.js. It draws a terminal and reports what
 * the user types; it knows nothing about the daemon. Tests mock this module,
 * because jsdom cannot lay out or draw a terminal.
 */

import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { type ITheme, Terminal } from "@xterm/xterm";
import { isComposing } from "../../app/commands";
import { pulseSelection } from "../../app/ui/copyPulse";
import { isTouchOnly } from "../../lib/touch";
import "@xterm/xterm/css/xterm.css";
import { type Ref, useEffect, useImperativeHandle, useRef } from "react";
import { useOptionKey } from "./optionKey";
import { readableRows } from "./readableRows";
import { isAnswer } from "./replay";
import { followTouchKeyboard } from "./touchKeyboard";
import { followTouch } from "./touchScreen";

export interface XtermHandle {
  /** Writes output from the process to the screen. */
  write(data: Uint8Array | string): void;
  /** Writes output that was shown before: what it asks the terminal gets no answer. */
  replay(data: Uint8Array): void;
  /** Clears the screen and scrollback, ready for a full replay. */
  reset(): void;
  focus(): void;
  /**
   * Types text as a paste: the program is told where it starts and ends when
   * it asked to be, so a path is not run as a command half way through.
   */
  paste(text: string): void;
  /** Sends keys as if they were typed here. */
  type(keys: string): void;
  /** Copies what is selected and lets go of it. False when it could not be copied. */
  copy(): Promise<boolean>;
  /**
   * Size in character cells, or null until the terminal has been laid out in
   * a visible panel. A terminal that was never shown has no size of its own
   * (only xterm's 80 x 24 placeholder), and must not impose one on the process.
   */
  size(): { cols: number; rows: number } | null;
  /** The program asked for the application form of the arrow keys. */
  applicationCursor(): boolean;
  /** Fits the terminal to its container now: for a tab that just came to the front. */
  fit(): void;
}

export interface XtermProps {
  ref?: Ref<XtermHandle>;
  /** Accessible name of the terminal's input. */
  label: string;
  /** Bytes the user typed or pasted, ready to send to the process. */
  onInput: (bytes: Uint8Array<ArrayBuffer>) => void;
  /**
   * The terminal now fits this many cells. Called for the first layout and for
   * every change after it; never before the terminal has been laid out.
   */
  onResize: (cols: number, rows: number) => void;
  /** The user activated a link in the output. */
  onLink?: (url: string) => void;
  /** The user pressed the key that clears the terminal. */
  onClear?: () => void;
  /** Text was selected, or no longer is. */
  onSelect?: (selected: boolean) => void;
}

function token(style: CSSStyleDeclaration, name: string): string | undefined {
  return style.getPropertyValue(name).trim() || undefined;
}

/**
 * Colours and font from the design tokens, as the mocks draw a terminal:
 * muted text on the pane's surface, bright for what stands out, and the
 * palette's own green, bone, blush, blue and red. Read from the terminal's own
 * element, so whatever holds it can set `--tl-bg` to the surface it sits on.
 */
function readTokens(element: Element): { theme: ITheme; fontFamily: string | undefined } {
  const style = getComputedStyle(element);
  const background = token(style, "--tl-bg") ?? token(style, "--surf");
  return {
    fontFamily: token(style, "--font-mono"),
    theme: {
      background,
      foreground: token(style, "--text-muted"),
      cursor: token(style, "--text-soft"),
      cursorAccent: background,
      selectionBackground: token(style, "--bg-active"),
      black: token(style, "--border-strong"),
      brightBlack: token(style, "--text-faint"),
      red: token(style, "--danger"),
      brightRed: token(style, "--danger"),
      green: token(style, "--ok"),
      brightGreen: token(style, "--ok"),
      yellow: token(style, "--warn"),
      brightYellow: token(style, "--accent"),
      blue: token(style, "--info"),
      brightBlue: token(style, "--info"),
      magenta: token(style, "--pop"),
      brightMagenta: token(style, "--pop"),
      cyan: token(style, "--info"),
      brightCyan: token(style, "--accent"),
      white: token(style, "--text-soft"),
      brightWhite: token(style, "--text"),
    },
  };
}

/** Geist Mono 12.5px, as in the mocks. */
const FONT_SIZE = 12.5;

/**
 * What Shift+Enter sends: Escape then Return, which is what Alt+Enter sends.
 * A terminal has no code of its own for Shift+Enter, so a plain Return went
 * out and a prompt was sent when its writer wanted a new line. Command-line
 * agents read this pair as "new line"; other terminals send the same.
 */
const SHIFT_ENTER = "\x1b\r";

/**
 * Keys a Mac user expects to move through a line, which xterm sends nothing
 * useful for. These are what a shell's line editor, and the agents' prompts,
 * already understand: the same bytes as Ctrl+A, Ctrl+E, Ctrl+U, and Escape
 * then B, F or Delete for a word.
 */
const MAC_LINE_KEYS: Record<string, string> = {
  "Meta+ArrowLeft": "\x01",
  "Meta+ArrowRight": "\x05",
  "Meta+Backspace": "\x15",
  "Alt+ArrowLeft": "\x1bb",
  "Alt+ArrowRight": "\x1bf",
};

/**
 * Clears the terminal while it has the keyboard, as in every terminal on a
 * Mac. Elsewhere there is no such key: Control+K is the shell's.
 */
const CLEAR = "Mod+K";

function isClear(event: KeyboardEvent): boolean {
  const { metaKey, ctrlKey, altKey, shiftKey } = event;
  return event.code === "KeyK" && metaKey && !ctrlKey && !altKey && !shiftKey;
}

function isMac(): boolean {
  return /Mac|iPhone|iPad/.test(navigator.platform);
}

/**
 * What a key press sends in place of xterm's own bytes, or null to leave it
 * to xterm. "copy" puts the selection on the clipboard.
 */
export function keyOverride(
  event: Pick<KeyboardEvent, "key" | "shiftKey" | "altKey" | "ctrlKey" | "metaKey">,
  mac: boolean,
): string | "copy" | null {
  const { key, shiftKey, altKey, ctrlKey, metaKey } = event;
  if (key === "Enter" && shiftKey && !altKey && !ctrlKey && !metaKey) return SHIFT_ENTER;
  if (mac && !shiftKey && !ctrlKey && metaKey !== altKey) {
    return MAC_LINE_KEYS[`${metaKey ? "Meta" : "Alt"}+${key}`] ?? null;
  }
  // Off the Mac, Ctrl+C belongs to the program (it interrupts), so copying
  // takes Shift as well, as in other terminals.
  if (!mac && ctrlKey && shiftKey && !altKey && !metaKey && key.toLowerCase() === "c") {
    return "copy";
  }
  return null;
}

/** A pane glides to a new size over many frames; the process is told once, when it settles. */
const REFIT_MS = 80;

export function Xterm({ ref, label, onInput, onResize, onLink, onClear, onSelect }: XtermProps) {
  const container = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null);
  /** True once the terminal has been fitted to a visible container. */
  const fitted = useRef(false);
  const fitNow = useRef<() => void>(() => {});
  // The terminal is created once; it always calls the latest callbacks.
  const callbacks = useRef({ onInput, onResize, onLink, onClear, onSelect });
  callbacks.current = { onInput, onResize, onLink, onClear, onSelect };
  /** How many replays are being drawn. */
  const replaying = useRef(0);

  useImperativeHandle(
    ref,
    () => ({
      write: (data) => terminal.current?.write(data),
      replay: (data) => {
        replaying.current += 1;
        terminal.current?.write(data, () => {
          replaying.current -= 1;
        });
      },
      // As output, so it takes its turn: xterm's own reset came before output
      // still waiting to be drawn, which then showed twice after a replay.
      reset: () => terminal.current?.write("\x1bc"),
      focus: () => terminal.current?.focus(),
      paste: (text) => terminal.current?.paste(text),
      type: (keys) => terminal.current?.input(keys),
      copy: async () => {
        const term = terminal.current;
        if (!term?.hasSelection()) return true;
        try {
          await navigator.clipboard.writeText(term.getSelection());
        } catch {
          return false;
        }
        pulseSelection(term.element ?? null);
        term.clearSelection();
        return true;
      },
      size: () => {
        const current = terminal.current;
        return current && fitted.current ? { cols: current.cols, rows: current.rows } : null;
      },
      applicationCursor: () => terminal.current?.modes.applicationCursorKeysMode ?? false,
      fit: () => fitNow.current(),
    }),
    [],
  );

  useEffect(() => {
    const element = container.current;
    if (!element) return;

    const tokens = readTokens(element);
    const term = new Terminal({
      theme: tokens.theme,
      fontFamily: tokens.fontFamily,
      // xterm multiplies the font's own line height by this, not the font
      // size. Geist Mono's is already 1.3 times its size, so 1 gives rows as
      // the font means them, and the boxes a terminal draws touch. Anything
      // more pulls every row apart.
      fontSize: FONT_SIZE,
      lineHeight: 1,
      cursorBlink: true,
      cursorStyle: "block",
      scrollback: 10_000,
      // Off, Option types what the layout has there: on many, # @ [ ] { } | ~.
      macOptionIsMeta: useOptionKey.getState().meta,
      // Links a program marks itself (OSC 8) open like the ones found in its
      // text. Without this xterm asks in a system dialog, then opens a window.
      linkHandler: { activate: (_event, url) => callbacks.current.onLink?.(url) },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon((_event, url) => callbacks.current.onLink?.(url)));
    term.open(element);
    terminal.current = term;

    const encoder = new TextEncoder();
    const mac = isMac();
    term.attachCustomKeyEventHandler((event) => {
      if (mac && isClear(event)) {
        event.preventDefault();
        if (event.type === "keydown" && !event.repeat) callbacks.current.onClear?.();
        return false;
      }
      const override = keyOverride(event, mac);
      if (override === null) return true;
      // Every event of the press is ours (key down, press and up), or xterm
      // would still send its own bytes for one of them.
      event.preventDefault();
      if (event.type !== "keydown" || isComposing(event)) return false;
      if (override === "copy") {
        const selection = term.getSelection();
        if (selection) {
          void navigator.clipboard?.writeText(selection).catch(() => {});
          // No copy event comes of this one.
          pulseSelection(term.element ?? null);
        }
      } else {
        callbacks.current.onInput(encoder.encode(override));
      }
      return false;
    });
    const unwatchOption = useOptionKey.subscribe(({ meta }) => {
      term.options.macOptionIsMeta = meta;
    });
    const subscriptions = [
      term.onData((text) => {
        if (replaying.current > 0 && isAnswer(text)) return;
        callbacks.current.onInput(encoder.encode(text));
      }),
      term.onSelectionChange(() => callbacks.current.onSelect?.(term.hasSelection())),
      // Mouse reports and the like: one byte per character, not UTF-8.
      term.onBinary((text) =>
        callbacks.current.onInput(Uint8Array.from(text, (char) => char.charCodeAt(0) & 0xff)),
      ),
      term.onResize(({ cols, rows }) => {
        if (fitted.current) callbacks.current.onResize(cols, rows);
      }),
    ];

    const touch = isTouchOnly()
      ? [followTouchKeyboard(term, element), followTouch(term, element), readableRows(term)]
      : [];

    // A panel hidden with the `hidden` attribute (the pop-out's inner tabs)
    // gives the container no size. Fitting then would shrink the terminal to
    // nothing, so wait: the observer fires again when the panel is shown. A
    // pane tab in the background is hidden with `visibility` and keeps its size.
    const fitIfVisible = () => {
      if (element.clientWidth === 0 || element.clientHeight === 0) return;
      try {
        // Undefined while the renderer cannot measure a cell yet.
        if (!fit.proposeDimensions()) return;
        fit.fit();
      } catch {
        // The renderer is not ready yet; the next resize will fit.
        return;
      }
      if (fitted.current) return;
      // The first real size. xterm only reports a change, and this one may
      // happen to equal its 80 x 24 placeholder, so report it ourselves.
      fitted.current = true;
      callbacks.current.onResize(term.cols, term.rows);
    };
    fitIfVisible();
    let settle: ReturnType<typeof setTimeout> | null = null;
    const fitSoon = () => {
      // The first size is wanted at once: the process is waiting for it.
      if (!fitted.current) {
        fitIfVisible();
        return;
      }
      if (settle) clearTimeout(settle);
      settle = setTimeout(() => {
        settle = null;
        fitIfVisible();
      }, REFIT_MS);
    };
    fitNow.current = () => {
      if (settle) clearTimeout(settle);
      settle = null;
      fitIfVisible();
    };
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fitSoon);
    observer?.observe(element);

    // Cells are measured when the terminal opens. If the font arrives after
    // that, measure again: changing the family is what makes xterm do so. A
    // web font is only fetched once some text uses it, so for the first
    // terminal nothing may be loading yet: ask for the font by name.
    let disposed = false;
    const fonts = document.fonts;
    const family = tokens.fontFamily;
    const shorthand = `${FONT_SIZE}px ${family}`;
    let ready = true;
    try {
      ready = !fonts || !family || (fonts.status === "loaded" && fonts.check(shorthand));
    } catch {
      // A family the browser cannot parse: nothing to wait for.
    }
    if (fonts && family && !ready) {
      fonts
        .load(shorthand)
        .then(() => fonts.ready)
        .then(() => {
          if (disposed) return;
          term.options.fontFamily = `${family}, monospace`;
          fitIfVisible();
        })
        .catch(() => {});
    }

    const scheme = window.matchMedia?.("(prefers-color-scheme: light)");
    const retheme = () => {
      term.options.theme = readTokens(element).theme;
    };
    scheme?.addEventListener("change", retheme);

    return () => {
      disposed = true;
      if (settle) clearTimeout(settle);
      fitNow.current = () => {};
      scheme?.removeEventListener("change", retheme);
      observer?.disconnect();
      unwatchOption();
      for (const stop of touch) stop();
      for (const subscription of subscriptions) subscription.dispose();
      terminal.current = null;
      fitted.current = false;
      replaying.current = 0;
      term.dispose();
    };
  }, []);

  // xterm puts its own focusable textarea inside; the group gives it a name.
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset would restyle the terminal
    <div
      ref={container}
      className="tl-xterm"
      role="group"
      aria-label={label}
      // The palette has this key too: here it is the terminal's (`leftToText`).
      data-own-keys={isMac() ? CLEAR : undefined}
    />
  );
}
