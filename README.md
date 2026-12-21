# Model Harness

A local chat app for every model you download, with a harness editor behind it.

![A chat with a local Qwen model](docs/screenshot.png)

At first glance it is a normal LLM chat: conversations on the left, a model menu at the top, a composer at the bottom. The sliders button in the top right (or Ctrl+.) opens the harness panel, where you shape how a chat talks to its model.

## Setup

These steps take a fresh machine to a working chat with a local model. Each one ends with a check you can run.

### 1. Install Node.js 22.12 or newer

```sh
node --version
```

Any version from `v22.12.0` up works. If it's missing or older, install the current LTS from [nodejs.org](https://nodejs.org) or a version manager such as `nvm`.

### 2. Install the dependencies

```sh
npm install
```

### 3. Install llama.cpp

Only needed for local GGUF models. Skip this if you'll only use Ollama, LM Studio or a hosted API.

| System | Command |
| ------ | ------- |
| macOS | `brew install llama.cpp` |
| Windows | `winget install llama.cpp` |
| Arch Linux | `sudo pacman -S llama-cpp` |
| Anything else | Download a release for your system and GPU from [github.com/ggml-org/llama.cpp/releases](https://github.com/ggml-org/llama.cpp/releases) and put `llama-server` on your `PATH` |

Check it:

```sh
llama-server --version
```

If `llama-server` isn't on your `PATH`, the app can still use it. Put its full path in Settings, Local GGUF, llama-server path.

### 4. Download a model

Put `.gguf` files anywhere inside `models/`. The app searches three folders deep. A small model that runs on most machines (2.5 GB):

```sh
mkdir -p models/qwen3-4b
curl -L --fail -C - -o models/qwen3-4b/Qwen3-4B-Q4_K_M.gguf \
  https://huggingface.co/Qwen/Qwen3-4B-GGUF/resolve/main/Qwen3-4B-Q4_K_M.gguf
```

Pick a model whose file is smaller than your GPU's VRAM to run it fully on the GPU. Bigger ones still work, split between GPU and RAM, just slower. Files named `mmproj` or `imatrix` are helper files and aren't listed as models. For a model split into parts (`-00001-of-00003.gguf`), keep all the parts in one folder.

### 5. Start it

```sh
npm run dev
```

Open [http://127.0.0.1:5173](http://127.0.0.1:5173). Set `PORT` to use another port. The server stops with an error if the port is taken, rather than picking another. Set `MODEL_HARNESS_BASE_PATH` (such as `/model-harness/`) to serve the app under a path, for a proxy that keeps the path when it forwards.

Check the server sees your model:

```sh
curl -s http://127.0.0.1:5173/api/local/models
```

The reply lists each file under `models`, with `"state": "ready"` once it has fully downloaded.

### 6. Send a message

Pick the model from the menu at the top and send a message. The first reply waits while llama-server loads the model, which takes from a few seconds to a minute. Later replies start straight away.

## Security

Keep the server on `127.0.0.1`, which is the default. The server can read and write your chats, forward your API keys, and start programs on your machine to run models. Setting `HOST=0.0.0.0` gives all of that to anyone on your network. It blocks requests from other websites, but not from other machines calling it directly.

The agent service (below) is the one thing meant for other machines. It listens on its own port, over TLS when other machines are allowed, serves only the exposed models, needs a token per paired client, and never touches this machine's files or shell for them.

## Agent service

Settings → Agent service lets coding agents and other tools run on the models here. model-harness acts as an agent over the [Agent Client Protocol](https://agentclientprotocol.com) on a port of its own (default 8742), separate from the app's own API. The model runs here, and everything it does to files and commands happens on the client's machine, through the client. Nothing else on this machine is reachable through it. An OpenAI-compatible endpoint sits beside it for tools that just want a model.

- Turn it on and tick the models to expose. An ACP client on this machine finds it through `~/.model-harness/agent-service.json`, or runs `node server/acp-stdio.ts` as its agent command.
- **Other machines** opens the same port to your network, with TLS. Every connection needs a token: press **Pair a client**, enter the 6-digit code in the client, and check that the fingerprint shown beside the code matches the one the client shows before you accept. Revoke a client there to cut it off.
- One model fits on the GPU at a time. A session on a model that isn't loaded waits for the current replies to finish, then loads it.

The protocol, including pairing for clients on other machines, is in [docs/agent-service.md](docs/agent-service.md).

## Other backends

Add them in Settings (gear icon, bottom left), Add provider.

| Adapter | Covers | Setting |
| ------- | ------ | ------- |
| Local GGUF (`llamacpp.ts`) | `.gguf` files in a folder. The server starts `llama-server` for the chosen file and keeps it running until you pick another. | Models folder, default `./models` |
| FreeToken (`freetoken.ts`) | GGUFs FreeToken can run, and Hugging Face checkpoint folders (`config.json` beside `.safetensors` files). The server starts `ft serve` for the chosen model, in place of llama-server. | Models folder, `ft` path |
| OpenAI compatible (`openai.ts`) | llama.cpp server, LM Studio, vLLM, SGLang, OpenRouter, OpenAI | Base URL ending in `/v1`, API key if the service needs one |
| Ollama (`ollama.ts`) | Ollama's native API | Base URL, default `http://127.0.0.1:11434` |
| Anthropic (`anthropic.ts`) | Claude through the Messages API | API key |

Requests go through the server's proxy (`/api/proxy`), so endpoints work whatever their CORS settings.

API keys have to be typed into Settings by the user. They're kept in the browser's localStorage and are never written to disk, so they can't be set up from a file.

For models bigger than your VRAM that fail to load, clear GPU layers in the Local GGUF settings so llama-server fits what it can, or set a lower number.

### FreeToken

[FreeToken](https://github.com/FlashML-org/FreeToken) runs MoE models bigger than your VRAM fast, by keeping the busy experts on the GPU and the rest in RAM. The model menu marks MoE models with "MoE". It needs Linux, an NVIDIA GPU, and the CUDA 13 toolkit with `nvcc` on your `PATH`.

```bash
uv venv ~/freetoken && source ~/freetoken/bin/activate
uv pip install "freetoken[accel]"
```

Then add a FreeToken provider in Settings and set its `ft` path to `~/freetoken/bin/ft`. The first model you load compiles FreeToken's CUDA kernels, which takes a few minutes. Only one engine runs at a time, so picking a FreeToken model stops llama-server, and the other way round.

## Thinking

Models that can think get a Think toggle and an effort selector (Low, Medium, High) in the message box. Each chat keeps its own setting, and new chats start with the last one used.

- **Local GGUF:** the server reads each model's chat template. A template that mentions `enable_thinking` gets the toggle, sent as `chat_template_kwargs.enable_thinking`. A template that also takes `reasoning_effort` (Qwen3.8) gets real effort levels. Others get a thinking-token cap: Low 1,024, Medium 4,096, High uncapped.
- **Anthropic:** extended thinking with a token budget per effort level.
- **OpenAI compatible:** effort is sent as `reasoning_effort`. The toggle is hidden because the app cannot tell which models think.

## Harnesses

A harness sits between the conversation and the model. Each kind is a `HarnessAdapter` in `src/harnesses/`. A harness definition, which you edit in the panel, picks a kind and adds a system prompt, sampling settings and kind-specific options.

| Kind | Status |
| ---- | ------ |
| Direct | Works. Sends the chat with your system prompt and settings. |
| pi | Works. Runs the [pi](https://pi.dev) coding agent on the chat's model. See below. |
| Custom command | Stub. Will run any agent CLI you point it at. |

The Tools, Agent loop and Hooks sections in the panel are placeholders for now.

### pi

The pi harness hands each message to the pi coding agent, which reads files, edits them and runs commands in a loop until the task is done. Its tool calls show in the reply as rows you can open to see the arguments and output.

1. Install pi so `pi --version` works, or put its full path in the harness's pi command field.
2. In the harness panel, pick **pi** under Runs with and set a **Working folder**. pi changes files and runs commands there without asking first, so pick a folder you're happy for it to change.
3. Chat as normal. pi uses the model picked in the model menu: local GGUF, OpenAI compatible, Ollama or Anthropic.

How it fits together (`server/pi.ts`):

- The server starts `pi --mode rpc` in the working folder for each message and streams its events back as chat events. Stop aborts the run and shuts pi down.
- pi gets its own config folder, `data/pi/`, so it never reads or changes `~/.pi`. Its `models.json` there is rewritten before each run to point at the chat's model, such as the llama-server the app started. API keys reach pi through its environment, never that file. Your own pi skills, extensions and logins in `~/.pi` aren't loaded.
- Each chat is one pi session, kept in `data/pi/sessions/`. pi remembers the conversation itself, so only the newest message is sent. Messages sent with another harness earlier in the chat aren't part of pi's history.
- The harness's system prompt replaces pi's own coding prompt. Leave it empty to keep pi's. Temperature, top-p, top-k and min-p go to OpenAI-compatible models, and Max tokens caps each reply. The Think toggle sets pi's thinking level.

### Visual replies

A model can put HTML elements straight into its reply, between its sentences: a diagram, a step-by-step guide, a comparison, a chart, a mockup of a button. They show up in the conversation as the model writes them, styled like the rest of the chat.

- Each harness tells the model about it in its system prompt (`src/harnesses/ui.ts`, and `pi-extensions/harness-capabilities.ts` for pi). Turn **Visual replies** off in the harness panel to leave it out.
- `src/lib/htmlBlocks.ts` cuts each run of HTML out of the reply before markdown sees it, so blank lines and indents inside it don't turn into code blocks.
- The HTML is sanitized: scripts, frames and forms are removed. A `<style>` block only applies to its own reply. The model can use the app's colours (`var(--accent)`, `var(--text)` and so on), so it matches light and dark mode.
- With pi, a `.html` or `.svg` file it writes renders in a sandboxed frame in its tool card while it's written, and stays there afterwards.

## Voice chats

**Voice** in the sidebar starts a voice chat: you talk, it talks back, and you can cut in while it speaks. You can also type into the same box. The transcript is saved in the chat like any other. The cog in the message box picks the service and its settings, including the voice it speaks in.

| Service | What it is |
| ------- | ---------- |
| Cascade | Whisper hears you, the model picked at the top writes the reply, and Chatterbox (or Fish S2 Pro) speaks it. Needs a local GGUF or an OpenAI-compatible model. About 6 GB of GPU memory on top of the language model. |
| Haru 4B | A single speech-to-speech model that listens while it speaks. Needs an NVIDIA GPU with about 12 GB free, or a Mac with Apple silicon. |

Wear headphones, since both listen while they speak.

How it fits together:

- The services are Python, in `speech/`, copied from the speech-testing app. They need [uv](https://docs.astral.sh/uv/). The daemon starts the voice server (`server/voice.ts`) the first time a voice chat opens and keeps it running until the daemon stops. The first start builds its environment (a few GB), and each service downloads its models the first time it is used.
- The page reaches it through `/api/voice/`, and the conversation runs over a websocket at `/api/voice/session`: your microphone in and the service's audio out, as raw audio at the service's sample rate. The audio worklets are `public/voice/`.
- Voice clips are kept in `data/voice/voices/`. Only use voices you have the right to use.

## Sound chats

**Sound** in the sidebar starts a sound chat. Describe a style, pick **Song**, **Instrumental** or **Effect** and a length, and it makes a few takes to choose from. Songs take lyrics too, with `[verse]` and `[chorus]` tags. Each take plays in the chat and downloads as a file. The cog in the message box sets how many takes, the steps, a fixed seed and the file format.

To cover existing audio, drop a file up to 10 minutes long on the chat, drag in one of its takes, or press **+**. Then describe the new style, and add the lyrics if it should be sung. **Follow it** sets how much of the original's melody and structure the cover keeps. A cover is as long as its source, and ACE-Step 1.5 makes it whichever model is picked. Only cover audio you have the right to use.

| Model | Makes | Licence |
| ----- | ----- | ------- |
| ACE-Step 1.5 | Songs, instrumentals and covers, up to 10 minutes. The default for songs. | MIT |
| [ACE Music](https://acemusic.ai) V1 Flash | Songs and instrumentals, up to 10 minutes, picked in the cog's settings. Sings in 30 languages. When it's picked it makes instrumentals too. Linux only. | ACE Music v1 Flash Community Licence: free for commercial use until revenue passes US$500k a year, but not for a service whose main purpose is making music |
| YuE2-3B | Songs, picked in the cog's settings. Slower, and it decides the length from the lyrics. | CC BY-NC 4.0, non-commercial |
| Stable Audio Open 1.0 | Effects and loops, up to 47 seconds | Stability AI Community Licence, free under US$1M revenue a year |

How it fits together:

- Each model is a Python worker in `sound/<model>/`, in an environment of its own that [uv](https://docs.astral.sh/uv/) builds the first time it's used. The daemon (`server/sound.ts`) starts one when a request needs it and runs one at a time, so picking a different model stops the last. Settings → Services shows it and can stop it.
- The first request to each model downloads its weights: ACE-Step's to `sound/ace-step/checkpoints/` (about 10 GB), ACE Music Flash's to `sound/ace-music-flash/checkpoints/` (about 8 GB), the others' to the Hugging Face cache. Stable Audio Open comes from an ungated copy of Stability's repo, so no Hugging Face login is needed.
- Tracks, and files dropped in to cover, are saved in `data/sound/<chat id>/` and deleted with their chat.

## Storage

Chats, providers and harnesses are saved as JSON files in `data/`, which git ignores:

- `data/state.json` holds providers, harnesses and the selected model.
- `data/chats/<id>.json` holds one conversation each.
- `data/pi/` holds the pi harness's config and sessions.
- `data/sound/<id>/` holds a sound chat's tracks and the audio it covers.

The server writes them, so they survive browser changes, port changes and clearing site data. Set `MODEL_HARNESS_DATA` to keep them somewhere else. With no `data/` folder, the app starts with one Local GGUF provider pointed at `./models`.

`models/` is ignored by git too.

## Adding a backend

Each kind of backend is an adapter in `src/adapters/`. All of them implement `ModelAdapter` from `src/adapters/types.ts`: list the models, then stream a chat as `text`, `reasoning`, `status` and `usage` events. Write one and add it to `src/adapters/registry.ts`, and it shows up under Settings, Add provider.
