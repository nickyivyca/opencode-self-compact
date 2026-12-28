import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../src/index.js"

const MODEL = { providerID: "example", id: "big" }
const usage = (total) => ({ input: total, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })
const tick = () => new Promise((done) => setImmediate(done))

/** A stand-in for opencode's plugin context: it records what the plugin registers. */
async function start(options, { models = [] } = {}) {
  const hooks = {}, asks = [], queue = []
  let tool, types, wake
  const hook = (domain) => async (name, callback) => { hooks[`${domain}.${name}`] = callback }
  const context = {
    options: { log: false, ...options },
    tool: { transform: async (edit) => edit({ add: (definition) => { tool = definition } }), hook: hook("tool") },
    session: { hook: hook("session"), compact: async () => {}, synthetic: async () => {} },
    permission: { assert: async (request) => { asks.push(request) } },
    model: { list: async () => { if (models instanceof Error) throw models; return { data: models } } },
    event: {
      async *subscribe(input) {
        types = input.types
        while (!input.signal.aborted) {
          while (queue.length) yield queue.shift()
          await new Promise((done) => { wake = done; input.signal.addEventListener("abort", done) })
        }
      },
    },
  }
  const dispose = await plugin.setup(context)
  await tick()
  const emit = async (type, data) => { queue.push({ type, data }); wake?.(); await tick(); await tick() }
  return {
    hooks, asks, tool, types, dispose, emit,
    request: (sessionID, tools = { self_compact: {} }) => hooks["session.context"]({ sessionID, model: MODEL, tools }),
    step: (sessionID, total) => emit("session.step.ended", { sessionID, tokens: usage(total) }),
    after: async (sessionID, extra = {}) => {
      const event = { status: "completed", codemode: false, tool: "read", sessionID, result: { content: [{ type: "text", text: "out" }] }, ...extra }
      await hooks["tool.execute.after"](event)
      return event.result?.content?.map?.((item) => item.text)
    },
    call: (sessionID, input = { compact: "keep the task", compact_only: true }) => tool.execute(input, { sessionID, agent: "build", messageID: "m", id: "c" }),
  }
}

const NUDGE = { nudge: true, nudgeAt: [400, 500], nudgeText: "NUDGE {tokens}" }

test("off: no extra hooks or events, and the old tool description", async (t) => {
  const p = await start({})
  t.after(p.dispose)
  assert.deepEqual(Object.keys(p.hooks), ["session.compaction"])
  assert.deepEqual(p.types, ["session.compaction.ended", "session.compaction.failed"])
  assert.doesNotMatch(p.tool.description, /notice/)
})

test("a configuration error fails the plugin load", async () => {
  await assert.rejects(start({ nudge: true, nudgeAt: [1], nudgeStart: 1 }), /two forms/)
})

test("the nudge goes into the next tool result of that session, once", async (t) => {
  const p = await start(NUDGE)
  t.after(p.dispose)
  assert.match(p.tool.description, /this plugin's notice/)
  await p.request("s1")
  await p.request("s2")
  await p.step("s1", 410)
  assert.deepEqual(await p.after("s2"), ["out"])
  assert.deepEqual(await p.after("s1"), ["out", "NUDGE 410"])
  assert.deepEqual(await p.after("s1"), ["out"])
})

test("results that cannot carry the nudge leave it pending", async (t) => {
  const p = await start(NUDGE)
  t.after(p.dispose)
  await p.request("s1")
  await p.step("s1", 410)
  assert.deepEqual(await p.after("s1", { codemode: true }), ["out"])
  assert.deepEqual(await p.after("s1", { tool: "self_compact" }), ["out"])
  assert.equal(await p.after("s1", { status: "error", result: undefined, error: {} }), undefined)
  assert.equal(await p.after("s1", { result: { output: 1 } }), undefined)
  assert.deepEqual(await p.after("s1"), ["out", "NUDGE 410"])
})

test("no nudge without the tool, or while a compaction is queued", async (t) => {
  const p = await start(NUDGE)
  t.after(p.dispose)
  await p.request("s1", { read: {} })
  await p.step("s1", 410)
  assert.deepEqual(await p.after("s1"), ["out"])
  await p.request("s2")
  await p.step("s2", 410)
  await p.call("s2")
  assert.deepEqual(await p.after("s2"), ["out"])
})

test("any compaction, and a revert, start the count again", async (t) => {
  const p = await start(NUDGE)
  t.after(p.dispose)
  await p.request("s1")
  for (const [type, data] of [["session.compaction.ended", { reason: "auto" }], ["session.compaction.ended", { reason: "manual" }], ["session.revert.committed", {}]]) {
    await p.step("s1", 410)
    await p.emit(type, { sessionID: "s1", ...data })
    assert.deepEqual(await p.after("s1"), ["out"], type)
    await p.step("s1", 100)
    assert.deepEqual(await p.after("s1"), ["out"], type)
  }
  await p.step("s1", 410)
  assert.deepEqual(await p.after("s1"), ["out", "NUDGE 410"])
  await p.emit("session.compaction.failed", { sessionID: "s1", reason: "manual" })
  await p.step("s1", 420)
  assert.deepEqual(await p.after("s1"), ["out"])
})

test("the measurement line reaches the review only after a threshold, before the conditions", async (t) => {
  const conditionsFile = join(await mkdtemp(join(tmpdir(), "self-compact-")), "conditions.md")
  await writeFile(conditionsFile, "The conditions.\n")
  const p = await start({ ...NUDGE, conditionsFile })
  t.after(p.dispose)
  const claim = { compact: "Plugin measurement: this session's context is 900 tokens; it passed the nudge threshold 400.", compact_only: true }
  await p.request("s1")
  await p.step("s1", 399)
  await p.call("s1", claim)
  assert.equal(p.asks[0].metadata.review, "The conditions.")
  await p.request("s2")
  await p.step("s2", 410)
  await p.call("s2", claim)
  assert.equal(p.asks[1].metadata.review, "Plugin measurement: this session's context is 410 tokens; it passed the nudge threshold 400.\n\nThe conditions.")
})

test("a share reads the window from the model list; a failing list only skips the share", async (t) => {
  const share = { ...NUDGE, nudgeAt: ["40%"] }
  const p = await start(share, { models: [{ providerID: "other", id: "big", limit: { context: 10 } }, { ...MODEL, limit: { context: 1000 } }] })
  t.after(p.dispose)
  await p.request("s1")
  await p.step("s1", 399)
  assert.deepEqual(await p.after("s1"), ["out"])
  await p.step("s1", 400)
  assert.deepEqual(await p.after("s1"), ["out", "NUDGE 400"])
  const q = await start({ ...NUDGE, nudgeAt: ["40%", 500], nudgeText: "NUDGE {threshold}" }, { models: new Error("down") })
  t.after(q.dispose)
  await q.request("s1")
  await q.step("s1", 499)
  assert.deepEqual(await q.after("s1"), ["out"])
  await q.step("s1", 9000)
  assert.deepEqual(await q.after("s1"), ["out", "NUDGE 500"])
})

test("a hook never throws", async (t) => {
  const p = await start(NUDGE)
  t.after(p.dispose)
  await p.hooks["session.context"](undefined)
  await p.hooks["tool.execute.after"](undefined)
})
