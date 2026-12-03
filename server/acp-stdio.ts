// The same-machine bridge: an ACP client spawns `node server/acp-stdio.ts` as an agent
// on stdio, and this pipes its JSON-RPC lines to the agent service's WebSocket on
// this machine, with the local token from ~/.model-harness/agent-service.json. The
// token never reaches the client; the file is this user's alone (mode 0600).
//
// The exit code tells the client what happened: 0 when the client closed stdin or the
// service closed cleanly; 2 when the service is off, unreachable or stopped answering,
// at connect time or mid-session, so the client can hold its work and retry once
// it is back; 1 when the harness is broken or refused us (a bad token, a fingerprint
// mismatch, a protocol error, an unreadable service file, an uncaught exception).
// Before any exit, every request still in flight gets a JSON-RPC error saying why, and on
// an exit 2 its `data.reason` says which kind, so a client can read that before the exit
// code: "unreachable" when the bridge never connected, "dropped" when the session was lost.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { connectWebSocket, type WebSocketConnection } from "./ws.ts";

const SERVICE_FILE = join(homedir(), ".model-harness", "agent-service.json");
const CONNECT_TIMEOUT_MS = 10_000;
// A ping every 15 s; nothing back (pong or message) for 30 s means the service is hung or gone.
const LIVENESS = { pingEveryMs: 15_000, timeoutMs: 30_000 };
const OFF = "model-harness's agent service is off. Turn it on in model-harness's Settings → Agent service.";
// Connect errors that mean nothing is listening, or the host is not answering: the service is off or down, not broken.
const UNREACHABLE = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EPIPE"]);
// Close codes that mean the service went away: 1001 going away (switched off or stopping), 1006 no close frame (crash,
// cut, or our own liveness timeout), 1012 and 1013 restarting or try again later.
const WENT_AWAY = new Set([1001, 1006, 1012, 1013]);

interface ServiceFile {
  url?: string | null;
  token?: string;
  fingerprint?: string | null;
}

class BrokenServiceFile extends Error {}

/** The service file, or `{}` when it is missing or unreadable (the service has never run: off). Bad JSON is a broken install. */
async function readService(): Promise<ServiceFile> {
  let text: string;
  try {
    text = await readFile(SERVICE_FILE, "utf8");
  } catch {
    return {};
  }
  try {
    return JSON.parse(text) as ServiceFile;
  } catch (error) {
    throw new BrokenServiceFile(`${SERVICE_FILE} isn't valid JSON: ${(error as Error).message}`);
  }
}

// The requests the client sent that have no answer yet, by id, so an exit can answer every one of them.
const pending = new Map<string, unknown>();
const key = (id: unknown) => JSON.stringify(id);

/** Notes a line the client sent: a request (id and method) is pending until its answer comes back from the service. */
function sent(line: string) {
  try {
    const { id, method } = JSON.parse(line) as { id?: unknown; method?: unknown };
    if (id !== undefined && id !== null && typeof method === "string") pending.set(key(id), id);
  } catch {
    // Not JSON; the service answers with a parse error.
  }
}

/** Notes a line the service sent: an answer (id, no method) settles the request it is for. */
function received(line: string) {
  try {
    const { id, method } = JSON.parse(line) as { id?: unknown; method?: unknown };
    if (id !== undefined && id !== null && typeof method !== "string") pending.delete(key(id));
  } catch {
    // Not JSON; passed through as it is.
  }
}

/** Why an exit 2 happened, as the client reads it from the error's `data.reason`: never set on any other exit. */
type HoldReason = "unreachable" | "dropped";

/** Answers every pending request with one error, so the client reads why instead of a silent exit, and writes the same to stderr. */
function refuse(message: string, reason?: HoldReason) {
  for (const id of pending.values()) {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message, ...(reason ? { data: { reason } } : {}) } })}\n`);
  }
  pending.clear();
  process.stderr.write(`model-harness: ${message}\n`);
}

/** Answers what is pending with `message` and exits with `code`, after a moment for the lines the client wrote at spawn to arrive. */
async function exit(code: 0 | 1 | 2, message?: string, options: { settle?: boolean; reason?: HoldReason } = {}) {
  if (options.settle) await new Promise((resolve) => setTimeout(resolve, 200));
  if (message) refuse(message, options.reason);
  process.exit(code);
}

/** The exit for a socket that closed: 0 clean, 2 if the service went away, 1 if it refused us or broke the protocol. */
function closed(code: number, reason: string) {
  const dropped = { reason: "dropped" } as const;
  if (code === 1000) return exit(0, pending.size ? "model-harness's agent service closed the connection" : undefined);
  if (code === 1001) return exit(2, reason || "model-harness's agent service was switched off", dropped);
  if (WENT_AWAY.has(code)) return exit(2, `model-harness's agent service stopped answering${reason ? ` (${reason})` : ""}`, dropped);
  return exit(1, `model-harness's agent service closed the connection (${code}${reason ? ` ${reason}` : ""})`);
}

async function main() {
  const held: string[] = [];
  let socket: WebSocketConnection | null = null;
  let stdinClosed = false;
  // The client gone: nothing to answer, nothing to say.
  process.stdout.on("error", () => process.exit(0));
  for (const event of ["uncaughtException", "unhandledRejection"] as const) {
    process.on(event, (error: unknown) => void exit(1, `model-harness's bridge failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`));
  }
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on("line", (line) => {
    if (!line.trim()) return;
    sent(line);
    if (socket) socket.send(line);
    else held.push(line);
  });
  input.on("close", () => {
    stdinClosed = true;
    // Before the socket is up, main goes on: it answers what was sent and exits, so a closed stdin is never a silent exit.
    socket?.close(1000, "client closed");
  });
  let service: ServiceFile;
  try {
    service = await readService();
  } catch (error) {
    return exit(1, (error as Error).message, { settle: true });
  }
  // The daemon writes `url` null while the service is off, and marks it off as it exits. A url
  // nothing answers at is the same thing after a crash: the daemon starts off every time.
  if (!service.url || !service.token) return exit(2, OFF, { settle: true, reason: "unreachable" });
  try {
    socket = await connectWebSocket(service.url, {
      headers: { Authorization: `Bearer ${service.token}` },
      fingerprint: service.fingerprint ?? undefined,
      connectTimeoutMs: CONNECT_TIMEOUT_MS,
      liveness: LIVENESS,
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && UNREACHABLE.has(code)) return exit(2, `${OFF} (Nothing answers at ${service.url}: ${code}.)`, { settle: true, reason: "unreachable" });
    return exit(1, `Could not reach model-harness's agent service at ${service.url}: ${(error as Error).message}`, { settle: true });
  }
  socket.onMessage((text) => {
    received(text);
    process.stdout.write(`${text}\n`);
  });
  socket.onClose(({ code, reason }) => {
    if (stdinClosed) return exit(0);
    return closed(code, reason);
  });
  for (const line of held) socket.send(line);
  held.length = 0;
  if (stdinClosed) socket.close(1000, "client closed");
}

void main();
