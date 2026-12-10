import { test } from "node:test"
import assert from "node:assert/strict"
import { checkInput, createStore, summaryInstruction } from "../src/rules.js"

test("accepts compact + resume and compact + compact_only", () => {
  assert.deepEqual(checkInput({ compact: "keep the task", resume: "run step 4" }), { compact: "keep the task", resume: "run step 4", compactOnly: false })
  assert.deepEqual(checkInput({ compact: "keep the task", compact_only: true }), { compact: "keep the task", resume: undefined, compactOnly: true })
})

test("needs exactly one of resume and compact_only", () => {
  assert.throws(() => checkInput({ compact: "k" }), /exactly one/)
  assert.throws(() => checkInput({ compact: "k", resume: "r", compact_only: true }), /exactly one/)
  assert.throws(() => checkInput({ compact: "k", resume: "", compact_only: false }), /exactly one/)
})

test("one line of printable ASCII, length limit", () => {
  assert.throws(() => checkInput({ compact: "a\nb", compact_only: true }), /printable ASCII/)
  assert.throws(() => checkInput({ compact: "café", compact_only: true }), /printable ASCII/)
  assert.throws(() => checkInput({ compact: "x".repeat(601), compact_only: true }), /limit is 600/)
  assert.doesNotThrow(() => checkInput({ compact: "x".repeat(600), compact_only: true }))
  assert.throws(() => checkInput({ compact: "x".repeat(11), compact_only: true }, 10), /limit is 10/)
  assert.throws(() => checkInput({ compact: "   ", compact_only: true }), /non-empty/)
})

test("resume must not start with / ! #", () => {
  for (const r of ["/compact", "!rm", "# heading"]) assert.throws(() => checkInput({ compact: "k", resume: r }), /must not start/)
})

test("store: one pending request per session, expiry", () => {
  let t = 0
  const store = createStore(1000, () => t)
  store.add("s1", { compact: "k", compactOnly: true })
  assert.throws(() => store.add("s1", { compact: "k", compactOnly: true }), /already queued/)
  t = 1000
  assert.deepEqual(store.expire(), [])
  t = 1001
  const expired = store.expire()
  assert.equal(expired.length, 1)
  assert.equal(expired[0][0], "s1")
  assert.equal(store.has("s1"), false)
  store.add("s2", { compact: "k", compactOnly: false, resume: "r" })
  assert.equal(store.take("s2").resume, "r")
  assert.equal(store.take("s2"), undefined)
})

test("summary instruction text", () => {
  assert.equal(summaryInstruction(undefined, undefined), "")
  assert.match(summaryInstruction("keep A", undefined), /self_compact.*keep A/)
  assert.match(summaryInstruction(undefined, "paths"), /Always keep in the summary: paths/)
  assert.match(summaryInstruction("keep A", "paths"), /keep A[\s\S]*paths/)
})
