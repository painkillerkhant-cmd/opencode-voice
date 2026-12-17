import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { Plugin } from "@opencode/plugin"

const exec = promisify(execFile)

interface VoiceOptions {
  /** Command that records the mic and prints {"text": "..."} as JSON. */
  sttCommand?: string[]
  /** How long to wait for the helper before giving up. */
  timeoutMs?: number
}

async function transcribe(
  command: string[],
  timeoutMs: number,
): Promise<{ text: string; language?: string | null; error?: string }> {
  const [cmd, ...args] = command
  const { stdout } = await exec(cmd, args, {
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
  })
  const line = stdout.trim().split("\n").at(-1) ?? "{}"
  return JSON.parse(line) as { text: string; language?: string | null; error?: string }
}

export default Plugin.define({
  id: "voice",
  async setup(ctx) {
    const options = (ctx.options ?? {}) as VoiceOptions
    const sttCommand = options.sttCommand
    if (!sttCommand || sttCommand.length === 0) return
    const timeoutMs = options.timeoutMs ?? 120_000

    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "voice",
        description: "Voice input from the user's microphone",
      })
      editor.add({
        name: "listen",
        description:
          "Record the user's voice from the microphone and return the transcript. " +
          "Use when the user wants to speak their request instead of typing it.",
        input: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        options: { namespace: "voice", codemode: false },
        execute: async (_input, context) => {
          await context.progress({ status: "listening" })
          const result = await transcribe(sttCommand, timeoutMs)
          if (!result.text) {
            return { content: `No speech was detected (${result.error ?? "empty transcript"}).` }
          }
          return { content: `The user said: ${result.text}` }
        },
      })
    })
  },
})
