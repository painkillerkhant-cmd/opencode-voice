"""Tests for the helper's pure functions (stdlib unittest, no audio needed).

Run from the repo root:
    python -m unittest discover -s tests -v
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "helper"))

import voice_id  # noqa: E402
from voice_helper import clean_text  # noqa: E402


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


class FbankTest(unittest.TestCase):
    def test_one_second_shape(self) -> None:
        # Kaldi convention: 25 ms frames every 10 ms over 1 s -> 98 frames.
        audio = np.zeros(16000, dtype=np.float32)
        self.assertEqual(voice_id.fbank(audio).shape, (98, 80))


if __name__ == "__main__":
    unittest.main()
