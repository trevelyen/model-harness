// The agent service: the local models served to ACP clients and other tools on a
// port of their own, so coding agents can run on them. Its main surface is ACP (server/acp.ts) over a
// WebSocket at /agent/v1/acp; an OpenAI-compatible chat/completions route sits
// beside it. Same machine by default (plain ws on 127.0.0.1), other machines when
// Settings → Agent service allows it, and then everything is TLS with this
// machine's own certificate (server/tls.ts), whose fingerprint clients pin at
// pairing. Every request carries a paired client's token, and nothing under /api/
// (files, shell, chats, the proxy) is reachable here, on any interface.
// The protocol is docs/agent-service.md.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { writeFileSync } from "node:fs";
import { chmod, mkdir } from "node:fs/promises";
import type { Socket } from "node:net";
import { hostname, networkInterfaces } from "node:os";
import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import {
  describeModel, ensureLocal, localModelId, localModelInfo, readContextWindow, readJson, runningLocal, sendJson, stopLocalIfAgentOnly,
  type Engine, type LocalServer,
} from "./api.ts";
import { AcpConnection, flushSessionsSync, type AgentHost } from "./acp.ts";
import { agentSettings, HOME_DIR, ownJson, readState, type AgentSettings } from "./data.ts";
import type { ReasoningSupport } from "./gguf.ts";
import { certificateFingerprint, ensureCertificate } from "./tls.ts";
import { acceptWebSocket, refuseUpgrade, type WebSocketConnection } from "./ws.ts";
import { advertise, stopAdvertising } from "./mdns.ts";

const PREFIX = "/agent/v1/";
const ACP_PATH = `${PREFIX}acp`;
const PAIR_PATH = `${PREFIX}pair`;
const API_VERSION = 1;
const AGENT_VERSION = "0.1.0";
// What an ACP client on this machine spawns as the agent: the stdio bridge beside this file.
const BRIDGE = join(dirname(fileURLToPath(import.meta.url)), "acp-stdio.ts");
const PAIR_CODE_MS = 2 * 60_000;
const PAIR_FAILS_A_MINUTE = 5;
// The paired clients and their token hashes, and the file clients on this machine read.
const CLIENTS_FILE = join(HOME_DIR, "agent.json");
const SERVICE_FILE = join(HOME_DIR, "agent-service.json");
const LOCAL_CLIENT = "local";

interface Client {
  id: string;
  name: string;
  machine?: string;
  /** sha256 of the bearer token, hex. The token itself is given out once, at pairing. */
  tokenHash: string;
  createdAt: number;
  lastSeenAt?: number;
  /** The automatic client for this machine, whose token is in agent-service.json. */
  local?: boolean;
}

interface Clients {
  serverId: string;
  clients: Client[];
}

/** An exposed model, as the models endpoint lists it. */
export interface ExposedModel {
  id: string;
  path: string;
  providerId: string;
  engine: Engine;
  settings: Record<string, string>;
}

let clients: Clients | null = null;
let settings: AgentSettings | null = null;
// The person's switch. Held here and nowhere else: every daemon start begins off, whatever
// data/state.json or the backup say, and only POST /api/agent/on turns it on (the person's rule).
let on = false;
let server: Server | ReturnType<typeof createSecureServer> | null = null;
let listening: { host: string; port: number; secure: boolean } | null = null;
let listenError: string | undefined;
// The ACP connections open now, and their sockets, so switching off ends every client session.
const connections = new Set<WebSocketConnection>();
const sockets = new Set<Socket>();
// The service file as last written, so the daemon's exit can mark it off in one synchronous write.
let lastServiceFile: Record<string, unknown> | null = null;
// Whether the mDNS advertisement is out, which the settings page shows.
let advertising = false;
let pairing: { code: string; expiresAt: number } | null = null;
// Failed pairing attempts by remote address, for the lockout.
const pairFails = new Map<string, number[]>();
// Requests being answered, so a model swap waits for them.
let inFlight = 0;
let idleListeners: (() => void)[] = [];
// Loads happen one at a time, so two requests for different models never swap under each other.
let loads: Promise<unknown> = Promise.resolve();

const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const newToken = () => randomBytes(32).toString("base64url");

function serverName() {
  return settings?.name.trim() || hostname();
}

/** Where the service answers, as a client on this machine reaches it; null while it's off. */
function serviceUrls() {
  if (!listening) return { http: null, acp: null };
  const base = `127.0.0.1:${listening.port}`;
  return {
    http: `${listening.secure ? "https" : "http"}://${base}${PREFIX.slice(0, -1)}`,
    acp: `${listening.secure ? "wss" : "ws"}://${base}${ACP_PATH}`,
  };
}

const fingerprintField = () => (listening?.secure ? `sha256:${certificateFingerprint()}` : null);
const bridgeCommand = () => ({ command: "node", args: [BRIDGE] });

/** This machine's addresses on the network, for the settings page and the service file. */
function lanAddresses() {
  const found: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const info of list ?? []) if (info.family === "IPv4" && !info.internal) found.push(info.address);
  }
  return found;
}

async function loadClients(): Promise<Clients> {
  if (clients) return clients;
  const saved = (await ownJson.read(CLIENTS_FILE)) as Partial<Clients> | null;
  clients = {
    serverId: typeof saved?.serverId === "string" ? saved.serverId : randomUUID(),
    clients: Array.isArray(saved?.clients) ? saved.clients.filter((c): c is Client => !!c && typeof c.id === "string" && typeof c.tokenHash === "string") : [],
  };
  return clients;
}

async function saveClients() {
  if (!clients) return;
  await mkdir(HOME_DIR, { recursive: true });
  await ownJson.write(CLIENTS_FILE, clients);
  await chmod(CLIENTS_FILE, 0o600).catch(() => {});
}

/**
 * The client for this machine, paired by itself: its token lives in
 * agent-service.json, which only this user can read. A missing or stale file
 * (data wiped, or the file deleted) gets a fresh token.
 */
async function ensureLocalClient(): Promise<string> {
  const all = await loadClients();
  const file = (await ownJson.read(SERVICE_FILE)) as { token?: unknown } | null;
  const existing = all.clients.find((c) => c.id === LOCAL_CLIENT);
  const token = typeof file?.token === "string" ? file.token : undefined;
  if (existing && token && hash(token) === existing.tokenHash) return token;
  const fresh = newToken();
  const client: Client = { id: LOCAL_CLIENT, name: "This machine", tokenHash: hash(fresh), createdAt: existing?.createdAt ?? Date.now(), local: true };
  all.clients = [client, ...all.clients.filter((c) => c.id !== LOCAL_CLIENT)];
  await saveClients();
  return fresh;
}

/**
 * The file a client on this machine reads to find the service: where it listens,
 * the local client's token, and what it serves. Rewritten whenever any of that changes.
 */
async function writeServiceFile(localToken: string) {
  const all = await loadClients();
  const models = on ? (await exposedModels()).map((m) => m.id) : [];
  const urls = serviceUrls();
  await mkdir(HOME_DIR, { recursive: true });
  lastServiceFile = {
    service: "model-harness",
    version: API_VERSION,
    server: { id: all.serverId, name: serverName() },
    // The ACP WebSocket, and the HTTP routes beside it (pair, health, models, chat/completions).
    url: urls.acp,
    http: urls.http,
    token: localToken,
    fingerprint: fingerprintField(),
    command: bridgeCommand(),
    lan: listening && settings?.lan.enabled ? { host: listening.host, port: listening.port, addresses: lanAddresses() } : null,
    models,
    updatedAt: Date.now(),
  };
  await ownJson.write(SERVICE_FILE, lastServiceFile);
  await chmod(SERVICE_FILE, 0o600).catch(() => {});
}

/** The service file with the service off: `url` null is how the bridge knows. */
function serviceFileOff() {
  return { ...lastServiceFile, url: null, http: null, fingerprint: null, lan: null, models: [], updatedAt: Date.now() };
}

/** The models Settings → Agent service exposes, with the provider settings that run each. */
async function exposedModels(): Promise<ExposedModel[]> {
  if (!settings) return [];
  const state = (await readState()) as { providers?: { id: string; adapter: string; settings?: Record<string, string> }[] } | null;
  const providers = new Map((state?.providers ?? []).map((p) => [p.id, p]));
  const found: ExposedModel[] = [];
  for (const { providerId, model } of settings.exposed) {
    const provider = providers.get(providerId);
    if (!provider || (provider.adapter !== "llamacpp" && provider.adapter !== "freetoken")) continue;
    const id = localModelId(model);
    // Two files with one name would answer to the same id; the first one listed wins.
    if (found.some((m) => m.id === id)) continue;
    found.push({ id, path: model, providerId, engine: provider.adapter === "freetoken" ? "freetoken" : "llama", settings: provider.settings ?? {} });
  }
  return found;
}

/**
 * The person's switch. On starts the listener the settings ask for. Off closes it, ends
 * every client session, stops the mDNS announcement and unloads a model that only agent
 * clients were using; a model the page's own chats use stays loaded.
 */
export async function setAgentOn(value: boolean) {
  on = value;
  await applyAgentSettings();
  if (!on) stopLocalIfAgentOnly();
}

/** Starts the listener the settings ask for while the switch is on, or stops it, and rewrites the service file. */
export async function applyAgentSettings() {
  settings = await agentSettings();
  // Other machines means TLS, on every interface at once; this machine alone means plain ws on loopback.
  const want = on ? { host: settings.lan.enabled ? settings.lan.host || "0.0.0.0" : "127.0.0.1", port: settings.lan.port, secure: settings.lan.enabled } : null;
  const same = !!want === !!listening && (!want || (want.host === listening!.host && want.port === listening!.port && want.secure === listening!.secure));
  if (!same) {
    await stopListening();
    listenError = undefined;
    if (want) {
      try {
        await listen(want.host, want.port, want.secure);
      } catch (error) {
        listenError = `Could not listen on ${want.host}:${want.port}: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`;
        console.error(`Agent service: ${listenError}`);
      }
    }
  }
  const local = await ensureLocalClient();
  await writeServiceFile(local);
  // Other machines find this one over mDNS while the LAN listener is up; same-machine-only needs none.
  if (listening?.secure) {
    advertise({ name: serverName(), port: listening.port, txt: { v: "1", id: (await loadClients()).serverId, fp: certificateFingerprint() ?? "", acp: ACP_PATH, pair: PAIR_PATH } });
    advertising = true;
  } else {
    stopAdvertising();
    advertising = false;
  }
}

async function listen(host: string, port: number, secure: boolean) {
  const certificate = secure ? await ensureCertificate() : null;
  await new Promise<void>((resolve, reject) => {
    const onRequest = (req: IncomingMessage, res: ServerResponse) => void handleAgent(req, res);
    const s = certificate ? createSecureServer({ cert: certificate.cert, key: certificate.key }, onRequest) : createServer(onRequest);
    // An agent's tool call can be minutes long between requests; keep its connection, as the daemon does.
    s.keepAliveTimeout = 10 * 60_000;
    s.headersTimeout = s.keepAliveTimeout + 1000;
    s.on("upgrade", (req, socket, head) => void upgradeAcp(req, socket as Socket, head));
    s.once("error", reject);
    s.listen(port, host, () => {
      s.off("error", reject);
      s.on("error", (error) => console.error(`Agent service: ${error.message}`));
      server = s;
      listening = { host, port, secure };
      console.log(`Agent service listening on ${secure ? "wss" : "ws"}://${host}:${port}${certificate ? ` · fingerprint sha256:${certificate.fingerprint}` : ""}`);
      resolve();
    });
  });
}

/** The ACP WebSocket: a paired client's token on the upgrade, or no upgrade. */
async function upgradeAcp(req: IncomingMessage, socket: Socket, head: Buffer) {
  const url = new URL(req.url ?? "/", "http://localhost");
  const address = req.socket.remoteAddress ?? "";
  const refuse = (status: number, message: string) => {
    console.log(`Agent service: refused ACP upgrade from ${address} (${status}: ${message})`);
    refuseUpgrade(socket, status, message);
  };
  if (url.pathname !== ACP_PATH) return refuse(404, `The ACP endpoint is ${ACP_PATH}.`);
  const client = await authenticate(req).catch(() => undefined);
  if (!client) return refuse(401, "Pair with this machine first: Settings → Agent service → Pair a client, then send the token as a Bearer header.");
  let connection;
  try {
    connection = await acceptWebSocket(req, socket, head);
  } catch (error) {
    return refuse(400, (error as Error).message);
  }
  console.log(`Agent service: ${client.name} connected for ACP from ${address}`);
  new AcpConnection(connection, acpHost, (line) => console.log(`Agent service · ${client.name}: ${line}`));
  connections.add(connection);
  sockets.add(socket);
  connection.onClose(() => {
    connections.delete(connection);
    sockets.delete(socket);
    console.log(`Agent service: ${client.name} disconnected`);
  });
}

/** Ends every ACP session: a close frame with the reason, and the socket cut if no answer comes in a moment. */
function closeConnections(reason: string) {
  for (const connection of connections) connection.close(1001, reason);
  const open = [...sockets];
  setTimeout(() => {
    for (const socket of open) socket.destroy();
  }, 2000).unref();
}

/** What every ACP connection gets from the service: the exposed models and the engine behind them. */
const acpHost: AgentHost = {
  serverName,
  version: AGENT_VERSION,
  exposedModels,
  acquire: (model, onWait, signal) => acquire(model as ExposedModel, onWait, signal),
  release,
  reasoningFields: (support, effort) => reasoningFields(support, effort),
  contextWindow: (model) => contextWindow(model as ExposedModel),
};

function stopListening() {
  return new Promise<void>((resolve) => {
    const s = server;
    server = null;
    listening = null;
    if (!s) return resolve();
    // The port closes at once; the promise settles once the clients have gone, which closeConnections sees to.
    closeConnections("model-harness's agent service was switched off");
    s.close(() => resolve());
    s.closeAllConnections();
  });
}

/** As the daemon exits: everything down, and the service file saying off, so the bridge tells its client so. */
export function stopAgentService() {
  // A turn cut by the exit keeps what it had streamed: the throttled save may be up to a second behind.
  flushSessionsSync();
  stopAdvertising();
  advertising = false;
  for (const connection of connections) connection.close(1001, "model-harness is stopping");
  for (const socket of sockets) socket.destroy();
  server?.close();
  server?.closeAllConnections();
  server = null;
  listening = null;
  // Synchronous: this runs from the exit handler, where nothing async would finish.
  if (lastServiceFile) {
    try {
      writeFileSync(SERVICE_FILE, JSON.stringify(serviceFileOff(), null, 2));
    } catch {
      // The home folder is gone; the next start writes it again.
    }
  }
}

// ---- What the settings page reads, through /api/agent/ in api.ts ----

/** The service as Settings → Agent service shows it. */
export async function agentStatus() {
  const all = await loadClients();
  const running = runningLocal();
  const urls = serviceUrls();
  return {
    on,
    running: !!listening,
    url: urls.http,
    acp: urls.acp,
    // Shown beside every pairing code: the person compares it with what the client shows before accepting.
    fingerprint: fingerprintField(),
    command: bridgeCommand(),
    // The file the bridge reads and the name mDNS advertises, so the page shows the real ones.
    serviceFile: SERVICE_FILE,
    name: serverName(),
    mdns: advertising,
    error: listenError,
    lan: { listening: !!listening && listening.host !== "127.0.0.1", host: listening?.host ?? "", port: listening?.port ?? settings?.lan.port ?? 8742, addresses: lanAddresses() },
    clients: all.clients.map(({ tokenHash: _, ...client }) => client),
    pairing: pairing && pairing.expiresAt > Date.now() ? pairing : null,
    loaded: running ? localModelId(running.model) : null,
    // The path too, which is how the page's model list knows a model.
    loadedPath: running?.model ?? null,
    busy: inFlight,
  };
}

/** A fresh pairing code, replacing any waiting one. */
export function newPairCode() {
  pairing = { code: String(randomInt(0, 1_000_000)).padStart(6, "0"), expiresAt: Date.now() + PAIR_CODE_MS };
  return { ...pairing, fingerprint: fingerprintField() };
}

export function cancelPairCode() {
  pairing = null;
}

/** Forgets a paired client, so its token stops working at once. The local client stays. */
export async function revokeClient(id: string) {
  const all = await loadClients();
  if (id === LOCAL_CLIENT) return false;
  const before = all.clients.length;
  all.clients = all.clients.filter((c) => c.id !== id);
  if (all.clients.length === before) return false;
  await saveClients();
  return true;
}

// ---- The service itself ----

/** OpenAI's error shape, which clients built for its API already read. */
function sendError(res: ServerResponse, status: number, message: string, code?: string) {
  sendJson(res, status, { error: { message, type: status === 401 ? "authentication_error" : status < 500 ? "invalid_request_error" : "server_error", code: code ?? null } });
}

function cors(res: ServerResponse) {
  // Tokens are bearer headers, never cookies, so a page can't use one it doesn't hold.
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-headers", "authorization, content-type");
  res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
}

async function authenticate(req: IncomingMessage): Promise<Client | undefined> {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) return undefined;
  const given = Buffer.from(hash(header.slice(7).trim()));
  const all = await loadClients();
  const client = all.clients.find((c) => {
    const known = Buffer.from(c.tokenHash);
    return known.length === given.length && timingSafeEqual(known, given);
  });
  if (client && (!client.lastSeenAt || Date.now() - client.lastSeenAt > 60_000)) {
    client.lastSeenAt = Date.now();
    void saveClients();
  }
  return client;
}

function tooManyPairFails(address: string) {
  const now = Date.now();
  const recent = (pairFails.get(address) ?? []).filter((at) => now - at < 60_000);
  pairFails.set(address, recent);
  return recent.length >= PAIR_FAILS_A_MINUTE;
}

/** POST pair: a waiting code and a client's name, for a token. One code pairs one client. */
async function pair(req: IncomingMessage, res: ServerResponse) {
  const address = req.socket.remoteAddress ?? "";
  if (tooManyPairFails(address)) return sendError(res, 429, "Too many pairing attempts. Wait a minute and try again.", "rate_limited");
  const body = await readJson<{ code?: unknown; client?: { name?: unknown; machine?: unknown; id?: unknown } }>(req, {}).catch(() => ({}) as { code?: unknown; client?: undefined });
  const code = typeof body.code === "string" ? body.code.trim() : "";
  if (!pairing || pairing.expiresAt < Date.now() || code !== pairing.code) {
    pairFails.set(address, [...(pairFails.get(address) ?? []), Date.now()]);
    return sendError(res, 403, "That pairing code is wrong or has expired. Make a new one in Settings → Agent service.", "bad_pairing_code");
  }
  pairing = null;
  const name = typeof body.client?.name === "string" && body.client.name.trim() ? body.client.name.trim().slice(0, 60) : "Unnamed client";
  const machine = typeof body.client?.machine === "string" ? body.client.machine.trim().slice(0, 60) : undefined;
  const token = newToken();
  const all = await loadClients();
  const client: Client = { id: randomUUID(), name, machine, tokenHash: hash(token), createdAt: Date.now() };
  all.clients.push(client);
  await saveClients();
  console.log(`Agent service: paired ${name}${machine ? ` on ${machine}` : ""} from ${address}`);
  return sendJson(res, 200, {
    token,
    client: { id: client.id },
    server: { id: all.serverId, name: serverName(), version: API_VERSION },
    fingerprint: fingerprintField(),
    acp: listening ? `${listening.secure ? "wss" : "ws"}://${req.headers.host ?? `${listening.host}:${listening.port}`}${ACP_PATH}` : null,
  });
}

/** The context one session gets before the engine is loaded: the configured size, capped at the
 * model's trained context the way llama-server caps it, unless the settings scale the rope. */
function expectedContext(settings: { contextSize?: string; extraArgs?: string }, trained: number | undefined) {
  const configured = Number(settings.contextSize) || undefined;
  if (!configured || !trained || /rope-scal|yarn/i.test(settings.extraArgs ?? "")) return configured;
  return Math.min(configured, trained);
}

/** The context one session gets on `model`: the loaded engine's window, else the expected one. */
async function contextWindow(model: ExposedModel) {
  const running = runningLocal();
  if (running && running.model === model.path) return running.contextWindow ?? (running.contextWindow = await readContextWindow(running));
  const described = await describeModel(model.path).catch(() => undefined);
  return expectedContext(model.settings, described?.facts?.trainedContext);
}

/** GET models: what this machine serves, in OpenAI's list shape with the facts a vendor UI wants. */
async function listModels(res: ServerResponse) {
  const running = runningLocal();
  const data = [];
  for (const model of await exposedModels()) {
    const described = await describeModel(model.path);
    if (!described) continue;
    const info = await localModelInfo(model.path).catch(() => undefined);
    const loaded = !!running && running.model === model.path;
    data.push({
      id: model.id,
      object: "model",
      owned_by: "model-harness",
      name: described.name,
      engine: model.engine,
      loaded,
      size_bytes: described.total ?? described.size,
      context_window: await contextWindow(model),
      trained_context: described.facts?.trainedContext,
      capabilities: {
        tools: info?.tools ?? false,
        reasoning: info?.reasoning ? { toggle: info.reasoning.toggle, default_on: info.reasoning.defaultOn, effort: info.reasoning.effort } : null,
      },
      facts: described.facts,
      state: described.state,
    });
  }
  return sendJson(res, 200, { object: "list", data });
}

/** Resolves once nothing is in flight, or at once when `signal` aborts: a cancelled turn has nothing to wait for. */
function whenIdle(signal?: AbortSignal) {
  if (inFlight === 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    idleListeners.push(resolve);
    signal?.addEventListener("abort", () => resolve(), { once: true });
  });
}

function release() {
  inFlight--;
  if (inFlight === 0) {
    const listeners = idleListeners;
    idleListeners = [];
    for (const listener of listeners) listener();
  }
}

/**
 * The engine running `model`, started if need be. One model fits on the GPU at a
 * time, so a request for another waits until the replies on the current one have
 * finished, then swaps. The request counts as in flight from here until `release`.
 * `signal` is the turn's: once it aborts (the client gone, the service switched
 * off) the wait ends and nothing is loaded for it, and a load already under way
 * is let go as soon as it settles, so a cancelled turn never holds the count.
 */
function acquire(model: ExposedModel, onWait: () => void, signal?: AbortSignal): Promise<LocalServer> {
  const cancelled = () => {
    if (signal?.aborted) throw new Error("The turn was cancelled before its engine was ready");
  };
  const run = loads.then(async () => {
    cancelled();
    const running = runningLocal();
    if (!running || running.model !== model.path) {
      onWait();
      await whenIdle(signal);
      cancelled();
    }
    inFlight++;
    try {
      const { server } = await ensureLocal({ ...model.settings, model: model.path, engine: model.engine, client: "agent" });
      server.contextWindow ??= await readContextWindow(server);
      cancelled();
      return server;
    } catch (error) {
      release();
      throw error;
    }
  });
  loads = run.catch(() => {});
  return run;
}

// Thinking-token caps for models without effort levels, as the page uses. High is uncapped.
const BUDGETS: Record<string, number> = { low: 1024, medium: 4096 };

/**
 * Turns the request's `reasoning_effort` ("off", "low", "medium", "high") into
 * the model's own switch: the chat template's enable_thinking and reasoning_effort,
 * or a thinking-token budget. Left out, the model does what it does by default.
 */
export function reasoningFields(support: ReasoningSupport | undefined, effort: unknown): Record<string, unknown> {
  if (!support?.toggle || typeof effort !== "string") return {};
  if (effort === "off" || effort === "none") return { chat_template_kwargs: { enable_thinking: false } };
  const kwargs: Record<string, unknown> = { enable_thinking: true };
  const fields: Record<string, unknown> = { chat_template_kwargs: kwargs };
  if (effort === "low" || effort === "medium") {
    if (support.effort === "native") kwargs.reasoning_effort = effort;
    else {
      fields.reasoning_budget_tokens = BUDGETS[effort];
      fields.reasoning_budget_message = "\n\nI need to stop thinking and give my answer now.\n";
    }
  }
  return fields;
}

/** POST chat/completions: loads the model if it isn't, then passes the request to the engine and streams its answer back. */
async function chatCompletions(req: IncomingMessage, res: ServerResponse, client: Client) {
  let body: Record<string, unknown>;
  try {
    body = await readJson<Record<string, unknown>>(req);
  } catch {
    return sendError(res, 400, "The body isn't JSON.");
  }
  const id = typeof body.model === "string" ? body.model : "";
  const model = (await exposedModels()).find((m) => m.id === id || basename(m.path) === id);
  if (!model) return sendError(res, 404, id ? `No exposed model is called ${id}. GET ${PREFIX}models lists them.` : "No model given.", "model_not_found");
  const stream = body.stream === true;
  const controller = new AbortController();
  res.on("close", () => controller.abort());
  // A load can take a minute. A streaming client gets its headers now and a comment every
  // few seconds, so nothing between here and it gives up; an error after that goes in the stream.
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const startStream = () => {
    if (res.headersSent) return;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    res.write(`: loading ${model.id}\n\n`);
    heartbeat = setInterval(() => res.write(": loading\n\n"), 5000);
  };
  const fail = (status: number, message: string, code?: string) => {
    clearInterval(heartbeat);
    if (!res.headersSent) return sendError(res, status, message, code);
    res.write(`data: ${JSON.stringify({ error: { message, type: "server_error", code: code ?? null } })}\n\n`);
    res.end();
  };
  let engine: LocalServer;
  try {
    engine = await acquire(model, () => stream && startStream());
  } catch (error) {
    if (controller.signal.aborted) return;
    return fail(503, (error as Error).message, "model_load_failed");
  }
  try {
    if (controller.signal.aborted) return;
    const { reasoning } = await localModelInfo(model.path).catch(() => ({ reasoning: undefined }));
    const { reasoning_effort, ...rest } = body;
    const forwarded: Record<string, unknown> = { ...rest, model: localModelId(engine.model), ...reasoningFields(reasoning, reasoning_effort) };
    // Models without a thinking switch of their own can still take the field as OpenAI's.
    if (reasoning?.toggle === undefined && typeof reasoning_effort === "string" && !["off", "none"].includes(reasoning_effort)) forwarded.reasoning_effort = reasoning_effort;
    if (stream) startStream();
    const upstream = await fetch(`http://127.0.0.1:${engine.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: req.headers.accept ?? "*/*" },
      body: JSON.stringify(forwarded),
      signal: controller.signal,
    });
    clearInterval(heartbeat);
    if (!upstream.ok && res.headersSent) {
      const text = await upstream.text().catch(() => "");
      let message = text;
      try {
        message = JSON.parse(text).error?.message ?? text;
      } catch {
        // Plain text from the engine.
      }
      return fail(upstream.status, message || `${model.engine} answered ${upstream.status}`);
    }
    if (!res.headersSent) {
      res.statusCode = upstream.status;
      const type = upstream.headers.get("content-type");
      if (type) res.setHeader("content-type", type);
      res.setHeader("cache-control", "no-cache");
    }
    if (!upstream.body) return res.end();
    await pipeline(Readable.fromWeb(upstream.body as never), res).catch(() => {});
  } catch (error) {
    if (controller.signal.aborted) return;
    fail(502, `Could not reach ${model.engine}: ${(error as Error).message}`);
  } finally {
    clearInterval(heartbeat);
    release();
    console.log(`Agent service: ${client.name} · ${model.id} · ${controller.signal.aborted ? "stopped" : "done"}`);
  }
}

/** Every request on the service's port. Pairing and health need no token; everything else does. */
async function handleAgent(req: IncomingMessage, res: ServerResponse) {
  cors(res);
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    return res.end();
  }
  const url = new URL(req.url ?? "/", "http://localhost");
  if (!url.pathname.startsWith(PREFIX)) return sendError(res, 404, `This is model-harness's agent service. Its endpoints are under ${PREFIX}.`);
  const route = url.pathname.slice(PREFIX.length);
  try {
    if (route === "health") {
      const all = await loadClients();
      return sendJson(res, 200, { service: "model-harness", version: API_VERSION, server: { id: all.serverId, name: serverName() }, fingerprint: fingerprintField(), acp: ACP_PATH });
    }
    if (route === "pair") {
      if (req.method !== "POST") return sendError(res, 405, "Use POST");
      return await pair(req, res);
    }
    const client = await authenticate(req);
    if (!client) return sendError(res, 401, "Pair with this machine first: Settings → Agent service → Pair a client, then send the token as a Bearer header.", "unauthorized");
    if (route === "models") return await listModels(res);
    if (route === "status") {
      const running = runningLocal();
      return sendJson(res, 200, { loaded: running ? localModelId(running.model) : null, engine: running?.engine ?? null, busy: inFlight, version: API_VERSION, server: { name: serverName() } });
    }
    if (route === "chat/completions") {
      if (req.method !== "POST") return sendError(res, 405, "Use POST");
      return await chatCompletions(req, res, client);
    }
    if (route === "acp") return sendError(res, 426, "This is the ACP endpoint: open a WebSocket here with your Bearer token.");
    return sendError(res, 404, `No such endpoint. The service has health, pair, models, status, chat/completions and the acp WebSocket under ${PREFIX}.`);
  } catch (error) {
    if (!res.headersSent) sendError(res, 500, (error as Error).message);
  }
}
