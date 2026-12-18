// Voice input for OpenCode Desktop (Psychoscript GUI plugin).
// Adds a robot pill above the composer: click to start listening, click again
// to cancel. The transcript is inserted into the composer (or sent directly
// when auto-send is on).
const plugin = require("@opencode/plugin")

const LANGUAGE_CYCLE = ["en", "my", ""]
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
    const history = Store.Value("history", [])
    let state = "idle" // idle | recording
    let handle = null
    let sessionId = null
    let stdout = ""
    let stderr = ""

    const safely = (name, fn) => () => {
      try {
        Toast.Info("Voice", "Menu action: " + name)
        fn()
      } catch (error) {
        log("row " + name + " failed:", String((error && error.stack) || error))
        Toast.Error("Voice", "Menu action failed: " + String(error))
      }
    }

    const setState = (next) => {
      state = next
      changed.Fire()
    }

    const pushHistory = (text) => {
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
      if (exit && (exit.killed || exit.timedOut)) {
        Toast.Info("Voice", exit.timedOut ? "Timed out." : "Cancelled.")
        return
      }
      const line = stdout.trim().split("\n").pop() || "{}"
      let result = {}
      try {
        result = JSON.parse(line)
      } catch (_) {
        result = { error: stderr.trim() || "invalid helper output" }
      }
      if (!result.text) {
        Toast.Info("Voice", result.error || "No speech detected.")
        return
      }
      pushHistory(result.text)
      if (autoSend.Get() && sessionId) {
        try {
          if (await sendToSession(result.text)) {
            Toast.Success("Voice", "Sent: " + result.text)
            return
          }
        } catch (error) {
          log("auto-send failed:", String(error))
        }
        Toast.Info("Voice", "Could not send; inserted into the composer instead.")
      }
      Composer.InsertText(result.text + " ")
      Composer.Focus()
      Toast.Success("Voice", result.text)
    }

    const start = (id) => {
      if (state !== "idle") return
      sessionId = id
      stdout = ""
      stderr = ""
      const extra = []
      if (language.Get()) extra.push("--language", language.Get())
      if (options.hotwords) extra.push("--hotwords", String(options.hotwords))
      handle = Process.Spawn({
        program,
        args: [...args, ...extra],
        timeout: Math.ceil(timeoutMs / 1000),
      })
      handle.Output.Connect((stream, chunk) => {
        if (String(stream) === "stderr") stderr += chunk
        else stdout += chunk
      })
      handle.Exited.Connect((exit) => {
        finish(exit)
      })
      setState("recording")
    }

    const stop = () => {
      if (handle && handle.Running()) handle.Kill()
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

    if (typeof ctx.AddComposerPill !== "function") {
      log("AddComposerPill is not available in this host; command only")
      return
    }

    const robotPill = {
      id: "robot",
      order: 10,
    }
    let shownState = ""
    robotPill.show = (props) => {
      try {
        // Reading the version lets the host redraw when the state fires.
        changed.Version()
        if (shownState !== state) {
          shownState = state
          log("pill state:", state)
        }
        const recording = state === "recording"
        const lang = language.Get() || "auto"
        const rows = [
          {
            id: "toggle",
            label: recording ? "Stop listening" : "Start listening",
            run: safely("toggle", () => toggle(props.sessionId)),
          },
          {
            id: "language",
            label: `Language: ${lang}`,
            detail: "click to cycle en → my → auto",
            run: safely("language", () => {
              const index = LANGUAGE_CYCLE.indexOf(language.Get())
              language.Set(LANGUAGE_CYCLE[(index + 1) % LANGUAGE_CYCLE.length])
              log("language ->", language.Get() || "auto")
            }),
          },
          {
            id: "auto-send",
            label: `Auto-send: ${autoSend.Get() ? "on" : "off"}`,
            run: safely("auto-send", () => autoSend.Set(!autoSend.Get())),
          },
        ]
        if (history.Get().length > 0) {
          history
            .Get()
            .slice(0, 3)
            .forEach((text, index) => {
              rows.push({
                id: "insert-" + index,
                label: "Insert: " + text.slice(0, 40),
                run: safely("insert", () => {
                  Composer.InsertText(text + " ")
                  Composer.Focus()
                }),
              })
            })
        }
        return {
          label: `${recording ? "[◉o◉]" : "[◉_◉]"} voice`,
          title: "Voice input",
          rows,
        }
      } catch (error) {
        log("pill render failed:", String(error))
        return null
      }
    }
    ctx.AddComposerPill(robotPill)
    log("GUI voice ready")
  } catch (error) {
    log("setup failed:", String((error && error.stack) || error))
    throw error
  }
})
