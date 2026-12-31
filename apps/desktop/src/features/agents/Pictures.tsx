/**
 * The pictures of a message, small: in the text bar (each with a button that
 * takes it out), in a queued message and in the reader's bubble. A press on
 * one shows it large.
 */
import { ImageOff, X } from "lucide-react";
import { type CSSProperties, memo, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { readImage } from "./files";
import type { MessageImage } from "./messageImages";
import "./pictures.css";

/** The daemon reads a file by a folder and a path in it. */
export function splitPath(path: string): { root: string; name: string } {
  const at = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return { root: path.slice(0, at) || "/", name: path.slice(at + 1) };
}

/** The picture as an address to draw. Null: not here yet. "gone": the daemon does not have it. */
function usePicture(path: string, wanted: boolean): string | "gone" | null {
  const [found, setFound] = useState<{ path: string; url: string } | null>(null);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    let made: string | null = null;
    const { root, name } = splitPath(path);
    readImage(root, name).then(
      (blob) => {
        if (!live) return;
        made = URL.createObjectURL(blob);
        setFound({ path, url: made });
      },
      () => {
        if (live) setFound({ path, url: "gone" });
      },
    );
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [path, wanted]);
  return found?.path === path ? found.url : null;
}

/** Shows one picture as large as the window allows, until Escape or a press. */
function PictureView({ url, name, onClose }: { url: string; name: string; onClose: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const before = document.activeElement;
    button.current?.focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => {
      // Escape here does not also stop the agent. Tab has nowhere else to go.
      if (event.key !== "Escape" && event.key !== "Tab") return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") close.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      if (before instanceof HTMLElement && before.isConnected) {
        before.focus({ preventScroll: true });
      }
    };
  }, []);
  return createPortal(
    // biome-ignore lint/a11y/noStaticElementInteractions: a press beside the picture closes it, as Escape and the button do
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape is handled on the window
    <div className="ag-pic-view" onClick={onClose}>
      <div className="ag-pic-large" role="dialog" aria-modal="true" aria-label={name}>
        <img src={url} alt={name} />
      </div>
      <button ref={button} type="button" className="ag-pic-close" aria-label="Close picture">
        <X size={16} aria-hidden="true" />
      </button>
    </div>,
    document.body,
  );
}

function Picture({ image, onRemove }: { image: MessageImage; onRemove?: () => void }) {
  const box = useRef<HTMLSpanElement>(null);
  // A long transcript asks only for the pictures that are near the screen.
  const [near, setNear] = useState(typeof IntersectionObserver !== "function");
  useEffect(() => {
    if (near || !box.current) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true);
      },
      { rootMargin: "400px" },
    );
    observer.observe(box.current);
    return () => observer.disconnect();
  }, [near]);
  const url = usePicture(image.path, near);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  // Its shape is known before it is here, so nothing moves when it comes.
  const shape: CSSProperties =
    image.width && image.height ? { aspectRatio: `${image.width} / ${image.height}` } : {};
  return (
    <span className="ag-pic" ref={box}>
      {url === "gone" ? (
        <span className="ag-pic-gone" title={`${image.name} is no longer there`}>
          <ImageOff size={14} aria-hidden="true" />
          <span>{image.name}</span>
          <span className="ag-pic-hidden"> is no longer there</span>
        </span>
      ) : (
        <button
          type="button"
          className="ag-pic-show"
          style={shape}
          aria-label={`Show picture: ${image.name}`}
          title={image.name}
          disabled={url === null}
          onClick={() => setOpen(true)}
        >
          {url ? <img src={url} alt="" draggable={false} /> : null}
        </button>
      )}
      {onRemove ? (
        <button
          type="button"
          className="ag-pic-x"
          aria-label={`Remove picture: ${image.name}`}
          title="Take it out of the message"
          onClick={onRemove}
        >
          <X size={11} aria-hidden="true" />
        </button>
      ) : null}
      {open && url && url !== "gone" ? (
        <PictureView url={url} name={image.name} onClose={close} />
      ) : null}
    </span>
  );
}

export interface PicturesProps {
  images: readonly MessageImage[];
  /** `bar`: small squares in the text bar. `said`: larger, each in its own shape. */
  look: "bar" | "said";
  /** Takes one out, by its place in the list. */
  onRemove?: (index: number) => void;
}

export const Pictures = memo(function Pictures({ images, look, onRemove }: PicturesProps) {
  if (images.length === 0) return null;
  // The same picture can be in a message twice: the second is told apart by
  // that, so that taking another one out does not load it again.
  const times = new Map<string, number>();
  return (
    // biome-ignore lint/a11y/useSemanticElements: a few pictures, not a form's fields
    <div className="ag-pics" data-look={look} role="group" aria-label="Pictures">
      {images.map((image, index) => {
        const nth = times.get(image.path) ?? 0;
        times.set(image.path, nth + 1);
        return (
          <Picture
            key={`${image.path}:${nth}`}
            image={image}
            {...(onRemove ? { onRemove: () => onRemove(index) } : {})}
          />
        );
      })}
    </div>
  );
});
