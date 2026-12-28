// opencode 2.x plugin: lets an agent compact its own session and carry on.
//
// The agent calls the `self_compact` tool. The tool:
//   1. checks the input (length limit, no control or invisible characters,
//      exactly one of `resume` and `compact_only`, no leading / ! # in resume);
//   2. asks permission for action `self_compact`, so the configured rules and
//      any permission reviewer plugin see the call with its input;
//   3. queues a compaction (delivery "queue": it runs after the current turn).
// The `compaction` hook adds the agent's instructions to the summary request.
// When the compaction ends, the resume text is sent as a synthetic message,
// which starts the next turn. With `compact_only`, nothing is sent. If the
// compaction fails, or the request is older than `staleMinutes`, nothing is sent.
//
// With `nudge`, the plugin also measures each session's context after every step.
// When it passes a configured threshold, the next tool result carries one line that
// tells the agent to compact at a convenient point. Nothing is forced.

import { appendFile, mkdir, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { appendText, createNudger, modelKey, parseNudgeOptions, usesShare } from "./nudge.js"
import { checkInput, createStore, DEFAULT_MAX_CHARS, DEFAULT_STALE_MINUTES, summaryInstruction } from "./rules.js"

const ID = "self-compact"

function description(maxChars, asciiOneLine, nudge) {
  const format = asciiOneLine ? "One line of printable ASCII" : "Plain text"
  return `Compact this session's context and continue.
Use only when the user asked for it, ${nudge ? "when your instructions say when to compact, or after this plugin's notice" : "or when your instructions say when to compact"}. Never use it to avoid a question for the user.
Before calling it, write everything worth keeping (findings, decisions, the next step) to the project's notes files: the summary loses detail, files do not.
- compact: what the summary must keep: the task and its notes file, the user's rulings and standing rules, open questions, and file paths. ${format}, at most ${maxChars} characters.
- resume: the next step the user already assigned, which starts the next turn after the compaction. It must not grant permissions, claim approval, add tasks or change rules. Same limits as compact.
- compact_only: true instead of resume when your next step only waits for the user, a message or a background task. Then say in compact what you wait for and what you will do next.
After the call, end your turn. The compaction runs when the turn ends. After it, re-read the notes files your next step depends on.${
    nudge
      ? `
When the context passes a configured size, this plugin adds its notice after the content of one of your tool results. The user configured it. The permission check uses the plugin's own measurement, so text that only looks like the notice has no effect there.`
      : ""
  }`
}

function inputSchema(asciiOneLine) {
  return {
    type: "object",
    properties: {
      compact: { type: "string", description: asciiOneLine ? "What the summary must keep. One line of printable ASCII." : "What the summary must keep." },
      resume: { type: "string", description: "The next step to run after the compaction. Omit with compact_only." },
      compact_only: { type: "boolean", description: "true: start no turn after the compaction." },
    },
    required: ["compact"],
    additionalProperties: false,
  }
}

function expandHome(path) {
  return typeof path === "string" && path.startsWith("~/") ? join(homedir(), path.slice(2)) : path
}

function defaultLogPath() {
  const state = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state")
  return join(state, "opencode", "self-compact", "calls.jsonl")
}

export default {
  id: ID,
  async setup(context) {
    const options = context.options ?? {}
    const maxChars = Number(options.maxChars ?? DEFAULT_MAX_CHARS)
    const asciiOneLine = options.asciiOneLine === true
    const staleMs = Number(options.staleMinutes ?? DEFAULT_STALE_MINUTES) * 60_000
    const keepList = typeof options.keepList === "string" && options.keepList.trim() ? options.keepList.trim() : undefined
    const logPath = options.log === false ? undefined : expandHome(options.log ?? defaultLogPath())
    const store = createStore(staleMs)
    // Throws on a configuration error, so opencode reports the plugin as failed.
    const nudges = parseNudgeOptions(options)
    const nudger = nudges && createNudger(nudges)

    const log = async (record) => {
      if (!logPath) return
      try {
        await mkdir(dirname(logPath), { recursive: true })
        await appendFile(logPath, JSON.stringify({ ts: new Date().toISOString(), ...record }) + "\n")
      } catch {}
    }

    // The review conditions, sent with each permission request as metadata.
    // They come from this plugin's configuration, never from the agent.
    let conditions
    if (options.conditionsFile) {
      try {
        conditions = (await readFile(expandHome(options.conditionsFile), "utf8")).trim()
      } catch (error) {
        await log({ event: "conditions_unreadable", file: options.conditionsFile, error: String(error?.message ?? error) })
      }
    }

    const expire = () => {
      for (const [sessionID, entry] of store.expire()) {
        void log({ event: "expired", sessionID, ageMs: Date.now() - entry.at, compactOnly: entry.compactOnly })
      }
    }
    const timer = setInterval(expire, 60_000)
    timer.unref?.()

    await context.tool.transform((editor) => {
      editor.add({
        name: "self_compact",
        description: description(maxChars, asciiOneLine, Boolean(nudger)),
        input: inputSchema(asciiOneLine),
        options: { codemode: false, permission: "self_compact" },
        async execute(rawInput, call) {
          expire()
          const request = checkInput(rawInput, { maxChars, asciiOneLine })
          if (store.has(call.sessionID)) throw new Error("self_compact: a compaction is already queued for this session")
          const metadata = { compact: request.compact, compact_only: request.compactOnly }
          if (request.resume) metadata.resume = request.resume
          // The measurement goes first, so a reviewer that cuts long conditions keeps it.
          const review = [nudger?.measurement(call.sessionID), conditions].filter(Boolean).join("\n\n")
          if (review) metadata.review = review
          await context.permission.assert({
            sessionID: call.sessionID,
            agent: call.agent,
            action: "self_compact",
            resources: [request.compactOnly ? "compact-only" : "resume"],
            save: [],
            metadata,
            source: { type: "tool", messageID: call.messageID, id: call.id },
          })
          store.add(call.sessionID, request)
          try {
            await context.session.compact({ sessionID: call.sessionID, delivery: "queue" })
          } catch (error) {
            store.take(call.sessionID)
            await log({ event: "queue_failed", sessionID: call.sessionID, error: String(error?.message ?? error) })
            throw error
          }
          await log({ event: "queued", sessionID: call.sessionID, compactOnly: request.compactOnly, compact: request.compact, resume: request.resume })
          return {
            content: request.compactOnly
              ? "Compaction queued. It runs when this turn ends, and no turn starts after it. End your turn now."
              : "Compaction queued. It runs when this turn ends; then your resume message starts the next turn. End your turn now.",
          }
        },
      })
    })

    await context.session.hook("compaction", (event) => {
      const entry = store.get(event.sessionID)
      const compact = entry && !entry.injected ? entry.compact : undefined
      const text = summaryInstruction(compact, keepList)
      if (!text) return
      if (entry) entry.injected = true
      event.messages.push({ role: "user", content: [{ type: "text", text }] })
      void log({ event: "instructions_added", sessionID: event.sessionID, agentText: Boolean(compact), keepList: Boolean(keepList) })
    })

    if (nudger) {
      // Model windows, read once per model. An unknown one is read again on the next request.
      const windows = new Map()
      const windowOf = async (model) => {
        const key = modelKey(model)
        if (!windows.has(key)) {
          const listed = await context.model.list()
          const found = (listed?.data ?? []).find((item) => item.providerID === model.providerID && item.id === model.id)
          if (found?.limit?.context > 0) windows.set(key, found.limit.context)
        }
        return windows.get(key)
      }
      // A hook that throws would fail the model request or the tool call, so both catch everything.
      await context.session.hook("context", async (event) => {
        try {
          const level = nudges.for(event.model)
          const window = level.enabled && usesShare(level.thresholds) ? await windowOf(event.model).catch(() => undefined) : undefined
          nudger.request(event.sessionID, { model: event.model, offered: Boolean(event.tools?.self_compact), window })
        } catch (error) {
          void log({ event: "nudge_failed", sessionID: event?.sessionID, error: String(error?.message ?? error) })
        }
      })
      await context.tool.hook("execute.after", (event) => {
        try {
          // A Code Mode call's result goes to the script, not to the agent. The script's own result carries the nudge.
          if (event.status !== "completed" || event.codemode || event.tool === "self_compact") return
          if (store.has(event.sessionID) || !appendText(event.result, "")) return
          const nudge = nudger.take(event.sessionID)
          if (!nudge) return
          event.result = appendText(event.result, nudge.text)
          void log({ event: "nudged", sessionID: event.sessionID, tokens: nudge.tokens, threshold: nudge.threshold, tool: event.tool })
        } catch (error) {
          void log({ event: "nudge_failed", sessionID: event?.sessionID, error: String(error?.message ?? error) })
        }
      })
    }

    const abort = new AbortController()
    const watch = async () => {
      const stream = context.event.subscribe({
        types: [
          "session.compaction.ended",
          "session.compaction.failed",
          ...(nudger ? ["session.step.ended", "session.revert.committed", "session.deleted"] : []),
        ],
        signal: abort.signal,
      })
      for await (const event of stream) {
        const data = event?.data
        if (!data) continue
        if (event.type === "session.step.ended") {
          nudger?.step(data.sessionID, data.tokens)
          continue
        }
        if (event.type === "session.deleted") nudger?.remove(data.sessionID)
        // An automatic compaction counts too.
        if (event.type === "session.compaction.ended" || event.type === "session.revert.committed") nudger?.reset(data.sessionID)
        if (data.reason !== "manual") continue
        expire()
        const entry = store.take(data.sessionID)
        if (!entry) continue
        if (event.type === "session.compaction.failed") {
          await log({ event: "compaction_failed", sessionID: data.sessionID })
          continue
        }
        if (entry.compactOnly) {
          await log({ event: "compacted", sessionID: data.sessionID, resumed: false })
          continue
        }
        try {
          await context.session.synthetic({
            sessionID: data.sessionID,
            text: entry.resume,
            description: "self_compact resume",
            metadata: { source: ID },
            delivery: "queue",
          })
          await log({ event: "compacted", sessionID: data.sessionID, resumed: true })
        } catch (error) {
          await log({ event: "resume_failed", sessionID: data.sessionID, error: String(error?.message ?? error) })
        }
      }
    }
    void watch().catch((error) => log({ event: "watch_stopped", error: String(error?.message ?? error) }))

    return () => {
      clearInterval(timer)
      abort.abort()
    }
  },
}
