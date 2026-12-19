import { spawn, type ChildProcess } from "node:child_process"
import { createSignal } from "solid-js"
import { Plugin } from "@opencode/plugin/tui"

interface VoiceOptions {
  /** Keybind for the voice toggle. */
  bind?: string
  /** Command that records the mic and prints {"text": "..."} as JSON. */
  sttCommand?: string[]
  /** How long to wait for the helper before giving up. */
  timeoutMs?: number
  /** Default speech language (en, my, ...). Empty means auto-detect. */
  language?: string
  /** Words or names Whisper tends to mishear. */
  hotwords?: string
  /** Wake word to listen for while idle (e.g. "friday"). */
  wakeWord?: string
  /** strict | normal | loose matching for the wake word. */
  wakeSensitivity?: string
  /** Read assistant replies aloud automatically. */
  speakReplies?: boolean
  /** Show a live partial transcript while recording (slower). */
  stream?: boolean
  /** Robot face style: default, cute, sleepy or angry. */
  faceTheme?: string
}

type VoiceState = "idle" | "recording" | "transcribing"

interface FaceTheme {
  idle: string
  recording: string[]
  transcribing: string
}

const FACE_THEMES: Record<string, FaceTheme> = {
  default: {
    idle: "[◉_◉]",
    recording: ["[◉o◉]", "[◉O◉]", "[◉0◉]", "[◉O◉]"],
    transcribing: "[◉~◉]",
  },
  cute: {
    idle: "[◉‿◉]",
    recording: ["[◉ᴗ◉]", "[◉o◉]", "[◉ᴗ◉]", "[◉o◉]"],
    transcribing: "[◉~◉]",
  },
  sleepy: {
    idle: "[◉-◉]",
    recording: ["[◉o◉]", "[◉O◉]"],
    transcribing: "[◉z◉]",
  },
  angry: {
    idle: "[◉へ◉]",
    recording: ["[◉o◉]", "[◉皿◉]"],
    transcribing: "[◉~◉]",
  },
}

const LABELS: Record<VoiceState, string> = {
  idle: "voice",
  recording: "listening…",
  transcribing: "transcribing…",
}

const LANGUAGE_PATTERN = /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/

export default Plugin.define({
  id: "voice.tui",
  setup(context) {
    const options = (context.options ?? {}) as VoiceOptions
    const sttCommand = options.sttCommand
    if (!sttCommand || sttCommand.length === 0) return
    const [cmd, ...args] = sttCommand
    const timeoutMs = options.timeoutMs ?? 120_000

    const [settings, updateSettings] = context.storage.store("voice-settings", {
      initial: {
        language: options.language ?? "",
        faceTheme: options.faceTheme ?? "default",
        stream: options.stream ?? false,
        speakReplies: options.speakReplies ?? false,
        ttsVoice: "en-US-ChristopherNeural",
      },
    })

    const [state, setState] = createSignal<VoiceState>("idle")
    const [tick, setTick] = createSignal(0)
    const [partial, setPartial] = createSignal("")
    let anim: ReturnType<typeof setInterval> | undefined
    let proc: ChildProcess | undefined
    let wakeProc: ChildProcess | undefined
    let wakeOut = ""
    let stdout = ""
    let stderr = ""
    let settled = true
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const toast = (
      message: string,
      variant: "info" | "warning" | "error" | "success" = "info",
    ) => context.ui.toast.show({ title: "Voice", message, variant })

    const clearTimer = () => {
      if (timer) clearTimeout(timer)
      timer = undefined
    }

    const deliver = async () => {
      const line = stdout.trim().split("\n").at(-1) ?? "{}"
      let result: {
        text?: string
        error?: string
        levels?: { vad_max?: number; peak?: number }
      }
      try {
        result = JSON.parse(line) as {
          text?: string
          error?: string
          levels?: { vad_max?: number; peak?: number }
        }
      } catch {
        result = { error: stderr.trim() || "invalid helper output" }
      }
      if (!result.text) {
        const levels = result.levels
        const detail = levels
          ? ` (vad ${levels.vad_max ?? "?"}, peak ${levels.peak ?? "?"})`
          : ""
        toast((result.error ?? "No speech detected.") + detail, "warning")
        return
      }
      const current = context.ui.router.current() as
        | { type?: string; sessionID?: string }
        | undefined
      let sessionID = current?.sessionID
      if (!sessionID) {
        // On the home screen there is no session yet: create one so the
        // spoken prompt lands somewhere.
        try {
          const created = await context.client.session.create({ title: "Voice input" })
          sessionID = created.id
        } catch (error) {
          toast(`Could not create a session: ${String(error)}`, "error")
          return
        }
      }
      if (!sessionID) return

      const spoken = result.text.trim()
      const normalized = spoken.toLowerCase().replace(/[.!?,]+$/, "")
      if (/^(cancel|never mind|forget it|stop)$/.test(normalized)) {
        toast("Voice input cancelled.", "info")
        return
      }
      if (/^(redo|again|try again)$/.test(normalized)) {
        start()
        return
      }
      const sendMatch = normalized.match(/\s*(send it|send|submit)$/)
      const command = sendMatch
        ? spoken.slice(0, spoken.length - sendMatch[0].length).trim()
        : spoken
      if (!command) {
        toast("Nothing to send.", "warning")
        return
      }
      if (!sendMatch) {
        const confirmed = await context.ui.dialog.confirm({
          title: "Send voice input?",
          message: command,
          label: { confirm: "Send", cancel: "Discard" },
        })
        if (!confirmed) return
      }
      try {
        await context.client.session.prompt({ sessionID, text: command })
        // Show the session the prompt went to (it may have just been created).
        context.ui.router.navigate({ type: "session", sessionID })
      } catch (error) {
        toast(`Could not send prompt: ${String(error)}`, "error")
      }
    }

    const finish = () => {
      if (settled) return
      settled = true
      proc = undefined
      clearTimer()
      stopAnimation()
      setState("idle")
      suppressWake = false
      if (cancelled) {
        cancelled = false
        startWake()
        return
      }
      void deliver().finally(() => startWake())
    }

    const startAnimation = () => {
      setTick(0)
      anim = setInterval(() => setTick((value) => value + 1), 500)
    }

    const stopAnimation = () => {
      if (anim) clearInterval(anim)
      anim = undefined
    }

    const start = () => {
      if (state() !== "idle") return
      suppressWake = true
      stopWake()
      stdout = ""
      stderr = ""
      settled = false
      cancelled = false
      const extra: string[] = []
      setPartial("")
      if (settings.language) extra.push("--language", settings.language)
      if (options.hotwords) extra.push("--hotwords", options.hotwords)
      if (settings.stream) extra.push("--stream")
      const child = spawn(cmd, [...args, ...extra], {
        stdio: ["ignore", "pipe", "pipe"],
      })
      proc = child
      let lineBuffer = ""
      child.stdout?.on("data", (chunk) => {
        const text = String(chunk)
        stdout += text
        lineBuffer += text
        let index = lineBuffer.indexOf("\n")
        while (index >= 0) {
          const line = lineBuffer.slice(0, index)
          lineBuffer = lineBuffer.slice(index + 1)
          if (line.includes('"partial"')) {
            try {
              const parsed = JSON.parse(line) as { partial?: string }
              if (parsed.partial) setPartial(parsed.partial)
            } catch {
              // ignore malformed partial lines
            }
          }
          index = lineBuffer.indexOf("\n")
        }
      })
      child.stderr?.on("data", (chunk) => {
        stderr += String(chunk)
      })
      child.on("error", (error) => {
        if (settled) return
        settled = true
        proc = undefined
        clearTimer()
        setState("idle")
        toast(`Voice helper failed: ${String(error)}`, "error")
      })
      child.on("exit", finish)
      timer = setTimeout(() => {
        toast("Voice helper timed out.", "error")
        child.kill("SIGKILL")
      }, timeoutMs)
      startAnimation()
      setState("recording")
    }

    const stop = () => {
      if (!proc) return
      // SIGINT lets the helper finalize the recording and transcribe it;
      // SIGKILL is the last resort if it does not exit.
      setState("transcribing")
      proc.kill("SIGINT")
      clearTimer()
      timer = setTimeout(() => proc?.kill("SIGKILL"), 15_000)
    }

    const cancel = () => {
      if (!proc) return
      cancelled = true
      proc.kill("SIGKILL")
    }

    const toggle = () => {
      if (state() === "idle") start()
      else if (state() === "recording") stop()
    }

    const wakeWord = options.wakeWord
    let suppressWake = false

    const stopWake = () => {
      if (!wakeProc) return
      wakeProc.kill("SIGTERM")
      wakeProc = undefined
    }

    const startWake = () => {
      if (!wakeWord || wakeProc || proc || state() !== "idle") return
      wakeOut = ""
      const extra = ["--wake", wakeWord, "--wake-seconds", "600"]
      if (options.wakeSensitivity) {
        extra.push("--wake-sensitivity", options.wakeSensitivity)
      }
      const child = spawn(cmd, [...args, ...extra], {
        stdio: ["ignore", "pipe", "pipe"],
      })
      wakeProc = child
      child.stdout?.on("data", (chunk) => {
        wakeOut += String(chunk)
      })
      child.on("error", () => {
        wakeProc = undefined
      })
      child.on("exit", () => {
        wakeProc = undefined
        if (suppressWake) return
        let result: { text?: string; error?: string } = {}
        try {
          result = JSON.parse(wakeOut.trim().split("\n").at(-1) ?? "{}")
        } catch {
          result = {}
        }
        if (result.text) {
          stdout = wakeOut
          void deliver().finally(() => startWake())
        } else {
          if (result.error) toast(String(result.error), "error")
          startWake()
        }
      })
    }

    const runHelper = (
      extra: string[],
      onResult: (result: Record<string, unknown>) => void,
    ) => {
      const child = spawn(cmd, [...args, ...extra], {
        stdio: ["ignore", "pipe", "pipe"],
      })
      const killTimer = setTimeout(() => child.kill("SIGKILL"), timeoutMs)
      let out = ""
      let err = ""
      child.stdout?.on("data", (chunk) => {
        out += String(chunk)
      })
      child.stderr?.on("data", (chunk) => {
        err += String(chunk)
      })
      child.on("error", (error) => {
        toast(`Voice helper failed: ${String(error)}`, "error")
      })
      child.on("exit", () => {
        clearTimeout(killTimer)
        const line = out.trim().split("\n").at(-1) ?? "{}"
        try {
          onResult(JSON.parse(line) as Record<string, unknown>)
        } catch {
          toast(err.trim() || "invalid helper output", "error")
        }
      })
    }

    let lastSpoken = ""

    const speakLast = () => {
      const current = context.ui.router.current() as
        | { type?: string; sessionID?: string }
        | undefined
      const sessionID = current?.sessionID
      if (!sessionID) {
        toast("Open a session first.", "warning")
        return
      }
      const messages = context.data.session.message.list(sessionID)
      const assistant = [...messages].reverse().find((m) => m.type === "assistant") as
        | { id?: string; content?: Array<{ type?: string; text?: string }> }
        | undefined
      const text = (assistant?.content ?? [])
        .filter((part) => part.type === "text" && part.text)
        .map((part) => part.text)
        .join(" ")
        .trim()
      if (!text) {
        toast("No reply to read yet.", "warning")
        return
      }
      if (assistant?.id && assistant.id === lastSpoken) return
      lastSpoken = assistant?.id ?? lastSpoken
      spawn(cmd, [...args, "--speak", text, "--voice", settings.ttsVoice], {
        stdio: "ignore",
      })
    }

    const unsubscribeSpeak = context.data.on("session.execution.succeeded", () => {
      if (settings.speakReplies) speakLast()
    })

    const FACE_NAMES = Object.keys(FACE_THEMES)
    const TTS_VOICES = [
      "en-US-ChristopherNeural",
      "en-US-JennyNeural",
      "en-US-AriaNeural",
      "en-GB-RyanNeural",
    ]

    const openSettings = async () => {
      const choice = await context.ui.dialog.select({
        title: "Voice settings",
        current: "",
        options: [
          { title: `Language: ${settings.language || "auto"}`, value: "language" },
          { title: `Robot face: ${settings.faceTheme}`, value: "face" },
          { title: `Streaming transcript: ${settings.stream ? "on" : "off"}`, value: "stream" },
          { title: `Speak replies: ${settings.speakReplies ? "on" : "off"}`, value: "speak" },
          { title: `TTS voice: ${settings.ttsVoice}`, value: "tts" },
          { title: "Enroll my voice", value: "enroll" },
          { title: "Forget my voice", value: "forget" },
        ],
      })
      if (!choice) return
      if (choice === "language") {
        const language = await context.ui.dialog.prompt({
          title: "Language code (en, my, ...; empty = auto-detect)",
          placeholder: settings.language || "auto",
        })
        if (language !== undefined) {
          await updateSettings((draft) => {
            draft.language = language.trim()
          })
          toast(`Language: ${settings.language || "auto"}`, "success")
        }
      } else if (choice === "face") {
        const index = FACE_NAMES.indexOf(settings.faceTheme)
        await updateSettings((draft) => {
          draft.faceTheme = FACE_NAMES[(index + 1) % FACE_NAMES.length]
        })
      } else if (choice === "stream") {
        await updateSettings((draft) => {
          draft.stream = !draft.stream
        })
      } else if (choice === "speak") {
        await updateSettings((draft) => {
          draft.speakReplies = !draft.speakReplies
        })
      } else if (choice === "tts") {
        const index = TTS_VOICES.indexOf(settings.ttsVoice)
        await updateSettings((draft) => {
          draft.ttsVoice = TTS_VOICES[(index + 1) % TTS_VOICES.length]
        })
      } else if (choice === "enroll") {
        toast("Speak 3 short sentences: one, pause, two, pause, three.")
        runHelper(["--enroll-voice"], (result) => {
          if (result.enrolled) {
            toast(`Voice enrolled (${result.clips} clips)`, "success")
          } else {
            toast(String(result.error ?? "Enrollment failed"), "error")
          }
        })
      } else if (choice === "forget") {
        runHelper(["--forget-voice"], (result) => {
          toast(
            result.forgotten ? "Voiceprint deleted" : "No voiceprint saved",
            "success",
          )
        })
      }
    }

    // `/voice` toggles; `/voice my` (or en, auto, ...) picks the language.
    const runVoice = async (input?: string) => {
      const arg = (input ?? "").trim()
      if (!arg) {
        toggle()
        return
      }
      if (arg === "auto") {
        await updateSettings((draft) => {
          draft.language = ""
        })
        toast("Language: auto-detect", "success")
        return
      }
      if (!LANGUAGE_PATTERN.test(arg)) {
        toast(`Unknown language: ${arg}`, "warning")
        return
      }
      await updateSettings((draft) => {
        draft.language = arg
      })
      toast(`Language: ${arg}`, "success")
    }

    context.ui.slot({
      append: "prompt.footer.status",
      render: () => {
        const theme =
          FACE_THEMES[settings.faceTheme] ?? FACE_THEMES.default
        const face = () => {
          if (state() === "recording") {
            return theme.recording[tick() % theme.recording.length]
          }
          return state() === "transcribing" ? theme.transcribing : theme.idle
        }
        const label = () =>
          state() === "recording"
            ? partial()
              ? `“${partial().slice(-48)}”`
              : `listening… ${Math.floor(tick() / 2)}s`
            : LABELS[state()]
        return (
          <box onMouseDown={toggle}>
            <text>
              {face()} {label()}
            </text>
          </box>
        )
      },
    })

    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "voice.toggle",
          title: "Voice input (toggle)",
          group: "Voice",
          bind: options.bind ?? "<leader>v",
          palette: true,
          slash: { name: "voice", arguments: true },
          run: runVoice,
        },
        {
          id: "voice.cancel",
          title: "Voice input (cancel)",
          group: "Voice",
          palette: true,
          run: cancel,
        },
        {
          id: "voice.settings",
          title: "Voice: settings",
          group: "Voice",
          palette: true,
          run: openSettings,
        },
        {
          id: "voice.speak-last",
          title: "Voice: speak last reply",
          group: "Voice",
          palette: true,
          run: speakLast,
        },
        {
          id: "voice.enroll",
          title: "Voice: enroll my voice",
          group: "Voice",
          palette: true,
          run: () => {
            toast("Speak 3 short sentences: one, pause, two, pause, three.")
            runHelper(["--enroll-voice"], (result) => {
              if (result.enrolled) {
                toast(`Voice enrolled (${result.clips} clips)`, "success")
              } else {
                toast(String(result.error ?? "Enrollment failed"), "error")
              }
            })
          },
        },
        {
          id: "voice.forget",
          title: "Voice: forget my voice",
          group: "Voice",
          palette: true,
          run: () =>
            runHelper(["--forget-voice"], (result) => {
              toast(
                result.forgotten ? "Voiceprint deleted" : "No voiceprint saved",
                "success",
              )
            }),
        },
      ],
      bindings: ["voice.toggle"],
    }))

    startWake()

    return () => {
      clearTimer()
      stopAnimation()
      stopWake()
      unsubscribeSpeak?.()
      proc?.kill("SIGKILL")
    }
  },
})
