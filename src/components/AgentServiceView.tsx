import { useEffect, useMemo, useState } from "react";
import { getModelAdapter } from "../adapters/registry";
import type { ModelInfo } from "../adapters/types";
import { updateAgent, useStore, type Provider } from "../state/store";
import { errorText } from "../lib/http";
import { AlertIcon, CheckIcon, CopyIcon, XIcon } from "./Icons";
import { Field } from "./Field";
import { Switch } from "./Switch";

// Settings → Agent service: serve the local models to ACP clients on a port of its
// own, for this machine and, when switched on, the LAN, with an OpenAI-compatible endpoint
// beside it for other tools.

interface AgentStatus {
  /** The person's switch, which the daemon holds: off after every start. */
  on: boolean;
  running: boolean;
  /** The loopback OpenAI-compatible URL, for other tools on this machine. */
  url: string | null;
  /** The loopback ACP address. The LAN one is built from `lan.addresses` and `lan.port`. */
  acp: string | null;
  /** The TLS certificate's fingerprint, which a client pins. */
  fingerprint: string | null;
  /** What an ACP client on this machine runs to speak ACP over stdio. */
  command: { command: string; args: string[] } | null;
  serviceFile: string;
  name: string;
  /** Advertising `_model-harness._tcp` on the LAN. */
  mdns: boolean;
  error?: string;
  lan: { listening: boolean; host: string; port: number; addresses: string[] };
  clients: Client[];
  pairing: Pairing | null;
  /** The model on the GPU now: its id (file or folder name), and its path as the model menu knows it. */
  loaded: string | null;
  loadedPath: string | null;
  /** Agent requests in flight. */
  busy: number;
}

interface Client {
  id: string;
  name: string;
  machine?: string;
  createdAt: number;
  lastSeenAt?: number;
  /** The automatic "this machine" client, which can't be revoked. */
  local?: boolean;
}

interface Pairing {
  code: string;
  expiresAt: number;
}

type Listing = { state: "loading" } | { state: "ok"; models: ModelInfo[] } | { state: "error"; message: string };

const POLL_MS = 2000;
const LOCAL_ADAPTERS = ["llamacpp", "freetoken"];
const DEFAULT_PORT = 8742;
/** Where an ACP client on this machine finds the service: server/acp-stdio.ts reads the same path. */
const ACP_PATH = "/agent/v1/acp";

/** The daemon's view of the service, refreshed every couple of seconds while the tab is open. */
function useAgentStatus() {
  const [status, setStatus] = useState<AgentStatus | null>(null);
  const [error, setError] = useState("");

  const refresh = async () => {
    try {
      const res = await fetch("/api/agent/status");
      if (!res.ok) throw new Error(await errorText(res));
      setStatus(await res.json());
      setError("");
    } catch (e) {
      setError(`The daemon didn't answer: ${(e as Error).message}`);
    }
  };

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, []);

  return { status, error, refresh };
}

/** Lists each local provider's models once, the way the model menu does. */
function useLocalListings(providers: Provider[]) {
  const [listings, setListings] = useState<Record<string, Listing>>({});
  useEffect(() => {
    const controller = new AbortController();
    for (const p of providers) {
      const adapter = getModelAdapter(p.adapter);
      if (!adapter) continue;
      setListings((l) => ({ ...l, [p.id]: l[p.id]?.state === "ok" ? l[p.id] : { state: "loading" } }));
      adapter
        .listModels(p.settings, controller.signal)
        .then((models) => setListings((l) => ({ ...l, [p.id]: { state: "ok", models } })))
        .catch((e: Error) => {
          if (!controller.signal.aborted) setListings((l) => ({ ...l, [p.id]: { state: "error", message: e.message } }));
        });
    }
    return () => controller.abort();
  }, [providers]);
  return listings;
}

/** "just now", "3 min ago", "2 h ago", "5 days ago". */
function ago(at: number) {
  const minutes = Math.floor((Date.now() - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "yesterday" : `${days} days ago`;
}

/** Copies `text`, and shows a tick for a moment. */
function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="agent-copy"
      title="Copy"
      aria-label={label}
      onClick={() => void navigator.clipboard.writeText(text).then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1400);
      })}
    >
      {copied ? <CheckIcon size={15} /> : <CopyIcon size={15} />}
    </button>
  );
}

/** The certificate fingerprint, which the other side must see too. */
function Fingerprint({ fingerprint, title, note }: { fingerprint: string; title?: string; note: string }) {
  return (
    <div className="agent-fingerprint">
      {title && <span>{title}</span>}
      <div className="agent-fingerprint-row">
        <code>{fingerprint}</code>
        <CopyButton text={fingerprint} label="Copy fingerprint" />
      </div>
      <small>{note}</small>
    </div>
  );
}

function ServiceSwitch({ status, error, refresh }: { status: AgentStatus | null; error: string; refresh: () => Promise<void> }) {
  // What the person just set, until the daemon's status says so too.
  const [pending, setPending] = useState<boolean | null>(null);
  const [failed, setFailed] = useState("");
  const enabled = pending ?? !!status?.on;
  const running = !!status?.running;
  const state = !enabled ? "stopped" : running ? "running" : status?.error ? "stopped" : "starting";
  const loaded = status?.loaded;

  // On and off go to the daemon, never into the saved settings, so the service starts off every time.
  const toggle = async (on: boolean) => {
    setPending(on);
    setFailed("");
    try {
      const res = await fetch(`/api/agent/${on ? "on" : "off"}`, { method: "POST" });
      if (!res.ok) throw new Error(await errorText(res));
      await refresh();
    } catch (e) {
      setFailed((e as Error).message);
    } finally {
      setPending(null);
    }
  };

  return (
    <>
      <Field label="Agent service" control={<Switch on={enabled} label="Agent service" onChange={(on) => void toggle(on)} />} />
      {(status || !error) && (
        <div className="agent-status">
          <span className={`service-dot is-${state}`} aria-hidden="true" />
          {!enabled ? (
            <span>Off</span>
          ) : running ? (
            <span>
              Running
              {loaded && <>, {loaded} loaded</>}
              {!!status!.busy && <>, {status!.busy} request{status!.busy === 1 ? "" : "s"} in flight</>}
            </span>
          ) : status?.error ? (
            <span className="is-error"><AlertIcon size={15} />{status.error}</span>
          ) : (
            <span>Starting</span>
          )}
        </div>
      )}
      {(failed || error) && <p className="test-result is-error"><AlertIcon size={15} />{failed || error}</p>}
    </>
  );
}

function SameMachine({ status }: { status: AgentStatus | null }) {
  const command = status?.command ? [status.command.command, ...status.command.args].join(" ") : null;
  return (
    <section className="agent-section">
      <h4>Same machine</h4>
      <p className="muted">An ACP client on this machine finds the service through this file, and starts the agent with this command.</p>
      <div className="agent-command">
        <dl>
          <dt>Service file</dt>
          <dd><code>{status?.serviceFile ?? "~/.model-harness/agent-service.json"}</code></dd>
          <dt>Command</dt>
          <dd>{command ? <code>{command}</code> : <span className="muted">Known once the service is running.</span>}</dd>
        </dl>
      </div>
      {status?.url && (
        <p className="agent-endpoint">
          <span>Also serves an OpenAI-compatible endpoint for other tools at</span>
          <code>{status.url}</code>
        </p>
      )}
    </section>
  );
}

/** One model with a checkbox: checked, clients may use it. */
function ModelRow({ provider, model, loaded }: { provider: Provider; model: ModelInfo; loaded: boolean }) {
  const exposed = useStore((s) => s.agent.exposed);
  const on = exposed.some((e) => e.providerId === provider.id && e.model === model.id);
  const downloading = !!model.download;
  const toggle = (checked: boolean) =>
    updateAgent({
      exposed: checked
        ? [...exposed, { providerId: provider.id, model: model.id }]
        : exposed.filter((e) => !(e.providerId === provider.id && e.model === model.id)),
    });
  return (
    <label className={`agent-model ${on ? "is-on" : ""} ${downloading ? "is-disabled" : ""}`}>
      <input type="checkbox" checked={on} disabled={downloading} onChange={(e) => toggle(e.target.checked)} />
      <span className="agent-model-name">{model.label ?? model.id}</span>
      {loaded && <span className="agent-model-loaded">Loaded</span>}
      {/* The adapter writes "17.2 GB · MoE" for the model menu; this tab writes lists out. */}
      <span className="picker-item-detail">{downloading ? "downloading" : model.detail?.replace(" · ", ", ")}</span>
    </label>
  );
}

function ExposedModels({ status }: { status: AgentStatus | null }) {
  const providers = useStore((s) => s.providers);
  const exposed = useStore((s) => s.agent.exposed);
  // The providers the model menu lists local files for: llama-server's and FreeToken's.
  // Memoised, since a new array each render would list the models again every time.
  const local = useMemo(() => providers.filter((p) => LOCAL_ADAPTERS.includes(p.adapter)), [providers]);
  const listings = useLocalListings(local);
  const count = exposed.length;

  return (
    <section className="agent-section">
      <h4>
        Exposed models
        <span className="agent-count">{count ? `${count} exposed` : "none exposed"}</span>
      </h4>
      <p className="muted">Clients may only run the models ticked here. The rest of this machine stays private.</p>
      {local.length === 0 && <p className="muted">No local providers. Add a Local GGUF or FreeToken provider first.</p>}
      {local.map((p) => {
        const listing = listings[p.id];
        return (
          <div key={p.id} className="agent-models">
            {local.length > 1 && <h5>{p.name}</h5>}
            {(!listing || listing.state === "loading") && <p className="muted shimmer">Looking for models</p>}
            {listing?.state === "error" && <p className="test-result is-error"><AlertIcon size={15} />{listing.message}</p>}
            {listing?.state === "ok" && listing.models.length === 0 && <p className="muted">No models found.</p>}
            {listing?.state === "ok" && listing.models.map((m) => (
              <ModelRow key={m.id} provider={p} model={m} loaded={status?.loadedPath === m.id} />
            ))}
          </div>
        );
      })}
    </section>
  );
}

function OtherMachines({ status }: { status: AgentStatus | null }) {
  const lan = useStore((s) => s.agent.lan);
  const name = useStore((s) => s.agent.name);
  const setLan = (change: Partial<typeof lan>) => updateAgent({ lan: { ...lan, ...change } });
  const addresses = status?.lan.addresses ?? [];

  return (
    <section className="agent-section">
      <h4>Other machines</h4>
      <Field label="Serve the network" control={<Switch on={lan.enabled} label="Serve the network" onChange={(on) => setLan({ enabled: on })} />} />
      <div className="field-row">
        <Field label="Port">
          <input
            type="number"
            min={1}
            max={65535}
            value={lan.port || ""}
            onChange={(e) => setLan({ port: Math.floor(Number(e.target.value)) || 0 })}
            onBlur={() => {
              if (lan.port < 1 || lan.port > 65535) setLan({ port: DEFAULT_PORT });
            }}
          />
        </Field>
        <Field label="Name" hint="What other machines see this one as.">
          <input placeholder="hostname" value={name} spellCheck={false} onChange={(e) => updateAgent({ name: e.target.value })} />
        </Field>
      </div>
      {lan.enabled && status?.lan.listening && (
        <>
          <div className="agent-advertised">
            <span className={`service-dot ${status.mdns ? "is-running" : ""}`} aria-hidden="true" />
            {status.mdns ? (
              <span>Advertised on the network as <strong>{status.name}</strong></span>
            ) : (
              <span>Not advertised on the network. Enter an address by hand on the other machine.</span>
            )}
          </div>
          {addresses.length > 0 && (
            <div className="agent-addresses">
              <span className="muted">On another machine, enter one of these:</span>
              {addresses.map((a) => <code key={a}>{`wss://${a}:${status.lan.port}${ACP_PATH}`}</code>)}
            </div>
          )}
          {status.fingerprint && (
            <Fingerprint fingerprint={status.fingerprint} title="Certificate fingerprint" note="The client shows the fingerprint it sees; they must match." />
          )}
          <p className="test-result is-warning">
            <AlertIcon size={15} />
            Anyone holding a pairing code or a paired client's token can run the exposed models on this machine. Revoke a client below to stop it.
          </p>
        </>
      )}
      {lan.enabled && status && !status.lan.listening && status.running && <p className="muted">Not on the network yet. The service applies the change once this saves.</p>}
    </section>
  );
}

function ClientRow({ client, onRevoke }: { client: Client; onRevoke: (id: string) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  // "laptop, paired yesterday, last seen 12 min ago", or "Paired 3 days ago, last seen just now"
  // with no machine. A machine's name is written as it is.
  const paired = `${client.machine ? "p" : "P"}aired ${ago(client.createdAt)}`;
  const seen = client.lastSeenAt ? `last seen ${ago(client.lastSeenAt)}` : "never seen";
  const text = [client.machine, paired, seen].filter(Boolean).join(", ");
  return (
    <div className="agent-client">
      <div className="agent-client-text">
        <strong>{client.name}{client.local && <span className="agent-client-local">This machine</span>}</strong>
        <span>{text}</span>
      </div>
      {!client.local && (
        <button
          type="button"
          className="button is-ghost is-danger"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            await onRevoke(client.id).finally(() => setBusy(false));
          }}
        >
          {busy ? "Revoking" : "Revoke"}
        </button>
      )}
    </div>
  );
}

/** The pairing code, big, with how long it has left. */
function PairCode({ pairing, fingerprint, onCancel }: { pairing: Pairing; fingerprint: string | null; onCancel: () => void }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, []);
  const left = Math.max(0, Math.ceil((pairing.expiresAt - now) / 1000));
  const clock = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
  return (
    <div className="agent-pair">
      <div className="agent-pair-code" aria-label={`Pairing code ${pairing.code.split("").join(" ")}`}>
        {pairing.code.slice(0, 3)}<span className="agent-pair-gap" />{pairing.code.slice(3)}
      </div>
      <div className="agent-pair-text">
        <span>Enter this code on the other machine. It works for the next <strong>{clock}</strong>.</span>
        <button type="button" className="button is-ghost" onClick={onCancel}>
          <XIcon size={14} />
          Cancel
        </button>
      </div>
      {fingerprint && <Fingerprint fingerprint={fingerprint} note="Compare this with the fingerprint the client shows before you accept." />}
    </div>
  );
}

function PairedClients({ status, refresh }: { status: AgentStatus | null; refresh: () => Promise<void> }) {
  const enabled = !!status?.on;
  // The code this page asked for, until status catches up or it runs out.
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [, setTick] = useState(0);

  // The daemon's code wins once it's there; ours covers the moment before the next poll.
  const live = status?.pairing ?? pairing;
  const current = live && live.expiresAt > Date.now() ? live : null;

  useEffect(() => {
    if (!current) return;
    // Re-render when the code runs out, so it goes away without waiting for a poll.
    const timer = setTimeout(() => setTick((t) => t + 1), current.expiresAt - Date.now() + 50);
    return () => clearTimeout(timer);
  }, [current]);

  const call = async (path: string, method: string) => {
    const res = await fetch(path, { method });
    if (!res.ok) throw new Error(await errorText(res));
    return res;
  };

  const pair = async () => {
    setBusy(true);
    setError("");
    try {
      const res = await call("/api/agent/pair-code", "POST");
      setPairing(await res.json());
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    setPairing(null);
    setError("");
    try {
      await call("/api/agent/pair-code", "DELETE");
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const revoke = async (id: string) => {
    setError("");
    try {
      await call(`/api/agent/clients/${encodeURIComponent(id)}`, "DELETE");
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const clients = status?.clients ?? [];

  return (
    <section className="agent-section">
      <h4>
        Paired clients
        {!current && (
          <button type="button" className="button" disabled={busy || !enabled} title={enabled ? undefined : "Switch the service on first."} onClick={() => void pair()}>
            {busy ? "Making a code" : "Pair a client"}
          </button>
        )}
      </h4>
      {current && <PairCode pairing={current} fingerprint={status?.fingerprint ?? null} onCancel={() => void cancel()} />}
      {error && <p className="test-result is-error"><AlertIcon size={15} />{error}</p>}
      {clients.length === 0 && <p className="muted">No clients yet. Pair one, and it shows here.</p>}
      {clients.length > 0 && (
        <div className="agent-clients">
          {clients.map((c) => <ClientRow key={c.id} client={c} onRevoke={revoke} />)}
        </div>
      )}
    </section>
  );
}

export function AgentServiceView() {
  const { status, error, refresh } = useAgentStatus();
  return (
    <div className="general-settings agent-settings">
      <ServiceSwitch status={status} error={error} refresh={refresh} />
      <SameMachine status={status} />
      <ExposedModels status={status} />
      <OtherMachines status={status} />
      <PairedClients status={status} refresh={refresh} />
    </div>
  );
}
