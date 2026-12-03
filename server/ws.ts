// WebSockets for ACP, both ends, on the `ws` package: the agent service accepts one
// and the stdio bridge opens one to it. The library does the handshake and the
// framing; this file keeps the connection shape the rest of the server uses, and
// the fingerprint pinning on the client side, which happens before a single byte
// (the bearer token included) is sent to the server.
import type { IncomingMessage } from "node:http";
import { connect as connectTcp, isIP, type Socket } from "node:net";
import { connect as connectTls, type TLSSocket } from "node:tls";
import { WebSocket, WebSocketServer } from "ws";

const MAX_MESSAGE = 64 * 1024 * 1024;
const PING_EVERY_MS = 30_000;
const TICK_MS = 5_000;

type Listener<T> = (value: T) => void;

export interface Liveness {
  /** How often a ping goes out while nothing else is being sent. */
  pingEveryMs: number;
  /** How long the peer may stay silent (no pong, no message) before the connection is cut as dead; 0 never cuts. */
  timeoutMs: number;
}

/** One open WebSocket. `send` queues a text message; `onMessage` gets each whole text message. */
export class WebSocketConnection {
  private messageListeners: Listener<string>[] = [];
  private closeListeners: Listener<{ code: number; reason: string }>[] = [];
  private closed = false;
  private tick: ReturnType<typeof setInterval>;
  private lastHeard = Date.now();
  private lastPing = Date.now();
  private readonly socket: WebSocket;

  /** Pings every 30 s with no timeout unless `liveness` says otherwise: the server never cuts a slow client, the bridge cuts a silent service. */
  constructor(socket: WebSocket, liveness: Liveness = { pingEveryMs: PING_EVERY_MS, timeoutMs: 0 }) {
    this.socket = socket;
    const heard = () => (this.lastHeard = Date.now());
    socket.on("message", (data) => {
      heard();
      // Binary is read as text too: ACP is JSON either way.
      const text = Array.isArray(data) ? Buffer.concat(data).toString("utf8") : data.toString("utf8");
      for (const listener of this.messageListeners) listener(text);
    });
    // ws answers the peer's pings by itself (autoPong), so a pong proves the peer's event loop is turning, busy or not.
    socket.on("pong", heard);
    socket.on("ping", heard);
    socket.on("close", (code, reason) => this.finish(code, reason.toString("utf8")));
    socket.on("error", () => this.finish(1006, "connection error"));
    this.tick = setInterval(() => {
      if (socket.readyState !== WebSocket.OPEN) return;
      const now = Date.now();
      if (liveness.timeoutMs > 0 && now - this.lastHeard >= liveness.timeoutMs) {
        // Nothing for the whole timeout: the peer is hung or gone. terminate() cuts the socket; ws then emits close 1006.
        socket.terminate();
        this.finish(1006, `no answer in ${Math.round(liveness.timeoutMs / 1000)} s`);
        return;
      }
      if (now - this.lastPing >= liveness.pingEveryMs) {
        this.lastPing = now;
        socket.ping();
      }
    }, Math.min(TICK_MS, liveness.pingEveryMs));
  }

  get isClosed() {
    return this.closed;
  }

  onMessage(listener: Listener<string>) {
    this.messageListeners.push(listener);
  }

  onClose(listener: Listener<{ code: number; reason: string }>) {
    this.closeListeners.push(listener);
  }

  send(text: string) {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) return;
    this.socket.send(text);
  }

  close(code = 1000, reason = "") {
    if (this.closed) return;
    // ws waits for the peer's close frame and tears the socket down itself if none comes.
    this.socket.close(code, reason.slice(0, 123));
  }

  private finish(code: number, reason: string) {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.tick);
    for (const listener of this.closeListeners) listener({ code, reason });
  }
}

const server = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE, perMessageDeflate: false });

/** Finishes the server side of an upgrade the HTTP server received, and hands the connection back. */
export function acceptWebSocket(req: IncomingMessage, socket: Socket, head: Buffer): Promise<WebSocketConnection> {
  if (req.headers.upgrade?.toLowerCase() !== "websocket") return Promise.reject(new Error("Not a WebSocket upgrade"));
  return new Promise((resolve, reject) => {
    const failed = (error: Error) => reject(error);
    socket.once("error", failed);
    server.handleUpgrade(req, socket, head, (ws) => {
      socket.off("error", failed);
      socket.setNoDelay(true);
      resolve(new WebSocketConnection(ws));
    });
  });
}

/** Refuses an upgrade with a plain HTTP answer, and ends the socket. */
export function refuseUpgrade(socket: Socket, status: number, message: string) {
  const body = JSON.stringify({ error: { message } });
  socket.end(`HTTP/1.1 ${status} ${status === 401 ? "Unauthorized" : status === 404 ? "Not Found" : "Error"}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
}

export interface ConnectOptions {
  headers?: Record<string, string>;
  /** For wss: the certificate's SHA-256 fingerprint (hex, colons or not, any case) the server must present. Nothing else is trusted. */
  fingerprint?: string;
  /** How long the whole connect (TCP, TLS, the upgrade) may take before it fails with code ETIMEDOUT. Unlimited when left out. */
  connectTimeoutMs?: number;
  /** Pings and the silence after which the connection is cut, once open. The default pings every 30 s and never cuts. */
  liveness?: Liveness;
}

export const normalizeFingerprint = (value: string) => value.replace(/^sha256:/i, "").replace(/:/g, "").toLowerCase();

/** Opens the transport to `target` and resolves once it is connected and, for wss, its certificate matches the pinned fingerprint. */
function openSocket(target: URL, secure: boolean, fingerprint: string | undefined): Promise<Socket | TLSSocket> {
  const port = Number(target.port) || (secure ? 443 : 80);
  return new Promise((resolve, reject) => {
    const socket: Socket | TLSSocket = secure
      // The certificate is checked by fingerprint alone, so no CA and no name check; SNI only for a name, since TLS allows no IP there.
      ? connectTls({ host: target.hostname, port, rejectUnauthorized: false, ...(isIP(target.hostname) ? {} : { servername: target.hostname }) })
      : connectTcp({ host: target.hostname, port });
    const fail = (error: Error) => {
      socket.destroy();
      reject(error);
    };
    socket.once("error", fail);
    socket.once(secure ? "secureConnect" : "connect", () => {
      if (secure) {
        const presented = (socket as TLSSocket).getPeerCertificate().fingerprint256 ?? "";
        if (!fingerprint || normalizeFingerprint(presented) !== normalizeFingerprint(fingerprint)) {
          return fail(new Error(fingerprint ? "The server's certificate doesn't match the pinned fingerprint" : "No fingerprint to pin the server's certificate to"));
        }
      }
      socket.off("error", fail);
      socket.setNoDelay(true);
      resolve(socket);
    });
  });
}

/** Opens a WebSocket to `url` (ws:// or wss://), with the headers given, and resolves once the server has accepted. */
export async function connectWebSocket(url: string, options: ConnectOptions = {}): Promise<WebSocketConnection> {
  const target = new URL(url);
  const secure = target.protocol === "wss:";
  if (!secure && target.protocol !== "ws:") throw new Error(`Not a WebSocket URL: ${url}`);
  // One deadline over the whole connect; a host that swallows SYNs would otherwise hold the caller for the kernel's minutes.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const opened: { socket?: Socket | TLSSocket } = {};
  const deadline = new Promise<never>((_, reject) => {
    if (!options.connectTimeoutMs) return;
    timer = setTimeout(() => {
      opened.socket?.destroy();
      reject(Object.assign(new Error(`No answer from ${target.host} in ${Math.round(options.connectTimeoutMs! / 1000)} s`), { code: "ETIMEDOUT" }));
    }, options.connectTimeoutMs);
  });
  try {
    return await Promise.race([deadline, connect(url, target, secure, options, opened)]);
  } finally {
    clearTimeout(timer);
  }
}

async function connect(url: string, target: URL, secure: boolean, options: ConnectOptions, opened: { socket?: Socket | TLSSocket }): Promise<WebSocketConnection> {
  // The socket is opened and pinned here, then handed to ws, so the handshake (and the token in its headers) goes only to a server that proved itself.
  const socket = await openSocket(target, secure, options.fingerprint);
  opened.socket = socket;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: options.headers, perMessageDeflate: false, maxPayload: MAX_MESSAGE, createConnection: () => socket });
    ws.once("unexpected-response", (_req, res) => {
      let body = "";
      res.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
      res.on("end", () => {
        let message = body;
        try {
          message = JSON.parse(body).error?.message ?? body;
        } catch {
          // Plain text or nothing.
        }
        socket.destroy();
        reject(new Error(`The server answered ${res.statusCode}${message ? `: ${message}` : ""}`));
      });
    });
    ws.once("error", (error) => {
      socket.destroy();
      reject(error);
    });
    ws.once("open", () => resolve(new WebSocketConnection(ws, options.liveness)));
  });
}
