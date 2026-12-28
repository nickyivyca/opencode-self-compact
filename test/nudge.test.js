import { test } from "node:test"
import assert from "node:assert/strict"
import { appendText, contextTokens, createNudger, DEFAULT_NUDGE_TEXT, parseNudgeOptions, passedThreshold } from "../src/nudge.js"

const MODEL = { providerID: "example", id: "big" }
const usage = (total) => ({ input: total, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })
const passed = (options, tokens, window, model = MODEL) => passedThreshold(parseNudgeOptions({ nudge: true, ...options }).for(model).thresholds, tokens, window)
const nudger = (options, request = {}) => {
  const value = createNudger(parseNudgeOptions({ nudge: true, ...options }))
  value.request("s1", { model: MODEL, offered: true, window: undefined, ...request })
  return value
}

test("nudgeAt: each listed value, in any order", () => {
  const options = { nudgeAt: [600, 400, 500] }
  assert.deepEqual([399, 400, 499, 500, 650].map((tokens) => passed(options, tokens)), [undefined, 400, 400, 500, 600])
})

test("nudgeStart and nudgeStep: no upper limit; nudgeStart alone is one threshold", () => {
  const options = { nudgeStart: 400, nudgeStep: 100 }
  assert.deepEqual([399, 400, 450, 500, 1234].map((tokens) => passed(options, tokens)), [undefined, 400, 400, 500, 1200])
  assert.equal(passed({ nudgeStart: 400 }, 9999), 400)
})

test("a share uses the model's window, and is skipped when the window is unknown", () => {
  assert.equal(passed({ nudgeAt: ["40%"] }, 399_999, 1_000_000), undefined)
  assert.equal(passed({ nudgeAt: ["40%"] }, 400_000, 1_000_000), 400_000)
  assert.equal(passed({ nudgeStart: "40%", nudgeStep: "10%" }, 105_000, 200_000), 100_000)
  assert.equal(passed({ nudgeAt: ["40%", 700] }, 800, undefined), 700)
  assert.equal(passed({ nudgeStart: "40%", nudgeStep: 100 }, 1_000_000, undefined), undefined)
  assert.equal(passed({ nudgeAt: ["40%"] }, 1_000_000, 0), undefined)
})

test("nudgeModels: exact provider and model; unset keys come from the top level", () => {
  const config = parseNudgeOptions({
    nudge: true, nudgeStart: 400, nudgeText: "top",
    nudgeModels: { "example/small": { nudgeAt: [50] }, "example/org/quiet": { nudge: false }, "example/text": { nudgeText: "own" } },
  })
  const level = (id, providerID = "example") => config.for({ providerID, id })
  assert.equal(passedThreshold(level("small").thresholds, 60), 50)
  assert.equal(level("small").text, "top")
  assert.equal(level("org/quiet").enabled, false)
  assert.equal(level("text").text, "own")
  assert.equal(passedThreshold(level("text").thresholds, 400), 400)
  assert.equal(passedThreshold(level("small", "other").thresholds, 60), undefined)
})

test("off by default; one model can turn it on alone", () => {
  assert.equal(parseNudgeOptions({}), undefined)
  assert.equal(parseNudgeOptions({ nudgeStart: 400 }), undefined)
  const config = parseNudgeOptions({ nudgeModels: { "example/big": { nudge: true, nudgeAt: [5] } } })
  assert.equal(config.for(MODEL).enabled, true)
  assert.equal(config.for({ providerID: "example", id: "x" }).enabled, false)
})

test("configuration errors", () => {
  const bad = (options, pattern) => assert.throws(() => parseNudgeOptions(options), pattern, JSON.stringify(options))
  bad({ nudgeAt: [1], nudgeStart: 1 }, /two forms/)
  bad({ nudgeAt: [1], nudgeStep: 1 }, /two forms/)
  bad({ nudgeModels: { "a/b": { nudgeAt: [1], nudgeStart: 1 } } }, /nudgeModels\["a\/b"\].*two forms/)
  bad({ nudgeStep: 1 }, /needs nudgeStart/)
  bad({ nudge: true }, /no threshold/)
  bad({ nudgeModels: { "a/b": { nudge: true } } }, /no threshold/)
  bad({ nudge: "yes" }, /true or false/)
  bad({ nudgeText: " " }, /nudgeText/)
  bad({ nudgeModels: { big: {} } }, /providerID/)
  bad({ nudgeModels: { "a/b": { nudgeat: [1] } } }, /unknown option nudgeat/)
  for (const value of [0, -1, 1.5, "0%", "101%", "40", null, NaN]) bad({ nudgeAt: [value] }, /not a positive/)
  bad({ nudgeAt: [] }, /non-empty list/)
  bad({ nudgeStart: 400, nudgeStep: 0 }, /not a positive/)
})

test("context size counts every part of the usage, as opencode does", () => {
  assert.equal(contextTokens({ input: 1, output: 20, reasoning: 300, cache: { read: 4000, write: 50_000 } }), 54_321)
  assert.equal(contextTokens(undefined), undefined)
  assert.equal(contextTokens({ input: 1 }), undefined)
  assert.equal(contextTokens(usage(0)), undefined)
})

test("one nudge per threshold, and one for the higher when a step passes two", () => {
  const n = nudger({ nudgeStart: 400, nudgeStep: 100, nudgeText: "{tokens} of {threshold}" })
  assert.equal(n.step("s1", usage(399)), undefined)
  assert.equal(n.take("s1"), undefined)
  assert.equal(n.step("s1", usage(410)), 400)
  assert.equal(n.take("s1").text, "410 of 400")
  assert.equal(n.take("s1"), undefined)
  n.step("s1", usage(450))
  n.step("s1", usage(390))
  n.step("s1", usage(420))
  assert.equal(n.take("s1"), undefined)
  n.step("s1", usage(630))
  assert.equal(n.take("s1").text, "630 of 600")
  assert.equal(n.take("s1"), undefined)
})

test("a nudge not yet delivered is replaced by the next one, and shows the latest size", () => {
  const n = nudger({ nudgeAt: [400, 500], nudgeText: "{tokens} of {threshold}" })
  n.step("s1", usage(400))
  n.step("s1", usage(505))
  n.step("s1", usage(520))
  assert.equal(n.take("s1").text, "520 of 500")
  assert.equal(n.take("s1"), undefined)
})

test("sessions are separate; a session with no request here is ignored", () => {
  const n = nudger({ nudgeAt: [400] })
  n.request("s2", { model: MODEL, offered: true })
  n.step("s1", usage(400))
  assert.equal(n.take("s2"), undefined)
  assert.equal(n.step("elsewhere", usage(400)), undefined)
  assert.equal(n.take("elsewhere"), undefined)
  assert.equal(n.size(), 2)
  assert.ok(n.take("s1"))
  n.remove("s1")
  assert.equal(n.size(), 1)
})

test("no nudge while the agent is not offered self_compact", () => {
  const n = nudger({ nudgeAt: [400] }, { offered: false })
  n.step("s1", usage(400))
  assert.equal(n.take("s1"), undefined)
})

test("no nudge for a model that turns it off", () => {
  const n = nudger({ nudgeAt: [400], nudgeModels: { "example/big": { nudge: false } } })
  assert.equal(n.step("s1", usage(500)), undefined)
  assert.equal(n.measurement("s1"), undefined)
})

test("reset drops the pending nudge and the measurement, and counts again", () => {
  const n = nudger({ nudgeAt: [400] })
  n.step("s1", usage(400))
  n.reset("s1")
  assert.equal(n.take("s1"), undefined)
  assert.equal(n.measurement("s1"), undefined)
  assert.equal(n.step("s1", usage(100)), undefined)
  assert.equal(n.step("s1", usage(401)), 400)
})

test("measurement: only after a threshold, with the latest size", () => {
  const n = nudger({ nudgeAt: [400] })
  n.step("s1", usage(399))
  assert.equal(n.measurement("s1"), undefined)
  n.step("s1", usage(410))
  n.step("s1", usage(450))
  assert.equal(n.measurement("s1"), "Plugin measurement: this session's context is 450 tokens; it passed the nudge threshold 400.")
})

test("appendText keeps the result and adds one block at the end", () => {
  const file = { type: "file", uri: "data:,x", mime: "text/plain" }
  assert.deepEqual(appendText({ content: [file], metadata: { a: 1 }, output: 5 }, "n"), { content: [file, { type: "text", text: "n" }], metadata: { a: 1 }, output: 5 })
  assert.deepEqual(appendText({ content: "out" }, "n"), { content: [{ type: "text", text: "out" }, { type: "text", text: "n" }] })
  assert.equal(appendText({ output: 5 }, "n"), undefined)
  assert.equal(appendText(undefined, "n"), undefined)
})

test("default text names the tool and has a size", () => {
  assert.match(DEFAULT_NUDGE_TEXT, /\{tokens\}.*self_compact/)
  assert.doesNotMatch(DEFAULT_NUDGE_TEXT, /Do not stop[^.]*test/)
})
