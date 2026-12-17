// Voice input for OpenCode Desktop (Psychoscript GUI plugin).
// Adds a robot pill above the composer: click to start listening, click again
// to cancel. The transcript is inserted into the composer.
const plugin = require("@opencode/plugin")

module.exports = plugin.defineWindow((ctx) => {
  const consoleService = ctx.GetService("Console")
  const log = (...args) => consoleService.Log("[voice]", ...args)

  try {
    const Process = ctx.GetService("Process")
    const Composer = ctx.GetService("Composer")
    const Toast = ctx.GetService("Toast")
    const Store = ctx.GetService("Store")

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
    const last = Store.Value("last-transcript", "")
    let state = "idle" // idle | recording
    let handle = null
    let stdout = ""
    let stderr = ""

    const setState = (next) => {
      state = next
      changed.Fire()
    }

    const finish = () => {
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
        Toast.Info("Voice", result.error || "No speech detected.")
        return
      }
      last.Set(result.text)
      Composer.InsertText(result.text + " ")
      Composer.Focus()
      Toast.Success("Voice", result.text)
    }

    const start = () => {
      if (state !== "idle") return
      stdout = ""
      stderr = ""
      handle = Process.Spawn({
        program,
        args,
        timeout: Math.ceil(timeoutMs / 1000),
      })
      handle.Output.Connect((stream, chunk) => {
        if (String(stream) === "stderr") stderr += chunk
        else stdout += chunk
      })
      handle.Exited.Connect(() => finish())
      setState("recording")
    }

    const stop = () => {
      if (handle && handle.Running()) handle.Kill()
    }

    const toggle = () => {
      if (state === "idle") start()
      else stop()
    }

    ctx.AddCommand({
      id: "toggle",
      title: "Voice: toggle listening",
      bind: options.bind || "mod+shift+v",
      slash: { name: "voice" },
      run: () => toggle(),
    })

    if (typeof ctx.AddComposerPill !== "function") {
      log("AddComposerPill is not available in this host; command only")
      return
    }

    ctx.AddComposerPill({
      id: "robot",
      order: 10,
      show: () => {
        try {
          // Reading the version lets the host redraw when the state fires.
          changed.Version()
          const recording = state === "recording"
          return {
            label: `${recording ? "[◉o◉]" : "[◉_◉]"} ${recording ? "listening…" : "voice"}`,
            title: "Voice input",
            rows: [
              {
                id: "toggle",
                label: recording ? "Stop listening" : "Start listening",
                run: toggle,
              },
              {
                id: "insert",
                label: "Insert last transcript",
                detail: last.Get() ? last.Get().slice(0, 60) : undefined,
                run: () => {
                  if (!last.Get()) return
                  Composer.InsertText(last.Get() + " ")
                  Composer.Focus()
                },
              },
            ],
          }
        } catch (error) {
          log("pill render failed:", String(error))
          return null
        }
      },
    })
    log("GUI voice ready")
  } catch (error) {
    log("setup failed:", String((error && error.stack) || error))
    throw error
  }
})
