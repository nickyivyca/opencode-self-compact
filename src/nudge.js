// Context-size nudges: option parsing, thresholds and the per-session state.
// No opencode imports, so `node --test` can run them.

export const DEFAULT_NUDGE_TEXT =
  "[self-compact] This session's context is {tokens} tokens. Finish the current feature or step, write what must survive " +
  "to the handoff or notes files, then call self_compact at the next convenient point. Do not stop in the middle of an " +
  "edit to do it. Right after you start a long test or build in the background is a good point: if you have nothing else " +
  "to do until it ends, use compact_only and name the running job in `compact`; its result wakes the session."

const THRESHOLD_KEYS = ["nudgeAt", "nudgeStart", "nudgeStep"]
const MODEL_KEYS = new Set(["nudge", "nudgeText", ...THRESHOLD_KEYS])

/**
 * Reads the nudge options. Returns undefined when nudges are off for every
 * model. Throws on a configuration error.
 */
export function parseNudgeOptions(options = {}) {
  const base = parseLevel(options, "")
  const models = new Map()
  const overrides = options.nudgeModels ?? {}
  if (typeof overrides !== "object" || Array.isArray(overrides)) fail("nudgeModels must be an object")
  for (const [name, value] of Object.entries(overrides)) {
    const at = `nudgeModels["${name}"]`
    if (!/^[^/]+\/.+/.test(name)) fail(`${at}: the key must be "<providerID>/<modelID>"`)
    if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`${at} must be an object`)
    for (const key of Object.keys(value)) if (!MODEL_KEYS.has(key)) fail(`${at}: unknown option ${key}`)
    const own = parseLevel(value, `${at}.`)
    models.set(name, {
      enabled: own.enabled ?? base.enabled ?? false,
      thresholds: own.thresholds ?? base.thresholds,
      text: own.text ?? base.text ?? DEFAULT_NUDGE_TEXT,
    })
  }
  const top = { enabled: base.enabled ?? false, thresholds: base.thresholds, text: base.text ?? DEFAULT_NUDGE_TEXT }
  if (top.enabled && !top.thresholds && ![...models.values()].some((level) => level.enabled && level.thresholds)) {
    fail("nudge is on, but no threshold is set: give nudgeAt, or nudgeStart with an optional nudgeStep")
  }
  for (const [name, level] of models) {
    if (level.enabled && !level.thresholds) fail(`nudgeModels["${name}"]: nudge is on, but no threshold is set`)
  }
  if (!top.enabled && ![...models.values()].some((level) => level.enabled)) return undefined
  return { for: (model) => models.get(modelKey(model)) ?? top }
}

export const modelKey = (model) => `${model?.providerID}/${model?.id}`

function parseLevel(options, prefix) {
  const { nudge, nudgeText, nudgeAt, nudgeStart, nudgeStep } = options
  if (nudge !== undefined && typeof nudge !== "boolean") fail(`${prefix}nudge must be true or false`)
  if (nudgeText !== undefined && (typeof nudgeText !== "string" || !nudgeText.trim())) fail(`${prefix}nudgeText must be a non-empty string`)
  let thresholds
  if (nudgeAt !== undefined) {
    if (nudgeStart !== undefined || nudgeStep !== undefined) fail(`${prefix}nudgeAt and ${prefix}nudgeStart/nudgeStep are two forms; set one`)
    if (!Array.isArray(nudgeAt) || nudgeAt.length === 0) fail(`${prefix}nudgeAt must be a non-empty list`)
    thresholds = { at: nudgeAt.map((value) => size(value, `${prefix}nudgeAt`)) }
  } else if (nudgeStart !== undefined) {
    thresholds = { start: size(nudgeStart, `${prefix}nudgeStart`), step: nudgeStep === undefined ? undefined : size(nudgeStep, `${prefix}nudgeStep`) }
  } else if (nudgeStep !== undefined) {
    fail(`${prefix}nudgeStep needs ${prefix}nudgeStart`)
  }
  return { enabled: nudge, thresholds, text: nudgeText }
}

/** A token count (400000) or a share of the context window ("40%"). */
function size(value, name) {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return { tokens: value }
  const share = typeof value === "string" ? /^(\d+(?:\.\d+)?)%$/.exec(value.trim()) : null
  if (share && Number(share[1]) > 0 && Number(share[1]) <= 100) return { share: Number(share[1]) }
  return fail(`${name}: ${JSON.stringify(value)} is not a positive whole token count or a share such as "40%"`)
}

function fail(message) {
  throw new Error(`self-compact: configuration error: ${message}`)
}

/** Tokens for a parsed size; undefined for a share of an unknown window. */
function resolve(value, window) {
  if (value === undefined) return undefined
  if (value.tokens !== undefined) return value.tokens
  return window > 0 ? Math.max(1, Math.round((window * value.share) / 100)) : undefined
}

/** The highest threshold at or below `tokens`, or undefined. */
export function passedThreshold(thresholds, tokens, window) {
  if (!thresholds) return undefined
  if (thresholds.at) {
    const passed = thresholds.at.map((value) => resolve(value, window)).filter((value) => value !== undefined && value <= tokens)
    return passed.length ? Math.max(...passed) : undefined
  }
  const start = resolve(thresholds.start, window)
  if (start === undefined || tokens < start) return undefined
  const step = resolve(thresholds.step, window)
  return step === undefined ? start : start + Math.floor((tokens - start) / step) * step
}

/** Whether a level needs the model's window at all. */
export function usesShare(thresholds) {
  if (!thresholds) return false
  return [...(thresholds.at ?? []), thresholds.start, thresholds.step].some((value) => value?.share !== undefined)
}

/** The context size after a step, counted as opencode's own compaction check counts it. */
export function contextTokens(tokens) {
  if (!tokens) return undefined
  const sum = tokens.input + tokens.output + tokens.reasoning + tokens.cache?.read + tokens.cache?.write
  return Number.isFinite(sum) && sum > 0 ? sum : undefined
}

/**
 * Per-session nudge state, in memory. `request` opens a session's entry: it
 * runs before every model request of the sessions this plugin instance serves,
 * so events of other sessions are ignored.
 */
export function createNudger(config) {
  const sessions = new Map()
  return {
    request(sessionID, { model, offered, window }) {
      const entry = sessions.get(sessionID) ?? { tokens: undefined, passed: undefined, pending: false }
      sessions.set(sessionID, Object.assign(entry, { model, offered, window }))
    },
    /** A step ended. Marks a nudge pending when it passed a new threshold; returns that threshold. */
    step(sessionID, tokens) {
      const entry = sessions.get(sessionID)
      const size = contextTokens(tokens)
      if (!entry || size === undefined) return undefined
      entry.tokens = size
      const level = config.for(entry.model)
      const threshold = level.enabled ? passedThreshold(level.thresholds, size, entry.window) : undefined
      if (threshold === undefined || threshold <= (entry.passed ?? 0)) return undefined
      entry.passed = threshold
      entry.pending = true
      return threshold
    },
    /** The pending nudge's text for a session that is offered the tool, once. */
    take(sessionID) {
      const entry = sessions.get(sessionID)
      if (!entry?.pending || !entry.offered) return undefined
      entry.pending = false
      const values = { tokens: entry.tokens, threshold: entry.passed }
      const text = config.for(entry.model).text.replace(/\{(tokens|threshold)\}/g, (_, name) => String(values[name]))
      return { text, ...values }
    },
    /** This plugin's own measurement for a permission reviewer, once a threshold is passed. */
    measurement(sessionID) {
      const entry = sessions.get(sessionID)
      if (entry?.passed === undefined) return undefined
      return `Plugin measurement: this session's context is ${entry.tokens} tokens; it passed the nudge threshold ${entry.passed}.`
    },
    /** The context was cut (compaction, revert): count again from the next step. */
    reset(sessionID) {
      const entry = sessions.get(sessionID)
      if (entry) Object.assign(entry, { tokens: undefined, passed: undefined, pending: false })
    },
    remove: (sessionID) => sessions.delete(sessionID),
    size: () => sessions.size,
  }
}

/** A tool result with the text added after its content; undefined when the content has an unknown form. */
export function appendText(result, text) {
  const content = typeof result?.content === "string" ? [{ type: "text", text: result.content }] : result?.content
  if (!Array.isArray(content)) return undefined
  return { ...result, content: [...content, { type: "text", text }] }
}
