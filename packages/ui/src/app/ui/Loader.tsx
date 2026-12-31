/**
 * The app's one loader, drawn from the app icon (design/loaders): the frog and
 * its golden-cut boxes. Use it wherever the app makes people wait; see
 * "Loading states" in docs/ui-shell.md for which size goes where.
 *
 * There are four drawings. Each size has its own unless `variant` names one:
 * - `boxes` (inline): the four boxes light up one after another, largest first.
 * - `froak` (block): the frog's face; its pupils glance from side to side and it blinks.
 * - `peek` (stage): the frog rises from behind the big box, waits, and sinks.
 * - `blink`: the frog behind the big box looks left, blinks, and looks right.
 *
 * The drawing is inline SVG with no `id`s (many can be on a page) and is
 * animated in CSS only (`loader.css`: transforms and opacity), so it keeps
 * moving while the JS thread is busy. It fades in after a short delay, so a
 * wait that ends quickly shows nothing at all.
 */
import "./loader.css";

export type LoaderSize = "inline" | "block" | "stage";
export type LoaderVariant = "boxes" | "blink" | "peek" | "froak";

/** Boxes and the face still read at 14px; the frog behind its box needs 24px or more. */
const VARIANT_BY_SIZE: Record<LoaderSize, LoaderVariant> = {
  inline: "boxes",
  block: "froak",
  stage: "peek",
};

/** The frog's two eyes: each blinks as a whole, and its pupil moves inside it. */
function Eyes() {
  return (
    <>
      <g className="ws-loader-eye">
        <ellipse className="ws-loader-white" cx="53.81" cy="28.95" rx="7.04" ry="8.59" />
        <rect
          className="ws-loader-pupil"
          x="49.45"
          y="27.47"
          width="8.73"
          height="3.94"
          rx="1.97"
        />
      </g>
      <g className="ws-loader-eye">
        <ellipse className="ws-loader-white" cx="75.98" cy="28.95" rx="7.04" ry="8.59" />
        <rect
          className="ws-loader-pupil"
          x="71.61"
          y="27.47"
          width="8.73"
          height="3.94"
          rx="1.97"
        />
      </g>
    </>
  );
}

function Boxes() {
  return (
    <>
      <rect className="ws-loader-box" x="42.09" y="31.2" width="45.61" height="45.61" rx="7.3" />
      <rect className="ws-loader-box" x="12.3" y="31.2" width="27.19" height="27.19" rx="5.44" />
      <rect className="ws-loader-box" x="12.3" y="60.99" width="15.81" height="15.81" rx="3.16" />
      <rect className="ws-loader-box" x="30.71" y="60.99" width="8.78" height="15.81" rx="2.6" />
    </>
  );
}

function Face() {
  return (
    <>
      <path
        className="ws-loader-frog"
        d="M44.37 51V27.4a9.44 9.44 0 0 1 18.88 0v2.5a1.64 1.64 0 0 0 3.28 0v-2.5a9.44 9.44 0 0 1 18.88 0V51a5.3 5.3 0 0 1-5.3 5.3H49.67a5.3 5.3 0 0 1-5.3-5.3z"
      />
      <Eyes />
      <path className="ws-loader-mouth" d="M57.5 47.2q7.4 -1.5 14.8 0" />
      <circle className="ws-loader-nose" cx="62.7" cy="40.6" r="1.15" />
      <circle className="ws-loader-nose" cx="67.1" cy="40.6" r="1.15" />
    </>
  );
}

/** The frog behind the big box, as on the icon: `blink` and `peek` differ only in what moves. */
function Behind() {
  return (
    <>
      <g className="ws-loader-frog">
        <rect x="12.3" y="31.2" width="27.19" height="27.19" rx="5.44" />
        <rect x="12.3" y="60.99" width="15.81" height="15.81" rx="3.16" />
        <rect x="30.71" y="60.99" width="8.78" height="4.43" rx="1.33" />
        <rect x="30.71" y="68.02" width="8.78" height="8.78" rx="2.11" />
      </g>
      {/* An inner <svg> cuts off what is outside it. It ends 2.6 above the big
          box, so the frog never touches the box and a gap of the surface shows
          between them, whatever the surface is. */}
      <svg x="38" y="0" width="56" height="47.01" viewBox="38 0 56 47.01" aria-hidden="true">
        <g className="ws-loader-rise">
          <path
            className="ws-loader-frog"
            d="M44.37 56.31V27.4a9.44 9.44 0 0 1 18.88 0v2.5a1.64 1.64 0 0 0 3.28 0v-2.5a9.44 9.44 0 0 1 18.88 0V56.31z"
          />
          <Eyes />
        </g>
      </svg>
      <rect className="ws-loader-big" x="42.09" y="49.61" width="45.61" height="27.19" rx="5.44" />
    </>
  );
}

/** The animated mark alone, for a busy button that already says what it is doing. */
export function LoaderMark({
  size = "inline",
  variant,
}: {
  size?: LoaderSize;
  /** Which drawing; by default the one for `size`. */
  variant?: LoaderVariant;
}) {
  const drawn = variant ?? VARIANT_BY_SIZE[size];
  return (
    <span className="ws-loader-mark" data-size={size} data-variant={drawn} aria-hidden="true">
      <svg
        viewBox={drawn === "froak" ? "40.1 12.3 49.6 49.6" : "0 0 100 100"}
        focusable="false"
        aria-hidden="true"
      >
        {drawn === "boxes" ? <Boxes /> : drawn === "froak" ? <Face /> : <Behind />}
      </svg>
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
  /** Which drawing; by default the one for `size` (boxes, froak, peek). `blink` and `peek` need 24px or more. */
  variant?: LoaderVariant;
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
  variant,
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
      <LoaderMark size={size} variant={variant} />
      <span className={hideLabel ? "sr-only" : "ws-loader-label"}>{label}</span>
    </Tag>
  );
}
