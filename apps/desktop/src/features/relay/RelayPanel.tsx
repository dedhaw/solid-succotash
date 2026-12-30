import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { api } from "../../lib/daemon";
import { subscribe } from "../../lib/events";
import type { ConnectRequest, RelayState, RelayStatus } from "./types";
import "./relay.css";

const STATE_LABEL: Record<RelayState, string> = {
  disconnected: "Not connected",
  connecting: "Connecting…",
  connected: "Connected",
};

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isStatus(value: unknown): value is RelayStatus {
  return typeof value === "object" && value !== null && "state" in value;
}

/** Settings panel: connect this daemon to a relay so cloud agents can reach it. */
export function RelayPanel() {
  const urlId = useId();
  const secretId = useId();
  const secretHintId = useId();

  const [status, setStatus] = useState<RelayStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [relayUrl, setRelayUrl] = useState("");
  const [urlTouched, setUrlTouched] = useState(false);
  const [secret, setSecret] = useState("");
  const [copied, setCopied] = useState<"yes" | "failed" | null>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setStatus(await api<RelayStatus>("/api/relay/status"));
    } catch (error) {
      setLoadError(message(error));
    }
  }, []);

  useEffect(() => {
    void load();
    // The daemon publishes the full status on every change.
    return subscribe((event) => {
      if (event.kind === "status" && isStatus(event.payload)) setStatus(event.payload);
    }, "relay");
  }, [load]);

  // Until the user types, the field shows what the daemon remembers.
  const urlValue = urlTouched ? relayUrl : (status?.relay_url ?? "");

  // "Copied" is a brief confirmation, and stale once the URL changes.
  const publicUrl = status?.public_url ?? null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset when the URL changes
  useEffect(() => setCopied(null), [publicUrl]);

  async function connect(event: FormEvent) {
    event.preventDefault();
    const body: ConnectRequest = { relay_url: urlValue.trim() };
    // A blank secret means "use the one you already have".
    if (secret) body.secret = secret;
    setBusy(true);
    setActionError(null);
    try {
      setStatus(await api<RelayStatus>("/api/relay/connect", { method: "POST", body }));
      // The daemon holds it now; do not keep a copy in the page.
      setSecret("");
      setUrlTouched(false);
    } catch (error) {
      setActionError(message(error));
    } finally {
      setBusy(false);
    }
  }

  async function disconnect() {
    setBusy(true);
    setActionError(null);
    try {
      setStatus(await api<RelayStatus>("/api/relay/disconnect", { method: "POST" }));
    } catch (error) {
      setActionError(message(error));
    } finally {
      setBusy(false);
    }
  }

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied("yes");
    } catch {
      setCopied("failed");
    }
  }

  if (!status) {
    return (
      <section className="relay" aria-label="Relay">
        <h2>Relay</h2>
        {loadError ? (
          <>
            <p className="relay-error" role="alert">
              Could not load the relay status: {loadError}
            </p>
            <div className="relay-actions">
              <button type="button" className="relay-button" onClick={() => void load()}>
                Try again
              </button>
            </div>
          </>
        ) : (
          <p className="relay-muted" role="status">
            Loading…
          </p>
        )}
      </section>
    );
  }

  const active = status.state !== "disconnected";
  const connected = status.state === "connected";
  const example = publicUrl
    ? `curl -H "Authorization: Bearer $WORKSPACE_TOKEN" \\\n  ${publicUrl}/api/agents/sessions`
    : "";

  return (
    <section className="relay" aria-label="Relay">
      <h2>Relay</h2>
      <p className="relay-muted">
        Lets a cloud agent reach this machine without a VPN or an open port. The daemon dials out to
        a relay server you run; the agent sends ordinary HTTPS requests to the relay, which passes
        them through. Every request still needs the daemon's token.
      </p>

      <div>
        <p className="relay-state" role="status" data-state={status.state}>
          <span className="relay-dot" aria-hidden="true" />
          {STATE_LABEL[status.state]}
        </p>
        {status.last_error ? (
          <p className={connected ? "relay-muted" : "relay-error"}>
            {status.state === "connecting" ? "Retrying. Last problem: " : ""}
            {status.last_error}
          </p>
        ) : null}
      </div>

      <form className="relay-form" onSubmit={connect}>
        <div className="relay-field">
          <label htmlFor={urlId}>Relay URL</label>
          <input
            id={urlId}
            type="url"
            required
            placeholder="https://relay.example.com"
            autoComplete="off"
            spellCheck={false}
            value={urlValue}
            onChange={(event) => {
              setRelayUrl(event.target.value);
              setUrlTouched(true);
            }}
          />
        </div>
        <div className="relay-field">
          <label htmlFor={secretId}>Registration secret</label>
          <input
            id={secretId}
            type="password"
            autoComplete="off"
            aria-describedby={secretHintId}
            value={secret}
            onChange={(event) => setSecret(event.target.value)}
          />
          <span id={secretHintId} className="relay-hint">
            {status.secret_env
              ? `Read from the daemon's ${status.secret_env} environment variable. Type one here to use it instead.`
              : status.has_secret
                ? "The daemon is holding the secret you gave it. Leave this blank to reuse it."
                : "The relay's WORKSPACE_RELAY_SECRET. Kept in the daemon's memory, never saved to disk."}
          </span>
        </div>
        {status.insecure ? (
          <p className="relay-warning">
            This relay URL is plain HTTP on another machine: the secret and all traffic would cross
            the network unencrypted. Use an https:// URL unless the network itself is private.
          </p>
        ) : null}
        {actionError ? (
          <p className="relay-error" role="alert">
            {actionError}
          </p>
        ) : null}
        <div className="relay-actions">
          <button
            type="submit"
            className="relay-button primary"
            disabled={busy || !urlValue.trim()}
          >
            {active ? "Reconnect" : "Connect"}
          </button>
          <button
            type="button"
            className="relay-button"
            disabled={busy || !active}
            onClick={() => void disconnect()}
          >
            Disconnect
          </button>
        </div>
      </form>

      {connected && publicUrl ? (
        <div className="relay-card">
          <h3>URL for cloud agents</h3>
          <p className="relay-muted">
            Use this in place of the daemon's address. Treat it as private: it is half of what a
            caller needs, the daemon's token is the other half.
          </p>
          <div className="relay-url">
            <code>{publicUrl}</code>
            <button type="button" className="relay-button" onClick={() => void copy(publicUrl)}>
              Copy URL
            </button>
          </div>
          <span className="relay-hint" role="status">
            {copied === "yes" ? "Copied." : null}
            {copied === "failed" ? "Could not copy. Select the URL and copy it by hand." : null}
          </span>
          <h3>Example</h3>
          <pre className="relay-example">{example}</pre>
          <p className="relay-hint">
            Requests and responses only. Live terminal output and the event stream use WebSockets,
            which the relay does not carry yet.
          </p>
        </div>
      ) : null}
    </section>
  );
}
