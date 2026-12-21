// Sound chats: asks the daemon's sound models (server/sound.ts) for tracks and
// saves each turn in the chat, like any other message.
import { ndjson, errorText } from "../lib/http";
import { titleFrom } from "../state/chat";
import { getState, uid, updateConversation, updateMessage, type Message, type SoundCover, type SoundMode, type SoundSettings, type SoundTrack } from "../state/store";

type SoundEvent =
  | { type: "status"; text: string }
  | { type: "progress"; value: number }
  | { type: "done"; tracks: SoundTrack[] }
  | { type: "error"; message: string };

export const SOUND_MODELS = {
  "ace-step": { name: "ACE-Step 1.5", detail: "Fast, about 14 GB of GPU memory, MIT licence", longest: 600 },
  "ace-music-flash": { name: "ACE Music Flash", detail: "Newest, sings in 30 languages, free under US$500k revenue a year", longest: 600 },
  // YuE2 decides a song's length from its lyrics, so 0, letting it choose, is all it takes.
  yue: { name: "YuE2", detail: "Stronger vocals, about 6 GB, picks its own length, non-commercial", longest: 0 },
  effects: { name: "Stable Audio Open", detail: "Effects and loops, up to 47 s", longest: 47 },
} as const;

export type SoundModelId = keyof typeof SOUND_MODELS;

/** The model a mode uses: songs the one picked in settings, instrumentals Flash's when it's picked and ACE-Step's otherwise, effects their own. Covers are always ACE-Step's. */
export function modelFor(mode: SoundMode, settings: SoundSettings, cover = false): SoundModelId {
  if (cover) return "ace-step";
  if (mode === "song") return settings.songModel;
  if (mode === "instrumental") return settings.songModel === "ace-music-flash" ? "ace-music-flash" : "ace-step";
  return "effects";
}

/** Where a saved track is served from. */
export const trackUrl = (conversationId: string, file: string) => `api/sound/files/${conversationId}/${file}`;

/** Audio picked to cover: a track already in the chat, or a dropped file read into a WAV that is saved when it's used. */
export interface CoverSource {
  name: string;
  seconds: number;
  file?: string;
  wav?: Blob;
}

const COVER_RATE = 48_000; // what ACE-Step works in

/** Reads any audio file the browser can play. Throws an error to show when it can't be covered. */
export async function readCover(file: File): Promise<CoverSource> {
  let audio: AudioBuffer;
  try {
    audio = await new OfflineAudioContext(2, 1, COVER_RATE).decodeAudioData(await file.arrayBuffer());
  } catch {
    throw new Error(`${file.name} couldn't be read as audio.`);
  }
  const { longest } = SOUND_MODELS["ace-step"];
  if (audio.duration > longest) throw new Error(`${file.name} is too long. Covers can be up to ${longest / 60} minutes.`);
  return { name: file.name, seconds: audio.duration, wav: toWav(audio) };
}

/** 16-bit stereo WAV. */
function toWav(audio: AudioBuffer) {
  const left = audio.getChannelData(0);
  const right = audio.numberOfChannels > 1 ? audio.getChannelData(1) : left;
  const bytes = audio.length * 4;
  const view = new DataView(new ArrayBuffer(44 + bytes));
  const text = (at: number, s: string) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, "RIFF");
  view.setUint32(4, 36 + bytes, true);
  text(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 2, true);
  view.setUint32(24, audio.sampleRate, true);
  view.setUint32(28, audio.sampleRate * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, bytes, true);
  const sample = (v: number) => Math.round(Math.min(Math.max(v, -1), 1) * 32767);
  for (let i = 0; i < audio.length; i++) {
    view.setInt16(44 + i * 4, sample(left[i]), true);
    view.setInt16(46 + i * 4, sample(right[i]), true);
  }
  return new Blob([view], { type: "audio/wav" });
}

/** The source's file name in the chat's folder, saving it there first if it isn't yet. */
export async function saveCover(conversationId: string, source: CoverSource): Promise<string> {
  if (source.file) return source.file;
  const res = await fetch(`api/sound/upload?chat=${encodeURIComponent(conversationId)}`, { method: "POST", body: source.wav });
  if (!res.ok) throw new Error(await errorText(res));
  return ((await res.json()) as { file: string }).file;
}

/** Adds a turn asking for `prompt` to the chat, then makes its tracks. */
export async function makeSound(conversationId: string, ask: { prompt: string; mode: SoundMode; seconds: number; lyrics?: string; cover?: SoundCover; seed?: number; takes?: number }) {
  const settings = getState().sound;
  const model = modelFor(ask.mode, settings, !!ask.cover);
  const takes = ask.takes ?? settings.takes;
  const turn = { mode: ask.mode, seconds: ask.seconds, model: SOUND_MODELS[model].name, lyrics: ask.mode === "song" ? ask.lyrics || undefined : undefined, cover: ask.cover };
  const user: Message = { id: uid(), role: "user", content: ask.prompt, sound: turn };
  const reply: Message = {
    id: uid(), role: "assistant", content: "", streaming: true, status: "Waiting", startedAt: Date.now(),
    sound: { ...turn, lyrics: undefined, cover: undefined, takes, tracks: [], progress: 0 },
  };
  updateConversation(conversationId, (c) => ({
    ...c,
    title: c.messages.length === 0 ? titleFrom(ask.prompt) : c.title,
    messages: [...c.messages, user, reply],
    updatedAt: Date.now(),
  }));
  const update = (change: (m: Message) => Message) => updateMessage(conversationId, reply.id, change);

  try {
    const res = await fetch("api/sound/make", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chatId: conversationId, model, mode: ask.mode, prompt: ask.prompt, lyrics: turn.lyrics, seconds: ask.seconds,
        takes, steps: settings.steps, seed: ask.seed ?? settings.seed, format: settings.format,
        cover: ask.cover && { file: ask.cover.file, strength: ask.cover.strength },
      }),
    });
    if (!res.ok || !res.body) throw new Error(await errorText(res));
    for await (const event of ndjson<SoundEvent>(res.body)) {
      if (event.type === "status") update((m) => ({ ...m, status: event.text }));
      else if (event.type === "progress") update((m) => ({ ...m, status: "Making", sound: { ...m.sound!, progress: event.value } }));
      else if (event.type === "done") update((m) => ({ ...m, status: undefined, sound: { ...m.sound!, tracks: event.tracks, progress: undefined } }));
      else update((m) => ({ ...m, error: event.message }));
    }
  } catch (error) {
    update((m) => ({ ...m, error: (error as Error).message }));
  } finally {
    update((m) => ({ ...m, streaming: false, status: undefined, finishedAt: Date.now() }));
  }
}

/** Unloads the sound model, giving its GPU memory back. */
export async function stopSoundServer() {
  await fetch("api/sound/stop", { method: "POST" });
}
