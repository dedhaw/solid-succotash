import { useEffect, useRef, useState } from "react";
import { tryNow } from "./connection";

/** Asks a daemon that does not answer at once, instead of at the next try. */
export function TryNow({ className }: { className?: string }) {
  const [trying, setTrying] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return (
    <button
      type="button"
      className={className}
      aria-disabled={trying}
      onClick={() => {
        if (trying) return;
        setTrying(true);
        void tryNow().finally(() => {
          if (mounted.current) setTrying(false);
        });
      }}
    >
      {trying ? "Trying…" : "Try now"}
    </button>
  );
}
