"""Tests for the helper's pure functions (stdlib unittest, no audio needed).

Run from the repo root:
    python -m unittest discover -s tests -v
"""

from __future__ import annotations

import io
import sys
import unittest
import wave
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "helper"))

import voice_id  # noqa: E402
from voice_helper import _pcm_to_wav, _wav_to_float, clean_text  # noqa: E402


class CleanTextTest(unittest.TestCase):
    def test_removes_fillers(self) -> None:
        self.assertEqual(
            clean_text("um hello uh, this is erm a test"),
            "Hello this is a test",
        )

    def test_capitalizes(self) -> None:
        self.assertEqual(clean_text("hello world"), "Hello world")

    def test_only_fillers_becomes_empty(self) -> None:
        self.assertEqual(clean_text(" um uh "), "")

    def test_keeps_real_words(self) -> None:
        self.assertEqual(clean_text("hum the song"), "Hum the song")


class WavRoundTripTest(unittest.TestCase):
    def test_pcm_to_wav_and_back(self) -> None:
        samples = (np.arange(1600, dtype=np.int16) - 800).tobytes()
        wav = _pcm_to_wav(samples)
        with wave.open(io.BytesIO(wav), "rb") as wf:
            self.assertEqual(wf.getframerate(), 16000)
            self.assertEqual(wf.getnchannels(), 1)
            self.assertEqual(wf.getnframes(), 1600)
        back = _wav_to_float(wav)
        self.assertEqual(back.shape, (1600,))
        self.assertLessEqual(float(np.abs(back).max()), 1.0)


class FbankTest(unittest.TestCase):
    def test_one_second_shape(self) -> None:
        # Kaldi convention: 25 ms frames every 10 ms over 1 s -> 98 frames.
        audio = np.zeros(16000, dtype=np.float32)
        self.assertEqual(voice_id.fbank(audio).shape, (98, 80))

    def test_deterministic(self) -> None:
        rng = np.random.default_rng(0)
        audio = rng.standard_normal(16000).astype(np.float32) * 0.1
        first = voice_id.fbank(audio)
        second = voice_id.fbank(audio)
        np.testing.assert_array_equal(first, second)


if __name__ == "__main__":
    unittest.main()
