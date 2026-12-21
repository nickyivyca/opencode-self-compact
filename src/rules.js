// Pure parts of the self_compact plugin: input checks and the pending-request
// store. No opencode imports, so `node --test` can run them.

// 4000: the auto-permissions reviewer shows each user-role message cut at
// 4000 characters, so a longer resume would be cut in later reviews.
export const DEFAULT_MAX_CHARS = 4000
export const DEFAULT_STALE_MINUTES = 60

const PRINTABLE_ONE_LINE = /^[\x20-\x7e]+$/
// Control characters other than newline and tab, format characters (bidi
// overrides, zero-width), and lone surrogates: they hide text from a person
// reading the call or the log.
const HIDDEN = /(?![\n\t])[\p{Cc}\p{Cf}\p{Cs}]/u

/**
 * Checks a self_compact call's input. Returns the normalized request or throws
 * an Error whose message tells the agent what to fix.
 */
export function checkInput(input, limits = {}) {
  const { maxChars = DEFAULT_MAX_CHARS, asciiOneLine = false } = typeof limits === "number" ? { maxChars: limits } : limits
  const text = { maxChars, asciiOneLine }
  if (typeof input !== "object" || input === null) throw new Error("self_compact: input must be an object")
  const { compact, resume, compact_only: compactOnly } = input
  checkText("compact", compact, text)
  const hasResume = resume !== undefined && resume !== null && resume !== ""
  if (hasResume === (compactOnly === true)) {
    throw new Error("self_compact: give exactly one of `resume` (the next step to run after the compaction) or `compact_only: true`")
  }
  if (hasResume) {
    checkText("resume", resume, text)
    if (/^[/!#]/.test(resume)) throw new Error("self_compact: `resume` must not start with /, ! or #")
  }
  return { compact, resume: hasResume ? resume : undefined, compactOnly: !hasResume }
}

function checkText(name, value, { maxChars, asciiOneLine }) {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`self_compact: \`${name}\` must be a non-empty string`)
  if (asciiOneLine && !PRINTABLE_ONE_LINE.test(value)) throw new Error(`self_compact: \`${name}\` must be one line of printable ASCII`)
  if (HIDDEN.test(value)) throw new Error(`self_compact: \`${name}\` must not contain control or invisible format characters (newline and tab are allowed)`)
  if (value.length > maxChars) throw new Error(`self_compact: \`${name}\` is ${value.length} characters; the limit is ${maxChars}`)
}

/**
 * One pending request per session. A request older than `staleMs` is dropped,
 * so a compaction that runs hours later never gets a resume.
 */
export function createStore(staleMs, now = () => Date.now()) {
  const pending = new Map()
  return {
    has: (sessionID) => pending.has(sessionID),
    get: (sessionID) => pending.get(sessionID),
    add(sessionID, request) {
      if (pending.has(sessionID)) throw new Error("self_compact: a compaction is already queued for this session")
      const entry = { ...request, at: now(), injected: false }
      pending.set(sessionID, entry)
      return entry
    },
    take(sessionID) {
      const entry = pending.get(sessionID)
      pending.delete(sessionID)
      return entry
    },
    /** Removes and returns the expired entries as [sessionID, entry] pairs. */
    expire() {
      const cutoff = now() - staleMs
      const expired = []
      for (const [sessionID, entry] of pending) {
        if (entry.at < cutoff) {
          pending.delete(sessionID)
          expired.push([sessionID, entry])
        }
      }
      return expired
    },
    size: () => pending.size,
  }
}

/** The user message the compaction hook appends to the summary request. */
export function summaryInstruction(compact, keepList) {
  const parts = []
  if (compact) parts.push(`The agent asked for this compaction with self_compact. Its instructions for the summary: ${compact}`)
  if (keepList) parts.push(`Always keep in the summary: ${keepList}`)
  return parts.join("\n\n")
}
