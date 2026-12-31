/**
 * The only file that touches xterm.js. It draws a terminal and reports what
 * the user types; it knows nothing about the daemon. Tests mock this module,
 * because jsdom cannot lay out or draw a terminal.
 */
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { type ITheme, Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { type Ref, useEffect, useImperativeHandle, useRef } from "react";

export interface XtermHandle {
  /** Writes output from the process to the screen. */
  write(data: Uint8Array | string): void;
  /** Clears the screen and scrollback, ready for a full replay. */
  reset(): void;
  focus(): void;
  /**
   * Size in character cells, or null until the terminal has been laid out in
   * a visible panel. A terminal that was never shown has no size of its own
   * (only xterm's 80 x 24 placeholder), and must not impose one on the process.
   */
  size(): { cols: number; rows: number } | null;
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
}

function token(style: CSSStyleDeclaration, name: string): string | undefined {
  return style.getPropertyValue(name).trim() || undefined;
}

/** Colours and font from the design tokens, so the terminal follows the app theme. */
function readTokens(): { theme: ITheme; fontFamily: string | undefined } {
  const style = getComputedStyle(document.documentElement);
  return {
    fontFamily: token(style, "--font-mono"),
    theme: {
      background: token(style, "--bg"),
      foreground: token(style, "--text"),
      cursor: token(style, "--accent"),
      cursorAccent: token(style, "--bg"),
      selectionBackground: token(style, "--bg-active"),
      red: token(style, "--danger"),
      brightRed: token(style, "--danger"),
      green: token(style, "--ok"),
      brightGreen: token(style, "--ok"),
      yellow: token(style, "--warn"),
      brightYellow: token(style, "--warn"),
      brightBlack: token(style, "--text-faint"),
    },
  };
}

export function Xterm({ ref, label, onInput, onResize, onLink }: XtermProps) {
  const container = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null);
  /** True once the terminal has been fitted to a visible container. */
  const fitted = useRef(false);
  // The terminal is created once; it always calls the latest callbacks.
  const callbacks = useRef({ onInput, onResize, onLink });
  callbacks.current = { onInput, onResize, onLink };

  useImperativeHandle(
    ref,
    () => ({
      write: (data) => terminal.current?.write(data),
      reset: () => terminal.current?.reset(),
      focus: () => terminal.current?.focus(),
      size: () => {
        const current = terminal.current;
        return current && fitted.current ? { cols: current.cols, rows: current.rows } : null;
      },
    }),
    [],
  );

  useEffect(() => {
    const element = container.current;
    if (!element) return;

    const tokens = readTokens();
    const term = new Terminal({
      theme: tokens.theme,
      fontFamily: tokens.fontFamily,
      fontSize: 13,
      cursorBlink: true,
      scrollback: 10_000,
      macOptionIsMeta: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon((_event, url) => callbacks.current.onLink?.(url)));
    term.open(element);
    terminal.current = term;

    const encoder = new TextEncoder();
    const subscriptions = [
      term.onData((text) => callbacks.current.onInput(encoder.encode(text))),
      // Mouse reports and the like: one byte per character, not UTF-8.
      term.onBinary((text) =>
        callbacks.current.onInput(Uint8Array.from(text, (char) => char.charCodeAt(0) & 0xff)),
      ),
      term.onResize(({ cols, rows }) => {
        if (fitted.current) callbacks.current.onResize(cols, rows);
      }),
    ];

    // Panels are hidden with the `hidden` attribute, which gives the container
    // no size. Fitting then would shrink the terminal to nothing, so wait: the
    // observer fires again when the panel is shown.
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
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fitIfVisible);
    observer?.observe(element);

    const scheme = window.matchMedia?.("(prefers-color-scheme: light)");
    const retheme = () => {
      term.options.theme = readTokens().theme;
    };
    scheme?.addEventListener("change", retheme);

    return () => {
      scheme?.removeEventListener("change", retheme);
      observer?.disconnect();
      for (const subscription of subscriptions) subscription.dispose();
      terminal.current = null;
      fitted.current = false;
      term.dispose();
    };
  }, []);

  // xterm puts its own focusable textarea inside; the group gives it a name.
  // biome-ignore lint/a11y/useSemanticElements: a fieldset would restyle the terminal
  return <div ref={container} className="terminal-xterm" role="group" aria-label={label} />;
}
