// model-harness as an ACP agent (agentclientprotocol.com, protocol version 1): one
// WebSocket on the agent service is one agent's worth of JSON-RPC, carrying any
// number of sessions. The model runs here; everything it does to files and
// commands goes back through the client (`fs/*`, `terminal/*`), so a session from
// another machine never touches this one's disk, and the client's own tools reach the
// model over the same socket as MCP-over-ACP (`mcp/message`).
// The protocol is docs/agent-service.md.
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { localModelInfo, describeModel, type LocalServer } from "./api.ts";
import { DATA_DIR, isSafeId } from "./data.ts";
import type { ReasoningSupport } from "./gguf.ts";

export const PROTOCOL_VERSION = 1;
const SESSIONS_DIR = join(DATA_DIR, "agent-sessions");
const COMMAND_TIMEOUT_MS = 120_000;
const OUTPUT_LIMIT = 64 * 1024;
// How often a streaming reply is written to disk, so a daemon that is killed or frozen mid-answer keeps what it had.
const STREAM_SAVE_MS = 1000;

export type Effort = "off" | "low" | "medium" | "high";
const EFFORTS: Effort[] = ["off", "low", "medium", "high"];
const MODES = [
  { id: "ask", name: "Ask before changing", description: "Asks before every file write and command." },
  { id: "auto", name: "Change without asking", description: "Writes files and runs commands as the model decides." },
];

/** What the service gives every connection: the models it serves and the engine that runs them. */
export interface AgentHost {
  serverName(): string;
  version: string;
  exposedModels(): Promise<ExposedModelLike[]>;
  /** The engine running `model`, loaded if need be; `onWait` fires when that means waiting, and `signal` aborting ends it. Pair every call that resolves with `release`. */
  acquire(model: ExposedModelLike, onWait: () => void, signal: AbortSignal): Promise<LocalServer>;
  release(): void;
  reasoningFields(support: ReasoningSupport | undefined, effort: Effort): Record<string, unknown>;
  /** The context one session really gets on `model`: the engine's window when it is loaded, else the expected one. */
  contextWindow(model: ExposedModelLike): Promise<number | undefined>;
}

export interface ExposedModelLike {
  id: string;
  path: string;
  engine: string;
}

/** True when the engine can replay this call: its arguments are a JSON object. */
function replays(call: { function: { arguments: string } }) {
  try {
    const args = JSON.parse(call.function.arguments);
    return !!args && typeof args === "object" && !Array.isArray(args);
  } catch {
    return false;
  }
}

/** The assistant message with any call the engine couldn't replay dropped. */
function repairedMessage(message: ChatMessage): ChatMessage {
  if (!message.tool_calls?.length) return message;
  const kept = message.tool_calls.filter(replays);
  return kept.length === message.tool_calls.length ? message : { ...message, tool_calls: kept.length ? kept : undefined };
}

/** A saved history with every unreplayable call dropped, along with its tool result, and any assistant message that left nothing. */
function repairedHistory(history: ChatMessage[]): ChatMessage[] {
  const dropped = new Set<string>();
  const out: ChatMessage[] = [];
  for (const message of history) {
    if (message.role === "assistant") {
      for (const call of message.tool_calls ?? []) if (!replays(call)) dropped.add(call.id);
      const repaired = repairedMessage(message);
      if (repaired.tool_calls?.length || repaired.content || repaired.reasoning_content) out.push(repaired);
    } else if (!(message.role === "tool" && message.tool_call_id && dropped.has(message.tool_call_id))) out.push(message);
  }
  return out;
}

// What the model is told when a reply in a session with tools made no tool call, and how many times in a row.
const REMINDER = "No tool was called. Carry on, call `done` with your answer if you're finished, or call `ask_user` if you need something from the user.";
const MAX_REMINDERS = 3;
// What the client is shown when the model still made no call after the last reminder.
const GAVE_UP = `The model stopped without finishing: it made no tool call after ${MAX_REMINDERS} reminders.`;

/** The text a call to done or ask_user shows the user as the model's message, or undefined for any other call. */
function finalAnswer(call: { function: { name: string; arguments: string } }): string | undefined {
  const field = call.function.name === "done" ? "result" : call.function.name === "ask_user" ? "question" : undefined;
  if (!field) return undefined;
  try {
    const value = asObject(JSON.parse(call.function.arguments || "{}"))[field];
    return typeof value === "string" ? value : "";
  } catch {
    return "";
  }
}

/** Text the agent adds to what the client was already shown this turn, set apart from it. */
const joined = (spoke: boolean, more: string) => (spoke ? `\n\n${more}` : more);

const UNFINISHED = "The turn was cut before this call finished, so it may or may not have run. Check before relying on it.";

/**
 * A history a cut turn left behind, made whole: a reply cut before it said anything is dropped,
 * and every tool call with no result gets one saying it was cut, right after the results that
 * did come back, since the chat template wants every call answered. A reminder the cut left with
 * no reply after it is dropped too. Safe to run on any history.
 */
function closeCut(history: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (let i = 0; i < history.length; i++) {
    const message = history[i];
    if (message.role === "assistant" && message.cut) {
      if (!message.content && !message.reasoning_content) continue;
      if (message.content === "") message.content = null;
    }
    out.push(message);
    if (message.role !== "assistant" || !message.tool_calls?.length) continue;
    const answered = new Set<string>();
    while (history[i + 1]?.role === "tool") {
      const result = history[++i];
      if (result.tool_call_id) answered.add(result.tool_call_id);
      out.push(result);
    }
    for (const call of message.tool_calls) if (!answered.has(call.id)) out.push({ role: "tool", tool_call_id: call.id, content: `Error: ${UNFINISHED}`, unfinished: true });
  }
  while (out[out.length - 1]?.reminder) out.pop();
  return out;
}

/**
 * What the engine reads for the history: our own marks taken off, and the note that tells
 * the model its last turn was cut put in front of the first user message after the cut.
 * The note is built here, never stored, so the client never sees it in a replay.
 */
function engineMessages(history: ChatMessage[]) {
  const out: Json[] = [];
  for (let i = 0; i < history.length; i++) {
    const { cut, unfinished: _u, afterCut, reminder: _r, notice, ...message } = history[i];
    if (notice) continue;
    if (cut) {
      // Its thinking goes in the note: the Qwen template drops reasoning from turns before the last user message.
      delete message.reasoning_content;
      if (!message.content) continue;
    }
    if (afterCut) message.content = `${cutNote(history, i)}\n\n${message.content ?? ""}`;
    out.push(message);
  }
  return out;
}

function cutNote(history: ChatMessage[], userIndex: number) {
  let last: ChatMessage | undefined;
  for (let j = userIndex - 1; j >= 0 && history[j].role !== "user"; j--) if (history[j].role === "assistant" && !history[j].notice) {
    last = history[j];
    break;
  }
  const lines = ["[model-harness: your previous turn was stopped before it finished: it was cancelled, or the connection or the service went away. Everything above is what you had done by then."];
  if (last?.cut && last.content) lines.push("Your last reply above stops mid-way, where it was cut.");
  if (history.slice(0, userIndex).some((m) => m.unfinished)) lines.push("A tool call marked as cut may or may not have run.");
  if (last?.cut && last.reasoning_content) lines.push(`Your thinking when it was cut was:\n<thinking>\n${last.reasoning_content}\n</thinking>`);
  lines.push("If the message below asks you to carry on, continue from exactly where you stopped and don't repeat what you already wrote or did.]");
  return lines.join("\n");
}

type Json = Record<string, unknown>;

interface McpServerEntry {
  type?: string;
  name: string;
  /** http: where to POST. */
  url?: string;
  headers?: { name: string; value: string }[];
  /** acp: the client's handle for the server, as long as the WebSocket. */
  serverId?: string;
}

interface McpTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
  server: McpServerEntry;
}

/** An OpenAI chat message, which is how the history is kept and sent to the engine. */
interface ChatMessage {
  role: "user" | "assistant" | "tool";
  content: string | null;
  reasoning_content?: string;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
  /** Ours, never sent to the engine. An assistant reply still streaming, or one a cut ended. */
  cut?: boolean;
  /** Ours: the result standing in for a tool call a cut ended before it finished. */
  unfinished?: boolean;
  /** Ours: the first user message after a cut turn, which the engine reads with a note in front. */
  afterCut?: boolean;
  /** Ours: the REMINDER sent after a reply that made no tool call. The engine reads it; a replay leaves it out. */
  reminder?: boolean;
  /** Ours: the agent's own word to the client, such as GAVE_UP. Replayed to the client, never sent to the engine. */
  notice?: boolean;
}

interface ToolCallRecord {
  title: string;
  kind: string;
  locations?: { path: string; line?: number }[];
}

/** A session as saved under data/agent-sessions/<id>.json. */
interface SavedSession {
  id: string;
  cwd: string;
  modelId: string;
  effort: Effort;
  mode: "ask" | "auto";
  systemPrompt: string;
  history: ChatMessage[];
  toolCalls: Record<string, ToolCallRecord>;
  createdAt: number;
  updatedAt: number;
  /** Set while a prompt runs and cleared when it ends normally, so a file that still has it was cut. */
  turn?: { startedAt: number };
}

interface Session extends SavedSession {
  mcpServers: McpServerEntry[];
  tools: McpTool[];
  /** Set while a prompt runs; aborted by session/cancel. */
  running?: AbortController;
  terminals: Set<string>;
  /** Tool kinds "allow always" was answered for. */
  allowed: Set<string>;
  /** The saves queued for this session, one at a time. */
  saving?: Promise<void>;
  saveTimer?: ReturnType<typeof setTimeout>;
  /** Settles once the running prompt has ended and saved. */
  settled?: Promise<void>;
}

/**
 * Which connection holds each session, across the whole daemon. A session has one owner:
 * loading it elsewhere ends the old owner's turn first, and only the owner writes its file,
 * so a connection that wakes up late can't save over a newer copy.
 */
const owners = new Map<string, { session: Session; connection: AcpConnection }>();

interface ClientCapabilities {
  fs?: { readTextFile?: boolean; writeTextFile?: boolean };
  terminal?: boolean;
}

export interface Transport {
  send(text: string): void;
  onMessage(listener: (text: string) => void): void;
  onClose(listener: () => void): void;
  close(code?: number, reason?: string): void;
}

// No parameter properties: Node runs this file with types stripped, which allows none.
class RpcError extends Error {
  code: number;
  data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

const asObject = (value: unknown): Json => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {});
const text = (value: string) => ({ type: "text", text: value });

function isWindowsPath(path: string) {
  return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
}

/** `path` as the client's machine knows it: absolute as given, relative joined to the session's cwd. */
function resolveOnClient(cwd: string, path: string) {
  if (path.startsWith("/") || isWindowsPath(path)) return path;
  const windows = isWindowsPath(cwd) || cwd.includes("\\");
  const separator = windows ? "\\" : "/";
  return cwd.replace(/[\\/]+$/, "") + separator + path.replace(/^\.[\\/]/, "");
}

async function loadSaved(id: string): Promise<SavedSession | null> {
  if (!isSafeId(id)) return null;
  try {
    const saved = JSON.parse(await readFile(join(SESSIONS_DIR, `${id}.json`), "utf8")) as SavedSession;
    return saved && saved.id === id && Array.isArray(saved.history) ? saved : null;
  } catch {
    return null;
  }
}

function savedForm(session: Session): SavedSession {
  session.updatedAt = Date.now();
  const { id, cwd, modelId, effort, mode, systemPrompt, history, toolCalls, createdAt, updatedAt, turn } = session;
  return { id, cwd, modelId, effort, mode, systemPrompt, history, toolCalls, createdAt, updatedAt, ...(turn ? { turn } : {}) };
}

/** Writes the session's file, after any save already queued for it. Nothing is written for a session another connection has taken over. */
function save(session: Session): Promise<void> {
  if (owners.get(session.id)?.session !== session) return Promise.resolve();
  const run = (session.saving ?? Promise.resolve()).then(async () => {
    if (owners.get(session.id)?.session !== session) return;
    await mkdir(SESSIONS_DIR, { recursive: true });
    const path = join(SESSIONS_DIR, `${session.id}.json`);
    await writeFile(`${path}.tmp`, JSON.stringify(savedForm(session)));
    await rename(`${path}.tmp`, path);
  });
  session.saving = run.catch(() => {});
  return run;
}

/** A save within STREAM_SAVE_MS, however many times it is asked for meanwhile. */
function saveSoon(session: Session) {
  if (session.saveTimer) return;
  session.saveTimer = setTimeout(() => {
    session.saveTimer = undefined;
    void save(session).catch(() => {});
  }, STREAM_SAVE_MS);
}

/** Every session with a turn running, written at once: the daemon is exiting, and nothing async would finish. */
export function flushSessionsSync() {
  for (const { session } of owners.values()) {
    if (!session.running) continue;
    try {
      mkdirSync(SESSIONS_DIR, { recursive: true });
      const path = join(SESSIONS_DIR, `${session.id}.json`);
      writeFileSync(`${path}.exit.tmp`, JSON.stringify(savedForm(session)));
      renameSync(`${path}.exit.tmp`, path);
    } catch {
      // The data folder is gone; the throttled save has what it had.
    }
  }
}

/**
 * One ACP connection: the agent side of the JSON-RPC conversation on one socket.
 * Requests from the client are answered here; requests to the client (permission,
 * files, terminals, MCP) are sent from here and awaited.
 */
export class AcpConnection {
  private nextId = 1;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private sessions = new Map<string, Session>();
  private clientCapabilities: ClientCapabilities = {};
  private clientName = "client";

  private readonly transport: Transport;
  private readonly host: AgentHost;
  private readonly log: (line: string) => void;

  constructor(transport: Transport, host: AgentHost, log: (line: string) => void) {
    this.transport = transport;
    this.host = host;
    this.log = log;
    transport.onMessage((raw) => void this.receive(raw));
    transport.onClose(() => {
      for (const { reject } of this.pending.values()) reject(new Error("The connection closed"));
      this.pending.clear();
      for (const session of this.sessions.values()) {
        session.running?.abort();
        // Let go of it once the cut turn has saved, so a later load reads that copy.
        void (session.settled ?? Promise.resolve()).then(() => {
          if (owners.get(session.id)?.session === session) owners.delete(session.id);
        });
      }
    });
  }

  // ---- JSON-RPC plumbing ----

  private write(message: Json) {
    this.transport.send(JSON.stringify({ jsonrpc: "2.0", ...message }));
  }

  /** A request to the client, answered by its result or thrown as its error. */
  private request<T = Json>(method: string, params: Json): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.write({ id, method, params });
    });
  }

  private notify(method: string, params: Json) {
    this.write({ method, params });
  }

  private async receive(raw: string) {
    let message: Json;
    try {
      message = asObject(JSON.parse(raw));
    } catch {
      return this.write({ id: null, error: { code: -32700, message: "Parse error" } });
    }
    const { id, method, params } = message;
    if (typeof method === "string") {
      if (id === undefined) return void this.onNotification(method, asObject(params));
      try {
        const result = await this.onRequest(method, asObject(params));
        this.write({ id, result });
      } catch (error) {
        const rpc = error instanceof RpcError ? error : new RpcError(-32603, (error as Error).message);
        this.write({ id, error: { code: rpc.code, message: rpc.message, ...(rpc.data !== undefined ? { data: rpc.data } : {}) } });
      }
      return;
    }
    // An answer to one of ours.
    if (typeof id === "number" && this.pending.has(id)) {
      const { resolve, reject } = this.pending.get(id)!;
      this.pending.delete(id);
      if ("error" in message) {
        const e = asObject(message.error);
        reject(new RpcError(Number(e.code) || -32603, String(e.message ?? "error"), e.data));
      } else resolve(message.result);
    }
  }

  private session(params: Json): Session {
    const id = params.sessionId;
    const session = typeof id === "string" ? this.sessions.get(id) : undefined;
    if (!session) throw new RpcError(-32602, `No session ${String(id)} on this connection`);
    return session;
  }

  // ---- Requests from the client ----

  private async onRequest(method: string, params: Json): Promise<unknown> {
    switch (method) {
      case "initialize": {
        this.clientCapabilities = asObject(params.clientCapabilities) as ClientCapabilities;
        const info = asObject(params.clientInfo);
        if (typeof info.name === "string") this.clientName = info.name;
        return {
          protocolVersion: PROTOCOL_VERSION,
          agentInfo: { name: "model-harness", title: `model-harness on ${this.host.serverName()}`, version: this.host.version },
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: false, audio: false, embeddedContext: true },
            mcpCapabilities: { http: true, sse: false, acp: true },
          },
          authMethods: [],
        };
      }
      case "authenticate":
        return {};
      case "session/new":
        return await this.newSession(params);
      case "session/load":
        return await this.loadSession(params);
      case "session/set_model": {
        const session = this.session(params);
        const models = await this.host.exposedModels();
        const model = models.find((m) => m.id === params.modelId);
        if (!model) throw new RpcError(-32602, `No exposed model is called ${String(params.modelId)}`);
        session.modelId = model.id;
        session.effort = await this.defaultEffort(model, session.effort);
        await save(session);
        return {};
      }
      case "session/set_mode": {
        const session = this.session(params);
        if (params.modeId !== "ask" && params.modeId !== "auto") throw new RpcError(-32602, `No mode ${String(params.modeId)}; the modes are ask and auto`);
        session.mode = params.modeId;
        await save(session);
        return {};
      }
      case "session/set_config_option": {
        const session = this.session(params);
        if (params.configId !== "thought_level") throw new RpcError(-32602, `No config option ${String(params.configId)}`);
        if (!EFFORTS.includes(params.value as Effort)) throw new RpcError(-32602, `thought_level takes ${EFFORTS.join(", ")}`);
        session.effort = params.value as Effort;
        await save(session);
        return { configOptions: this.configOptions(session) };
      }
      case "session/prompt":
        return await this.prompt(this.session(params), Array.isArray(params.prompt) ? (params.prompt as Json[]) : []);
      default:
        throw new RpcError(-32601, `Method not found: ${method}`);
    }
  }

  private onNotification(method: string, params: Json) {
    if (method === "session/cancel") {
      const session = typeof params.sessionId === "string" ? this.sessions.get(params.sessionId) : undefined;
      session?.running?.abort();
    }
  }

  // ---- Sessions ----

  private meta(params: Json) {
    const meta = asObject(asObject(params._meta)["model-harness"]);
    return {
      model: typeof meta.model === "string" ? meta.model : undefined,
      systemPrompt: typeof meta.systemPrompt === "string" ? meta.systemPrompt : "",
      effort: EFFORTS.includes(meta.reasoningEffort as Effort) ? (meta.reasoningEffort as Effort) : undefined,
    };
  }

  private async defaultEffort(model: ExposedModelLike, keep?: Effort): Promise<Effort> {
    if (keep) return keep;
    const info = await localModelInfo(model.path).catch(() => undefined);
    return info?.reasoning?.toggle ? "medium" : "off";
  }

  private async newSession(params: Json) {
    const cwd = typeof params.cwd === "string" ? params.cwd : "";
    const models = await this.host.exposedModels();
    if (!models.length) throw new RpcError(-32000, "No models are exposed. Pick some in model-harness Settings → Agent service.");
    const meta = this.meta(params);
    const model = models.find((m) => m.id === meta.model) ?? models[0];
    const session: Session = {
      id: randomUUID(),
      cwd,
      modelId: model.id,
      effort: await this.defaultEffort(model, meta.effort),
      mode: "ask",
      systemPrompt: meta.systemPrompt,
      history: [],
      toolCalls: {},
      createdAt: Date.now(),
      updatedAt: Date.now(),
      mcpServers: this.mcpServers(params),
      tools: [],
      terminals: new Set(),
      allowed: new Set(),
    };
    this.sessions.set(session.id, session);
    owners.set(session.id, { session, connection: this });
    await save(session);
    session.tools = await this.listMcpTools(session);
    this.log(`session ${session.id.slice(0, 8)} new for ${this.clientName} · ${model.id} · ${session.mcpServers.length} MCP server(s), ${session.tools.length} tool(s)`);
    return { sessionId: session.id, ...(await this.sessionState(session)) };
  }

  private async loadSession(params: Json) {
    const id = typeof params.sessionId === "string" ? params.sessionId : "";
    // Held elsewhere, say by a connection a frozen daemon has only just seen drop: its turn ends and saves first.
    const prior = owners.get(id);
    if (prior) {
      prior.session.running?.abort();
      await prior.session.settled;
      await prior.session.saving;
      clearTimeout(prior.session.saveTimer);
      prior.connection.sessions.delete(id);
      owners.delete(id);
    }
    const saved = await loadSaved(id);
    if (!saved) throw new RpcError(-32602, `No saved session ${id}`);
    const meta = this.meta(params);
    const session: Session = {
      ...saved,
      cwd: typeof params.cwd === "string" && params.cwd ? params.cwd : saved.cwd,
      // The client's instructions come again on a load, and the newest copy wins.
      systemPrompt: meta.systemPrompt || saved.systemPrompt,
      effort: meta.effort ?? saved.effort,
      mcpServers: this.mcpServers(params),
      tools: [],
      terminals: new Set(),
      allowed: new Set(),
    };
    const models = await this.host.exposedModels();
    if (!models.some((m) => m.id === session.modelId)) session.modelId = models.find((m) => m.id === meta.model)?.id ?? models[0]?.id ?? session.modelId;
    session.history = closeCut(repairedHistory(session.history));
    this.sessions.set(session.id, session);
    owners.set(session.id, { session, connection: this });
    // Replay the conversation, as the spec asks, before answering.
    let spoke = false;
    for (const message of session.history) {
      if (message.role === "user" && message.content && !message.reminder) {
        this.update(session, { sessionUpdate: "user_message_chunk", content: text(message.content) });
        spoke = false;
      }
      if (message.role === "assistant") {
        if (message.reasoning_content) this.update(session, { sessionUpdate: "agent_thought_chunk", content: text(message.reasoning_content) });
        if (message.content) {
          this.update(session, { sessionUpdate: "agent_message_chunk", content: text(message.notice ? joined(spoke, message.content) : message.content) });
          spoke = true;
        }
        for (const call of message.tool_calls ?? []) {
          // done and ask_user were shown as the model's message, not as tool calls.
          const answer = finalAnswer(call);
          if (answer !== undefined) {
            if (answer) this.update(session, { sessionUpdate: "agent_message_chunk", content: text(joined(spoke, answer)) });
            spoke ||= !!answer;
            continue;
          }
          const record = session.toolCalls[call.id];
          const result = session.history.find((m) => m.role === "tool" && m.tool_call_id === call.id);
          let rawInput: unknown = call.function.arguments;
          try {
            rawInput = JSON.parse(call.function.arguments);
          } catch {
            // Left as the string the model wrote.
          }
          this.update(session, {
            sessionUpdate: "tool_call",
            toolCallId: call.id,
            title: record?.title ?? call.function.name,
            kind: record?.kind ?? "other",
            status: result?.unfinished ? "failed" : "completed",
            locations: record?.locations ?? [],
            rawInput,
            content: result?.content ? [{ type: "content", content: text(result.content) }] : [],
          });
        }
      }
    }
    session.tools = await this.listMcpTools(session);
    await save(session);
    this.log(`session ${session.id.slice(0, 8)} loaded for ${this.clientName} · ${session.history.length} message(s)${session.turn ? " · its last turn was cut" : ""}`);
    return await this.sessionState(session);
  }

  private mcpServers(params: Json): McpServerEntry[] {
    const list = Array.isArray(params.mcpServers) ? (params.mcpServers as Json[]) : [];
    return list
      .filter((s) => typeof s.name === "string" && (s.type === "acp" ? typeof s.serverId === "string" : s.type === "http" || (!s.type && typeof s.url === "string")))
      .map((s) => ({
        type: typeof s.type === "string" ? s.type : "http",
        name: s.name as string,
        url: typeof s.url === "string" ? s.url : undefined,
        headers: Array.isArray(s.headers) ? (s.headers as { name: string; value: string }[]) : [],
        serverId: typeof s.serverId === "string" ? s.serverId : undefined,
      }));
  }

  private configOptions(session: Session) {
    return [{
      id: "thought_level",
      name: "Thinking",
      description: "How much the model thinks before it answers. Off for a model without a thinking switch.",
      type: "select",
      category: "thought_level",
      currentValue: session.effort,
      options: EFFORTS.map((value) => ({ value, name: value[0].toUpperCase() + value.slice(1) })),
    }];
  }

  /** What session/new and session/load answer with: the models, the modes and the config options. */
  private async sessionState(session: Session) {
    const availableModels = [];
    for (const model of await this.host.exposedModels()) {
      const described = await describeModel(model.path).catch(() => undefined);
      const info = await localModelInfo(model.path).catch(() => undefined);
      const parts = [model.engine === "freetoken" ? "FreeToken" : "llama-server"];
      const bytes = described?.total ?? described?.size;
      if (bytes) parts.push(`${(bytes / 1024 ** 3).toFixed(1)} GB`);
      if (described?.facts?.quant) parts.push(described.facts.quant);
      if (info?.trainedContext) parts.push(`${Math.round(info.trainedContext / 1024)}k context`);
      if (info?.reasoning?.toggle) parts.push("thinks");
      if (info?.tools === false) parts.push("no tool calling");
      // The same figure usage_update later reports as `size`, so a client can refuse a model too small before a turn is spent.
      const totalContextTokens = await this.host.contextWindow(model);
      availableModels.push({
        modelId: model.id,
        name: described?.name ?? model.id,
        description: parts.join(" · "),
        ...(totalContextTokens ? { _meta: { totalContextTokens } } : {}),
      });
    }
    return {
      models: { availableModels, currentModelId: session.modelId },
      modes: { availableModes: MODES, currentModeId: session.mode },
      configOptions: this.configOptions(session),
    };
  }

  private update(session: Session, update: Json) {
    this.notify("session/update", { sessionId: session.id, update });
  }

  // ---- MCP servers the client handed the session ----

  /** One MCP JSON-RPC call to one of the session's servers, over the socket (acp) or loopback HTTP (http). */
  private async mcp(session: Session, server: McpServerEntry, method: string, params: Json | null): Promise<unknown> {
    const requestId = String(this.nextId++);
    if (server.type === "acp") {
      const answer = asObject(await this.request("mcp/message", { serverId: server.serverId, requestId, method, params, sessionId: session.id }));
      if (answer.error) {
        const e = asObject(answer.error);
        throw new Error(`${server.name}: ${String(e.message ?? "MCP error")}`);
      }
      return answer.result;
    }
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    for (const h of server.headers ?? []) headers[h.name] = h.value;
    const response = await fetch(server.url!, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }), signal: session.running?.signal });
    const body = asObject(await response.json().catch(() => ({})));
    if (!response.ok) throw new Error(`${server.name} answered ${response.status}`);
    if (body.error) throw new Error(`${server.name}: ${String(asObject(body.error).message ?? "MCP error")}`);
    return body.result;
  }

  private async listMcpTools(session: Session): Promise<McpTool[]> {
    const tools: McpTool[] = [];
    for (const server of session.mcpServers) {
      try {
        const result = asObject(await this.mcp(session, server, "tools/list", null));
        for (const tool of Array.isArray(result.tools) ? (result.tools as Json[]) : []) {
          if (typeof tool.name === "string") tools.push({ name: tool.name, description: typeof tool.description === "string" ? tool.description : undefined, inputSchema: tool.inputSchema, server });
        }
      } catch (error) {
        this.log(`session ${session.id.slice(0, 8)}: could not list ${server.name}'s tools: ${(error as Error).message}`);
      }
    }
    return tools;
  }

  // ---- The prompt loop ----

  /**
   * The tools the model sees: ours, as far as the client supports them, then the MCP servers' as mcp__<server>__<tool>.
   * When there is any, done and ask_user too, and every reply then has to end in a call.
   */
  private toolDefinitions(session: Session) {
    const defs: Json[] = [];
    const fn = (name: string, description: string, properties: Json, required: string[]) =>
      defs.push({ type: "function", function: { name, description, parameters: { type: "object", properties, required } } });
    const path = { type: "string", description: "The file's path, absolute or relative to the working folder." };
    if (this.clientCapabilities.fs?.readTextFile) {
      fn("read_file", "Reads a text file on the user's machine.", { path, line: { type: "integer", description: "First line to read (1-based)." }, limit: { type: "integer", description: "How many lines." } }, ["path"]);
    }
    if (this.clientCapabilities.fs?.writeTextFile) {
      fn("write_file", "Writes a text file on the user's machine, creating it or replacing its contents.", { path, content: { type: "string" } }, ["path", "content"]);
      if (this.clientCapabilities.fs?.readTextFile) {
        fn("edit_file", "Replaces one exact string in a file with another. old_string must occur exactly once unless replace_all is true.", {
          path, old_string: { type: "string" }, new_string: { type: "string" }, replace_all: { type: "boolean" },
        }, ["path", "old_string", "new_string"]);
      }
    }
    if (this.clientCapabilities.terminal) {
      fn("run_command", "Runs a shell command on the user's machine and returns its output.", {
        command: { type: "string", description: "The command line, run by the shell." },
        cwd: { type: "string", description: "Folder to run in; the working folder when left out." },
        timeout_seconds: { type: "integer", description: `Kill it after this long; ${COMMAND_TIMEOUT_MS / 1000} when left out.` },
      }, ["command"]);
    }
    for (const tool of session.tools) {
      defs.push({ type: "function", function: { name: `mcp__${tool.server.name}__${tool.name}`, description: tool.description ?? "", parameters: tool.inputSchema ?? { type: "object", properties: {} } } });
    }
    if (defs.length) {
      fn("done", "Ends your turn with your answer. Call it when the work is complete, or to answer a question.", {
        result: { type: "string", description: "Your answer or summary for the user, shown to them as your message." },
      }, ["result"]);
      fn("ask_user", "Ends your turn by asking the user something you need before you can go on.", {
        question: { type: "string", description: "The question, shown to the user as your message." },
      }, ["question"]);
    }
    return defs;
  }

  private systemPrompt(session: Session, endsInCall: boolean) {
    const lines = [
      `You are model-harness, a coding agent running on ${this.host.serverName()}, helping the user from their own machine through tools.`,
      session.cwd ? `The working folder is ${session.cwd}, on the user's machine. Relative paths are resolved there.` : "",
      "Every file read, file write and command happens on the user's machine through the tools. You have no other access to it.",
      session.mode === "ask" ? "The user is asked before each file write and each command." : "File writes and commands run without asking.",
      "Be concise. Use tools rather than guessing. When a tool fails, say so and adapt.",
      endsInCall ? "Every reply must call a tool. Keep working through tools until the task is complete. Then call done with your answer in result, which the user sees as your message, so don't write it out a second time. A plain question is answered the same way, through done. If you need something from the user to go on, call ask_user with the question. Don't stop to say what you'll do next; do it." : "",
    ];
    return lines.filter(Boolean).join("\n") + (session.systemPrompt ? `\n\n${session.systemPrompt}` : "");
  }

  /** The prompt's content blocks as one user message: text as it is, embedded resources as tagged file contents. */
  private userText(blocks: Json[]) {
    const parts: string[] = [];
    for (const block of blocks) {
      if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
      else if (block.type === "resource") {
        const resource = asObject(block.resource);
        parts.push(`<file path="${String(resource.uri ?? "")}">\n${typeof resource.text === "string" ? resource.text : "(binary)"}\n</file>`);
      } else if (block.type === "resource_link") parts.push(`(attached: ${String(block.uri ?? block.name ?? "resource")})`);
      else if (block.type === "image" || block.type === "audio") parts.push(`(${block.type} attached; this model can't see it)`);
    }
    return parts.join("\n\n");
  }

  private async prompt(session: Session, blocks: Json[]): Promise<Json> {
    if (session.running) throw new RpcError(-32000, "A prompt is already running on this session");
    const controller = new AbortController();
    session.running = controller;
    const models = await this.host.exposedModels();
    const model = models.find((m) => m.id === session.modelId);
    if (!model) {
      session.running = undefined;
      throw new RpcError(-32000, `The session's model ${session.modelId} is no longer exposed`);
    }
    let settle = () => {};
    session.settled = new Promise<void>((resolve) => (settle = resolve));
    // A turn that was cut (the switch, the client gone, the engine dead, the daemon killed) left `turn` set.
    const afterCut = !!session.turn;
    session.history = closeCut(session.history);
    session.history.push({ role: "user", content: this.userText(blocks), ...(afterCut ? { afterCut } : {}) });
    session.turn = { startedAt: Date.now() };
    await save(session);
    let stopReason = "end_turn";
    let acquired = false;
    let failure: Error | undefined;
    try {
      const engine = await this.host.acquire(model, () => {
        this.update(session, { sessionUpdate: "agent_thought_chunk", content: text(`Loading ${model.id}…\n`) });
      }, controller.signal);
      acquired = true;
      const info = await localModelInfo(model.path).catch(() => undefined);
      const reasoning = this.host.reasoningFields(info?.reasoning, session.effort);
      const tools = info?.tools === false ? [] : this.toolDefinitions(session);
      // A session with tools ends a turn with done or ask_user. A reply with no call is reminded, MAX_REMINDERS times in a row at most.
      const endsInCall = tools.some((t) => asObject(t.function).name === "done");
      let reminders = 0;
      // Whether the client has been shown any of the model's text this turn.
      let spoke = false;
      for (;;) {
        if (controller.signal.aborted) break;
        const turn = await this.modelTurn(session, engine, tools, reasoning, controller.signal);
        if (controller.signal.aborted) break;
        if (turn.usage) this.update(session, { sessionUpdate: "usage_update", used: turn.usage.prompt + turn.usage.completion, size: engine.contextWindow ?? turn.usage.prompt + turn.usage.completion });
        if (turn.finish === "length") {
          stopReason = "max_tokens";
          break;
        }
        spoke ||= !!turn.message.content;
        const calls = turn.message.tool_calls ?? [];
        if (!calls.length) {
          // Small models often say what they'll do next and stop there.
          if (!endsInCall) break;
          if (reminders >= MAX_REMINDERS) {
            stopReason = "max_turn_requests";
            session.history.push({ role: "assistant", content: GAVE_UP, notice: true });
            this.update(session, { sessionUpdate: "agent_message_chunk", content: text(joined(spoke, GAVE_UP)) });
            break;
          }
          reminders++;
          session.history.push({ role: "user", content: REMINDER, reminder: true });
          await save(session);
          continue;
        }
        reminders = 0;
        let finished = false;
        for (const call of calls) {
          if (controller.signal.aborted) break;
          const answer = finalAnswer(call);
          let result: string;
          if (answer !== undefined) {
            if (answer) this.update(session, { sessionUpdate: "agent_message_chunk", content: text(joined(spoke, answer)) });
            spoke ||= !!answer;
            result = call.function.name === "done" ? "Done." : "The question was shown to the user. Their answer comes as the next message.";
            finished = true;
          } else result = await this.runTool(session, call);
          // A call the cut ended is left unanswered here, and closeCut records it as cut.
          if (controller.signal.aborted) break;
          session.history.push({ role: "tool", tool_call_id: call.id, content: result });
          await save(session);
        }
        if (finished) break;
      }
    } catch (error) {
      // A turn the engine could not run (context exceeded, engine gone) is the prompt's error, not a
      // message from the model: the client marks the turn failed instead of reading it as an answer.
      if (!controller.signal.aborted) failure = error as Error;
    } finally {
      if (acquired) this.host.release();
      clearTimeout(session.saveTimer);
      session.saveTimer = undefined;
      if (!controller.signal.aborted && !failure) session.turn = undefined;
      session.running = undefined;
      for (const terminalId of session.terminals) void this.request("terminal/kill", { sessionId: session.id, terminalId }).catch(() => {});
      session.terminals.clear();
      await save(session).catch(() => {});
      settle();
    }
    if (controller.signal.aborted) stopReason = "cancelled";
    if (failure) {
      this.log(`session ${session.id.slice(0, 8)}: ${failure.message}`);
      throw new RpcError(-32000, failure.message);
    }
    return { stopReason };
  }

  /** One streamed call to the engine, with the deltas forwarded as updates. The assistant message is appended to the history. */
  private async modelTurn(session: Session, engine: LocalServer, tools: Json[], reasoning: Json, signal: AbortSignal) {
    const body: Json = {
      model: engine.model.split(/[\\/]/).pop()?.replace(/\.gguf$/i, ""),
      messages: [{ role: "system", content: this.systemPrompt(session, tools.some((t) => asObject(t.function).name === "done")) }, ...engineMessages(session.history)],
      stream: true,
      stream_options: { include_usage: true },
      ...reasoning,
    };
    if (tools.length) body.tools = tools;
    const response = await fetch(`http://127.0.0.1:${engine.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok || !response.body) {
      const raw = await response.text().catch(() => "");
      let message = raw;
      try {
        message = JSON.parse(raw).error?.message ?? raw;
      } catch {
        // Plain text from the engine.
      }
      throw new Error(`${engine.engine} answered ${response.status}${message ? `: ${message}` : ""}`);
    }
    const message: ChatMessage = { role: "assistant", content: "" };
    const callBase = session.history.length;
    // The reply joins the history at its first token, marked cut until it ends, and is saved as it grows:
    // a daemon that is killed or frozen mid-answer keeps what the model had said.
    const keep = () => {
      if (!message.cut) {
        message.cut = true;
        session.history.push(message);
      }
      saveSoon(session);
    };
    let thought = "";
    const calls = new Map<number, { id: string; name: string; arguments: string }>();
    let finish: string | null = null;
    let usage: { prompt: number; completion: number } | undefined;
    const decoder = new TextDecoder();
    let pending = "";
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const events = pending.split("\n\n");
      pending = events.pop() ?? "";
      for (const event of events) {
        const data = event.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
        if (!data || data === "[DONE]") continue;
        let chunk: Json;
        try {
          chunk = asObject(JSON.parse(data));
        } catch {
          continue;
        }
        if (chunk.error) throw new Error(String(asObject(chunk.error).message ?? "engine error"));
        const u = asObject(chunk.usage);
        if (typeof u.prompt_tokens === "number") usage = { prompt: u.prompt_tokens, completion: Number(u.completion_tokens) || 0 };
        const choice = asObject((chunk.choices as Json[] | undefined)?.[0]);
        if (typeof choice.finish_reason === "string") finish = choice.finish_reason;
        const delta = asObject(choice.delta);
        if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
          thought += delta.reasoning_content;
          message.reasoning_content = thought;
          keep();
          this.update(session, { sessionUpdate: "agent_thought_chunk", content: text(delta.reasoning_content) });
        }
        if (typeof delta.content === "string" && delta.content) {
          message.content += delta.content;
          keep();
          this.update(session, { sessionUpdate: "agent_message_chunk", content: text(delta.content) });
        }
        for (const part of Array.isArray(delta.tool_calls) ? (delta.tool_calls as Json[]) : []) {
          const index = Number(part.index) || 0;
          const fn = asObject(part.function);
          const call = calls.get(index) ?? { id: "", name: "", arguments: "" };
          if (typeof part.id === "string") call.id = part.id;
          if (typeof fn.name === "string") call.name += fn.name;
          if (typeof fn.arguments === "string") call.arguments += fn.arguments;
          calls.set(index, call);
        }
      }
    }
    if (thought) message.reasoning_content = thought;
    if (calls.size) {
      message.tool_calls = [...calls.entries()].sort(([a], [b]) => a - b).map(([i, c]) => ({ id: c.id || `call_${callBase}_${i}`, type: "function" as const, function: { name: c.name, arguments: c.arguments || "{}" } }));
    }
    if (!message.content) message.content = null;
    // A call cut short by max_tokens, or one whose arguments never parsed, would poison every later turn: the engine's
    // chat template rejects the whole history when a stored call's arguments aren't JSON. So the call is run (and
    // reported failed) from the message as the model wrote it, but the history keeps only calls that replay.
    const { cut: _cut, ...whole } = finish === "length" ? { ...message, tool_calls: undefined } : repairedMessage(message);
    const at = session.history.indexOf(message);
    if (at >= 0) session.history.splice(at, 1);
    if (whole.tool_calls?.length || whole.content || whole.reasoning_content) session.history.push(whole);
    return { message, finish, usage };
  }

  // ---- Tools ----

  /** Runs one tool call the model made, reporting it as a tool_call and its result as a tool_call_update, and returns what the model reads back. */
  private async runTool(session: Session, call: { id: string; function: { name: string; arguments: string } }): Promise<string> {
    let args: Json;
    try {
      args = asObject(JSON.parse(call.function.arguments || "{}"));
    } catch {
      this.report(session, call.id, { title: call.function.name, kind: "other", status: "failed", rawInput: call.function.arguments, content: [{ type: "content", content: text("The arguments weren't JSON") }] }, true);
      return "Error: the tool arguments weren't valid JSON.";
    }
    const name = call.function.name;
    const start = (record: ToolCallRecord, rawInput: unknown) => {
      session.toolCalls[call.id] = record;
      this.report(session, call.id, { ...record, status: "in_progress", rawInput }, true);
    };
    const done = (content: string, failed = false, extra: Json = {}) => {
      this.report(session, call.id, { status: failed ? "failed" : "completed", content: [{ type: "content", content: text(content) }], ...extra });
      return failed ? `Error: ${content}` : content;
    };
    try {
      if (name === "read_file") {
        const path = resolveOnClient(session.cwd, String(args.path ?? ""));
        start({ title: `Read ${path}`, kind: "read", locations: [{ path, ...(typeof args.line === "number" ? { line: args.line } : {}) }] }, args);
        const result = asObject(await this.request("fs/read_text_file", { sessionId: session.id, path, ...(typeof args.line === "number" ? { line: args.line } : {}), ...(typeof args.limit === "number" ? { limit: args.limit } : {}) }));
        const content = typeof result.content === "string" ? result.content : "";
        this.report(session, call.id, { status: "completed", content: [{ type: "content", content: text(content.length > 2000 ? `${content.slice(0, 2000)}…` : content) }] });
        return content;
      }
      if (name === "write_file") {
        const path = resolveOnClient(session.cwd, String(args.path ?? ""));
        const content = typeof args.content === "string" ? args.content : "";
        start({ title: `Write ${path}`, kind: "edit", locations: [{ path }] }, args);
        const before = this.clientCapabilities.fs?.readTextFile ? await this.request<Json>("fs/read_text_file", { sessionId: session.id, path }).then((r) => (typeof r.content === "string" ? r.content : null)).catch(() => null) : null;
        if (!(await this.permitted(session, call.id, "edit", `Write ${path}`, [{ type: "diff", path, oldText: before, newText: content }]))) return done("The user declined the write.", true);
        await this.request("fs/write_text_file", { sessionId: session.id, path, content });
        this.report(session, call.id, { status: "completed", content: [{ type: "diff", path, oldText: before, newText: content }] });
        return `Wrote ${path}.`;
      }
      if (name === "edit_file") {
        const path = resolveOnClient(session.cwd, String(args.path ?? ""));
        const oldString = String(args.old_string ?? "");
        const newString = String(args.new_string ?? "");
        start({ title: `Edit ${path}`, kind: "edit", locations: [{ path }] }, args);
        const before = String(asObject(await this.request("fs/read_text_file", { sessionId: session.id, path })).content ?? "");
        const count = oldString ? before.split(oldString).length - 1 : 0;
        if (count === 0) return done(`old_string was not found in ${path}.`, true);
        if (count > 1 && args.replace_all !== true) return done(`old_string occurs ${count} times in ${path}; make it unique or set replace_all.`, true);
        const after = args.replace_all === true ? before.split(oldString).join(newString) : before.replace(oldString, () => newString);
        if (!(await this.permitted(session, call.id, "edit", `Edit ${path}`, [{ type: "diff", path, oldText: before, newText: after }]))) return done("The user declined the edit.", true);
        await this.request("fs/write_text_file", { sessionId: session.id, path, content: after });
        this.report(session, call.id, { status: "completed", content: [{ type: "diff", path, oldText: before, newText: after }] });
        return `Edited ${path} (${count} replacement${count === 1 ? "" : "s"}).`;
      }
      if (name === "run_command") {
        const line = String(args.command ?? "");
        const cwd = typeof args.cwd === "string" && args.cwd ? resolveOnClient(session.cwd, args.cwd) : session.cwd || undefined;
        start({ title: line.length > 80 ? `${line.slice(0, 77)}…` : line, kind: "execute" }, args);
        if (!(await this.permitted(session, call.id, "execute", `Run: ${line}`, [{ type: "content", content: text(line) }]))) return done("The user declined the command.", true);
        const windows = cwd ? isWindowsPath(cwd) : false;
        const created = asObject(await this.request("terminal/create", {
          sessionId: session.id,
          command: windows ? "cmd.exe" : "/bin/sh",
          args: windows ? ["/d", "/s", "/c", line] : ["-lc", line],
          ...(cwd ? { cwd } : {}),
          outputByteLimit: OUTPUT_LIMIT,
        }));
        const terminalId = String(created.terminalId ?? "");
        session.terminals.add(terminalId);
        this.report(session, call.id, { status: "in_progress", content: [{ type: "terminal", terminalId }] });
        const timeoutMs = typeof args.timeout_seconds === "number" && args.timeout_seconds > 0 ? args.timeout_seconds * 1000 : COMMAND_TIMEOUT_MS;
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          void this.request("terminal/kill", { sessionId: session.id, terminalId }).catch(() => {});
        }, timeoutMs);
        const exit = asObject(await this.request("terminal/wait_for_exit", { sessionId: session.id, terminalId }).finally(() => clearTimeout(timer)));
        const output = asObject(await this.request("terminal/output", { sessionId: session.id, terminalId }).catch(() => ({})));
        session.terminals.delete(terminalId);
        void this.request("terminal/release", { sessionId: session.id, terminalId }).catch(() => {});
        const code = typeof exit.exitCode === "number" ? exit.exitCode : null;
        const result = [typeof output.output === "string" ? output.output : "", output.truncated ? "\n(output truncated)" : "", timedOut ? `\n(killed after ${timeoutMs / 1000}s)` : code !== null && code !== 0 ? `\n(exit code ${code})` : ""].join("").trim();
        // The output as text too: a client may drop the terminal once it is released.
        this.report(session, call.id, { status: timedOut || (code !== null && code !== 0) ? "failed" : "completed", content: [{ type: "content", content: text(result || "(no output)") }] });
        return result || "(no output)";
      }
      const mcp = name.match(/^mcp__(.+?)__(.+)$/);
      if (mcp) {
        const tool = session.tools.find((t) => t.server.name === mcp[1] && t.name === mcp[2]);
        if (!tool) return done(`No tool called ${name}.`, true);
        start({ title: `${tool.server.name}: ${tool.name}`, kind: "other" }, args);
        const result = asObject(await this.mcp(session, tool.server, "tools/call", { name: tool.name, arguments: args }));
        const parts = Array.isArray(result.content) ? (result.content as Json[]) : [];
        const textOut = parts.map((p) => (p.type === "text" && typeof p.text === "string" ? p.text : `(${String(p.type ?? "content")})`)).join("\n") || (result.structuredContent ? JSON.stringify(result.structuredContent) : "(no content)");
        return done(textOut, result.isError === true);
      }
      return done(`No tool called ${name}.`, true);
    } catch (error) {
      if (session.running?.signal.aborted) return "Cancelled.";
      return done((error as Error).message, true);
    }
  }

  private report(session: Session, toolCallId: string, fields: Json, first = false) {
    this.update(session, { sessionUpdate: first ? "tool_call" : "tool_call_update", toolCallId, ...fields });
  }

  /** Asks the client before a write or a command in ask mode. MCP tool calls never come here. */
  private async permitted(session: Session, toolCallId: string, kind: "edit" | "execute", title: string, content: Json[]) {
    if (session.mode === "auto" || session.allowed.has(kind)) return true;
    const answer = asObject(await this.request("session/request_permission", {
      sessionId: session.id,
      toolCall: { toolCallId, title, kind, status: "pending", content },
      options: [
        { optionId: "allow_once", name: "Allow", kind: "allow_once" },
        { optionId: "allow_always", name: `Allow every ${kind === "edit" ? "write" : "command"} this session`, kind: "allow_always" },
        { optionId: "reject_once", name: "Don't", kind: "reject_once" },
      ],
    }));
    const outcome = asObject(answer.outcome);
    if (outcome.outcome === "cancelled") {
      session.running?.abort();
      return false;
    }
    if (outcome.optionId === "allow_always") session.allowed.add(kind);
    return outcome.optionId === "allow_once" || outcome.optionId === "allow_always";
  }
}
