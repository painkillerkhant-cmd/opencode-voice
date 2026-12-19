# Changelog

## v0.2.0

### Added
- Personal voice ID (WeSpeaker ResNet34 ONNX): enroll once and only your voice is
  accepted. Commands to enroll and forget, threshold configurable.
- Wake word listening (Vosk), configurable word: say "Friday" to start hands-free.
- Spoken replies (edge-tts) with a selectable TTS voice, plus a `speakReplies`
  option that reads assistant replies automatically.
- Streaming partial transcript while recording (opt-in).
- Voice commands: "cancel", "send it" (auto-send) and "redo".
- Robot face themes (`default`, `cute`, `sleepy`, `angry`), language selection,
  custom hotwords, transcript history and an auto-send option.
- Desktop GUI part: composer pill, commands and a Voice settings page.
- Automatic input port selection (headset vs internal mic) and silence trimming
  before transcription.
- `--list-devices`, `--save-wav` and `--wav` helper options for debugging.

### Fixed
- Wake listener no longer spins when the helper exits immediately, and restarts
  after manual or cancelled recordings.
- One-shot helper runs (enroll/forget) have a timeout.
- Speaker similarity is no longer computed on non-speech noise.

## v0.1.0

- Initial release: TUI voice input with local Whisper, the robot widget in the
  prompt footer, and the model-callable `voice_listen` tool.
