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
}

type VoiceState = "idle" | "recording" | "transcribing"

const ROBOT: Record<VoiceState, { face: string; label: string }> = {
  idle: { face: "[◉_◉]", label: "voice" },
  recording: { face: "[◉o◉]", label: "listening…" },
  transcribing: { face: "[◉~◉]", label: "transcribing…" },
}

export default Plugin.define({
  id: "voice.tui",
  setup(context) {
    const options = (context.options ?? {}) as VoiceOptions
    const sttCommand = options.sttCommand
    if (!sttCommand || sttCommand.length === 0) return
    const [cmd, ...args] = sttCommand
    const timeoutMs = options.timeoutMs ?? 120_000

    const [state, setState] = createSignal<VoiceState>("idle")
    let proc: ChildProcess | undefined
    let stdout = ""
    let stderr = ""
    let settled = true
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
      let result: { text?: string; error?: string; levels?: { vad_max?: number; peak?: number } }
      try {
        result = JSON.parse(line) as { text?: string; error?: string; levels?: { vad_max?: number; peak?: number } }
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
          const created = await context.client.session.create({})
          sessionID = created.id
        } catch (error) {
          toast(`Could not create a session: ${String(error)}`, "error")
          return
        }
      }
      if (!sessionID) return
      const confirmed = await context.ui.dialog.confirm({
        title: "Send voice input?",
        message: result.text,
        label: { confirm: "Send", cancel: "Discard" },
      })
      if (!confirmed) return
      try {
        await context.client.session.prompt({ sessionID, text: result.text })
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
      setState("idle")
      void deliver()
    }

    const start = () => {
      if (state() !== "idle") return
      stdout = ""
      stderr = ""
      settled = false
      const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] })
      proc = child
      child.stdout?.on("data", (chunk) => {
        stdout += String(chunk)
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

    const toggle = () => {
      if (state() === "idle") start()
      else if (state() === "recording") stop()
    }

    context.ui.slot({
      append: "prompt.footer.status",
      render: () => {
        const robot = () => ROBOT[state()]
        return (
          <box onMouseDown={toggle}>
            <text>
              {robot().face} {robot().label}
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
          slash: { name: "voice" },
          run: toggle,
        },
      ],
      bindings: ["voice.toggle"],
    }))

    return () => {
      clearTimer()
      proc?.kill("SIGKILL")
    }
  },
})
