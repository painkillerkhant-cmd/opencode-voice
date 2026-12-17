#!/usr/bin/env python3
"""Voice helper for the OpenCode voice plugin.

Records from the default microphone until silence, transcribes locally with
faster-whisper, and prints the result as JSON (default) or plain text.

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
import signal
import struct
import sys
import wave

SAMPLE_RATE = 16000
CHANNELS = 1
CHUNK = 1024
# Calibration: measure the room for this long, then set the speech threshold
# relative to the noise floor. A fixed threshold is useless on noisy mics.
CALIBRATION_SECONDS = 0.5
NOISE_MULTIPLIER = 1.5
MIN_THRESHOLD = 300  # never go below this RMS
SILENCE_SECONDS = 1.5
STARTUP_SILENCE_SECONDS = 8.0
MAX_RECORD_SECONDS = 15.0

# Set by SIGINT so the plugin can toggle recording off. A second SIGINT
# restores the default behavior (raise KeyboardInterrupt and quit).
_STOP_REQUESTED = False


def _request_stop(_signum: int, _frame: object) -> None:
    global _STOP_REQUESTED
    if _STOP_REQUESTED:
        raise KeyboardInterrupt
    _STOP_REQUESTED = True


def _rms(data: bytes) -> float:
    """RMS amplitude of 16-bit PCM bytes."""
    n = len(data) // 2
    if n == 0:
        return 0.0
    shorts = struct.unpack(f"{n}h", data[: n * 2])
    return (sum(s * s for s in shorts) / n) ** 0.5


def record_until_silence(
    *,
    sample_rate: int = SAMPLE_RATE,
    silence_threshold: float | None = None,
    calibration_seconds: float = CALIBRATION_SECONDS,
    silence_seconds: float = SILENCE_SECONDS,
    startup_silence_seconds: float = STARTUP_SILENCE_SECONDS,
    max_seconds: float = MAX_RECORD_SECONDS,
    gate: bool = True,
) -> tuple[bytes, bool, dict]:
    """Record from the default microphone until silence.

    When ``silence_threshold`` is None, the first ``calibration_seconds`` of
    audio establish the noise floor and the threshold is
    ``max(noise_floor * NOISE_MULTIPLIER, MIN_THRESHOLD)``. With ``gate=False``
    nothing is treated as silence and recording always runs to ``max_seconds``
    (or until SIGINT), leaving trimming to Whisper's VAD.

    Returns ``(wav_bytes, has_speech, levels)`` where wav_bytes is 16-bit mono
    PCM wrapped in a WAV container and levels holds the measured noise floor,
    threshold and peak amplitude for debugging.
    """
    import sounddevice as sd

    chunks_per_second = sample_rate / CHUNK
    calibration_chunks = max(1, int(calibration_seconds * chunks_per_second))
    silence_chunks = int(silence_seconds * chunks_per_second)
    startup_silence_chunks = max(1, int(startup_silence_seconds * chunks_per_second))
    max_chunks = int(max_seconds * chunks_per_second)

    frames: list[bytes] = []
    noise_samples: list[float] = []
    silence_count = 0
    has_speech = False
    peak = 0.0
    threshold = silence_threshold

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

            amplitude = _rms(data)
            peak = max(peak, amplitude)

            if index < calibration_chunks:
                noise_samples.append(amplitude)
                if index == calibration_chunks - 1 and threshold is None:
                    noise_samples.sort()
                    floor = noise_samples[len(noise_samples) // 2]
                    threshold = max(floor * NOISE_MULTIPLIER, MIN_THRESHOLD)
                continue

            assert threshold is not None
            if not gate:
                has_speech = True
                continue
            if amplitude > threshold:
                has_speech = True
                silence_count = 0
            elif not has_speech and index >= startup_silence_chunks + calibration_chunks:
                break
            elif has_speech:
                silence_count += 1
                if silence_count >= silence_chunks:
                    break

    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(CHANNELS)
        wf.setsampwidth(2)  # 16-bit
        wf.setframerate(sample_rate)
        wf.writeframes(b"".join(frames))
    levels = {"threshold": threshold, "peak": round(peak)}
    return buf.getvalue(), has_speech, levels


def transcribe(
    wav_bytes: bytes,
    *,
    model_size: str = "base",
    language: str | None = None,
) -> dict:
    """Transcribe WAV bytes with faster-whisper (CPU, int8)."""
    from faster_whisper import WhisperModel

    model = WhisperModel(model_size, device="cpu", compute_type="int8")
    try:
        segments, info = model.transcribe(
            io.BytesIO(wav_bytes),
            language=language,
            beam_size=1,
            vad_filter=True,
        )
    except Exception:
        # VAD needs onnxruntime; fall back to plain decoding if it fails.
        segments, info = model.transcribe(
            io.BytesIO(wav_bytes),
            language=language,
            beam_size=1,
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
        "--silence-threshold",
        type=float,
        default=None,
        help="RMS threshold for speech. Default: calibrated from the room.",
    )
    parser.add_argument(
        "--silence-seconds",
        type=float,
        default=SILENCE_SECONDS,
        help="Seconds of silence that ends the recording.",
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
        "--no-gate",
        action="store_true",
        help="Skip silence detection: always record until --max-seconds "
        "and let Whisper's VAD trim the audio.",
    )
    args = parser.parse_args(argv)

    # First SIGINT stops recording and transcribes what was captured;
    # a second SIGINT quits immediately.
    signal.signal(signal.SIGINT, _request_stop)

    try:
        wav, has_speech, levels = record_until_silence(
            silence_threshold=args.silence_threshold,
            silence_seconds=args.silence_seconds,
            startup_silence_seconds=args.startup_silence_seconds,
            max_seconds=args.max_seconds,
            gate=not args.no_gate,
        )
    except Exception as exc:
        result = {"text": "", "error": f"recording failed: {exc}"}
    else:
        if not has_speech:
            result = {"text": "", "error": "no speech detected", "levels": levels}
        else:
            try:
                result = transcribe(
                    wav,
                    model_size=args.model,
                    language=args.language,
                )
            except Exception as exc:
                result = {"text": "", "error": f"transcription failed: {exc}"}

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
