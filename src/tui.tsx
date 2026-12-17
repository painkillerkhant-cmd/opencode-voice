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

    const [state, setState] = createSignal<VoiceState>("idle")
    let proc: ChildProcess | undefined
    let stdout = ""

    const parse = (): { text: string; error?: string } => {
      const line = stdout.trim().split("\n").at(-1) ?? "{}"
      try {
        return JSON.parse(line) as { text: string; error?: string }
      } catch {
        return { text: "", error: "invalid helper output" }
      }
    }

    const deliver = async () => {
      const result = parse()
      if (!result.text) {
        context.ui.toast.show({
          title: "Voice",
          message: result.error ?? "No speech detected.",
          variant: "warning",
        })
        return
      }
      const current = context.ui.router.current() as
        | { type?: string; sessionID?: string }
        | undefined
      const sessionID = current?.sessionID
      if (!sessionID) {
        context.ui.toast.show({
          title: "Voice",
          message: "Open a session first.",
          variant: "warning",
        })
        return
      }
      const confirmed = await context.ui.dialog.confirm({
        title: "Send voice input?",
        message: result.text,
        label: { confirm: "Send", cancel: "Discard" },
      })
      if (!confirmed) return
      try {
        await context.client.session.prompt({ sessionID, text: result.text })
      } catch (error) {
        context.ui.toast.show({
          title: "Voice",
          message: `Could not send prompt: ${String(error)}`,
          variant: "error",
        })
      }
    }

    const stop = () => {
      if (!proc) return
      // SIGINT lets the helper finalize the recording and transcribe it.
      setState("transcribing")
      proc.kill("SIGINT")
    }

    const start = () => {
      if (state() !== "idle") return
      stdout = ""
      const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] })
      proc = child
      child.stdout?.on("data", (chunk) => {
        stdout += String(chunk)
      })
      child.on("error", (error) => {
        proc = undefined
        setState("idle")
        context.ui.toast.show({
          title: "Voice",
          message: `Voice helper failed: ${String(error)}`,
          variant: "error",
        })
      })
      child.on("exit", () => {
        proc = undefined
        setState("idle")
        void deliver()
      })
      setState("recording")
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
  },
})
