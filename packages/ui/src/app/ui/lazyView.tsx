import {
  Component,
  type ComponentType,
  type LazyExoticComponent,
  lazy,
  type ReactNode,
  Suspense,
  useState,
} from "react";
import "./lazy-view.css";

/** Thrown in place of whatever the browser said when a view's code did not arrive. */
class LoadError extends Error {}

/** A view whose code is fetched when it is first shown. Drawn by `Lazy`. */
export interface LazySource<Props extends object> {
  /** Starts the sentence that says it failed: "The terminal". */
  name: string;
  request: () => LazyExoticComponent<ComponentType<Props>>;
  /**
   * The request that views opened from now on use. React keeps the outcome of
   * one, a failure too, so trying again takes a new one.
   */
  latest: LazyExoticComponent<ComponentType<Props>>;
}

export function lazySource<Props extends object>(
  name: string,
  load: () => Promise<ComponentType<Props>>,
): LazySource<Props> {
  const request = () =>
    lazy(async () => {
      try {
        return { default: await load() };
      } catch (error) {
        throw new LoadError(String(error), { cause: error });
      }
    });
  return { name, request, latest: request() };
}

/**
 * Draws a view of a `lazySource`. If its code cannot be fetched, or it stops
 * with an error, that is said in its own place, with a button to try again.
 * Without this the error reaches React's root, which takes the whole window
 * away.
 *
 * Trying again is not always enough. When a file that the view's code imports
 * failed, WebKit (the Mac and iPhone apps) remembers that until the page is
 * loaded again. So after a second failure the button reloads the window, which
 * comes back as it was (docs/ui-shell.md).
 */
export function Lazy<Props extends object>({
  source,
  props,
  fallback = null,
}: {
  source: LazySource<Props>;
  props: Props;
  fallback?: ReactNode;
}) {
  const [View, setView] = useState(() => source.latest);
  const [attempt, setAttempt] = useState(0);
  const retry = () => {
    if (source.latest === View) source.latest = source.request();
    setView(() => source.latest);
    setAttempt(attempt + 1);
  };
  return (
    <Boundary key={attempt} name={source.name} again={attempt > 0} onRetry={retry}>
      <Suspense fallback={fallback}>
        <View {...props} />
      </Suspense>
    </Boundary>
  );
}

interface BoundaryProps {
  name: string;
  /** It was tried again already. */
  again: boolean;
  onRetry: () => void;
  children: ReactNode;
}

class Boundary extends Component<BoundaryProps, { error: unknown; failed: boolean }> {
  state = { error: null as unknown, failed: false };

  static getDerivedStateFromError(error: unknown) {
    return { error, failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    const { name, again, onRetry } = this.props;
    const { error } = this.state;
    const missing = error instanceof LoadError;
    return (
      <div className="lv-failed" role="alert">
        <p>
          <strong>
            {name} {missing ? "could not be loaded." : "stopped working."}
          </strong>
          {/* What the browser says about a missing file helps nobody. */}
          {missing ? null : ` ${error instanceof Error ? error.message : String(error)}`}
          {again ? " Reloading the window may help. Your tabs and agents stay." : null}
        </p>
        <button
          type="button"
          className="ws-btn"
          onClick={again ? () => window.location.reload() : onRetry}
        >
          {again ? "Reload window" : "Try again"}
        </button>
      </div>
    );
  }
}
