import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { LoaderMark } from "../../app/ui/Loader";
import { setDaemon } from "../../lib/daemon";
import { focusForTyping } from "../../lib/touch";
import { rememberMachine } from "../network/machines";
import { checkDaemon, isPhoneApp } from "./connect";
import { ScanButton } from "./Scanner";

export interface ConnectFormProps {
  initialAddress?: string;
  initialToken?: string;
  /** Called after the daemon passed its checks and the app now points at it. */
  onConnected?: (url: string) => void;
  /** Shows a second button when given. */
  onCancel?: () => void;
  cancelLabel?: string;
  /** Put the cursor in the address field when the form appears, unless that opens a keyboard. */
  focusOnMount?: boolean;
}

/**
 * Address + token. Nothing is saved until the daemon at that address has
 * answered its health check and accepted the token.
 */
export function ConnectForm({
  initialAddress = "",
  initialToken = "",
  onConnected,
  onCancel,
  cancelLabel = "Cancel",
  focusOnMount = false,
}: ConnectFormProps) {
  const id = useId();
  const [address, setAddress] = useState(initialAddress);
  const [token, setToken] = useState(initialToken);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const addressInput = useRef<HTMLInputElement>(null);
  const alert = useRef<HTMLParagraphElement>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    if (focusOnMount) focusForTyping(addressInput.current);
    return () => {
      alive.current = false;
    };
  }, [focusOnMount]);

  // On a phone it appears where the keyboard still covers the form.
  useEffect(() => {
    if (error) alert.current?.scrollIntoView?.({ block: "nearest" });
  }, [error]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (checking) return;
    if (!address.trim()) {
      setError("Enter the address of the machine running the daemon.");
      addressInput.current?.focus();
      return;
    }
    setChecking(true);
    setError(null);
    const secret = token.trim();
    const result = await checkDaemon(address, secret);
    if (!alive.current) return;
    setChecking(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    // On a phone this form is how one gets to a machine. The Mac has the Machines page for it.
    if (isPhoneApp()) rememberMachine(result.url, secret);
    setDaemon({ url: result.url, token: secret || undefined });
    onConnected?.(result.url);
  };

  return (
    <form className="connect-form" onSubmit={submit} noValidate>
      <ScanButton />
      <label htmlFor={`${id}-address`}>Address</label>
      <input
        id={`${id}-address`}
        ref={addressInput}
        type="text"
        inputMode="url"
        autoCapitalize="none"
        autoCorrect="off"
        autoComplete="off"
        spellCheck={false}
        placeholder="100.64.0.2:7433"
        value={address}
        onChange={(event) => setAddress(event.target.value)}
        aria-describedby={`${id}-address-hint`}
      />
      <p id={`${id}-address-hint`} className="connect-hint">
        The machine's VPN address or name. Port 7433 is assumed if you leave it out.
      </p>

      <label htmlFor={`${id}-token`}>Token</label>
      <input
        id={`${id}-token`}
        type="password"
        autoCapitalize="none"
        autoCorrect="off"
        autoComplete="off"
        spellCheck={false}
        value={token}
        onChange={(event) => setToken(event.target.value)}
        aria-describedby={`${id}-token-hint`}
      />
      <p id={`${id}-token-hint`} className="connect-hint">
        The token the daemon was started with.
      </p>

      {error ? (
        <p ref={alert} className="connect-error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="connect-actions">
        <button type="submit" className="connect-primary" disabled={checking}>
          {checking ? <LoaderMark /> : null}
          {checking ? "Checking…" : "Connect"}
        </button>
        {onCancel ? (
          <button type="button" className="connect-secondary" onClick={onCancel}>
            {cancelLabel}
          </button>
        ) : null}
      </div>
    </form>
  );
}
