# Voice helper

A small CLI that records from the default microphone until silence, transcribes
locally with faster-whisper, and prints the result.

```bash
# setup (from this directory)
uv venv .venv-voice --python 3.13
uv pip install --python .venv-voice/bin/python \
    faster-whisper sounddevice soundfile numpy "av>=11,<19"
sudo apt install libportaudio2   # Debian/Ubuntu

`--speak` needs `edge-tts` (internet for the Microsoft voices):

```bash
uv pip install --python .venv-voice/bin/python edge-tts
```

Wake word listening additionally needs Vosk and its English model:

```bash
uv pip install --python .venv-voice/bin/python vosk
mkdir -p ~/.config/opencode-voice
curl -L -o /tmp/vosk-en.zip https://alphacephei.com/vosk/models/vosk-model-small-en-us-0.15.zip
unzip -d ~/.config/opencode-voice /tmp/vosk-en.zip
mv ~/.config/opencode-voice/vosk-model-small-en-us-0.15 ~/.config/opencode-voice/vosk-en
```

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
| `--list-devices` | List input devices and exit. |
| `--enroll-voice` | Record a few clips and save your voiceprint (speaker ID). |
| `--voice-clips N` | Clips to record while enrolling (default 3). |
| `--forget-voice` | Delete the saved voiceprint. |
| `--no-verify` | Do not check the speaker against the voiceprint. |
| `--speaker-threshold X` | Similarity needed to accept a voice (default 0.3). |
| `--wav PATH` | Use a WAV file instead of recording (testing). |
| `--stream` | Emit `{"partial": ...}` lines while recording. |
| `--speak TEXT` | Read TEXT aloud (edge-tts) and exit. |
| `--voice NAME` | edge-tts voice for `--speak` (default `en-US-ChristopherNeural`). |
| `--wake WORD` | Wait for this wake word (Vosk) before recording. |
| `--wake-seconds N` | How long to listen for it (default 120). |
| `--wake-sensitivity S` | `strict`, `normal` (default) or `loose` matching. |
| `--silence-seconds N` | Silence that ends the recording (default 1.5). |

On Linux with PipeWire the helper probes every input port of the default
source (headset mic, internal mic, ...) and keeps the cleanest one, so a
plugged headphone without a working mic does not break recording.

Leading and trailing silence is trimmed with the same VAD before
transcription, so Whisper does not hallucinate words on it.

End of speech is detected with Silero VAD (bundled with faster-whisper), so a
noisy room does not keep the recording alive.

With a saved voiceprint, each recording is checked against it and other
voices are rejected (`voice not recognized`). Enroll once with
`--enroll-voice`; the 26 MB WeSpeaker model downloads on first use.

A single `SIGINT` stops the recording and transcribes what was captured (this is
what the plugin's on/off toggle uses); a second `SIGINT` quits immediately.
