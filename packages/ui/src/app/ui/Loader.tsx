/**
 * The app's one loader: a trunk with three branches that grow out of it one
 * after another and draw back in. Use it wherever the app makes people wait;
 * see "Loading states" in docs/ui-shell.md for which size goes where.
 *
 * It is drawn and animated in CSS only (`loader.css`: transforms and opacity),
 * so it keeps moving while the JS thread is busy. It fades in after a short
 * delay, so a wait that ends quickly shows nothing at all.
 */
import "./loader.css";

export type LoaderSize = "inline" | "block" | "stage";

/** The animated mark alone, for a busy button that already says what it is doing. */
export function LoaderMark({ size = "inline" }: { size?: LoaderSize }) {
  return (
    <span className="ws-loader-mark" data-size={size} aria-hidden="true">
      <span className="ws-loader-trunk" />
      <span className="ws-loader-branch" />
      <span className="ws-loader-branch" />
      <span className="ws-loader-branch" />
    </span>
  );
}

export interface LoaderProps {
  /**
   * `inline`: 14px, in a line of text or a row. `block`: 24px, centred in a
   * pane or a list that has not loaded. `stage`: 40px, for a wait that takes
   * over the main stage ("Opening solid-succotash…").
   */
  size?: LoaderSize;
  /** What is being waited for, as a sentence: "Loading agents…". Always given; read to screen readers. */
  label: string;
  /** Keeps the label for screen readers only. */
  hideLabel?: boolean;
  /** Shows at once instead of after the short delay: for a wait that is already known to be long. */
  immediate?: boolean;
  /** Fills its nearest positioned ancestor and sits in the middle of it: for a pane whose content has not come yet. */
  fill?: boolean;
  className?: string;
}

export function Loader({
  size = "block",
  label,
  hideLabel = false,
  immediate = false,
  fill = false,
  className,
}: LoaderProps) {
  const Tag = size === "inline" ? "span" : "div";
  return (
    <Tag
      className={className ? `ws-loader ${className}` : "ws-loader"}
      data-size={size}
      data-immediate={immediate || undefined}
      data-fill={fill || undefined}
      role="status"
      aria-live="polite"
    >
      <LoaderMark size={size} />
      <span className={hideLabel ? "sr-only" : "ws-loader-label"}>{label}</span>
    </Tag>
  );
}
