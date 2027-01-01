import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { useShell } from "../../app/store";
import {
  api,
  type DaemonTarget,
  embeddedDaemon,
  getDaemon,
  onDaemonChange,
  resetDaemon,
  setDaemon,
} from "../../lib/daemon";
import type { FeatureModule } from "../types";
import { isLoopbackUrl } from "./address";
import { Background, useRefresh } from "./Background";
import {
  checkMachine,
  forgetMachine,
  hasChosenDaemon,
  hostLabel,
  loadMachines,
  normaliseUrl,
  type SavedMachine,
  saveMachine,
} from "./machines";
import "./network.css";
import { Loader, LoaderMark } from "../../app/ui/Loader";
import { PairAddresses } from "./PairCode";
import type { Peer, PeersResponse, ProviderStatus, SelfInfo } from "./types";

function useDaemonTarget(): DaemonTarget {
  const [target, setTarget] = useState(getDaemon);
  useEffect(() => {
    setTarget(getDaemon());
    return onDaemonChange(setTarget);
  }, []);
  return target;
}

/**
 * True once the app is known to have a daemon of its own (the desktop app).
 * False while asking, and in a browser tab or on a phone.
 */
function useHasEmbeddedDaemon(): boolean {
  const [found, setFound] = useState(false);
  useEffect(() => {
    let cancelled = false;
    embeddedDaemon().then((embedded) => {
      if (!cancelled) setFound(embedded !== null);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return found;
}

type Attempt = { state: "idle" } | { state: "checking" } | { state: "failed"; message: string };

/**
 * Checks a machine and, if it is a Workspace daemon that accepts the token,
 * points the app at it and remembers it.
 */
function useConnect(onSaved: (machines: SavedMachine[]) => void) {
  const [attempt, setAttempt] = useState<Attempt>({ state: "idle" });
  const connect = useCallback(
    async (machine: SavedMachine): Promise<boolean> => {
      setAttempt({ state: "checking" });
      const result = await checkMachine(machine.url, machine.token);
      if (!result.ok) {
        setAttempt({ state: "failed", message: result.message });
        return false;
      }
      onSaved(saveMachine(machine));
      setDaemon({ url: machine.url, token: machine.token || undefined });
      setAttempt({ state: "idle" });
      return true;
    },
    [onSaved],
  );
  return { attempt, connect };
}

function AttemptMessage({ attempt }: { attempt: Attempt }) {
  if (attempt.state === "failed") {
    return (
      <p className="net-error" role="alert">
        {attempt.message}
      </p>
    );
  }
  return null;
}

function peerUrl(peer: Peer): string | null {
  if (peer.workspace) return peer.workspace.url;
  const address = peer.addresses[0];
  return address ? normaliseUrl(address) : null;
}

function PeerRow({
  peer,
  target,
  saved,
  onSaved,
}: {
  peer: Peer;
  target: DaemonTarget;
  saved: SavedMachine[];
  onSaved: (machines: SavedMachine[]) => void;
}) {
  const url = peerUrl(peer);
  const known = saved.find((machine) => machine.url === url);
  const [open, setOpen] = useState(false);
  const [token, setToken] = useState(known?.token ?? "");
  const { attempt, connect } = useConnect(onSaved);
  const tokenId = useId();
  const connected = url !== null && url === target.url;
  const runsWorkspace = peer.workspace?.workspace === true;
  // Asked, and no Workspace daemon answered: connecting will most likely fail.
  const notFound = peer.online && peer.workspace !== null && !runsWorkspace;
  // The full name the mesh gives the machine; two machines with look-alike
  // short names differ here.
  const meshName = peer.dns_name && peer.dns_name !== peer.name ? peer.dns_name : null;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!url) return;
    if (await connect({ name: known?.name ?? peer.name, url, token: token.trim() })) setOpen(false);
  };

  return (
    <li className="net-row">
      <div className="net-row-main">
        <span className="net-name">{peer.name}</span>
        <span className="net-meta">
          {[meshName, peer.addresses[0] ?? "address unknown", peer.os].filter(Boolean).join(" · ")}
        </span>
      </div>
      <div className="net-row-side">
        {runsWorkspace ? (
          <span className="net-badge net-badge-ok">Runs Workspace</span>
        ) : !peer.online ? (
          <span className="net-badge">Offline</span>
        ) : peer.workspace ? (
          <span className="net-badge">Workspace not found</span>
        ) : null}
        {connected ? (
          <span className="net-badge net-badge-ok">Connected</span>
        ) : url ? (
          <button
            type="button"
            className={notFound ? "net-button net-button-quiet" : "net-button"}
            aria-expanded={open}
            aria-label={notFound ? `Try ${peer.name} anyway` : `Connect to ${peer.name}`}
            onClick={() => setOpen(!open)}
          >
            {notFound ? "Try anyway" : "Connect"}
          </button>
        ) : null}
      </div>
      {notFound && !connected ? (
        <p className="net-note net-row-note">
          No Workspace daemon answered on port {peer.workspace?.port}. Start <code>workspaced</code>{" "}
          on that machine to use it from here.
        </p>
      ) : null}
      {open && url ? (
        <form className="net-inline-form" onSubmit={submit} aria-label={`Token for ${peer.name}`}>
          <label htmlFor={tokenId}>Token for {peer.name}</label>
          <input
            id={tokenId}
            type="password"
            autoComplete="off"
            value={token}
            onChange={(event) => setToken(event.target.value)}
          />
          <button
            type="submit"
            className="net-button net-button-primary"
            disabled={attempt.state === "checking"}
          >
            {attempt.state === "checking" ? <LoaderMark /> : null}
            {attempt.state === "checking" ? "Checking…" : "Connect"}
          </button>
          <AttemptMessage attempt={attempt} />
        </form>
      ) : null}
    </li>
  );
}

function ProviderGroup({
  provider,
  peers,
  target,
  saved,
  onSaved,
}: {
  provider: ProviderStatus;
  peers: Peer[];
  target: DaemonTarget;
  saved: SavedMachine[];
  onSaved: (machines: SavedMachine[]) => void;
}) {
  const headingId = useId();
  return (
    <section className="net-group" aria-labelledby={headingId}>
      <h4 id={headingId}>
        {provider.name}
        {provider.running ? null : <span className="net-meta"> · not connected</span>}
      </h4>
      {provider.detail ? <p className="net-note">{provider.detail}</p> : null}
      {provider.running && peers.length === 0 ? (
        <p className="net-note">No other machines on this network yet.</p>
      ) : null}
      {peers.length > 0 ? (
        <ul className="net-list">
          {peers.map((peer) => (
            <PeerRow
              key={`${peer.name}/${peer.addresses[0] ?? ""}`}
              peer={peer}
              target={target}
              saved={saved}
              onSaved={onSaved}
            />
          ))}
        </ul>
      ) : null}
    </section>
  );
}

type Discovery =
  | { state: "loading" }
  | { state: "error"; message: string }
  | { state: "ready"; data: PeersResponse };

function Discovered({
  discovery,
  target,
  saved,
  onSaved,
}: {
  discovery: Discovery;
  target: DaemonTarget;
  saved: SavedMachine[];
  onSaved: (machines: SavedMachine[]) => void;
}) {
  if (discovery.state === "loading") {
    return (
      <p className="net-note">
        <Loader size="inline" label="Looking for machines…" />
      </p>
    );
  }
  if (discovery.state === "error") {
    return (
      <p className="net-note" role="status">
        Could not look for machines: {discovery.message} You can still connect to an address below.
      </p>
    );
  }
  const { providers, peers } = discovery.data;
  const installed = providers.filter((provider) => provider.installed);
  const missing = providers.filter((provider) => !provider.installed);
  return (
    <>
      {installed.length === 0 ? (
        <p className="net-note">
          No mesh network was found on the connected machine. Workspace can list machines on
          Tailscale, Headscale, ZeroTier and NetBird. With plain WireGuard or any other network,
          connect to an address below.
        </p>
      ) : null}
      {installed.map((provider) => (
        <ProviderGroup
          key={provider.id}
          provider={provider}
          peers={peers.filter((peer) => peer.provider === provider.id)}
          target={target}
          saved={saved}
          onSaved={onSaved}
        />
      ))}
      {installed.length > 0 && missing.length > 0 ? (
        <p className="net-note">
          Not installed: {missing.map((provider) => provider.name).join(", ")}.
        </p>
      ) : null}
    </>
  );
}

function ThisMachine({ info, embedded }: { info: SelfInfo | null; embedded: boolean }) {
  if (!info) return null;
  const reachable = info.addresses.filter((address) => address.reachable);
  const first = info.addresses[0];
  if (reachable.length > 0) {
    return (
      <div className="net-self">
        <p className="net-note">
          To use <strong>{info.hostname}</strong> from another device, enter one of these addresses
          there, with the token its daemon was started with:
        </p>
        <PairAddresses urls={reachable.map((address) => address.url)} />
      </div>
    );
  }
  if (first) {
    // The built-in daemon uses a random port, so do not suggest it.
    const port = embedded ? null : `--port ${info.port}`;
    return (
      <p className="net-note">
        <strong>{info.hostname}</strong> is on a mesh network, but{" "}
        {embedded ? "the daemon built into this app" : "this daemon"} only answers on the machine
        itself. To reach it from another device, run this there and keep it running:{" "}
        <code className="net-command">
          workspaced <span>--host {first.address}</span> {port ? <span>{port}</span> : null}
          {port ? " " : null}
          <span>--token &lt;a-long-secret&gt;</span>
        </code>
      </p>
    );
  }
  return (
    <p className="net-note">
      <strong>{info.hostname}</strong> is not on a mesh network that Workspace can see.
    </p>
  );
}

function SavedMachines({
  saved,
  target,
  onSaved,
}: {
  saved: SavedMachine[];
  target: DaemonTarget;
  onSaved: (machines: SavedMachine[]) => void;
}) {
  const { attempt, connect } = useConnect(onSaved);
  if (saved.length === 0) {
    return <p className="net-note">Machines you connect to are remembered here.</p>;
  }
  return (
    <>
      <ul className="net-list" aria-label="Saved machines">
        {saved.map((machine) => (
          <li key={machine.url} className="net-row">
            <div className="net-row-main">
              <span className="net-name">{machine.name}</span>
              <span className="net-meta">{machine.url}</span>
            </div>
            <div className="net-row-side">
              {machine.url === target.url ? (
                <span className="net-badge net-badge-ok">Connected</span>
              ) : (
                <button
                  type="button"
                  className="net-button"
                  aria-label={`Connect to ${machine.name}`}
                  disabled={attempt.state === "checking"}
                  onClick={() => connect(machine)}
                >
                  Connect
                </button>
              )}
              <button
                type="button"
                className="net-button net-button-quiet"
                aria-label={`Forget ${machine.name}`}
                onClick={() => onSaved(forgetMachine(machine.url))}
              >
                Forget
              </button>
            </div>
          </li>
        ))}
      </ul>
      {attempt.state === "checking" ? (
        <p className="net-note">
          <Loader size="inline" label="Checking…" />
        </p>
      ) : null}
      <AttemptMessage attempt={attempt} />
    </>
  );
}

function ManualConnect({ onSaved }: { onSaved: (machines: SavedMachine[]) => void }) {
  const [address, setAddress] = useState("");
  const [token, setToken] = useState("");
  const [name, setName] = useState("");
  const [invalid, setInvalid] = useState(false);
  const { attempt, connect } = useConnect(onSaved);
  const addressId = useId();
  const tokenId = useId();
  const nameId = useId();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const url = normaliseUrl(address);
    setInvalid(url === null);
    if (url === null) return;
    const done = await connect({
      name: name.trim() || hostLabel(url),
      url,
      token: token.trim(),
    });
    if (done) {
      setAddress("");
      setToken("");
      setName("");
    }
  };

  return (
    <form className="net-form" onSubmit={submit} aria-label="Connect to an address">
      <div className="net-field">
        <label htmlFor={addressId}>Address</label>
        <input
          id={addressId}
          type="text"
          inputMode="url"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          placeholder="100.64.0.2 or http://my-machine:7433"
          value={address}
          onChange={(event) => setAddress(event.target.value)}
          required
        />
      </div>
      <div className="net-field">
        <label htmlFor={tokenId}>Token</label>
        <input
          id={tokenId}
          type="password"
          autoComplete="off"
          value={token}
          onChange={(event) => setToken(event.target.value)}
        />
      </div>
      <div className="net-field">
        <label htmlFor={nameId}>Name (optional)</label>
        <input
          id={nameId}
          type="text"
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </div>
      <div className="net-form-actions">
        <button
          type="submit"
          className="net-button net-button-primary"
          disabled={attempt.state === "checking"}
        >
          {attempt.state === "checking" ? <LoaderMark /> : null}
          {attempt.state === "checking" ? "Checking…" : "Connect"}
        </button>
      </div>
      {invalid ? (
        <p className="net-error" role="alert">
          That does not look like an address. Use an IP address, a host name or a full URL.
        </p>
      ) : (
        <AttemptMessage attempt={attempt} />
      )}
    </form>
  );
}

function errorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

function Panel() {
  const target = useDaemonTarget();
  const status = useShell((state) => state.daemonStatus);
  const [saved, setSaved] = useState(loadMachines);
  // A pairing link can add one while this page is open.
  // biome-ignore lint/correctness/useExhaustiveDependencies: read again after switching machine.
  useEffect(() => setSaved(loadMachines()), [target.url]);
  const [discovery, setDiscovery] = useState<Discovery>({ state: "loading" });
  const [info, setInfo] = useState<SelfInfo | null>(null);
  const [round, setRound] = useState(0);
  // The "Refresh machines" command, which cannot reach `round` from outside.
  const asked = useRefresh((state) => state.round);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `round` and `asked` re-run the search on Refresh, `target.url` after switching machine.
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setDiscovery({ state: "loading" });
    setInfo(null);
    api<PeersResponse>("/api/network/peers", { query: { probe: true }, signal })
      .then((data) => {
        if (signal.aborted) return;
        // An older or different daemon may answer with something else.
        if (Array.isArray(data?.providers) && Array.isArray(data?.peers)) {
          setDiscovery({ state: "ready", data });
        } else {
          setDiscovery({
            state: "error",
            message: "the connected machine gave an unexpected answer.",
          });
        }
      })
      .catch((error: unknown) => {
        if (!signal.aborted) setDiscovery({ state: "error", message: errorMessage(error) });
      });
    api<SelfInfo>("/api/network/self", { signal })
      .then((data) => {
        if (!signal.aborted && typeof data?.hostname === "string" && Array.isArray(data.addresses))
          setInfo(data);
      })
      // The addresses are a hint; the panel works without them.
      .catch(() => {});
    return () => controller.abort();
  }, [target.url, round, asked]);

  const hasEmbedded = useHasEmbeddedDaemon();
  const local = !target.embedded && isLoopbackUrl(target.url);
  const savedName = saved.find((machine) => machine.url === target.url)?.name;
  const statusLabel = { connecting: "Connecting", online: "Connected", offline: "Not reachable" }[
    status
  ];

  return (
    <div className="net">
      <h2>Machines</h2>
      <p className="net-lead">
        Workspace runs on a daemon. Connect this app to the daemon on another machine to work with
        its worktrees, agents and terminals.
      </p>

      <section className="net-section" aria-label="Connected machine">
        <h3>Connected to</h3>
        <div className="net-row net-current">
          <div className="net-row-main">
            <span className="net-name">
              {target.embedded
                ? "This Mac"
                : (savedName ?? info?.hostname ?? hostLabel(target.url))}
            </span>
            <span className="net-meta">
              {target.embedded ? "Built-in daemon · " : local ? "Local daemon · " : ""}
              {target.url}
            </span>
          </div>
          <div className="net-row-side">
            <span className={`net-badge ${status === "online" ? "net-badge-ok" : ""}`}>
              {statusLabel}
            </span>
            {target.embedded ? null : hasEmbedded ? (
              <button type="button" className="net-button" onClick={() => resetDaemon()}>
                Back to this Mac
              </button>
            ) : // No daemon of its own to go back to (a browser tab, a phone):
            // all that can be undone is the choice of machine.
            hasChosenDaemon() ? (
              <button type="button" className="net-button" onClick={() => resetDaemon()}>
                Disconnect
              </button>
            ) : null}
          </div>
        </div>
        <ThisMachine info={info} embedded={target.embedded === true} />
      </section>

      <section className="net-section" aria-label="Saved machines">
        <h3>Saved machines</h3>
        <SavedMachines saved={saved} target={target} onSaved={setSaved} />
      </section>

      <section className="net-section" aria-label="Machines on your network">
        <div className="net-section-head">
          <h3>On your network</h3>
          <button
            type="button"
            className="net-button net-button-quiet"
            disabled={discovery.state === "loading"}
            onClick={() => setRound(round + 1)}
          >
            Refresh
          </button>
        </div>
        <Discovered discovery={discovery} target={target} saved={saved} onSaved={setSaved} />
      </section>

      <section className="net-section" aria-label="Connect to an address">
        <h3>Connect to an address</h3>
        <p className="net-note">
          Works with any address this device can reach: a mesh VPN address, a WireGuard peer, or a
          machine on the same network.
        </p>
        <ManualConnect onSaved={setSaved} />
      </section>
    </div>
  );
}

const feature: FeatureModule = {
  id: "network",
  title: "Machines",
  area: "settings",
  order: 10,
  Panel,
  Background,
};

export default feature;
