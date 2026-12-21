import { useSyncExternalStore } from "react";
import type { Effort, FileChange, ReasoningSupport, Settings, ToolEvent, Usage } from "../adapters/types";
import type { HarnessDefinition } from "../harnesses/types";
import { defaultHarness } from "../harnesses/registry";

export interface Provider {
  id: string;
  name: string;
  adapter: string;
  settings: Settings;
}

export interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
  reasoning?: string;
  status?: string;
  error?: string;
  streaming?: boolean;
  model?: string;
  /** The model's display name, as the model menu showed it. */
  modelLabel?: string;
  usage?: Usage;
  /**
   * A reply from an agent harness, in the order it happened: text, then the
   * tools it ran, then more text. `content` still holds all the text joined.
   */
  parts?: MessagePart[];
  /** Files this reply changed, in order, for the changes pane. */
  changes?: FileChange[];
  startedAt?: number;
  /** When the first text or reasoning arrived, after loading and reading the prompt. */
  firstTokenAt?: number;
  finishedAt?: number;
  /** A voice chat's turn: seconds into its session, and whether it was typed or cut off. */
  voice?: { at: number; typed?: boolean; cutOff?: boolean };
  /** A sound chat's turn: what was asked for, or the tracks made for it. */
  sound?: SoundTurn;
}

export type SoundMode = "song" | "instrumental" | "effect";

export interface SoundTrack {
  /** Its file name in data/sound/<chat id>/. */
  file: string;
  seconds: number;
  seed: number;
}

/** The audio a cover is made from. */
export interface SoundCover {
  /** Its file name in data/sound/<chat id>/. */
  file: string;
  /** What to call it: the dropped file's name, or the take's. */
  name: string;
  /** How closely the cover follows it, from 0 to 1. */
  strength: number;
}

export interface SoundTurn {
  mode: SoundMode;
  /** Seconds asked for; 0 let the model choose. */
  seconds: number;
  /** The model's display name. */
  model: string;
  lyrics?: string;
  cover?: SoundCover;
  /** A reply's tracks, and while it's being made, how many and how far along. */
  tracks?: SoundTrack[];
  takes?: number;
  progress?: number;
}

export type MessagePart = { type: "text"; text: string } | ({ type: "tool" } & ToolEvent);

/** A system prompt saved by name, to load into any harness. */
export interface SavedPrompt {
  id: string;
  name: string;
  text: string;
}

/** A chat's thinking settings. Undefined thinking means the model's default. */
export interface ReasoningChoice {
  thinking?: boolean;
  effort: Effort;
}

export type ConversationKind = "text" | "voice" | "sound" | "image" | "video";

export interface Conversation {
  id: string;
  title: string;
  messages: Message[];
  harnessId: string;
  reasoning?: ReasoningChoice;
  createdAt: number;
  updatedAt: number;
  /** The parent chat this staff agent belongs to. Absent for top-level chats. */
  parentId?: string;
  /** The staff slug, set by the parent agent when it created this chat. */
  staffName?: string;
  /** What the chat makes. Absent on chats saved before kinds existed, which are text. */
  kind?: ConversationKind;
}

export interface Selection {
  providerId: string;
  model: string;
  label: string;
  reasoning?: ReasoningSupport;
}

export interface State {
  providers: Provider[];
  harnesses: HarnessDefinition[];
  conversations: Conversation[];
  activeId: string | null;
  selection: Selection | null;
  harnessId: string;
  /** Thinking settings for new chats: whatever was used last. */
  reasoning: ReasoningChoice;
  /** What the context bar's full width stands for: the most the model can handle, or your limit. */
  contextBar: "model" | "limit";
  /** Whether the header shows the GPU load meter. VRAM and RAM always show. */
  showGpuLoad: boolean;
  /** The accent colour as a hex value. Absent, it uses the theme's own. */
  accent?: string;
  /** Send saved code to the page straight away. Off, it reaches the page on a restart. Read by vite.config.ts and server/pi.ts. */
  hotReload: boolean;
  prompts: SavedPrompt[];
  /** The settings dialog's size once dragged. Absent, it uses the default from the CSS. */
  settingsSize?: { width: number; height: number };
  /** Providers folded shut in the model menu, by id. */
  collapsedProviders?: string[];
  /** When the last page closes, the daemon stops llama-server and the voice server. Read by server/api.ts. */
  stopOnClose: boolean;
  /** Voice chats: the service, each service's settings as changed in the sheet, and whether the mic is used. */
  voice: VoiceSettings;
  sound: SoundSettings;
  comfy: ComfySettings;
  image: ImageSettings;
  agent: AgentSettings;
}

/**
 * Settings → Agent service: serving the local models to ACP clients. Read by server/agent.ts.
 * The service's on/off is not saved: the daemon holds it, and the page sets it through /api/agent/on and /off.
 */
export interface AgentSettings {
  /** What clients see this machine as. Default: empty, which the server reads as the hostname. */
  name: string;
  /** The models clients may use: a provider's id and the model's path, as the model menu knows them. */
  exposed: { providerId: string; model: string }[];
  /** Serve other machines too. Off, the listener stays on 127.0.0.1. */
  lan: { enabled: boolean; port: number; host: string };
}

export type ImageMode = "txt2img" | "img2img" | "edit" | "upscale";

/** Image chats: the mode, and for each mode the workflow and model file picked in the composer's sheet. */
export interface ImageSettings {
  mode: ImageMode;
  models: Partial<Record<ImageMode, { workflow: string; file: string }>>;
}

/** Settings → ComfyUI: run it from a folder here, or use one running elsewhere. */
export interface ComfySettings {
  mode: "local" | "remote";
  /** The folder ComfyUI was cloned into, with its main.py. */
  folder: string;
  /** A remote ComfyUI's address, such as http://192.168.1.20:8188. */
  url: string;
}

export interface SoundSettings {
  mode: SoundMode;
  /** Seconds for each mode, as last picked. 0 lets the model choose. */
  seconds: Record<SoundMode, number>;
  /** Which model makes songs. Instrumentals are Flash's when it's picked and ACE-Step's otherwise, effects Stable Audio Open's. */
  songModel: "ace-step" | "ace-music-flash" | "yue";
  takes: number;
  /** Diffusion steps. Absent, the model's default. */
  steps?: number;
  /** A fixed seed, or absent for a new one each time. */
  seed?: number;
  format: "wav" | "flac";
  /** How closely covers follow their source, from 0 to 1. Absent, 1. */
  coverStrength?: number;
}

export interface VoiceSettings {
  service: string;
  mic: boolean;
  values: Record<string, Record<string, unknown>>;
  /** What leaving a voice chat does to the voice server, which holds its models in GPU memory. */
  onLeave: "ask" | "stop" | "keep";
}

// Chats and settings live in the repo's data/ folder, through the dev server.
// The browser only keeps API keys, plus the old copy until it is moved over.
const LEGACY_KEY = "model-harness:v1";
const SECRETS_KEY = "model-harness:secrets";
const SECRET_FIELDS = ["apiKey"];

export const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

const seed: State = {
  providers: [
    {
      id: "local",
      name: "Local GGUF",
      adapter: "llamacpp",
      settings: { modelsDir: "./models", binary: "llama-server", gpuLayers: "", contextSize: "98304", kvCache: "q8_0", extraArgs: "" },
    },
  ],
  harnesses: [defaultHarness],
  conversations: [],
  activeId: null,
  selection: null,
  harnessId: defaultHarness.id,
  reasoning: { effort: "high" },
  contextBar: "limit",
  showGpuLoad: false,
  hotReload: false,
  prompts: [],
  stopOnClose: false,
  voice: { service: "cascade", mic: true, values: {}, onLeave: "ask" },
  sound: { mode: "song", seconds: { song: 0, instrumental: 60, effect: 6 }, songModel: "ace-step", takes: 2, format: "wav" },
  comfy: { mode: "local", folder: "", url: "" },
  image: { mode: "txt2img", models: {} },
  agent: { name: "", exposed: [], lan: { enabled: false, port: 8742, host: "" } },
};

/** Fixes data saved by earlier versions. */
function migrate(saved: State): State {
  // Earlier versions saved the agent service's on/off here, which brought it back on at every start.
  const { enabled: _enabled, ...savedAgent } = (saved.agent ?? {}) as Partial<AgentSettings> & { enabled?: boolean };
  return {
    ...saved,
    providers: saved.providers
      // Earlier versions forced every layer onto the GPU, which fails for
      // models bigger than VRAM. Empty lets llama-server fit them itself.
      .map((p) => (p.adapter === "llamacpp" && p.settings.gpuLayers === "99" ? { ...p, settings: { ...p.settings, gpuLayers: "" } } : p))
      // Earlier versions seeded Ollama and LM Studio. Drop them unless edited.
      .filter(
        (p) =>
          !(p.id === "ollama" && p.settings.baseUrl === "http://127.0.0.1:11434") &&
          !(p.id === "lmstudio" && p.settings.baseUrl === "http://127.0.0.1:1234/v1"),
      ),
    // Settings saved before a field existed take its default.
    image: { ...seed.image, ...saved.image },
    agent: { ...seed.agent, ...savedAgent, lan: { ...seed.agent.lan, ...savedAgent.lan } },
    // A reload mid-stream leaves messages marked as streaming.
    conversations: saved.conversations
      .map((c) => ({ ...c, messages: c.messages.map((m) => (m.streaming ? { ...m, streaming: false, status: undefined } : m)) }))
      .sort((a, b) => b.updatedAt - a.updatedAt),
  };
}

function readLocal<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function withoutSecrets(p: Provider): Provider {
  const settings = { ...p.settings };
  for (const field of SECRET_FIELDS) delete settings[field];
  return { ...p, settings };
}

function saveSecrets(providers: Provider[]) {
  const secrets: Record<string, Settings> = {};
  for (const p of providers) {
    const kept = Object.fromEntries(SECRET_FIELDS.filter((f) => p.settings[f]).map((f) => [f, p.settings[f]]));
    if (Object.keys(kept).length) secrets[p.id] = kept;
  }
  try {
    localStorage.setItem(SECRETS_KEY, JSON.stringify(secrets));
  } catch {
    // Private mode; keys last for this session only.
  }
}

// The settings saved to data/state.json: everything but the chats, which are saved one file each.
const SETTINGS_KEYS = [
  "providers", "harnesses", "selection", "harnessId", "activeId", "reasoning", "contextBar",
  "showGpuLoad", "accent", "hotReload", "prompts", "settingsSize", "collapsedProviders", "voice", "sound", "stopOnClose", "comfy", "image", "agent",
] as const satisfies readonly (keyof State)[];

function settingsOf(s: State) {
  return Object.fromEntries(SETTINGS_KEYS.map((key) => [key, s[key]]));
}

/** The full settings, keys included, for the server's backup in the home folder. */
function fullSettingsJson(s: State) {
  return JSON.stringify(settingsOf(s));
}

let state: State = seed;
const listeners = new Set<() => void>();
let saveTimer: number | undefined;

// What is already on disk, so only changes get written.
let savedSettingsJson = "";
const savedChats = new Map<string, Conversation>();

function settingsJson(s: State) {
  return JSON.stringify({ ...settingsOf(s), providers: s.providers.map(withoutSecrets) });
}

async function put(path: string, body: string) {
  const res = await fetch(path, { method: "PUT", headers: { "content-type": "application/json" }, body, keepalive: body.length < 60_000 });
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
}

async function flush() {
  const s = state;
  saveSecrets(s.providers);
  try {
    // The backup copy keeps the keys, so it always goes up, not just on change.
    await put("api/data/state/backup", fullSettingsJson(s));
    const json = settingsJson(s);
    if (json !== savedSettingsJson) {
      await put("api/data/state", json);
      savedSettingsJson = json;
    }
    for (const c of s.conversations) {
      // A streaming reply changes many times a second; save it once it ends.
      if (savedChats.get(c.id) === c || c.messages.at(-1)?.streaming) continue;
      await put(`api/data/chats/${c.id}`, JSON.stringify(c));
      savedChats.set(c.id, c);
    }
    for (const id of [...savedChats.keys()]) {
      if (s.conversations.some((c) => c.id === id)) continue;
      const res = await fetch(`api/data/chats/${id}`, { method: "DELETE" });
      if (res.ok) savedChats.delete(id);
    }
  } catch (error) {
    // The dev server is down or restarting; the next change retries.
    console.warn("Could not save to data/:", error);
  }
}

/** Writes any unsaved changes now, before something like a restart. */
export function saveNow() {
  window.clearTimeout(saveTimer);
  return flush();
}

function save() {
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => void flush(), 300);
}

window.addEventListener("pagehide", () => {
  window.clearTimeout(saveTimer);
  void flush();
});

/** Loads saved data from disk before the app first renders. */
export async function hydrate() {
  let disk: { state: Partial<State> | null; conversations: Conversation[] } | null = null;
  try {
    const res = await fetch("api/data");
    if (res.ok) disk = await res.json();
  } catch {
    // Dev server unreachable; start from defaults.
  }
  const secrets = readLocal<Record<string, Settings>>(SECRETS_KEY) ?? {};
  const legacy = readLocal<State>(LEGACY_KEY);
  const hasDisk = !!disk && (!!disk.state || disk.conversations.length > 0);

  if (hasDisk) {
    state = migrate({ ...seed, ...disk!.state, conversations: disk!.conversations });
    state.providers = state.providers.map((p) => ({ ...p, settings: { ...p.settings, ...secrets[p.id] } }));
    savedSettingsJson = settingsJson(state);
    state.conversations.forEach((c) => savedChats.set(c.id, c));
  }
  if (legacy) {
    // Chats from before file storage: merge any not already on disk, keeping
    // the disk's settings when it has them, then drop the browser copy.
    const old = migrate({ ...seed, ...legacy });
    const missing = <T extends { id: string }>(disk: T[], browser: T[]) => browser.filter((b) => !disk.some((d) => d.id === b.id));
    state = hasDisk
      ? migrate({
          ...state,
          providers: [...state.providers, ...missing(state.providers, old.providers)],
          harnesses: [...state.harnesses, ...missing(state.harnesses, old.harnesses)],
          conversations: [...state.conversations, ...missing(state.conversations, old.conversations)],
          selection: state.selection ?? old.selection,
        })
      : old;
    await flush();
    if (state.conversations.every((c) => savedChats.get(c.id) === c)) {
      try {
        localStorage.removeItem(LEGACY_KEY);
      } catch {
        // Leave it; the merge skips chats already on disk.
      }
    }
  }
}

export function getState() {
  return state;
}

export function setState(update: (s: State) => State) {
  state = update(state);
  save();
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useStore<T>(select: (s: State) => T): T {
  return useSyncExternalStore(subscribe, () => select(state));
}

/** The thinking settings for the open chat, or for the next new one. */
export function currentReasoning(s: State): ReasoningChoice {
  return s.conversations.find((c) => c.id === s.activeId)?.reasoning ?? s.reasoning;
}

export function setReasoning(update: (r: ReasoningChoice) => ReasoningChoice) {
  setState((s) => {
    const next = update(currentReasoning(s));
    return {
      ...s,
      reasoning: next,
      conversations: s.conversations.map((c) => (c.id === s.activeId ? { ...c, reasoning: next } : c)),
    };
  });
}

export function updateConversation(id: string, update: (c: Conversation) => Conversation) {
  setState((s) => ({ ...s, conversations: s.conversations.map((c) => (c.id === id ? update(c) : c)) }));
}

/** Changes the sound chat settings. */
export function updateSound(change: Partial<SoundSettings>) {
  setState((s) => ({ ...s, sound: { ...s.sound, ...change } }));
}

/** Changes the voice chat settings: a patch, or a function of the current ones for a change that depends on them. */
export function updateVoice(change: Partial<VoiceSettings> | ((voice: VoiceSettings) => Partial<VoiceSettings>)) {
  setState((s) => ({ ...s, voice: { ...s.voice, ...(typeof change === "function" ? change(s.voice) : change) } }));
}

export function updateMessage(conversationId: string, messageId: string, update: (m: Message) => Message) {
  updateConversation(conversationId, (c) => ({
    ...c,
    messages: c.messages.map((m) => (m.id === messageId ? update(m) : m)),
  }));
}

export function updateComfy(change: Partial<ComfySettings>) {
  setState((s) => ({ ...s, comfy: { ...s.comfy, ...change } }));
}

/** Changes the image chat settings. */
export function updateImage(change: Partial<ImageSettings>) {
  setState((s) => ({ ...s, image: { ...s.image, ...change } }));
}

/** Changes the agent service settings. */
export function updateAgent(change: Partial<AgentSettings>) {
  setState((s) => ({ ...s, agent: { ...s.agent, ...change } }));
}
