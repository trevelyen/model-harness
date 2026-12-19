# Agent service

model-harness can act as an ACP agent ([agentclientprotocol.com](https://agentclientprotocol.com), protocol version 1). The model runs on this machine. Every file read, file write and command happens on the client's machine. A client on the same machine spawns it over stdio. A client on another machine reaches it over a TLS WebSocket, with a token per paired client and the certificate's fingerprint pinned at pairing.

Any ACP client can use it on the same machine. A client on another machine also has to do the pairing step below. There is an OpenAI-compatible endpoint beside it for tools that just want a model.

## Where it lives

- `server/agent.ts` is the service. It runs its own `http.Server` (or `https.Server` when other machines are allowed), separate from the daemon's `/api/` server, so nothing under `/api/` (files, shell, chats, the proxy, ComfyUI) is reachable on its port. It owns pairing, tokens, the listener, the service file, and the WebSocket upgrade at `/agent/v1/acp`.
- `server/acp.ts` is the agent: JSON-RPC over one WebSocket, sessions, the prompt loop against the engine, the tools mapped onto the client's `fs/*` and `terminal/*`, and MCP tool calls through `mcp/message` or loopback HTTP. Sessions are saved under `data/agent-sessions/<id>.json`, so `session/load` works across daemon restarts and connections. See Cut turns for what is saved while a turn runs.
- `server/ws.ts` wraps the `ws` package for both ends. On the client side it opens and pins the TLS socket before handing it to `ws`, so the bearer token only goes to a server that matched the pinned fingerprint. `server/mdns.ts` builds its records on `multicast-dns`. Both packages are pinned to exact versions. `server/tls.ts` makes the self-signed certificate, and `server/acp-stdio.ts` is the same-machine bridge. The daemon runs on Node's own type stripping, so none of these files may use TypeScript-only runtime syntax (enums, namespaces, parameter properties).
- `server/data.ts` reads `agent` from `data/state.json`, which the settings page saves: the name, the exposed models, and the LAN switch, port and host. Changes apply without a restart.
- The on/off switch is not saved anywhere. It lives in the daemon's memory and is off at every daemon start. The settings page sets it with `POST /api/agent/on` and `POST /api/agent/off`, and reads it back as `on` in `GET /api/agent/status`. Nothing else turns it on.
- `~/.model-harness/agent.json` (mode 0600) holds the server's id and the paired clients, as sha256 token hashes. `~/.model-harness/agent-cert.pem` and `agent-key.pem` (0600) are the certificate, made once with the machine's `openssl`. `~/.model-harness/agent-service.json` (0600) is the discovery file for clients on this machine. See Same machine.

## The listener

One port, default 8742, set in Settings → Agent service, open only while the switch is on. With **Other machines** off it is plain `http`/`ws` on 127.0.0.1. With it on, the same port binds every interface (or the one address chosen) and everything is TLS with this machine's certificate, loopback included. The service file says which scheme is in use.

Switching off closes the port at once, stops the mDNS announcement, and closes every ACP connection with code 1001 ("model-harness's agent service was switched off"). A socket that doesn't answer the close frame is cut after 2 s. It also unloads the engine if only agent clients were using its model. A model the app's own chats are using stays loaded.

| Method | Path | Auth | What |
| --- | --- | --- | --- |
| GET | `/agent/v1/health` | none | `{ service: "model-harness", version: 1, server: { id, name }, fingerprint: "sha256:<hex>" \| null, acp: "/agent/v1/acp" }`. For probing a host before pairing. |
| POST | `/agent/v1/pair` | none, rate limited | Trades a pairing code for a token. Below. |
| GET (upgrade) | `/agent/v1/acp` | bearer on the upgrade | The ACP WebSocket. A missing or unknown token answers 401 and no upgrade. |
| GET | `/agent/v1/models` | bearer | The exposed models, OpenAI list shape with facts (engine, size, context, tool and thinking support). |
| POST | `/agent/v1/chat/completions` | bearer | OpenAI chat completions over the exposed models, with streaming, tools and `reasoning_effort`. |

Anything else answers 404. A plain GET on `/agent/v1/acp` answers 426.

## Security

- **Pairing.** Settings → Agent service → Pair a client shows a 6-digit code, good for 2 minutes and one use, with the certificate fingerprint beside it. The client sends `POST /agent/v1/pair` with `{ "code": "728339", "client": { "name": "my-editor", "machine": "laptop", "id": "<the client machine's stable id>" } }` and gets back `{ "token", "client": { "id" }, "server": { "id", "name", "version" }, "fingerprint": "sha256:<hex>" | null, "acp": "wss://<host>:8742/agent/v1/acp" }`. A wrong or expired code answers 403 `bad_pairing_code`. Five failures from one address in a minute answer 429 `rate_limited` for the rest of that minute.
- **Fingerprint pinning.** The fingerprint is SHA-256 over the certificate's DER bytes: `sha256:<lowercase hex>` in JSON, bare hex in the mDNS TXT. The client trusts no CA. It compares the fingerprint the TLS connection presents with the one the user read beside the code, pins it, and refuses any later connection whose certificate differs. A relayed pairing code proves nothing on its own; the fingerprint is the proof. Deleting the two pem files makes a new certificate, and every client has to pair again.
- **Tokens.** 32 random bytes, base64url, given out once at pairing and kept only as sha256 hashes. Revoking a client in Settings stops its token at once. The token goes in `Authorization: Bearer <token>` on the WebSocket upgrade and on every HTTP request except `health` and `pair`.
- **No access to this machine.** The agent never touches this machine's disk or shell for a client. Its tools go back through the client's `fs/*` and `terminal/*`.

## Same machine

The daemon writes `~/.model-harness/agent-service.json` at start and whenever the settings, the listener or the exposed models change:

```json
{
  "service": "model-harness", "version": 1,
  "server": { "id": "<uuid>", "name": "<hostname>" },
  "url": "wss://127.0.0.1:8742/agent/v1/acp",
  "http": "https://127.0.0.1:8742/agent/v1",
  "token": "…",
  "fingerprint": "sha256:<hex>",
  "command": { "command": "node", "args": ["/abs/path/to/model-harness/server/acp-stdio.ts"] },
  "lan": { "host": "0.0.0.0", "port": 8742, "addresses": ["<this machine's LAN address>"] },
  "models": ["<model id>", "<model id>"],
  "updatedAt": 1700000000000
}
```

A client spawns `command.command` with `command.args`, from any cwd, as an ACP agent on stdio. It never needs to read `token` or connect to `url` itself. The bridge reads the file, opens the WebSocket at `url` with the token (pinning `fingerprint` when the scheme is `wss`), and pipes newline-delimited JSON-RPC between stdio and the socket.

While the service is off, `url`, `http`, `fingerprint` and `lan` are null and `models` is `[]`. The daemon writes the file that way at start, on every switch, and once more as it exits. The bridge then answers each request with a JSON-RPC error `-32000` ("model-harness's agent service is off. Turn it on in model-harness's Settings → Agent service."), writes the same line to stderr, and exits 2. `fingerprint` is null while other machines are off, and `lan` is null when other machines aren't allowed. `token` belongs to the automatic client "This machine", which can't be revoked. Deleting the file gives it a fresh token on the next start.

### The bridge's exit code

A client can read the exit code to tell "the model server is down, try later" apart from "something is broken":

- **0**: clean. The client closed the bridge's stdin, or the service closed with 1000.
- **2**: the service is off, unreachable or stopped answering. Worth holding and retrying. At connect time: `url` or `token` is null, the file is missing or unreadable, or the connect fails with ECONNREFUSED, ECONNRESET, ETIMEDOUT, EHOSTUNREACH or ENETUNREACH, or takes more than 10 s. Mid-session: the socket closes with 1001 (switched off, or the daemon stopping), 1006 (no close frame: the daemon killed or crashed), 1012 or 1013, or the liveness timeout.
- **1**: broken or refused. The service file isn't valid JSON, the upgrade was answered 401/403 or any other status, the certificate doesn't match the pinned fingerprint, the socket closed with any other code (1002, 1011, …), or the bridge itself threw.

Before any exit, the bridge answers every request still in flight with a JSON-RPC error `-32000` carrying the same message it writes to stderr. On an exit 2 that error also carries `data: { reason }`: `"unreachable"` when the bridge never connected, `"dropped"` when the session was lost. An exit 1 never carries a reason.

**Liveness.** The bridge pings the service every 15 s. When nothing comes back for 30 s it terminates the socket and exits 2, so a hung daemon is noticed 30–35 s after it last answered. A service busy in a long generation still answers pings, so a long prompt is never cut. The server's side keeps a 30 s keepalive ping with no timeout, so a slow client is never cut by the service.

## Discovery

Two ways to find a service on another machine, both leading to the same `pair` and `acp` routes:

- **mDNS**: service type `_model-harness._tcp`, instance name the server's name (the hostname unless the user set one), port 8742, TXT `v=1`, `id=<server id>`, `fp=<fingerprint hex>`, `acp=/agent/v1/acp`, `pair=/agent/v1/pair`. Advertised only while other machines are on.
- **A host and port typed by hand.**

## ACP, as model-harness implements it

One WebSocket is one agent process's worth of ACP: one JSON-RPC message per text frame, `initialize` first, any number of sessions. Closing it ends its sessions; saved sessions stay loadable.

- `initialize` → `{ protocolVersion: 1, agentInfo: { name: "model-harness", title, version }, agentCapabilities: { loadSession: true, promptCapabilities: { image: false, audio: false, embeddedContext: true }, mcpCapabilities: { http: true, sse: false, acp: true } }, authMethods: [] }`. The client's `clientCapabilities.fs.readTextFile`, `.fs.writeTextFile` and `.terminal` decide which of the agent's own tools the model is offered. `authenticate` answers `{}`, since the bearer token is the authentication.
- `session/new { cwd, mcpServers, _meta }` → `{ sessionId, models: { availableModels: [{ modelId, name, description, _meta: { totalContextTokens } }], currentModelId }, modes: { availableModes: [ask, auto], currentModeId: "ask" }, configOptions }`. `availableModels` are the exposed models. `description` carries engine, size, quant, trained context and whether it thinks. `_meta.totalContextTokens` is the context one session really gets on that model, left out only when the engine can't say. `_meta["model-harness"]` may carry `model` (a modelId), `systemPrompt` (appended to the agent's own system prompt) and `reasoningEffort` (`off | low | medium | high`). `cwd` is a path on the client's machine. The agent sends it to the model as context and never resolves it here.
- `configOptions` is `[{ id: "thought_level", name: "Thinking", type: "select", category: "thought_level", currentValue, options: [{ value: "off" | "low" | "medium" | "high", name }] }]`, switched with `session/set_config_option { sessionId, configId: "thought_level", value }` → `{ configOptions }`. The default is `medium` for a model with a thinking switch, `off` otherwise.
- `session/set_model { sessionId, modelId }` and `session/set_mode { sessionId, modeId }`. `ask` asks before every file write and command. `auto` asks for nothing.
- `session/prompt { sessionId, prompt }` runs the loop on this machine: a streamed call to the engine, `agent_thought_chunk` for reasoning, `agent_message_chunk` for text, then each tool call as `tool_call` (status `in_progress`, `kind` read/edit/execute/other, `locations`, `rawInput`) and `tool_call_update` (status `completed`/`failed`, `content` as text, a `diff` for edits, a `terminal` while a command runs), until the model stops. `usage_update { used, size }` follows each model call. Answers `{ stopReason: "end_turn" | "max_tokens" | "max_turn_requests" | "cancelled" }`. Text blocks are the prompt, `resource` blocks go to the model as tagged file contents, and images and audio get a placeholder.
- When the prompt has to wait for a model to load or swap, the first update is `agent_thought_chunk` "Loading <model>…" and the prompt stays open. One model fits on the GPU at a time, and a swap waits for the replies in flight on the other model. A turn cancelled while it waits stops waiting at once and loads nothing.
- `session/cancel` (notification) aborts the model call and kills the session's terminals. The prompt answers `cancelled`.
- `session/load { sessionId, cwd, mcpServers, _meta }` replays the history as `user_message_chunk`, `agent_thought_chunk`, `agent_message_chunk` and `tool_call` updates (`completed`, or `failed` for a call a cut ended), then answers the same `models`/`modes`/`configOptions` as `session/new`. `_meta["model-harness"].systemPrompt` is taken again, newest copy wins. The saved mode and thought level are kept.
- The agent's own tools, offered as the client's capabilities allow: `read_file { path, line?, limit? }` → `fs/read_text_file`; `write_file { path, content }` → `fs/write_text_file`; `edit_file { path, old_string, new_string, replace_all? }` → read, exact replace, write, reported with a diff; `run_command { command, cwd?, timeout_seconds? }` → `terminal/create` (`/bin/sh -lc <line>`, or `cmd.exe /d /s /c` when the cwd looks like Windows), `terminal/wait_for_exit` (killed after the timeout, 120 s by default), `terminal/output`, `terminal/release`. In `ask` mode a write or command first goes through `session/request_permission` with `allow_once`, `allow_always` (for that kind, this session) and `reject_once`. A cancelled outcome cancels the prompt.
- **MCP servers** in `mcpServers` are listed with `tools/list` at `session/new` and `session/load` and offered to the model as `mcp__<server name>__<tool name>`. A call is `tools/call { name, arguments }`. `content[]` text comes back to the model, and `isError` marks the call failed. These calls never go through `session/request_permission`. Transports: `{ type: "http", name, url, headers }` is POSTed on loopback with the headers (stateless, no MCP `initialize`). `{ type: "acp", name, serverId }` goes back over the socket as a request `mcp/message { serverId, requestId, method, params, sessionId }`, answered `result: { result }` or `result: { error: { code, message, data? } }`. An outer JSON-RPC error (-33001 unknown serverId, -32602 bad params) means the binding failed. A client on another machine should use `acp` entries, since this machine can't reach its loopback.
- **Ending a turn through a tool.** When the model is offered any tool at all (its template takes tools, and the client declared a capability above or passed an MCP server), it is also offered `done { result }` and `ask_user { question }`, and the system prompt tells it every reply must call a tool. `done` is the final answer, a plain answer included. `ask_user` stops to ask the person something. Either ends the turn as `end_turn` once the calls beside it have run. Neither is reported as a tool call: `result` or `question` streams as an `agent_message_chunk`, set off by a blank line when the turn already said something, and `session/load` replays it the same way. A model whose template takes no tools, or a session with no tools, gets neither, and a reply with no call ends the turn as before.
- **Reminders.** Small models often say what they'll do next ("Now rewrite `scanner.rs`:") and then make no call. In a session with `done`, a reply with no tool call doesn't end the turn, from the first reply on. The agent adds the user message "No tool was called. Carry on, call `done` with your answer if you're finished, or call `ask_user` if you need something from the user." to the history, marked `reminder: true`, and calls the model again. At most 3 reminders in a row; any tool call resets the count. A reply with no call after the third ends the turn as `max_turn_requests`, and the client is shown "The model stopped without finishing: it made no tool call after 3 reminders." as message text. That line is saved as an assistant message marked `notice: true`: `session/load` replays it, and the engine never sees it. A `max_tokens` cut-off ends the turn as before. The reminder is saved and sent to the engine, but `session/load` doesn't replay it. One the turn was cut after, before the model said anything, is dropped by the same pass that closes cut turns. Because it is a user message, the Qwen template drops the thinking from replies before it.
- A failure the engine can't recover from mid-prompt (context size exceeded, the engine gone) answers `session/prompt` with a JSON-RPC error `-32000` carrying the engine's message. The session's terminals are killed and the history so far is saved first. A tool call the engine couldn't replay (cut short by `max_tokens`, or with arguments that aren't a JSON object) is reported failed but dropped from the saved history, since llama-server's chat template rejects a history holding one. A tool that fails is a `tool_call_update` with status `failed`, and the loop goes on. A request the agent can't serve answers a JSON-RPC error (-32601 unknown method, -32602 bad params or unknown session/model, -32000 no models exposed or a prompt already running). There is no idle timeout.
- **Cut turns.** A turn can be cut mid-answer: the switch, the client gone (the bridge's liveness check gives up on a frozen daemon), the engine dead, or the daemon stopped or killed. What it had done stays in the session and the next prompt carries it on. The streaming reply joins the history at its first token, marked `cut: true`, and the file is rewritten at most once a second while it grows. Each tool result is saved as it comes back. The saved session carries `turn` while a prompt runs, cleared when it ends normally, so a file that still has it was cut. The daemon's exit writes every running turn at once, so a SIGTERM loses nothing. A kill -9 or a freeze loses at most the last second. On the next `session/load` or `session/prompt`, a call with no result gets one saying it was cut and may or may not have run, and a reply cut before it said anything is dropped. The next user message is marked `afterCut`, and the engine reads it with a note in front: the turn was cut, the reply above stops where it was cut, a cut call may or may not have run, the thinking it had streamed so far, and to carry on without repeating itself. The note is built for the engine only. It is never saved or replayed. The thinking goes in the note because the Qwen template drops `reasoning_content` from turns before the last user message. The continuation is not an assistant prefill, because llama-server refuses a prefill when `enable_thinking` is on and the resume always arrives as a new user message anyway. A session has one owner across the daemon. `session/load` of a session another connection still holds ends that connection's turn and waits for its save, and a connection that has lost the session never writes its file again. `cut`, `unfinished`, `afterCut`, `reminder` and `notice` are the agent's own marks and are taken off before anything reaches the engine.
- `context_window` in the model list, and `_meta.totalContextTokens` in the ACP catalog, is what one session really gets: the engine's loaded context when the model is loaded, otherwise the configured size capped at the model's trained context. llama-server runs 4 slots on one shared KV cache, so concurrent sessions share that window.

## What a client does

- Same machine: spawn `command` from the service file as an ACP agent on stdio.
- Another machine: find the service by mDNS or a typed host and port, pair (send the code, show the fingerprint to the user, keep the token), then open the `wss` socket with the pinned fingerprint and the token.
- Answer `fs/*`, `terminal/*` and `session/request_permission` by its own policy.
- Optionally pass its MCP servers, as `acp` entries when it's on another machine.

## Trying it by hand

```sh
# Switch the service on or off, as the settings page does (API_PORT is the daemon's port).
curl -X POST http://127.0.0.1:$API_PORT/api/agent/on
curl -X POST http://127.0.0.1:$API_PORT/api/agent/off
# Act as an ACP client on this machine. While the service is off it answers the error and exits 2.
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}' \
  | node server/acp-stdio.ts
# The HTTP routes.
TOKEN=$(node -e 'console.log(require(process.env.HOME+"/.model-harness/agent-service.json").token)')
curl -sk https://127.0.0.1:8742/agent/v1/health
curl -sk -H "Authorization: Bearer $TOKEN" https://127.0.0.1:8742/agent/v1/models
```
