// The agent service against a fake engine: a daemon of its own, on temp data, with a
// stand-in for llama-server that takes a few seconds to come up and dies on SIGTERM
// like the real one. Run with `npm test`.
//
// The one scenario here is the switch-off deadlock: a client's turn is loading an
// engine when the person switches the service off, which SIGTERMs that engine. A
// signal-killed child has exitCode null, so a check on exitCode alone kept treating
// it as alive, the health wait polled a dead port for its whole ten minutes, and the
// in-flight count it held made every later turn wait the same ten minutes. The next
// client's turn must finish in seconds instead.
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
// so a SIGTERM during "loading" lands on a process with no port open yet.
const FAKE_ENGINE = `#!/usr/bin/env node
const http = require("node:http");
const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
const sse = (res, obj) => res.write("data: " + JSON.stringify(obj) + "\\n\\n");
setTimeout(() => {
  http.createServer((req, res) => {
    if (req.url === "/health") return res.end(JSON.stringify({ status: "ok" }));
    if (req.url === "/props") return res.end(JSON.stringify({ default_generation_settings: { n_ctx: 4096 } }));
    if (req.url === "/v1/chat/completions") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const words = ["Hello", " from", " the", " fake", " engine"];
      let i = 0;
      const tick = setInterval(() => {
        if (i < words.length) return sse(res, { choices: [{ index: 0, delta: { content: words[i++] } }] });
        clearInterval(tick);
        sse(res, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
        sse(res, { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } });
        res.write("data: [DONE]\\n\\n");
        res.end();
      }, 200);
      return;
    }
    res.statusCode = 404;
    res.end();
  }).listen(port, "127.0.0.1");
}, 3000);
`;

interface Harness {
  api: string;
  acp: string;
  token: string;
  daemon: ChildProcess;
  log: string[];
  stop(): Promise<void>;
}

async function startDaemon(): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), "mh-agent-test-"));
  const home = join(dir, "home");
  const data = join(dir, "data");
  await mkdir(home, { recursive: true });
  await mkdir(data, { recursive: true });
  const engine = join(dir, "fake-llama-server");
  await writeFile(engine, FAKE_ENGINE, { mode: 0o755 });
  const model = join(dir, "fake-model.gguf");
  await writeFile(model, "");
  const apiPort = await freePort();
  const agentPort = await freePort();
  await writeFile(
    join(data, "state.json"),
    JSON.stringify({
      providers: [{ id: "local", adapter: "llamacpp", settings: { binary: engine } }],
      agent: { name: "test", exposed: [{ providerId: "local", model }], lan: { enabled: false, port: agentPort, host: "" } },
    }),
  );
  const log: string[] = [];
  const daemon = spawn(process.execPath, [join(ROOT, "server/daemon.ts")], {
    cwd: ROOT,
    env: { ...process.env, API_PORT: String(apiPort), MODEL_HARNESS_DATA: data, HOME: home },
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
  const service = JSON.parse(await readFile(join(home, ".model-harness", "agent-service.json"), "utf8"));
  const stop = () =>
    new Promise<void>((resolve) => {
      if (daemon.exitCode !== null || daemon.signalCode !== null) return resolve();
      daemon.once("exit", () => resolve());
      daemon.kill("SIGTERM");
    }).then(() => rm(dir, { recursive: true, force: true }));
  return { api, acp: `ws://127.0.0.1:${agentPort}/agent/v1/acp`, token: service.token, daemon, log, stop };
}

/** A minimal ACP client: one socket, numbered requests, the session it opened. */
class Client {
  private ws: WebSocket;
  private next = 1;
  private waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  readonly closed: Promise<void>;
  readonly updates: string[] = [];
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
      } else if (m.method === "session/update") {
        this.updates.push(m.params?.update?.sessionUpdate);
      }
    });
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

  async start() {
    await this.open();
    await this.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const s = await this.request("session/new", { cwd: tmpdir(), mcpServers: [] });
    this.sessionId = s.sessionId;
  }

  prompt(text: string) {
    return this.request("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text }] });
  }

  close() {
    this.ws.close();
  }
}

test("a turn after the service was switched off mid-load finishes in seconds", { timeout: 90_000 }, async () => {
  const h = await startDaemon();
  try {
    const on = () => fetch(`${h.api}/api/agent/on`, { method: "POST" }).then((r) => r.json());
    const off = () => fetch(`${h.api}/api/agent/off`, { method: "POST" }).then((r) => r.json());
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
  }
});
