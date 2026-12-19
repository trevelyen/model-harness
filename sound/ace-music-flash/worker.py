"""ACE Music V1 Flash as a process: song and instrumental requests in, audio files out.

Run by server/sound.ts inside this folder's environment. The protocol is in
`../pipe.py`. Weights go in `checkpoints/` here, about 8 GB, downloaded the
first time.

Flash runs two processes of its own, which this one starts: a language model in
vLLM that plans the song and writes its music tokens, and a DiT and decoder in
PyTorch that turn them into audio. When the card has room for both, they stay
loaded and the audio is made while the tokens arrive. When it doesn't, as when
ComfyUI or llama-server holds part of it, each song runs staged: the language
model writes the whole song and unloads, then the DiT and decoder load.

ACE Music V1 Flash is licensed under the ACE Music v1 Flash Community License
Agreement, Copyright © 2026 TimeDomain, Inc. All Rights Reserved.
"""

from __future__ import annotations

import shutil
import sys
from argparse import Namespace
from pathlib import Path
from tempfile import TemporaryDirectory

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE.parent))
from pipe import Pipe, save  # noqa: E402

REPO = "ACE-Music/ACE-Music-V1-Flash"
REVISION = "24af681c6be59f85cca8213a898de2e0b854ea04"
CHECKPOINTS = HERE / "checkpoints"
# The 4-bit language model, the one Flash picks for cards it shares, and not the
# 3 GB draft model, which vLLM decodes without.
FILES = ["config.json", "lm-int4/*", "dit/*", "decoder/*"]
# vLLM's share of the card. Flash would take 60% of a 24 GB card; this leaves
# room for llama-server. The KV cache is enough for a 10-minute song.
GPU_SHARE = 0.25
KV_CACHE = 1024**3
# Free GPU memory it takes to keep both loaded: about 6 GB for the DiT and
# decoder, and vLLM's share of a 24 GB card.
BOTH_LOADED = 13 * 1024**3
FRAME_RATE = 25  # DiT frames a second


def main() -> None:
    pipe = Pipe()
    from huggingface_hub import snapshot_download

    if not (CHECKPOINTS / "dit" / "weights.safetensors").is_file():
        pipe.status("Downloading ACE Music Flash's weights, about 8 GB")
    snapshot_download(REPO, revision=REVISION, allow_patterns=FILES, local_dir=CHECKPOINTS)

    pipe.status("Loading ACE Music Flash")
    import pynvml

    pynvml.nvmlInit()
    free = pynvml.nvmlDeviceGetMemoryInfo(pynvml.nvmlDeviceGetHandleByIndex(0)).free
    staged = free < BOTH_LOADED
    print(f"{free / 1024**3:.1f} GiB free on the GPU, so {'staged' if staged else 'both loaded'}", file=sys.stderr)
    from acemusic.audio_output import committed_pcm, processed_range, track_gain
    from acemusic.backend import worker_commands
    from acemusic.options import validate_options
    from acemusic.pipeline import Pipeline
    from acemusic.session import Session

    commands = worker_commands(Namespace(
        models=CHECKPOINTS, target=None, drafter=None, dit=None, decoder=None,
        backend="pytorch", lm_backend="vllm", bits=4,
        kv_cache_memory_bytes=KV_CACHE, gpu_memory_utilization=GPU_SHARE,
        staged=staged, audio_device=None, lm_device=None, draft_text=None, draft_music=None,
        ar_python=sys.executable, audio_python=sys.executable,
    ))
    # Its sessions keep their working files here: the token cursor, events and raw audio.
    scratch = TemporaryDirectory(prefix="ace-music-flash-")
    root = Path(scratch.name)
    pipeline = Pipeline(commands, root / "logs", staged=staged)

    class Progress(Session):
        """A session that tells the app how far it has got: half for the music
        tokens written, half for the audio decoded from them."""

        take = 0
        takes = 1
        frames = 0
        written = 0.0
        decoded = 0.0

        def emit(self, event, **fields):
            super().emit(event, **fields)
            if event == "metadata":
                self.frames = (fields.get("condition") or {}).get("duration_seconds", 0) * FRAME_RATE
            elif not self.frames:
                return
            elif event == "lm_progress" and fields.get("stage") == "music":
                self.written = min(fields.get("tokens", 0) / self.frames, 1)
            elif event == "decoder":
                self.decoded = min(fields["end"] / self.frames, 1)
            else:
                return
            pipe.progress((self.take + (self.written + self.decoded) / 2) / self.takes)

    def make(request: dict) -> list[dict]:
        song = request["mode"] == "song"
        takes = int(request["takes"])
        tracks = []
        for take in range(takes):
            seed = int(request["seed"]) + take
            options = validate_options(dict(
                caption=request["prompt"][:1024],
                # No lyrics makes an instrumental.
                lyrics=(request["lyrics"] or "")[:3072] if song else "",
                seed=seed,
                duration=float(request["seconds"]) or None,
                # A score first is slower; Flash's own command line leaves it off.
                abc=False,
                steps=int(request.get("steps") or 15),
                fixed_window=True,
            ))
            session = Progress(root, options)
            session.take, session.takes = take, takes
            pipeline.run(session)
            if session.status != "complete":
                error = next((e["message"] for e in reversed(session.events) if e["event"] == "error"), "")
                raise RuntimeError(error or f"ACE Music Flash stopped: {session.status}")
            audio = committed_pcm(session.pcm)
            if not len(audio):
                raise RuntimeError("ACE Music Flash made no audio")
            # Brought to -16 LUFS, as Flash's own files are.
            master = processed_range(audio, 0, len(audio), track_gain(audio))
            tracks.append(save(request, take, master, 48_000, seed))
            del audio
            shutil.rmtree(session.directory, ignore_errors=True)
        return tracks

    try:
        pipe.serve(make)
    finally:
        pipeline.close()
        scratch.cleanup()


if __name__ == "__main__":
    main()
