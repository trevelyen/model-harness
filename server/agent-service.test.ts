// The agent service against a fake engine: a daemon of its own, on temp data, with a
// stand-in for llama-server that takes a few seconds to come up and dies on SIGTERM
// like the real one. Run with `npm test`.
//
// The first scenario is the switch-off deadlock: a client's turn is loading an
// engine when the person switches the service off, which SIGTERMs that engine. A
// signal-killed child has exitCode null, so a check on exitCode alone kept treating
// it as alive, the health wait polled a dead port for its whole ten minutes, and the
// in-flight count it held made every later turn wait the same ten minutes. The next
// client's turn must finish in seconds instead.
//
// The rest are turns cut mid-answer: by the switch, by a frozen daemon the client gave
// up on, and by a daemon restart. Each must leave the partial reply in the saved
// session, and the next prompt after session/load must carry it on.
//
// The last two are sessions with tools, where a turn ends through done or ask_user: a reply
// with no tool call is reminded, at most three times in a row before the client is told the
// model gave up, and a reminder left dangling by a cut never reaches the engine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";

const ROOT = join(import.meta.dirname, "..");

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// llama-server as the daemon sees it: `--port N` on the command line, /health once it is up,
// /props for the context window, and a slow streamed reply. It listens only after a delay,
// so a SIGTERM during "loading" lands on a process with no port open yet. Every chat request
// it gets is appended to engine-requests.jsonl beside it. A user message with LONG in it gets
// a long answer, some thinking and then w0 w1 w2…, slow enough to cut halfway.
// A prompt with BUILD in it is build work that stalls: the model reads a file, then says
// what it will do next and makes no call. After a reminder it calls done, or with STUBBORN
// stalls again, or with HANG never answers, so a cut lands right after the reminder. TALK
// answers in plain text first and through done once reminded, and ASK calls ask_user. Any
// other prompt is answered through done when the agent offers it, and in plain text if not.
const fakeEngine = (dir: string) => `#!/usr/bin/env node
const http = require("node:http");
const fs = require("node:fs");
const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
fs.appendFileSync(${JSON.stringify(join(dir, "engine-pids"))}, process.pid + "\\n");
const sse = (res, obj) => res.write("data: " + JSON.stringify(obj) + "\\n\\n");
setTimeout(() => {
  http.createServer((req, res) => {
    if (req.url === "/health") return res.end(JSON.stringify({ status: "ok" }));
    if (req.url === "/props") return res.end(JSON.stringify({ default_generation_settings: { n_ctx: 4096 } }));
    if (req.url === "/v1/chat/completions") {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw);
        fs.appendFileSync(${JSON.stringify(join(dir, "engine-requests.jsonl"))}, JSON.stringify(body) + "\\n");
        const last = body.messages[body.messages.length - 1];
        const asked = String([...body.messages].reverse().find((m) => m.role === "user" && !String(m.content).startsWith("No tool was called"))?.content ?? "");
        const reminded = last.role === "user" && String(last.content).startsWith("No tool was called");
        const offersDone = (body.tools ?? []).some((t) => t.function.name === "done");
        const call = (id, name, args) => ({ tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
        const words = (text) => text.split(/(?= )/).map((t) => ({ content: t }));
        if (asked.includes("BUILD") && reminded && asked.includes("HANG")) return;
        let parts;
        if (asked.includes("BUILD")) {
          parts = last.role === "user" && !reminded ? [call("call_read", "read_file", { path: "a.txt" })]
            : last.role === "tool" || asked.includes("STUBBORN") ? words("Now rewrite a.txt:")
            : [call("call_done", "done", { result: "All done." })];
        } else if (asked.includes("ASK")) parts = [call("call_ask", "ask_user", { question: "Which file?" })];
        else if (asked.includes("TALK")) parts = reminded ? [call("call_done", "done", { result: "Here it is." })] : words("I'll get to it.");
        else if (last.role === "user" && String(last.content).includes("TOOL")) parts = [{ content: "Waiting on it." }, call("call_wait", "mcp__slow__wait", {})];
        else if (last.role === "user" && String(last.content).includes("LONG")) parts = [...["Let", " me", " think"].map((t) => ({ reasoning_content: t })), ...Array.from({ length: 80 }, (_, i) => ({ content: "w" + i + " " }))];
        else parts = offersDone ? [call("call_done", "done", { result: "Carried on from there." })] : words("Carried on from there.");
        const tool = parts.some((p) => p.tool_calls);
        const long = parts.length > 40;
        res.writeHead(200, { "content-type": "text/event-stream" });
        let i = 0;
        const tick = setInterval(() => {
          if (i < parts.length) return sse(res, { choices: [{ index: 0, delta: parts[i++] }] });
          clearInterval(tick);
          sse(res, { choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }] });
          sse(res, { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } });
          res.write("data: [DONE]\\n\\n");
          res.end();
        }, long ? 100 : 200);
        res.on("close", () => clearInterval(tick));
      });
      return;
    }
    res.statusCode = 404;
    res.end();
  }).listen(port, "127.0.0.1");
}, 3000);
`;

/** A GGUF v3 header with no tensors and only a chat template, which is all the agent reads to decide the model takes tools. */
function ggufWithTemplate(template: string) {
  const str = (v: string) => {
    const bytes = Buffer.from(v, "utf8");
    const len = Buffer.alloc(8);
    len.writeBigUInt64LE(BigInt(bytes.length));
    return Buffer.concat([len, bytes]);
  };
  const head = Buffer.alloc(4 + 4 + 8 + 8);
  head.write("GGUF", 0, "ascii");
  head.writeUInt32LE(3, 4);
  head.writeBigUInt64LE(0n, 8);
  head.writeBigUInt64LE(1n, 16);
  const type = Buffer.alloc(4);
  type.writeUInt32LE(8);
  return Buffer.concat([head, str("tokenizer.chat_template"), type, str(template)]);
}

/** A data folder and home for a test daemon, with the fake engine, kept across daemon restarts. */
interface Place {
  dir: string;
  home: string;
  data: string;
  agentPort: number;
  /** Every request the fake engine was sent, oldest first. */
  engineRequests(): Promise<any[]>;
  /** The saved session, as the daemon wrote it. */
  savedSession(id: string): Promise<any>;
  remove(): Promise<void>;
}

async function makePlace(): Promise<Place> {
  const dir = await mkdtemp(join(tmpdir(), "mh-agent-test-"));
  const home = join(dir, "home");
  const data = join(dir, "data");
  await mkdir(home, { recursive: true });
  await mkdir(data, { recursive: true });
  const engine = join(dir, "fake-llama-server");
  await writeFile(engine, fakeEngine(dir), { mode: 0o755 });
  const model = join(dir, "fake-model.gguf");
  await writeFile(model, ggufWithTemplate("{% if tools %}{{ tools }}{% endif %}"));
  const agentPort = await freePort();
  await writeFile(
    join(data, "state.json"),
    JSON.stringify({
      providers: [{ id: "local", adapter: "llamacpp", settings: { binary: engine } }],
      agent: { name: "test", exposed: [{ providerId: "local", model }], lan: { enabled: false, port: agentPort, host: "" } },
    }),
  );
  return {
    dir, home, data, agentPort,
    engineRequests: async () => (await readFile(join(dir, "engine-requests.jsonl"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l)),
    savedSession: async (id) => JSON.parse(await readFile(join(data, "agent-sessions", `${id}.json`), "utf8")),
    remove: async () => {
      // An engine left behind by a killed daemon is stopped here.
      for (const pid of (await readFile(join(dir, "engine-pids"), "utf8").catch(() => "")).split("\n").filter(Boolean)) {
        try {
          process.kill(Number(pid), "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      await rm(dir, { recursive: true, force: true });
    },
  };
}

interface Harness {
  api: string;
  acp: string;
  token: string;
  daemon: ChildProcess;
  log: string[];
  on(): Promise<{ on: boolean }>;
  off(): Promise<{ on: boolean }>;
  /** Ends the daemon with SIGTERM, as the Runner's stop does. */
  stop(): Promise<void>;
}

async function startDaemon(place: Place): Promise<Harness> {
  const apiPort = await freePort();
  const log: string[] = [];
  const daemon = spawn(process.execPath, [join(ROOT, "server/daemon.ts")], {
    cwd: ROOT,
    env: { ...process.env, API_PORT: String(apiPort), MODEL_HARNESS_DATA: place.data, HOME: place.home },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const collect = (chunk: Buffer) => log.push(...chunk.toString().split("\n").filter(Boolean));
  daemon.stdout!.on("data", collect);
  daemon.stderr!.on("data", collect);
  const api = `http://127.0.0.1:${apiPort}`;
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (daemon.exitCode !== null) throw new Error(`The daemon exited early:\n${log.join("\n")}`);
    if (Date.now() > deadline) throw new Error(`The daemon did not answer in time:\n${log.join("\n")}`);
    if (await fetch(`${api}/api/status`).then((r) => r.ok, () => false)) break;
    await sleep(200);
  }
  // The service file the daemon writes for clients on this machine, token included.
  const service = JSON.parse(await readFile(join(place.home, ".model-harness", "agent-service.json"), "utf8"));
  const stop = () =>
    new Promise<void>((resolve) => {
      if (daemon.exitCode !== null || daemon.signalCode !== null) return resolve();
      daemon.once("exit", () => resolve());
      daemon.kill("SIGCONT");
      daemon.kill("SIGTERM");
    });
  return {
    api,
    acp: `ws://127.0.0.1:${place.agentPort}/agent/v1/acp`,
    token: service.token,
    daemon,
    log,
    on: () => fetch(`${api}/api/agent/on`, { method: "POST" }).then((r) => r.json()),
    off: () => fetch(`${api}/api/agent/off`, { method: "POST" }).then((r) => r.json()),
    stop,
  };
}

/** A minimal ACP client: one socket, numbered requests, the session it opened. */
class Client {
  private ws: WebSocket;
  private next = 1;
  private waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  readonly closed: Promise<void>;
  readonly updates: string[] = [];
  /** The text of every agent_message_chunk, in order. */
  readonly said: string[] = [];
  readonly toolCalls: any[] = [];
  /** The text of every user_message_chunk, as a session/load replays them. */
  readonly userSaid: string[] = [];
  sessionId = "";

  constructor(url: string, token: string) {
    this.ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } });
    this.ws.on("message", (raw) => {
      const m = JSON.parse(String(raw));
      if (m.id !== undefined && (m.result !== undefined || m.error)) {
        const w = this.waiting.get(m.id);
        this.waiting.delete(m.id);
        if (!w) return;
        m.error ? w.reject(new Error(m.error.message)) : w.resolve(m.result);
      } else if (m.method === "fs/read_text_file" && m.id !== undefined) {
        this.ws.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: "old text" } }));
      } else if (m.method === "session/update") {
        const update = m.params?.update;
        this.updates.push(update?.sessionUpdate);
        if (update?.sessionUpdate === "agent_message_chunk") this.said.push(update.content?.text ?? "");
        if (update?.sessionUpdate === "tool_call") this.toolCalls.push(update);
        if (update?.sessionUpdate === "user_message_chunk") this.userSaid.push(update.content?.text ?? "");
      }
    });
    this.ws.on("error", () => {});
    this.closed = new Promise((resolve) => this.ws.once("close", () => resolve()));
    this.ws.once("close", () => {
      for (const w of this.waiting.values()) w.reject(new Error("The socket closed"));
      this.waiting.clear();
    });
  }

  open() {
    return new Promise<void>((resolve, reject) => {
      this.ws.once("open", resolve);
      this.ws.once("error", reject);
    });
  }

  request(method: string, params: unknown) {
    const id = this.next++;
    this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return new Promise<any>((resolve, reject) => this.waiting.set(id, { resolve, reject }));
  }

  async start(mcpServers: unknown[] = [], clientCapabilities: unknown = {}) {
    await this.open();
    await this.request("initialize", { protocolVersion: 1, clientCapabilities });
    const s = await this.request("session/new", { cwd: tmpdir(), mcpServers });
    this.sessionId = s.sessionId;
  }

  /** A fresh connection picking up a saved session, as a client does after a cut. */
  async load(sessionId: string, clientCapabilities: unknown = {}) {
    await this.open();
    await this.request("initialize", { protocolVersion: 1, clientCapabilities });
    await this.request("session/load", { sessionId, cwd: tmpdir(), mcpServers: [] });
    this.sessionId = sessionId;
  }

  prompt(text: string) {
    return this.request("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text }] });
  }

  /** Waits until the reply has streamed `count` message chunks. */
  async heard(count: number, ms = 20_000) {
    const deadline = Date.now() + ms;
    while (this.said.length < count) {
      if (Date.now() > deadline) throw new Error(`Only ${this.said.length} chunks streamed: ${this.updates.join(", ")}`);
      await sleep(50);
    }
  }

  close() {
    this.ws.close();
  }

  /** Drops the socket without a close frame, as the bridge does when its liveness check gives up. */
  cut() {
    this.ws.terminate();
  }
}

test("a turn after the service was switched off mid-load finishes in seconds", { timeout: 90_000 }, async () => {
  const place = await makePlace();
  const h = await startDaemon(place);
  const { on, off } = h;
  try {
    assert.equal((await on()).on, true);

    // The first turn starts loading the engine, which takes three seconds to answer.
    const first = new Client(h.acp, h.token);
    await first.start();
    const firstTurn = first.prompt("hello").catch((e: Error) => e);
    await sleep(1000);

    // Off ends the session and SIGTERMs the engine while it is still coming up.
    assert.equal((await off()).on, false);
    const firstResult = await firstTurn;
    assert.ok(firstResult instanceof Error, "the first turn ends with an error once the service is off");
    assert.equal((await on()).on, true);

    // The next turn needs the engine again. Before the fix it waited the whole ten-minute health deadline.
    const second = new Client(h.acp, h.token);
    await second.start();
    const started = Date.now();
    const result = await Promise.race([second.prompt("hello again"), sleep(20_000).then(() => new Error("timed out after 20 s"))]);
    assert.ok(!(result instanceof Error), `the second turn should finish: ${result instanceof Error ? result.message : ""}\n${h.log.join("\n")}`);
    assert.equal(result.stopReason, "end_turn");
    assert.ok(second.updates.includes("agent_message_chunk"), `the reply streamed: ${second.updates.join(", ")}`);
    assert.ok(Date.now() - started < 20_000);
    second.close();
    await off();
  } finally {
    await h.stop();
    await place.remove();
  }
});

/**
 * What every cut must leave and what the resumed turn must do: the saved session holds the
 * partial reply, marked cut, with the turn still open; a prompt after session/load sends the
 * engine that partial reply and a note saying it was cut, the engine's new words reach the
 * client and the old ones don't come again, and the turn closes.
 */
async function assertResumes(place: Place, h: Harness, sessionId: string, heardBefore: string) {
  const saved = await place.savedSession(sessionId);
  assert.ok(saved.turn, "the cut turn is still open in the saved session");
  const partial = saved.history[saved.history.length - 1];
  assert.equal(partial.role, "assistant");
  assert.equal(partial.cut, true);
  assert.ok(partial.content.startsWith(heardBefore), `the saved reply holds what the client heard: ${JSON.stringify(partial.content)} vs ${JSON.stringify(heardBefore)}`);
  assert.equal(partial.reasoning_content, "Let me think");

  const resumed = new Client(h.acp, h.token);
  await resumed.load(sessionId);
  const replayed = resumed.said.join("");
  resumed.said.length = 0;
  assert.equal(replayed, partial.content, "session/load replays the partial reply once");
  const before = (await place.engineRequests()).length;
  const result = await resumed.prompt("The connection is back. Check what got done, then carry it on");
  assert.equal(result.stopReason, "end_turn");
  assert.equal(resumed.said.join(""), "Carried on from there.", "the resumed turn streams only new text");

  const sent = (await place.engineRequests()).slice(before)[0];
  const messages = sent.messages as any[];
  const cutReply = messages[messages.length - 2];
  assert.equal(cutReply.role, "assistant");
  assert.ok(cutReply.content.startsWith(heardBefore), "the engine sees its own partial reply");
  assert.equal(cutReply.cut, undefined, "our marks never reach the engine");
  const note = messages[messages.length - 1];
  assert.equal(note.role, "user");
  assert.match(note.content, /^\[model-harness: your previous turn was stopped before it finished/);
  assert.match(note.content, /<thinking>\nLet me think\n<\/thinking>/);
  assert.match(note.content, /carry it on$/);

  const after = await place.savedSession(sessionId);
  assert.equal(after.turn, undefined, "the resumed turn closed normally");
  const tail = after.history.slice(-3);
  assert.deepEqual(tail.map((m: any) => m.role), ["assistant", "user", "assistant"]);
  assert.equal(tail[1].content, "The connection is back. Check what got done, then carry it on", "the note is never stored");
  assert.equal(tail[2].content, "Carried on from there.");
  resumed.close();
}

test("a turn cut by the switch is carried on after it comes back on", { timeout: 90_000 }, async () => {
  const place = await makePlace();
  const h = await startDaemon(place);
  try {
    await h.on();
    const client = new Client(h.acp, h.token);
    await client.start();
    const turn = client.prompt("Write something LONG").catch((e: Error) => e);
    await client.heard(15);
    await h.off();
    assert.ok((await turn) instanceof Error, "the cut turn ends with an error");
    await h.on();
    await assertResumes(place, h, client.sessionId, client.said.join(""));
    await h.off();
  } finally {
    await h.stop();
    await place.remove();
  }
});

test("a turn cut by a frozen daemon is carried on once it wakes", { timeout: 90_000 }, async () => {
  const place = await makePlace();
  const h = await startDaemon(place);
  try {
    await h.on();
    const client = new Client(h.acp, h.token);
    await client.start();
    void client.prompt("Write something LONG").catch(() => {});
    await client.heard(20);
    h.daemon.kill("SIGSTOP");
    const heard = client.said.join("");
    // Frozen, it can't save: what is on disk is the throttled save from before, at most a second behind.
    await sleep(1500);
    const frozen = await place.savedSession(client.sessionId);
    const onDisk = frozen.history[frozen.history.length - 1];
    assert.equal(onDisk.cut, true, "the streaming reply was on disk before the freeze");
    assert.ok(onDisk.content.length > 0 && heard.startsWith(onDisk.content), "what was on disk is a prefix of what the client heard");
    // The client gives up on it, as the bridge's liveness check does, and a fresh one asks
    // for the session while the daemon is still frozen, so both reach it at once when it wakes.
    client.cut();
    const resumed = new Client(h.acp, h.token);
    const loading = resumed.load(client.sessionId);
    await sleep(500);
    h.daemon.kill("SIGCONT");
    await loading;
    resumed.close();
    await assertResumes(place, h, client.sessionId, heard);
    await h.off();
  } finally {
    await h.stop();
    await place.remove();
  }
});

test("a turn cut by a daemon restart is carried on by the next daemon", { timeout: 120_000 }, async () => {
  const place = await makePlace();
  let h = await startDaemon(place);
  try {
    await h.on();
    const client = new Client(h.acp, h.token);
    await client.start();
    void client.prompt("Write something LONG").catch(() => {});
    await client.heard(15);
    // The Runner's stop is a SIGTERM; the exit writes the running turn at once.
    await h.stop();
    const heard = client.said.join("");
    h = await startDaemon(place);
    await h.on();
    await assertResumes(place, h, client.sessionId, heard);
    await h.off();
  } finally {
    await h.stop();
    await place.remove();
  }
});

test("a tool call a cut ended is recorded as cut, and the turn carries on past it", { timeout: 90_000 }, async () => {
  // An MCP server whose one tool never answers, so the cut always lands mid-call.
  const { createServer: createHttp } = await import("node:http");
  const mcp = createHttp((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw);
      if (body.method === "tools/list") return res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "wait", inputSchema: { type: "object", properties: {} } }] } }));
      // tools/call: no answer, ever.
    });
  });
  await new Promise<void>((r) => mcp.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(mcp.address() as { port: number }).port}/`;
  const place = await makePlace();
  const h = await startDaemon(place);
  try {
    await h.on();
    const client = new Client(h.acp, h.token);
    await client.start([{ type: "http", name: "slow", url, headers: [] }]);
    const turn = client.prompt("Use the TOOL").catch((e: Error) => e);
    const deadline = Date.now() + 20_000;
    while (!client.toolCalls.length && Date.now() < deadline) await sleep(50);
    assert.ok(client.toolCalls.length, "the tool call started");
    await h.off();
    await turn;
    await h.on();

    const resumed = new Client(h.acp, h.token);
    await resumed.load(client.sessionId);
    assert.equal(resumed.toolCalls[0]?.status, "failed", "the replay shows the cut call as failed");
    const before = (await place.engineRequests()).length;
    const result = await resumed.prompt("The connection is back. Check what got done, then carry it on");
    assert.equal(result.stopReason, "end_turn");
    const messages = (await place.engineRequests()).slice(before)[0].messages as any[];
    const [call, answer, note] = messages.slice(-3);
    assert.equal(call.role, "assistant");
    assert.equal(call.tool_calls[0].id, "call_wait");
    assert.equal(answer.role, "tool");
    assert.equal(answer.tool_call_id, "call_wait");
    assert.match(answer.content, /cut before this call finished/);
    assert.equal(answer.unfinished, undefined, "our marks never reach the engine");
    assert.match(note.content, /A tool call marked as cut may or may not have run/);
    resumed.close();
    await h.off();
  } finally {
    mcp.closeAllConnections();
    mcp.close();
    await h.stop();
    await place.remove();
  }
});

// A client that can read and write files, so the model has tools, and done and ask_user with them.
const BUILDER = { fs: { readTextFile: true, writeTextFile: true } };
const REMINDER = "No tool was called. Carry on, call `done` with your answer if you're finished, or call `ask_user` if you need something from the user.";
const GAVE_UP = "The model stopped without finishing: it made no tool call after 3 reminders.";

test("with tools, a turn ends through done or ask_user, and a reply with no call is reminded", { timeout: 90_000 }, async () => {
  const place = await makePlace();
  const h = await startDaemon(place);
  /** The engine requests one prompt made, and what the client was shown. */
  const run = async (client: Client, prompt: string, stopReason = "end_turn") => {
    const before = (await place.engineRequests()).length;
    client.said.length = 0;
    assert.equal((await client.prompt(prompt)).stopReason, stopReason);
    return { sent: (await place.engineRequests()).slice(before), said: client.said.join("") };
  };
  try {
    await h.on();
    const client = new Client(h.acp, h.token);
    await client.start([], BUILDER);

    // A plain answer goes through done, and the client sees its result as the model's message.
    let { sent, said } = await run(client, "hello");
    assert.equal(sent.length, 1);
    const names = sent[0].tools.map((t: any) => t.function.name);
    assert.ok(names.includes("done") && names.includes("ask_user"), `offered: ${names.join(", ")}`);
    assert.match(sent[0].messages[0].content, /Every reply must call a tool/);
    assert.equal(said, "Carried on from there.");
    assert.equal(client.toolCalls.length, 0, "done is not shown as a tool call");

    // A reply in plain text is reminded from the very first one.
    ({ sent, said } = await run(client, "TALK to me"));
    assert.equal(sent.length, 2);
    const reminded = sent[1].messages.at(-1);
    assert.equal(reminded.role, "user");
    assert.equal(reminded.content, REMINDER);
    assert.equal(reminded.reminder, undefined, "our marks never reach the engine");
    assert.equal(said, "I'll get to it.\n\nHere it is.");

    // read_file, then "Now rewrite a.txt:" with no call, then the reminder, then done.
    ({ sent, said } = await run(client, "BUILD it"));
    assert.equal(sent.length, 3);
    assert.equal(said, "Now rewrite a.txt:\n\nAll done.");
    let saved = await place.savedSession(client.sessionId);
    assert.equal(saved.turn, undefined);
    const tail = saved.history.slice(-4);
    assert.equal(tail[0].content, "Now rewrite a.txt:");
    assert.equal(tail[1].reminder, true);
    assert.equal(tail[2].tool_calls[0].function.name, "done");
    assert.equal(tail[3].tool_call_id, "call_done", "the done call is answered, so the history replays");

    // ask_user ends the turn with the question as the answer, and no reminder.
    ({ sent, said } = await run(client, "ASK me"));
    assert.equal(sent.length, 1);
    assert.equal(said, "Which file?");

    // A model that keeps stalling gets three reminders in a row, then the client is told it gave up.
    ({ sent, said } = await run(client, "BUILD STUBBORN", "max_turn_requests"));
    assert.equal(sent.length, 5, "the read, the stall and three reminded stalls");
    assert.equal(sent[4].messages.filter((m: any) => m.content === REMINDER).length, 5, "one each from TALK and BUILD, three from this turn");
    assert.ok(said.endsWith(`Now rewrite a.txt:\n\n${GAVE_UP}`), said);
    saved = await place.savedSession(client.sessionId);
    assert.equal(saved.history.at(-1).notice, true);
    client.close();

    // A load replays the answers as the model's words, the give-up too, but neither the reminders nor done and ask_user as calls.
    const loaded = new Client(h.acp, h.token);
    await loaded.load(client.sessionId, BUILDER);
    assert.deepEqual(loaded.userSaid, ["hello", "TALK to me", "BUILD it", "ASK me", "BUILD STUBBORN"]);
    const replayed = loaded.said.join("");
    for (const words of ["Here it is.", "All done.", "Which file?", GAVE_UP]) assert.ok(replayed.includes(words), `replayed ${words}`);
    assert.deepEqual(loaded.toolCalls.map((c) => c.title).filter((t) => !t.startsWith("Read ")), []);
    ({ sent } = await run(loaded, "hello"));
    assert.ok(!sent[0].messages.some((m: any) => m.content === GAVE_UP), "the give-up never reaches the engine");
    loaded.close();

    // A session with no tools at all answers in plain text, as before: no done, no reminders.
    const bare = new Client(h.acp, h.token);
    await bare.start();
    ({ sent, said } = await run(bare, "TALK to me"));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].tools, undefined);
    assert.equal(said, "I'll get to it.");
    bare.close();
    await h.off();
  } finally {
    await h.stop();
    await place.remove();
  }
});

test("a reminder the turn was cut after is dropped, and the turn carries on", { timeout: 90_000 }, async () => {
  const place = await makePlace();
  const h = await startDaemon(place);
  try {
    await h.on();
    const client = new Client(h.acp, h.token);
    await client.start([], BUILDER);
    const turn = client.prompt("BUILD HANG").catch((e: Error) => e);
    const deadline = Date.now() + 20_000;
    while (!(await place.engineRequests()).some((r) => r.messages.at(-1).content === REMINDER)) {
      assert.ok(Date.now() < deadline, "the reminder reached the engine");
      await sleep(50);
    }
    await h.off();
    assert.ok((await turn) instanceof Error, "the cut turn ends with an error");
    assert.equal((await place.savedSession(client.sessionId)).history.at(-1).reminder, true, "the reminder was saved before the cut");
    await h.on();

    const resumed = new Client(h.acp, h.token);
    await resumed.load(client.sessionId, BUILDER);
    const before = (await place.engineRequests()).length;
    assert.equal((await resumed.prompt("The connection is back. Check what got done, then carry it on")).stopReason, "end_turn");
    const messages = (await place.engineRequests()).slice(before)[0].messages as any[];
    const [stall, note] = messages.slice(-2);
    assert.equal(stall.role, "assistant");
    assert.equal(stall.content, "Now rewrite a.txt:");
    assert.match(note.content, /^\[model-harness: your previous turn was stopped/);
    assert.ok(!messages.some((m) => m.content === REMINDER), "the dangling reminder is gone");
    resumed.close();
    await h.off();
  } finally {
    await h.stop();
    await place.remove();
  }
});
