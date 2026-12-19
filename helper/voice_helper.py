#!/usr/bin/env python3
"""Voice helper for the OpenCode voice plugin.

Records from the default microphone, detects the end of speech with Silero
VAD (bundled with faster-whisper), transcribes locally, and prints the result
as JSON (default) or plain text.

Runs on its own Python 3.13 venv because faster-whisper/ctranslate2 do not
ship wheels for the workspace's Python 3.14 yet:

    uv venv .venv-voice --python 3.13
    uv pip install --python .venv-voice/bin/python \
        faster-whisper sounddevice soundfile numpy "av>=11,<19"
    sudo apt install libportaudio2

Note the PyAV pin: faster-whisper 1.2.x calls av.open(metadata_errors=...),
which PyAV 19 removed.

Usage:
    .venv-voice/bin/python voice_helper.py             # JSON
    .venv-voice/bin/python voice_helper.py --print     # human readable
    .venv-voice/bin/python voice_helper.py --language my --model small
"""

from __future__ import annotations

import argparse
import io
import json
import os
import re
import signal
import struct
import sys
import wave
from functools import lru_cache

import numpy as np

try:
    import voice_id  # script mode: helper/ is on sys.path
except ImportError:  # imported as helper.voice_helper
    from . import voice_id

SAMPLE_RATE = 16000
CHANNELS = 1
CHUNK = 1024  # 64 ms at 16 kHz
VAD_CHECK_SECONDS = 0.5  # how often the speech detector runs while recording
VAD_WINDOW_SECONDS = 1.5  # how much recent audio each check looks at
VAD_THRESHOLD = 0.5
SILENCE_SECONDS = 1.5  # no speech for this long after speaking -> stop
STARTUP_SILENCE_SECONDS = 8.0  # give up if speech never starts
MAX_RECORD_SECONDS = 15.0

# Set by SIGINT so the plugin can toggle recording off. A second SIGINT
# restores the default behavior (raise KeyboardInterrupt and quit).
_STOP_REQUESTED = False


def _watch_stdin() -> None:
    """Treat a line on stdin as the stop request (the plugin's toggle off)."""
    global _STOP_REQUESTED
    try:
        for _line in sys.stdin:
            _STOP_REQUESTED = True
            break
    except Exception:
        pass


def _request_stop(_signum: int, _frame: object) -> None:
    global _STOP_REQUESTED
    if _STOP_REQUESTED:
        raise KeyboardInterrupt
    _STOP_REQUESTED = True


def _pcm_to_wav(pcm: bytes, sample_rate: int = SAMPLE_RATE) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(CHANNELS)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm)
    return buf.getvalue()


def _wav_to_float(wav_bytes: bytes) -> np.ndarray:
    """16-bit PCM WAV bytes -> float32 samples in [-1, 1]."""
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        data = wf.readframes(wf.getnframes())
    return np.frombuffer(data, dtype=np.int16).astype(np.float32) / 32768.0


def _rms(data: bytes) -> float:
    """RMS amplitude of 16-bit PCM bytes."""
    n = len(data) // 2
    if n == 0:
        return 0.0
    shorts = struct.unpack(f"{n}h", data[: n * 2])
    return (sum(s * s for s in shorts) / n) ** 0.5


_FILLERS = re.compile(r"\b(?:um+|uh+|erm+|hmm+|ah+)\b[,\s]*", re.IGNORECASE)


def clean_text(text: str) -> str:
    """Drop filler words and tidy up the transcript."""
    text = _FILLERS.sub("", text)
    text = re.sub(r"\s+", " ", text).strip()
    if text:
        text = text[0].upper() + text[1:]
    return text


def _capture(device=None, seconds: float = 0.25) -> np.ndarray:
    """Record a short sample from an input device (None = default)."""
    import sounddevice as sd

    frames = []
    with sd.RawInputStream(
        samplerate=SAMPLE_RATE,
        channels=CHANNELS,
        dtype="int16",
        blocksize=CHUNK,
        device=device,
    ) as stream:
        for _ in range(max(1, int(seconds * SAMPLE_RATE / CHUNK))):
            raw, _ = stream.read(CHUNK)
            frames.append(np.frombuffer(bytes(raw), dtype=np.int16))
    return np.concatenate(frames) if frames else np.array([], dtype=np.int16)


def _badness(samples: np.ndarray) -> float:
    """How unusable an input is: clipping and DC offset are worst, silence next."""
    if samples.size == 0:
        return 10.0
    values = samples.astype(np.float64)
    saturated = float((np.abs(values) >= 32760).mean())
    dc = abs(float(values.mean())) / 32768.0
    rms = float(np.sqrt((values * values).mean()))
    quiet = 1.0 if rms < 80 else 0.0
    return saturated * 4 + dc * 2 + quiet


def _source_ports(source: str) -> list[str]:
    """Input port names of a PipeWire source, e.g. headset and internal mic."""
    import subprocess

    listing = subprocess.check_output(["pactl", "list", "sources"], text=True)
    ports: list[str] = []
    in_source = False
    in_ports = False
    for line in listing.splitlines():
        stripped = line.strip()
        if stripped.startswith("Name: "):
            in_source = stripped == f"Name: {source}"
            in_ports = False
        elif in_source and stripped == "Ports:":
            in_ports = True
        elif in_ports:
            match = re.match(r"^\t\t(analog-input-[\w-]+):", line)
            if match:
                ports.append(match.group(1))
            elif stripped.startswith("Active Port:"):
                in_ports = False
    return ports


def _auto_select_input() -> dict | None:
    """Probe every input port of the default source and keep the cleanest one.

    Linux + PipeWire only. Returns {"port", "badness"} or None when the
    platform cannot be probed.
    """
    import shutil
    import subprocess

    if shutil.which("pactl") is None:
        return None
    try:
        source = subprocess.check_output(["pactl", "get-default-source"], text=True).strip()
        ports = _source_ports(source)
        if not source or len(ports) < 2:
            return None
        current = subprocess.check_output(
            ["pactl", "list", "sources"], text=True
        )
        active = re.search(
            re.escape(source) + r".*?Active Port: (analog-input-[\w-]+)",
            current,
            re.DOTALL,
        )
        current_port = active.group(1) if active else None
        # If the active input already looks clean, leave it alone: switching
        # ports back and forth would glitch every recording.
        if current_port and _badness(_capture(seconds=0.2)) < 0.5:
            return {"port": current_port, "badness": 0.0}
        best, best_score = None, None
        for port in ports:
            subprocess.check_call(
                ["pactl", "set-source-port", source, port],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            score = _badness(_capture(seconds=0.25))
            if best_score is None or score < best_score:
                best, best_score = port, score
        if best is None:
            return None
        subprocess.check_call(
            ["pactl", "set-source-port", source, best],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        return {"port": best, "badness": round(best_score or 0, 2)}
    except Exception:
        return None


def _play_encoded(data: bytes) -> None:
    """Decode encoded audio (mp3/...) and play it on the default output."""
    import av
    import sounddevice as sd

    container = av.open(io.BytesIO(data))
    stream = container.streams.audio[0]
    resampler = av.AudioResampler(format="s16", layout="mono", rate=SAMPLE_RATE)
    pcm = bytearray()
    for frame in container.decode(stream):
        for out in resampler.resample(frame):
            pcm += out.to_ndarray().tobytes()
    for out in resampler.resample(None):
        pcm += out.to_ndarray().tobytes()
    samples = np.frombuffer(bytes(pcm), dtype=np.int16)
    sd.play(samples, SAMPLE_RATE)
    sd.wait()


def speak(text: str, voice: str = "en-US-ChristopherNeural") -> dict:
    """Synthesize text with edge-tts and play it locally."""
    import asyncio

    import edge_tts

    async def synthesize() -> bytes:
        data = bytearray()
        async for chunk in edge_tts.Communicate(text, voice).stream():
            if chunk["type"] == "audio":
                data += chunk["data"]
        return bytes(data)

    audio = asyncio.run(synthesize())
    if not audio:
        raise RuntimeError("no audio returned")
    _play_encoded(audio)
    return {"spoken": True, "chars": len(text)}


def _trim_to_speech(wav_bytes: bytes, model) -> tuple[bytes, bool]:
    """Cut leading/trailing silence so Whisper does not hallucinate on it.

    Returns (trimmed_wav, speech_found).
    """
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        params = wf.getparams()
        pcm = wf.readframes(wf.getnframes())
    audio = np.frombuffer(pcm, dtype=np.int16)
    if audio.size < 512:
        return wav_bytes, True
    padded = np.pad(audio.astype(np.float32) / 32768.0, (0, (-audio.size) % 512))
    probs = model(padded)
    heard = np.where(probs > VAD_THRESHOLD)[0]
    if heard.size == 0:
        return wav_bytes, False
    start = max(0, int(heard[0]) * 512 - 1600)  # 0.1 s pad
    end = min(audio.size, (int(heard[-1]) + 1) * 512 + 4800)  # 0.3 s pad
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(params.nchannels)
        wf.setsampwidth(params.sampwidth)
        wf.setframerate(params.framerate)
        wf.writeframes(audio[start:end].tobytes())
    return buf.getvalue(), True


def _wake_match(text: str, wanted: str, sensitivity: str) -> bool:
    """Does text contain the wake word at the requested sensitivity?"""
    tokens = re.findall(r"[a-z']+", text.lower())
    targets = re.findall(r"[a-z']+", wanted.lower())
    if not targets or not tokens:
        return False
    span = len(targets)
    for index in range(len(tokens) - span + 1):
        if tokens[index : index + span] == targets:
            return True
    if sensitivity != "loose":
        return False
    from difflib import SequenceMatcher

    for index in range(len(tokens) - span + 1):
        window = tokens[index : index + span]
        if all(
            SequenceMatcher(None, heard, target).ratio() >= 0.75
            for heard, target in zip(window, targets)
        ):
            return True
    return False


def _wake_listen(
    word: str,
    max_seconds: float,
    wav_path: str | None = None,
    sensitivity: str = "normal",
) -> bool:
    """Listen until the wake word is heard (Vosk keyword spotting)."""
    import json as _json
    import time
    from pathlib import Path

    from vosk import KaldiRecognizer, Model

    model_dir = Path(
        os.environ.get(
            "VOSK_MODEL_DIR", Path.home() / ".config" / "opencode-voice" / "vosk-en"
        )
    )
    recognizer = KaldiRecognizer(Model(str(model_dir)), SAMPLE_RATE)
    def heard(text: str) -> bool:
        return _wake_match(text, word, sensitivity)

    check_partial = sensitivity != "strict"

    if wav_path:
        with wave.open(wav_path, "rb") as wf:
            data = wf.readframes(wf.getnframes())
        for offset in range(0, len(data), CHUNK * 2):
            chunk = data[offset : offset + CHUNK * 2]
            if recognizer.AcceptWaveform(chunk):
                if heard(_json.loads(recognizer.Result()).get("text", "")):
                    return True
            elif check_partial and heard(
                _json.loads(recognizer.PartialResult()).get("partial", "")
            ):
                return True
        return heard(_json.loads(recognizer.FinalResult()).get("text", ""))

    import sounddevice as sd

    deadline = time.monotonic() + max_seconds
    with sd.RawInputStream(
        samplerate=SAMPLE_RATE,
        channels=CHANNELS,
        dtype="int16",
        blocksize=CHUNK,
    ) as stream:
        while time.monotonic() < deadline and not _STOP_REQUESTED:
            raw, _ = stream.read(CHUNK)
            if recognizer.AcceptWaveform(bytes(raw)):
                text = _json.loads(recognizer.Result()).get("text", "")
            elif check_partial:
                text = _json.loads(recognizer.PartialResult()).get("partial", "")
            else:
                continue
            if heard(text):
                return True
    return False


def _vad_model():
    """Load the Silero VAD model that ships with faster-whisper."""
    from faster_whisper.vad import get_vad_model

    return get_vad_model()


def _speech_score(model, pcm: bytes) -> float:
    """Highest Silero VAD speech probability in the pcm window."""
    audio = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0
    if audio.size == 0:
        return 0.0
    pad = (-audio.size) % 512
    if pad:
        audio = np.pad(audio, (0, pad))
    probs = model(audio)
    return float(probs.max()) if probs.size else 0.0


def record_until_silence(
    *,
    sample_rate: int = SAMPLE_RATE,
    silence_seconds: float = SILENCE_SECONDS,
    startup_silence_seconds: float = STARTUP_SILENCE_SECONDS,
    max_seconds: float = MAX_RECORD_SECONDS,
    gate: bool = True,
    on_partial=None,
    partial_interval_seconds: float = 2.0,
) -> tuple[bytes, bool, dict]:
    """Record from the default microphone until the speaker stops.

    With ``gate=True`` (default), Silero VAD decides when speech started and
    when it has been quiet for ``silence_seconds``; recording also stops after
    ``startup_silence_seconds`` if nothing was said. With ``gate=False``
    nothing is treated as silence and recording runs to ``max_seconds`` (or
    SIGINT), leaving trimming to Whisper's VAD.

    Returns ``(wav_bytes, has_speech, levels)`` where wav_bytes is 16-bit mono
    PCM wrapped in a WAV container and levels holds peak amplitude and
    duration for debugging.
    """
    import sounddevice as sd

    chunks_per_second = sample_rate / CHUNK
    check_chunks = max(1, int(VAD_CHECK_SECONDS * chunks_per_second))
    window_samples = int(VAD_WINDOW_SECONDS * sample_rate)
    max_chunks = int(max_seconds * chunks_per_second)

    frames: list[bytes] = []
    recent = bytearray()
    long_window = bytearray()
    partial_chunks = max(1, int(partial_interval_seconds * chunks_per_second))
    peak = 0.0
    speech_seen = False
    last_speech_at = 0.0
    vad_max = 0.0
    vad = _vad_model() if gate else None

    with sd.RawInputStream(
        samplerate=sample_rate,
        channels=CHANNELS,
        dtype="int16",
        blocksize=CHUNK,
    ) as stream:
        for index in range(max_chunks):
            if _STOP_REQUESTED:
                break
            raw, _ = stream.read(CHUNK)
            data = bytes(raw)
            frames.append(data)
            peak = max(peak, _rms(data))
            if on_partial is not None:
                long_window += data
                if len(long_window) > 6 * sample_rate * 2:
                    del long_window[: len(long_window) - 6 * sample_rate * 2]
                if index % partial_chunks == partial_chunks - 1 and index > check_chunks:
                    on_partial(_pcm_to_wav(bytes(long_window), sample_rate))
            if vad is None:
                continue

            recent += data
            if len(recent) > window_samples * 2:
                del recent[: len(recent) - window_samples * 2]
            if index % check_chunks != check_chunks - 1:
                continue

            now = index / chunks_per_second
            score = _speech_score(vad, bytes(recent))
            vad_max = max(vad_max, score)
            if score > VAD_THRESHOLD:
                speech_seen = True
                last_speech_at = now
            elif speech_seen and now - last_speech_at >= silence_seconds:
                break
            elif not speech_seen and now >= startup_silence_seconds:
                break

    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(CHANNELS)
        wf.setsampwidth(2)  # 16-bit
        wf.setframerate(sample_rate)
        wf.writeframes(b"".join(frames))
    levels = {
        "peak": round(peak),
        "duration": round(len(frames) * CHUNK / sample_rate, 2),
        "vad_max": round(vad_max, 3),
    }
    return buf.getvalue(), speech_seen or not gate, levels


@lru_cache(maxsize=2)
def _whisper(model_size: str):
    from faster_whisper import WhisperModel

    return WhisperModel(model_size, device="cpu", compute_type="int8")


def transcribe(
    wav_bytes: bytes,
    *,
    model_size: str = "base",
    language: str | None = None,
    hotwords: str | None = None,
) -> dict:
    """Transcribe WAV bytes with faster-whisper (CPU, int8)."""
    model = _whisper(model_size)
    extra = {}
    if hotwords:
        extra["hotwords"] = hotwords
    try:
        segments, info = model.transcribe(
            io.BytesIO(wav_bytes),
            language=language,
            beam_size=1,
            vad_filter=True,
            condition_on_previous_text=False,
            repetition_penalty=1.05,
            **extra,
        )
    except Exception:
        # VAD needs onnxruntime; fall back to plain decoding if it fails.
        segments, info = model.transcribe(
            io.BytesIO(wav_bytes),
            language=language,
            beam_size=1,
            repetition_penalty=1.05,
            **extra,
        )
    text = "".join(segment.text for segment in segments).strip()
    return {"text": text, "language": getattr(info, "language", None)}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Record a voice command and transcribe it locally.",
    )
    parser.add_argument(
        "--print",
        dest="print_text",
        action="store_true",
        help="Print plain text instead of JSON.",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Print JSON (default; kept for explicit callers).",
    )
    parser.add_argument(
        "--model",
        default="base",
        help="Whisper model size: tiny, base (default), small, ...",
    )
    parser.add_argument(
        "--language",
        default=None,
        help="Language code (en, my, ...). Default: auto-detect.",
    )
    parser.add_argument(
        "--silence-seconds",
        type=float,
        default=SILENCE_SECONDS,
        help="Seconds of silence after speech that ends the recording.",
    )
    parser.add_argument(
        "--startup-silence-seconds",
        type=float,
        default=STARTUP_SILENCE_SECONDS,
        help="Give up if speech never starts within this time.",
    )
    parser.add_argument(
        "--max-seconds",
        type=float,
        default=MAX_RECORD_SECONDS,
        help="Hard recording ceiling.",
    )
    parser.add_argument(
        "--hotwords",
        default=None,
        help="Words or names Whisper tends to mishear (comma or space separated).",
    )
    parser.add_argument(
        "--no-clean",
        action="store_true",
        help="Keep filler words and original casing.",
    )
    parser.add_argument(
        "--list-devices",
        action="store_true",
        help="List input devices and exit.",
    )
    parser.add_argument(
        "--retry-model",
        default=None,
        metavar="SIZE",
        help="If the transcript is empty or one word, retry once with this model (e.g. small.en).",
    )
    parser.add_argument(
        "--speak",
        metavar="TEXT",
        default=None,
        help="Speak TEXT aloud and exit.",
    )
    parser.add_argument(
        "--voice",
        default="en-US-ChristopherNeural",
        help="edge-tts voice for --speak.",
    )
    parser.add_argument(
        "--stream",
        action="store_true",
        help="Emit {\"partial\": ...} lines while recording (live transcript).",
    )
    parser.add_argument(
        "--wake",
        metavar="WORD",
        default=None,
        help="Wait for this wake word before recording.",
    )
    parser.add_argument(
        "--wake-sensitivity",
        choices=["strict", "normal", "loose"],
        default="normal",
        help="strict: exact words in final results; normal: exact in partials; "
        "loose: also near-misses (default normal).",
    )
    parser.add_argument(
        "--wake-seconds",
        type=float,
        default=120.0,
        help="How long to listen for the wake word before giving up.",
    )
    parser.add_argument(
        "--wav",
        default=None,
        metavar="PATH",
        help="Use this WAV file instead of recording (for testing).",
    )
    parser.add_argument(
        "--enroll-voice",
        action="store_true",
        help="Record a few clips and save the owner's voiceprint, then exit.",
    )
    parser.add_argument(
        "--voice-clips",
        type=int,
        default=3,
        help="Clips to record when enrolling (default 3).",
    )
    parser.add_argument(
        "--forget-voice",
        action="store_true",
        help="Delete the saved voiceprint, then exit.",
    )
    parser.add_argument(
        "--no-verify",
        action="store_true",
        help="Do not check the speaker against the saved voiceprint.",
    )
    parser.add_argument(
        "--speaker-threshold",
        type=float,
        default=None,
        help="Similarity needed to accept a voice (default 0.3).",
    )
    parser.add_argument(
        "--no-auto-device",
        action="store_true",
        help="Do not probe input ports (headset vs internal mic) before recording.",
    )
    parser.add_argument(
        "--stop-on-stdin",
        action="store_true",
        help="Stop recording when a line arrives on stdin (used by the GUI plugin).",
    )
    parser.add_argument(
        "--save-wav",
        default=None,
        metavar="PATH",
        help="Write the captured audio to PATH for debugging.",
    )
    parser.add_argument(
        "--no-gate",
        action="store_true",
        help="Skip VAD endpointing: always record until --max-seconds "
        "and let Whisper's VAD trim the audio.",
    )
    args = parser.parse_args(argv)

    # First SIGINT stops recording and transcribes what was captured;
    # a second SIGINT quits immediately.
    signal.signal(signal.SIGINT, _request_stop)
    signal.signal(signal.SIGTERM, _request_stop)
    if args.stop_on_stdin:
        import threading

        threading.Thread(target=_watch_stdin, daemon=True).start()

    if args.list_devices:
        import sounddevice as sd

        devices = [
            {"index": index, "name": device["name"]}
            for index, device in enumerate(sd.query_devices())
            if device["max_input_channels"] > 0
        ]
        print(
            json.dumps(
                {
                    "default_input": sd.query_devices(kind="input")["name"],
                    "devices": devices,
                }
            )
        )
        return 0

    if args.speak:
        try:
            print(json.dumps(speak(args.speak, args.voice)))
        except Exception as exc:
            print(json.dumps({"spoken": False, "error": f"tts failed: {exc}"}))
        return 0

    if args.forget_voice:
        print(json.dumps({"forgotten": voice_id.forget()}))
        return 0

    if args.enroll_voice:
        if not voice_id.ensure_model():
            print(json.dumps({"enrolled": False, "error": "speaker model unavailable"}))
            return 0
        clips = []
        attempts = 0
        while len(clips) < args.voice_clips and attempts < args.voice_clips + 2:
            attempts += 1
            print(
                f"[voice] clip {len(clips) + 1}/{args.voice_clips}: speak now",
                file=sys.stderr,
            )
            try:
                wav, speech, _ = record_until_silence(max_seconds=10.0)
            except Exception as exc:
                print(json.dumps({"enrolled": False, "error": f"recording failed: {exc}"}))
                return 0
            if not speech:
                print("[voice] no speech, try again", file=sys.stderr)
                continue
            clips.append(_wav_to_float(wav))
        if not clips:
            print(json.dumps({"enrolled": False, "error": "no speech captured"}))
            return 0
        voice_id.enroll(clips)
        print(json.dumps({"enrolled": True, "clips": len(clips)}))
        return 0

    if args.wake:
        try:
            heard = _wake_listen(
                args.wake, args.wake_seconds, args.wav, args.wake_sensitivity
            )
        except Exception as exc:
            print(json.dumps({"wake": False, "error": f"wake listener failed: {exc}"}))
            return 0
        if not heard:
            print(json.dumps({"wake": False}))
            return 0
        # The file we listened to is not the command; record it from the mic.
        args.wav = None

    device_info = None
    if not args.no_auto_device and not args.wav:
        device_info = _auto_select_input()

    try:
        if args.wav:
            with open(args.wav, "rb") as fh:
                wav = fh.read()
            has_speech, levels = True, {"source": args.wav}
        else:
            on_partial = None
            if args.stream:

                def on_partial(audio: bytes) -> None:
                    try:
                        text = transcribe(
                            audio,
                            model_size="tiny.en",
                            language=args.language,
                        )["text"]
                    except Exception:
                        return
                    if text:
                        print(
                            json.dumps({"partial": text}, ensure_ascii=False),
                            flush=True,
                        )

            wav, has_speech, levels = record_until_silence(
                silence_seconds=args.silence_seconds,
                startup_silence_seconds=args.startup_silence_seconds,
                max_seconds=args.max_seconds,
                gate=not args.no_gate,
                on_partial=on_partial,
            )
    except Exception as exc:
        result = {"text": "", "error": f"recording failed: {exc}"}
    else:
        if args.save_wav:
            with open(args.save_wav, "wb") as fh:
                fh.write(wav)
        if device_info:
            levels["input_port"] = device_info["port"]
        if not has_speech:
            result = {"text": "", "error": "no speech detected", "levels": levels}
        else:
            speaker = None
            rejected = False
            try:
                wav, speech_found = _trim_to_speech(wav, _vad_model())
            except Exception:
                speech_found = True  # trimming is best effort
            if not args.no_verify and voice_id.active() and speech_found:
                try:
                    speaker = voice_id.score(_wav_to_float(wav))
                except Exception:
                    speaker = None
                threshold = (
                    args.speaker_threshold
                    if args.speaker_threshold is not None
                    else voice_id.THRESHOLD
                )
                if speaker is not None and speaker < threshold:
                    rejected = True
                    result = {
                        "text": "",
                        "error": "voice not recognized",
                        "speaker_score": round(speaker, 2),
                    }
            if not rejected:
                try:
                    result = transcribe(
                        wav,
                        model_size=args.model,
                        language=args.language,
                        hotwords=args.hotwords,
                    )
                    if not args.no_clean and result.get("text"):
                        result["text"] = clean_text(result["text"])
                    duration = len(wav) / 2 / SAMPLE_RATE
                    if (
                        args.retry_model
                        and args.retry_model != args.model
                        and len(result.get("text", "").split()) < 2
                        and duration >= 1.5
                    ):
                        better = transcribe(
                            wav,
                            model_size=args.retry_model,
                            language=args.language,
                            hotwords=args.hotwords,
                        )
                        if len(better.get("text", "").split()) > len(
                            result.get("text", "").split()
                        ):
                            if not args.no_clean and better.get("text"):
                                better["text"] = clean_text(better["text"])
                            better["retried"] = True
                            result = better
                    if speaker is not None:
                        result["speaker_score"] = round(speaker, 2)
                except Exception as exc:
                    result = {"text": "", "error": f"transcription failed: {exc}"}

    if args.wake:
        result["wake"] = True
        if result.get("text"):
            # Drop the wake word itself from the start of the command.
            stripped = re.sub(
                rf"^\s*{re.escape(args.wake)}[\s,.!?]*",
                "",
                result["text"],
                flags=re.IGNORECASE,
            ).strip()
            if stripped:
                result["text"] = stripped

    if args.print_text:
        if result.get("text"):
            print(result["text"])
        else:
            print(f"[voice] {result.get('error', 'no text')}", file=sys.stderr)
    else:
        print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
