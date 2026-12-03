// Saves app data as plain JSON files in the repo's data/ folder:
//   data/state.json        providers, harnesses and the current selection
//   data/chats/<id>.json   one file per conversation
// API keys never reach this folder; the browser keeps them.
// A copy of the settings, keys included, is mirrored to ~/.model-harness/state.json
// so a wiped or fresh data/ folder can be restored from it.
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** The app's data folder, which the agent service keeps its ACP sessions under too. */
export const DATA_DIR = resolve(process.env.MODEL_HARNESS_DATA || "data");
const CHATS_DIR = join(DATA_DIR, "chats");
const STATE_FILE = join(DATA_DIR, "state.json");
const BACKUP_DIR = join(homedir(), ".model-harness");
const BACKUP_FILE = join(BACKUP_DIR, "state.json");
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function isSafeId(id: string) {
  return SAFE_ID.test(id);
}

// Write to a temp file and rename, so a crash never leaves half a file.
async function writeJson(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(value, null, 2));
  await rename(temp, path);
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

/** The page's state as it last saved it, or null before the first save. */
export async function readState(): Promise<Record<string, unknown> | null> {
  return (await readJson(STATE_FILE)) as Record<string, unknown> | null;
}

/**
 * Settings → Agent service as the page last saved them. Nothing exposed, and the LAN off, until it
 * saves. The service's on/off is not here: it lives in the daemon's memory (server/agent.ts), so a
 * saved `enabled` from an earlier version is ignored.
 */
export async function agentSettings(): Promise<AgentSettings> {
  const state = (await readJson(STATE_FILE)) as { agent?: Partial<AgentSettings> } | null;
  const saved = state?.agent;
  const lan = saved?.lan;
  return {
    name: typeof saved?.name === "string" ? saved.name : "",
    exposed: Array.isArray(saved?.exposed)
      ? saved.exposed.filter((e): e is AgentSettings["exposed"][number] => !!e && typeof e.providerId === "string" && typeof e.model === "string")
      : [],
    lan: {
      enabled: lan?.enabled === true,
      port: Number.isInteger(lan?.port) && lan!.port > 0 && lan!.port < 65536 ? lan!.port : 8742,
      host: typeof lan?.host === "string" ? lan.host : "",
    },
  };
}

/** What src/state/store.ts saves under `agent`: the page owns the shape, the server reads it. */
export interface AgentSettings {
  /** What clients see this machine as. Empty means the hostname. */
  name: string;
  /** The models clients may use: a provider's id and the model's path. */
  exposed: { providerId: string; model: string }[];
  /** Serve other machines too. Off, the listener stays on 127.0.0.1. Empty host means every interface. */
  lan: { enabled: boolean; port: number; host: string };
}

/** The home folder the settings backup lives in, which the agent service keeps its clients in too. */
export const HOME_DIR = BACKUP_DIR;

/** Reads and writes a JSON file the server owns, by path. Null when it isn't there or isn't JSON. */
export const ownJson = { read: readJson, write: writeJson };

/** An on/off setting the page saved in state.json, for the server to act on. Off unless it's set. */
export async function settingOn(key: "hotReload" | "stopOnClose") {
  const state = (await readJson(STATE_FILE)) as Record<string, unknown> | null;
  return state?.[key] === true;
}

/** Settings → ComfyUI as the page last saved them: whether it runs here, and a remote one's address. */
export async function comfySettings() {
  const state = (await readJson(STATE_FILE)) as { comfy?: { mode?: unknown; url?: unknown } } | null;
  return { remote: state?.comfy?.mode === "remote", url: typeof state?.comfy?.url === "string" ? state.comfy.url : "" };
}

export async function readAll() {
  let state = await readJson(STATE_FILE);
  let names: string[] = [];
  try {
    names = (await readdir(CHATS_DIR)).filter((n) => n.endsWith(".json"));
  } catch {
    // No chats saved yet.
  }
  const conversations = (await Promise.all(names.map((n) => readJson(join(CHATS_DIR, n))))).filter(Boolean);
  if (!state) state = await restore();
  return { state, conversations };
}

export function writeState(value: unknown) {
  return writeJson(STATE_FILE, value);
}

/** The full settings from the browser, API keys included. Never read back into the repo. */
export function writeBackup(value: unknown) {
  return writeJson(BACKUP_FILE, value);
}

/**
 * data/ is gone or empty, but the home backup has settings: put them back, so
 * providers, harnesses and the model choice survive a wiped data folder.
 */
async function restore() {
  const backup = (await readJson(BACKUP_FILE)) as { providers?: unknown[] } | null;
  if (!backup || !Array.isArray(backup.providers) || backup.providers.length === 0) return null;
  await writeJson(STATE_FILE, backup).catch(() => {});
  return backup;
}

export function writeChat(id: string, value: unknown) {
  return writeJson(join(CHATS_DIR, `${id}.json`), value);
}

export function deleteChat(id: string) {
  return rm(join(CHATS_DIR, `${id}.json`), { force: true });
}
