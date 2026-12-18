# Voice helper

A small CLI that records from the default microphone until silence, transcribes
locally with faster-whisper, and prints the result.

```bash
# setup (from this directory)
uv venv .venv-voice --python 3.13
uv pip install --python .venv-voice/bin/python \
    faster-whisper sounddevice soundfile numpy "av>=11,<19"
sudo apt install libportaudio2   # Debian/Ubuntu

# try it
.venv-voice/bin/python voice_helper.py --print
```

Output (default, JSON):

```json
{"text": "open the config file", "language": "en"}
```

On error, `text` is empty and `error` explains why:

```json
{"text": "", "error": "no speech detected"}
```

Useful flags:

| Flag | Description |
| --- | --- |
| `--print` | Human-readable output instead of JSON. |
| `--model SIZE` | Whisper size: `tiny`, `base` (default), `small`, ... |
| `--language CODE` | Force a language (`en`, `my`, ...) instead of auto-detect. |
| `--max-seconds N` | Hard recording ceiling (default 15). |
| `--no-gate` | Skip VAD endpointing: always record to `--max-seconds` and let Whisper's VAD trim. |
| `--no-auto-device` | Do not probe input ports before recording. |
| `--silence-seconds N` | Silence that ends the recording (default 1.5). |

On Linux with PipeWire the helper probes every input port of the default
source (headset mic, internal mic, ...) and keeps the cleanest one, so a
plugged headphone without a working mic does not break recording.

End of speech is detected with Silero VAD (bundled with faster-whisper), so a
noisy room does not keep the recording alive.

A single `SIGINT` stops the recording and transcribes what was captured (this is
what the plugin's on/off toggle uses); a second `SIGINT` quits immediately.
