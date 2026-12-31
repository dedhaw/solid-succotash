import { type FormEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import { api, DaemonError, getDaemon, onDaemonChange } from "../../lib/daemon";
import { subscribe } from "../../lib/events";
import type { ConnectRequest, RelayState, RelayStatus } from "./types";
import "./relay.css";
import { Loader } from "../../app/ui/Loader";

const STATE_LABEL: Record<RelayState, string> = {
  disconnected: "Not connected",
  connecting: "Connecting…",
  connected: "Connected",
};

/** Stands in for the token until the user asks to see it. */
const MASKED_TOKEN = "•".repeat(12);

const COPIED: Record<CopyTarget, string> = {
  url: "Copied the URL.",
  token: "Copied the token.",
  command: "Copied the command, with the token in it.",
};

type CopyTarget = "url" | "token" | "command";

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
  const ownId = useId();
  const ownHintId = useId();

  const [status, setStatus] = useState<RelayStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [relayUrl, setRelayUrl] = useState("");
  const [urlTouched, setUrlTouched] = useState(false);
  const [secret, setSecret] = useState("");
  // Where the daemon reaches itself. Null until it could not: the address this
  // app uses for it nearly always works there too.
  const [ownAddress, setOwnAddress] = useState<string | null>(null);
  const [copied, setCopied] = useState<{ what: CopyTarget; ok: boolean } | null>(null);
  const [daemon, setDaemonTarget] = useState(getDaemon);
  const [revealed, setRevealed] = useState(false);

  // Counts status events, so a response can tell that one overtook it.
  const eventsSeen = useRef(0);

  /**
   * Shows the status a request returns, unless a status event arrived while
   * the request was in flight. The event may be the newer of the two (a relay
   * that refuses the connection does so before `connect` has even answered),
   * and the daemon sends no further event until something changes again. So
   * the response is dropped and the status asked for afresh.
   */
  const settle = useCallback(async (request: () => Promise<RelayStatus>) => {
    let ask = request;
    for (let attempt = 0; ; attempt++) {
      const seen = eventsSeen.current;
      const next = await ask();
      if (eventsSeen.current === seen || attempt === 3) {
        setStatus(next);
        return;
      }
      ask = () => api<RelayStatus>("/api/relay/status");
    }
  }, []);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      await settle(() => api<RelayStatus>("/api/relay/status"));
    } catch (error) {
      setLoadError(message(error));
    }
  }, [settle]);

  useEffect(() => {
    void load();
    // The daemon publishes the full status on every change.
    const unsubscribe = subscribe((event) => {
      if (event.kind !== "status" || !isStatus(event.payload)) return;
      eventsSeen.current += 1;
      setStatus(event.payload);
    }, "relay");
    // Changes made while the event stream was down were never delivered.
    const unsubscribeOpen = subscribe((event) => {
      if (event.kind === "open") void load();
    }, "connection");
    return () => {
      unsubscribe();
      unsubscribeOpen();
    };
  }, [load]);

  useEffect(
    () =>
      onDaemonChange((next) => {
        setDaemonTarget(next);
        setOwnAddress(null);
      }),
    [],
  );

  // Until the user types, the field shows what the daemon remembers.
  const urlValue = urlTouched ? relayUrl : (status?.relay_url ?? "");

  // "Copied" is a brief confirmation, and stale once the URL or token changes.
  // A token is only ever on screen because the user just asked for it.
  const publicUrl = status?.public_url ?? null;
  const token = daemon.token || null;
  const connected = status?.state === "connected";
  // While rendering, not in an effect: that runs after the change is on screen,
  // so it would show a new token first, and undo a click that came in between.
  const [drawn, setDrawn] = useState({ publicUrl, token, connected });
  if (drawn.publicUrl !== publicUrl || drawn.token !== token || drawn.connected !== connected) {
    setDrawn({ publicUrl, token, connected });
    setCopied(null);
    setRevealed(false);
  }

  async function connect(event: FormEvent) {
    event.preventDefault();
    const body: ConnectRequest = { relay_url: urlValue.trim() };
    // A blank secret means "use the one you already have".
    if (secret) body.secret = secret;
    if (ownAddress?.trim()) body.local_url = ownAddress.trim();
    setBusy(true);
    setActionError(null);
    try {
      await settle(() => api<RelayStatus>("/api/relay/connect", { method: "POST", body }));
      // The daemon holds it now; do not keep a copy in the page.
      setSecret("");
      setUrlTouched(false);
    } catch (error) {
      if (error instanceof DaemonError && error.code === "own_address") {
        setOwnAddress((typed) => typed ?? status?.local_url ?? "");
      }
      setActionError(message(error));
    } finally {
      setBusy(false);
    }
  }

  async function disconnect() {
    setBusy(true);
    setActionError(null);
    try {
      await settle(() => api<RelayStatus>("/api/relay/disconnect", { method: "POST" }));
    } catch (error) {
      setActionError(message(error));
    } finally {
      setBusy(false);
    }
  }

  async function copy(what: CopyTarget, text: string) {
    try {
      // Missing altogether on a page served over plain HTTP.
      await navigator.clipboard.writeText(text);
      setCopied({ what, ok: true });
    } catch {
      setCopied({ what, ok: false });
      // Put it on screen so it can be selected and copied by hand.
      if (what !== "url") setRevealed(true);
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
          <p className="relay-muted">
            <Loader size="inline" label="Loading…" />
          </p>
        )}
      </section>
    );
  }

  const active = status.state !== "disconnected";
  // With a token the example is the real command; without one it names the
  // variable the daemon was started with.
  const example = (bearer: string) =>
    `curl -H "Authorization: Bearer ${bearer}" \\\n  ${publicUrl}/api/agents/sessions`;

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
                ? "The daemon is holding the last secret you gave it. Leave this blank to reuse it, or type another to replace it."
                : "The relay's WORKSPACE_RELAY_SECRET. Kept in the daemon's memory, never saved to disk."}
          </span>
        </div>
        {ownAddress !== null ? (
          <div className="relay-field">
            <label htmlFor={ownId}>The daemon's own address</label>
            <input
              id={ownId}
              type="url"
              placeholder="http://127.0.0.1:7433"
              autoComplete="off"
              spellCheck={false}
              aria-describedby={ownHintId}
              value={ownAddress}
              onChange={(event) => setOwnAddress(event.target.value)}
            />
            <span id={ownHintId} className="relay-hint">
              The address the daemon listens on, as its own machine sees it. Leave this blank to use
              the address this app has for it.
            </span>
          </div>
        ) : null}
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
          <h3>What a cloud agent needs</h3>
          <p className="relay-muted">
            Two things: this URL, used in place of the daemon's address, and the daemon's token,
            sent with every request. Treat both as private.
          </p>
          <h4>URL for cloud agents</h4>
          <div className="relay-url">
            <code>{publicUrl}</code>
            <button
              type="button"
              className="relay-button"
              onClick={() => void copy("url", publicUrl)}
            >
              Copy URL
            </button>
          </div>
          <h4>Daemon token</h4>
          {token ? (
            <div className="relay-url">
              <code data-testid="relay-token">{revealed ? token : MASKED_TOKEN}</code>
              <button
                type="button"
                className="relay-button"
                aria-pressed={revealed}
                onClick={() => setRevealed(!revealed)}
              >
                {revealed ? "Hide token" : "Reveal token"}
              </button>
              <button
                type="button"
                className="relay-button"
                onClick={() => void copy("token", token)}
              >
                Copy token
              </button>
            </div>
          ) : (
            <p className="relay-muted">
              This app was not given the daemon's token. It is the one the daemon shows when it
              starts, or the WORKSPACE_TOKEN it was given.
            </p>
          )}
          {daemon.embedded ? (
            <p className="relay-warning">
              This is the daemon built into the desktop app. Every time the app restarts it gets a
              new token and drops this relay connection, so you have to connect again here and give
              the agent the new token. For a token that stays the same, run the headless daemon
              (workspaced) with WORKSPACE_TOKEN set and connect that one.
            </p>
          ) : null}
          <h4>Example</h4>
          <pre className="relay-example">
            {example(token ? (revealed ? token : MASKED_TOKEN) : "$WORKSPACE_TOKEN")}
          </pre>
          {token ? (
            <div className="relay-actions">
              <button
                type="button"
                className="relay-button"
                onClick={() => void copy("command", example(token))}
              >
                Copy command
              </button>
            </div>
          ) : null}
          <span className={copied?.ok === false ? "relay-error" : "relay-hint"} role="status">
            {copied?.ok ? COPIED[copied.what] : null}
            {copied?.ok === false
              ? copied.what === "url"
                ? "Could not copy. Select the URL and copy it by hand."
                : "Could not copy. The token is now shown: select it and copy it by hand."
              : null}
          </span>
          <p className="relay-hint">
            Requests and responses only. Live terminal output and the event stream use WebSockets,
            which the relay does not carry yet.
          </p>
        </div>
      ) : null}
    </section>
  );
}
