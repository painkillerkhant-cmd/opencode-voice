# opencode-voice

Voice input for [OpenCode](https://opencode.ai): press a key (or click the robot),
speak, and your words are transcribed locally and sent as a prompt.

[![CI](https://github.com/painkillerkhant-cmd/opencode-voice/actions/workflows/ci.yml/badge.svg)](https://github.com/painkillerkhant-cmd/opencode-voice/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

- **Local speech-to-text** with [faster-whisper](https://github.com/SYSTRAN/faster-whisper) -- no audio leaves your machine.
- **Spoken replies**: reads the assistant's last reply aloud
  (command **Voice: speak last reply**; TUI option `speakReplies` does it automatically).
- **Robot widget** in the prompt footer: `[◉_◉] voice` → `[◉o◉] listening…` → `[◉~◉] transcribing…`
- **Click or keybind** to toggle recording on and off.
- **Personal voice ID**: enroll your voice once and only your voice is accepted --
  a local WeSpeaker speaker-embedding model, no audio uploaded.
- **Automatic input selection** (Linux/PipeWire): it probes the input ports and keeps
  the cleanest one (headset vs internal mic).
- **Model-callable tool**: the agent can call `voice_listen` when it needs to hear you.
- **Desktop GUI part** (`gui/`): a robot pill above the composer in OpenCode Desktop -- click to listen, and the transcript is inserted into your prompt.

## Screenshot

![Voice input: the robot in the prompt footer, the confirm dialog and the Voice toast](assets/screenshot.png)

## Requirements

- OpenCode (V2)
- Node.js 22+
- Python 3.13 (faster-whisper has no wheels for 3.14 yet) with `faster-whisper`,
  `sounddevice`, `soundfile`, `numpy` and `av>=11,<19`
- PortAudio (`libportaudio2` on Debian/Ubuntu) and a microphone

## Install

The npm package is called **`opencode-local-voice`** (`opencode-voice` was taken
on npm).

### 0. Add the plugin

```bash
opencode plugin add opencode-local-voice   # once it is published
```

or point at a local checkout in `~/.config/opencode/opencode.jsonc`:

```jsonc
{ "plugins": ["/path/to/opencode-voice"] }
```

The TUI part (robot widget, keybind) also needs a `cli.json` entry -- see step 2.

### 1. Set up the speech helper

```bash
cd helper
uv venv .venv-voice --python 3.13
uv pip install --python .venv-voice/bin/python \
    faster-whisper sounddevice soundfile numpy "av>=11,<19"
sudo apt install libportaudio2   # Debian/Ubuntu
```

The `av<19` pin matters: faster-whisper 1.2.x passes `metadata_errors` to
`av.open()`, which PyAV 19 removed.

### 2. Load the plugin

The plugin has two parts, so it is registered in two places with the same
options:

`~/.config/opencode/opencode.jsonc` -- server part (the `voice_listen` tool):

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/opencode-voice",
      "options": {
        "bind": "<leader>v",
        "sttCommand": [
          "/path/to/opencode-voice/helper/.venv-voice/bin/python",
          "/path/to/opencode-voice/helper/voice_helper.py",
          "--json"
        ]
      }
    }
  ]
}
```

`~/.config/opencode/cli.json` -- TUI part (robot widget + keybind):

```json
{
  "plugins": [
    {
      "package": "/path/to/opencode-voice",
      "options": {
        "bind": "<leader>v",
        "sttCommand": [
          "/path/to/opencode-voice/helper/.venv-voice/bin/python",
          "/path/to/opencode-voice/helper/voice_helper.py",
          "--json"
        ]
      }
    }
  ]
}
```

See `examples/opencode.jsonc` and `examples/cli.json`. The TUI reloads
`cli.json` live; restart OpenCode if the robot does not appear.

## Usage

- **Click the robot** in the prompt footer, or press **`<leader>v`**, to start
  recording. Click/press again to stop and transcribe.
- Review the transcript in the confirmation dialog, then send or discard it.
- `/voice my` (or `en`, `auto`, ...) sets the speech language; it is remembered.
- Cancel a recording from the command palette: **Voice input (cancel)**.
- Say the wake word (e.g. "Friday") while idle to start a recording hands-free.
- **Voice: settings** (TUI) manages language, robot face, streaming, spoken
  replies and the TTS voice in one dialog.
- In the desktop app, **Voice: toggle wake word** starts or stops hands-free
  listening.
- Enroll or forget your voice from the command palette: **Voice: enroll my voice**
  / **Voice: forget my voice** (both TUI and desktop app).
- Or ask the model: *"Use voice_listen and tell me what I said."*

## Options

| Option | Default | Description |
| --- | --- | --- |
| `bind` | `<leader>v` | Keybind for the voice toggle. |
| `sttCommand` | (required) | Command that records and prints `{"text": "...", "error"?: "..."}` as JSON. |
| `timeoutMs` | `120000` | How long to wait for the helper. |
| `language` | `""` (auto) | Default speech language, e.g. `en` or `my`. |
| `hotwords` | none | Words or names Whisper tends to mishear (code names, project terms). |
| `stream` | `false` | TUI: show a live partial transcript while recording (slower). |
| `speakReplies` | `false` | TUI: read assistant replies aloud automatically. |
| `wakeWord` | none | Listen for this word while idle, e.g. `friday`. Needs `vosk` and its model (see `helper/README.md`). |
| `wakeSensitivity` | `normal` | `strict` (exact, final results only), `normal` (exact, partials too) or `loose` (also near-misses). |

The helper understands `--model` (whisper size), `--language` (`en`, `my`, ...),
`--silence-seconds`, `--max-seconds`, `--no-gate` and `--no-auto-device`; pass them in
`sttCommand` to tune accuracy and speed.

## Desktop app (GUI part)

The plugin also ships a GUI part for OpenCode Desktop (`gui/`): a small robot
pill above the composer.

- Click the pill to start listening; click again to stop and transcribe.
- When the helper returns text, it is inserted into the composer (not sent),
  so you can edit it before pressing enter.
- Enable it once in **Settings > Extensions > Plugins** and approve the
  `process`, `microphone` and `server-write` capabilities. It reads the same
  `sttCommand` options from the `opencode.jsonc` entry.
- More actions live in the command palette: cycle the language (en → my →
  auto), toggle **auto-send**, and re-insert recent transcripts.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `TypeError: open() got an unexpected keyword argument 'metadata_errors'` | `uv pip install --python .venv-voice/bin/python "av>=11,<19"` |
| No microphone found | Install PortAudio and check the mic with `arecord -l`. |
| Slow first transcription | Normal: the Whisper model (~140 MB for `base`) downloads once. |
| Transcript keeps cutting off | Raise `--silence-seconds`, or use `--no-gate` to record to `--max-seconds` and let Whisper's VAD trim. |
| Wrong words | Try `--model small` or `--language en`, and speak closer to the mic. Add `--hotwords "MyProject, functionName"` for names it misses. |
| Desktop: `ignoring invalid ./gui-experimental export` (Cannot find package) | The GUI loader imports the package by name. From the repo root: `mkdir -p node_modules && ln -sfn ../.. node_modules/opencode-voice`, then restart the app. |
| `Send` seems to do nothing | The prompt is delivered to the session named in the dialog; from Home the plugin creates a session and opens it. If no session opens, read the toast (it carries the error) and check the newest session in the list. |

## Credits

The speaker verification (`helper/voice_id.py`) is adapted from
[Open Ultron](https://github.com/codeWithNitish01/OpenUltron) (Apache-2.0).
It uses the [WeSpeaker](https://github.com/wenet-e2e/wespeaker) ResNet34
speaker model trained on VoxCeleb
([model](https://huggingface.co/Wespeaker/wespeaker-voxceleb-resnet34-LM), CC BY 4.0).

## License

[MIT](LICENSE)
