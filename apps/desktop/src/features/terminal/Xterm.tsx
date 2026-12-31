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

/** A pane glides to a new size over many frames; the process is told once, when it settles. */
const REFIT_MS = 80;

export function Xterm({ ref, label, onInput, onResize, onLink }: XtermProps) {
  const container = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null);
  /** True once the terminal has been fitted to a visible container. */
  const fitted = useRef(false);
  const fitNow = useRef<() => void>(() => {});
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
      // Geist Mono 12.5px, as in the mocks. Their 1.5 line height is for
      // plain lines of text; a real terminal also draws boxes, which need
      // the rows to touch.
      fontSize: 12.5,
      lineHeight: 1.35,
      cursorBlink: true,
      cursorStyle: "block",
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
    // that, measure again: changing the family is what makes xterm do so.
    let disposed = false;
    const fonts = document.fonts;
    if (fonts && fonts.status !== "loaded" && tokens.fontFamily) {
      const family = tokens.fontFamily;
      fonts.ready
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
      for (const subscription of subscriptions) subscription.dispose();
      terminal.current = null;
      fitted.current = false;
      term.dispose();
    };
  }, []);

  // xterm puts its own focusable textarea inside; the group gives it a name.
  // biome-ignore lint/a11y/useSemanticElements: a fieldset would restyle the terminal
  return <div ref={container} className="tl-xterm" role="group" aria-label={label} />;
}
