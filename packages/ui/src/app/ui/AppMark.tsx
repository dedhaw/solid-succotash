/**
 * The app's mark: a frog looking over the largest of four boxes cut by the
 * golden ratio (design/icon). It has no letters. See "The app's mark" in
 * docs/ui-shell.md for where it is shown.
 *
 * Drawn inline, with its six colours as custom properties in `app-mark.css`,
 * so one drawing follows the app's colour scheme. There are no `id`s in it:
 * several may be on a page.
 */
import "./app-mark.css";

/** At this size and below the two smallest boxes are drawn as one (design/icon, the `-small` files). */
const SMALL_PX = 32;

export interface AppMarkProps {
  /** Width and height in px. */
  size?: number;
  /** Draws the rounded square behind it, as on the app icon. Without it the frog and boxes sit on the surface. */
  tile?: boolean;
  /**
   * What to call it when it stands alone, for screen readers. Without one the
   * mark is decoration and hidden from them.
   */
  title?: string;
  className?: string;
}

export function AppMark({ size = 64, tile = false, title, className }: AppMarkProps) {
  return (
    <svg
      className={className ? `ws-mark ${className}` : "ws-mark"}
      viewBox="0 0 100 100"
      width={size}
      height={size}
      data-tile={tile || undefined}
      focusable="false"
      role={title ? "img" : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
    >
      {tile ? <rect className="ws-mark-tile" width="100" height="100" rx="22.5" /> : null}
      <g className="ws-mark-box">
        <rect x="12.3" y="31.2" width="27.19" height="27.19" rx="5.44" />
        <rect x="12.3" y="60.99" width="15.81" height="15.81" rx="3.16" />
        {size <= SMALL_PX ? (
          <rect x="30.71" y="60.99" width="8.78" height="15.81" rx="2.63" />
        ) : (
          <>
            <rect x="30.71" y="60.99" width="8.78" height="4.43" rx="1.33" />
            <rect x="30.71" y="68.02" width="8.78" height="8.78" rx="2.11" />
          </>
        )}
      </g>
      {/* The frog ends 2.6 short of the big box all round, where the icon files
          paint a stroke in the tile's colour: cut out, it also works with no tile. */}
      <g className="ws-mark-head">
        <path
          className="ws-mark-frog"
          d="M44.37 47.66V27.4a9.44 9.44 0 0 1 18.88 0v2.5a1.64 1.64 0 0 0 3.28 0v-2.5a9.44 9.44 0 0 1 18.88 0V47.66A8.04 8.04 0 0 0 82.26 47.01H47.53A8.04 8.04 0 0 0 44.37 47.66z"
        />
        <g className="ws-mark-eye">
          <ellipse cx="53.81" cy="28.95" rx="7.04" ry="8.59" />
          <ellipse cx="75.98" cy="28.95" rx="7.04" ry="8.59" />
        </g>
        <g className="ws-mark-pupil">
          <rect x="49.45" y="27.47" width="8.73" height="3.94" rx="1.97" />
          <rect x="71.61" y="27.47" width="8.73" height="3.94" rx="1.97" />
        </g>
      </g>
      <rect className="ws-mark-big" x="42.09" y="49.61" width="45.61" height="27.19" rx="5.44" />
    </svg>
  );
}
