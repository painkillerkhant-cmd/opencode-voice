// Voice input for OpenCode Desktop (Psychoscript GUI plugin).
// Adds a robot pill above the composer: click to start listening, click again
// to cancel. The transcript is inserted into the composer (or sent directly
// when auto-send is on).
const plugin = require("@opencode/plugin")

const LANGUAGE_CYCLE = ["en", "my", ""]
const FACE_THEMES = {
  default: { idle: "[◉_◉]", recording: ["[◉o◉]", "[◉O◉]"], transcribing: "[◉~◉]" },
  cute: { idle: "[◉‿◉]", recording: ["[◉ᴗ◉]", "[◉o◉]"], transcribing: "[◉~◉]" },
  sleepy: { idle: "[◉-◉]", recording: ["[◉o◉]", "[◉O◉]"], transcribing: "[◉z◉]" },
  angry: { idle: "[◉へ◉]", recording: ["[◉o◉]", "[◉皿◉]"], transcribing: "[◉~◉]" },
}
const HISTORY_LIMIT = 5

module.exports = plugin.defineWindow((ctx) => {
  const consoleService = ctx.GetService("Console")
  const log = (...args) => consoleService.Log("[voice]", ...args)

  try {
    const Process = ctx.GetService("Process")
    const Composer = ctx.GetService("Composer")
    const Toast = ctx.GetService("Toast")
    const Store = ctx.GetService("Store")
    const Server = ctx.GetService("Server")
    const Sessions = ctx.GetService("Sessions")

    const options = ctx.options || {}
    const sttCommand = Array.isArray(options.sttCommand) ? options.sttCommand : []
    if (sttCommand.length === 0) {
      log("no sttCommand option; GUI voice disabled")
      return
    }
    const program = sttCommand[0]
    const args = sttCommand.slice(1)
    const timeoutMs =
      typeof options.timeoutMs === "number" ? options.timeoutMs : 120000

    const changed = ctx.CreateSignal()
    const language = Store.Value("language", options.language || "")
    const autoSend = Store.Value("auto-send", options.autoSend === true)
    const stream = Store.Value("stream", options.stream === true)
    const faceTheme = Store.Value("face-theme", options.faceTheme || "default")
    const history = Store.Value("history", [])
    const last = Store.Value("last-transcript", "")
    let state = "idle" // idle | recording | transcribing
    let elapsed = 0
    let partial = ""
    let wakeHandle = null
    let wakeOut = ""

    const tick = () => {
      task.delay(0.5, () => {
        if (state !== "recording") return
        elapsed += 1
        changed.Fire()
        tick()
      })
    }
    let handle = null
    let sessionId = null
    let stdout = ""
    let stderr = ""

    const setState = (next) => {
      state = next
      changed.Fire()
    }

    const pushHistory = (text) => {
      last.Set(text)
      history.Set([text, ...history.Get()].slice(0, HISTORY_LIMIT))
    }

    const sendToSession = async (text) => {
      if (!sessionId) return false
      const response = await Server.RequestAsync(
        "POST",
        `/api/session/${sessionId}/prompt`,
        { text },
      )
      return Boolean(response.ok)
    }

    const finish = async (exit) => {
      handle = null
      setState("idle")
      const line = stdout.trim().split("\n").pop() || "{}"
      let result = {}
      try {
        result = JSON.parse(line)
      } catch (_) {
        result = { error: stderr.trim() || "invalid helper output" }
      }
      if (!result.text) {
        if (exit && exit.timedOut) Toast.Info("Voice", "Timed out.")
        else if (exit && exit.killed && !result.error) Toast.Info("Voice", "Cancelled.")
        else Toast.Info("Voice", result.error || "No speech detected.")
        return
      }
      pushHistory(result.text)
      const spoken = result.text.trim()
      const normalized = spoken.toLowerCase().replace(/[.!?,]+$/, "")
      if (/^(cancel|never mind|forget it|stop)$/.test(normalized)) {
        Toast.Info("Voice", "Cancelled.")
        return
      }
      if (/^(redo|again|try again)$/.test(normalized)) {
        start(sessionId)
        return
      }
      const sendMatch = normalized.match(/\s*(send it|send|submit)$/)
      const command = sendMatch
        ? spoken.slice(0, spoken.length - sendMatch[0].length).trim()
        : spoken
      if (!command) {
        Toast.Info("Voice", "Nothing to send.")
        return
      }
      if ((autoSend.Get() || sendMatch) && sessionId) {
        try {
          if (await sendToSession(command)) {
            Toast.Success("Voice", "Sent: " + command)
            return
          }
        } catch (error) {
          log("auto-send failed:", String(error))
        }
        Toast.Info("Voice", "Could not send; inserted into the composer instead.")
      }
      Composer.InsertText(command + " ")
      Composer.Focus()
      Toast.Success("Voice", command)
    }

    const wakeWord = typeof options.wakeWord === "string" ? options.wakeWord : ""

    const stopWake = () => {
      if (!wakeHandle) return
      wakeHandle.Kill()
      wakeHandle = null
    }

    const startWake = () => {
      if (!wakeWord || wakeHandle || state !== "idle") return
      wakeOut = ""
      const wakeArgs = [...args, "--wake", wakeWord, "--wake-seconds", "600"]
      if (options.wakeSensitivity) {
        wakeArgs.push("--wake-sensitivity", String(options.wakeSensitivity))
      }
      const child = Process.Spawn({ program, args: wakeArgs })
      wakeHandle = child
      child.Output.Connect((stream, chunk) => {
        if (String(stream) !== "stderr") wakeOut += chunk
      })
      child.Exited.Connect((exit) => {
        wakeHandle = null
        let result = {}
        try {
          result = JSON.parse(wakeOut.trim().split("\n").pop() || "{}")
        } catch (_) {
          result = {}
        }
        if (result.text) {
          stdout = wakeOut
          finish(exit).then(startWake)
        } else {
          // Delay the restart so a failing helper cannot spin the CPU.
          task.delay(1, startWake)
        }
      })
    }

    const start = (id) => {
      if (state !== "idle") return
      stopWake()
      sessionId = id
      stdout = ""
      stderr = ""
      const extra = []
      if (language.Get()) extra.push("--language", language.Get())
      if (options.hotwords) extra.push("--hotwords", String(options.hotwords))
      if (stream.Get()) extra.push("--stream")
      partial = ""
      handle = Process.Spawn({
        program,
        args: [...args, "--stop-on-stdin", ...extra],
        keepStdin: true,
        timeout: Math.ceil(timeoutMs / 1000),
      })
      let lineBuf = ""
      handle.Output.Connect((stream, chunk) => {
        if (String(stream) === "stderr") {
          stderr += chunk
          return
        }
        stdout += chunk
        lineBuf += chunk
        let idx = lineBuf.indexOf("\n")
        while (idx >= 0) {
          const line = lineBuf.slice(0, idx)
          lineBuf = lineBuf.slice(idx + 1)
          if (line.includes('"partial"')) {
            try {
              partial = JSON.parse(line).partial || ""
              changed.Fire()
            } catch (_) {
              // ignore malformed partial lines
            }
          }
          idx = lineBuf.indexOf("\n")
        }
      })
      handle.Exited.Connect((exit) => {
        finish(exit)
      })
      elapsed = 0
      tick()
      setState("recording")
    }

    const stop = () => {
      if (!handle || !handle.Running()) return
      // Ask the helper to finish and transcribe; it exits by itself.
      setState("transcribing")
      if (!handle.Write("stop\n")) handle.Kill()
    }

    const toggle = (id) => {
      if (state === "idle") start(id)
      else stop()
    }

    ctx.AddCommand({
      id: "toggle",
      title: "Voice: toggle listening",
      bind: options.bind || "mod+shift+v",
      slash: { name: "voice" },
      run: () => toggle(null),
    })

    ctx.AddCommand({
      id: "language",
      title: "Voice: cycle language (en -> my -> auto)",
      run: () => {
        const index = LANGUAGE_CYCLE.indexOf(language.Get())
        language.Set(LANGUAGE_CYCLE[(index + 1) % LANGUAGE_CYCLE.length])
        Toast.Info("Voice", "Language: " + (language.Get() || "auto"))
      },
    })

    ctx.AddCommand({
      id: "auto-send",
      title: "Voice: toggle auto-send",
      run: () => {
        autoSend.Set(!autoSend.Get())
        Toast.Info("Voice", "Auto-send: " + (autoSend.Get() ? "on" : "off"))
      },
    })

    const runHelperOnce = (extra, done) => {
      let out = ""
      let err = ""
      const child = Process.Spawn({ program, args: [...args, ...extra] })
      child.Output.Connect((stream, chunk) => {
        if (String(stream) === "stderr") err += chunk
        else out += chunk
      })
      child.Exited.Connect(() => {
        const line = out.trim().split("\n").pop() || "{}"
        let result = {}
        try {
          result = JSON.parse(line)
        } catch (_) {
          result = { error: err.trim() || "invalid helper output" }
        }
        done(result)
      })
    }

    ctx.AddCommand({
      id: "enroll",
      title: "Voice: enroll my voice",
      run: () => {
        Toast.Info("Voice", "Speak 3 short sentences: one, pause, two, pause, three.")
        runHelperOnce(["--enroll-voice"], (result) =>
          result.enrolled
            ? Toast.Success("Voice", "Voice enrolled (" + result.clips + " clips)")
            : Toast.Error("Voice", result.error || "Enrollment failed"),
        )
      },
    })

    ctx.AddCommand({
      id: "forget",
      title: "Voice: forget my voice",
      run: () =>
        runHelperOnce(["--forget-voice"], (result) =>
          result.forgotten
            ? Toast.Success("Voice", "Voiceprint deleted")
            : Toast.Info("Voice", "No voiceprint saved"),
        ),
    })

    ctx.AddCommand({
      id: "speak-last",
      title: "Voice: speak last reply",
      run: async () => {
        const session = Sessions.Routed()
        if (!session || !session.id) {
          Toast.Info("Voice", "Open a session first.")
          return
        }
        const response = await Server.RequestAsync(
          "GET",
          `/api/session/${session.id}/message`,
        )
        const payload = response && response.json ? response.json : []
        const items = Array.isArray(payload) ? payload : payload.data || []
        const assistant = [...items].reverse().find((m) => m.type === "assistant")
        const text = ((assistant && assistant.content) || [])
          .filter((part) => part.type === "text" && part.text)
          .map((part) => part.text)
          .join(" ")
          .trim()
        if (!text) {
          Toast.Info("Voice", "No reply to read yet.")
          return
        }
        Process.Spawn({ program, args: [...args, "--speak", text] })
      },
    })

    ctx.AddCommand({
      id: "wake",
      title: "Voice: toggle wake word",
      run: () => {
        if (wakeHandle) {
          stopWake()
          Toast.Info("Voice", "Wake word off")
        } else if (wakeWord) {
          startWake()
          Toast.Info("Voice", `Wake word on: say "${wakeWord}"`)
        } else {
          Toast.Info("Voice", "Set wakeWord in the plugin options first.")
        }
      },
    })

    ctx.AddCommand({
      id: "insert-last",
      title: "Voice: insert last transcript",
      run: () => {
        if (!last.Get()) return
        Composer.InsertText(last.Get() + " ")
        Composer.Focus()
      },
    })

    if (typeof ctx.AddComposerPill !== "function") {
      log("AddComposerPill is not available in this host; commands only")
      return
    }

    ctx.AddComposerPill({
      id: "robot",
      order: 10,
      show: () => {
        changed.Version()
        const theme = FACE_THEMES[faceTheme.Get()] || FACE_THEMES.default
        const face =
          state === "recording"
            ? theme.recording[elapsed % theme.recording.length]
            : state === "transcribing"
              ? theme.transcribing
              : theme.idle
        const label =
          state === "recording" && partial
            ? `“${partial.slice(-30)}”`
            : state === "recording"
              ? "listening…"
              : "voice"
        return {
          label: `${face} ${label}`,
          title: "Voice input",
        }
      },
      run: (props) => {
        try {
          toggle(props.sessionId)
        } catch (error) {
          log("pill click failed:", String((error && error.stack) || error))
          Toast.Error("Voice", String(error))
        }
      },
    })

    if (typeof ctx.AddSettingsPage === "function") {
      const ui = require("@opencode/ui")
      ctx.AddSettingsPage({
        id: "voice",
        title: "Voice",
        description: "Voice input options",
        render: (view) =>
          ui.col({ pad: 16, gap: 12, w: "full" }, [
            ui.settingsList({ title: "Voice input" }, [
              ui.settingsRow(
                {
                  id: "voice.language",
                  title: "Language",
                  description: "Speech language used for transcription",
                },
                ui.select({
                  value: language.Get(),
                  options: [
                    { value: "", label: "Auto-detect" },
                    { value: "en", label: "English" },
                    { value: "my", label: "Burmese" },
                  ],
                  onChange: view.Handler((event) => language.Set(event.value || "")),
                }),
              ),
              ui.settingsRow(
                {
                  id: "voice.face",
                  title: "Robot face",
                  description: "The pill's face style",
                },
                ui.select({
                  value: faceTheme.Get(),
                  options: Object.keys(FACE_THEMES).map((name) => ({
                    value: name,
                    label: name,
                  })),
                  onChange: view.Handler((event) => faceTheme.Set(event.value)),
                }),
              ),
              ui.settingsRow(
                {
                  id: "voice.auto-send",
                  title: "Auto-send",
                  description: "Send the transcript instead of inserting it",
                },
                ui.switch({
                  checked: autoSend.Get(),
                  onChange: view.Handler((event) => autoSend.Set(event.checked)),
                }),
              ),
              ui.settingsRow(
                {
                  id: "voice.stream",
                  title: "Streaming transcript",
                  description: "Show partial text in the pill while recording",
                },
                ui.switch({
                  checked: stream.Get(),
                  onChange: view.Handler((event) => stream.Set(event.checked)),
                }),
              ),
            ]),
          ]),
      })
    }

    startWake()
    log("GUI voice ready")
  } catch (error) {
    log("setup failed:", String((error && error.stack) || error))
    throw error
  }
})
