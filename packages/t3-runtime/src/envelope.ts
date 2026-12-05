import { t3Object } from "./transport.js"

export interface T3ExpectedBinding {
  assignmentId: string
  role: string
  revision: string
  personaDigest: string
  promptDigest: string
  sourceManifestDigest: string
}

export type T3EnvelopeValidationResult =
  | { ok: true; envelope: Record<string, unknown> }
  | {
      ok: false
      code: "empty_summary" | "malformed_json" | "binding_mismatch" | "missing_result"
      reason: string
      rawText: string
      mismatchField?: string
    }

function tryParseObject(candidate: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(candidate)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    return null
  } catch {
    return null
  }
}

/**
 * Find the last balanced top-level JSON object in text, skipping quoted strings.
 * Used only when a worker prepended brief prose before its bound JSON object.
 */
function extractTrailingJsonObject(text: string): Record<string, unknown> | null {
  const end = text.lastIndexOf("}")
  if (end < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = end; i >= 0; i--) {
    const ch = text[i]
    if (inString) {
      if (ch === '"') {
        // Count preceding backslashes to decide whether this quote is escaped.
        let backslashes = 0
        for (let j = i - 1; j >= 0 && text[j] === "\\"; j--) backslashes++
        if (backslashes % 2 === 0) inString = false
      }
      continue
    }
    if (ch === '"') {
      let backslashes = 0
      for (let j = i - 1; j >= 0 && text[j] === "\\"; j--) backslashes++
      if (backslashes % 2 === 0) inString = true
      continue
    }
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === "}") depth++
    else if (ch === "{") {
      depth--
      if (depth === 0) {
        const parsed = tryParseObject(text.slice(i, end + 1))
        if (parsed && typeof parsed.assignmentId === "string") return parsed
        return null
      }
    }
  }
  return null
}

/**
 * Extract a worker JSON envelope from raw JSON, a single Markdown code fence,
 * or a clean trailing JSON object after brief explanatory prose.
 */
export function extractWorkerJson(raw: string): Record<string, unknown> {
  if (typeof raw !== "string" || !raw.trim()) throw new Error("Worker JSON result missing")
  const trimmed = raw.trim()

  const direct = tryParseObject(trimmed)
  if (direct) return direct

  const fencePattern = /```(?:json|JSON)?\s*\n([\s\S]*?)\n```/g
  const fencedMatches: Record<string, unknown>[] = []
  for (const match of trimmed.matchAll(fencePattern)) {
    const parsed = tryParseObject(match[1]!.trim())
    if (parsed) fencedMatches.push(parsed)
  }
  if (fencedMatches.length === 1) return fencedMatches[0]!
  if (fencedMatches.length > 1) {
    const bound = fencedMatches.filter((item) => typeof item.assignmentId === "string")
    if (bound.length === 1) return bound[0]!
    throw new Error("Worker output contained multiple ambiguous JSON blocks")
  }

  const trailing = extractTrailingJsonObject(trimmed)
  if (trailing) return trailing

  throw new Error("Worker result did not contain a valid JSON object")
}

/**
 * Validate a worker's summary string against the exact expected assignment binding
 * without throwing, so callers can record an auditable invalid-result disposition
 * and schedule a bounded retry instead of wedging the workflow.
 */
export function validateWorkerEnvelope(raw: unknown, expected: T3ExpectedBinding): T3EnvelopeValidationResult {
  if (typeof raw !== "string" || !raw.trim()) {
    return {
      ok: false,
      code: "empty_summary",
      reason: "Worker completed without returning a JSON result summary",
      rawText: typeof raw === "string" ? raw : ""
    }
  }
  let envelope: Record<string, unknown>
  try {
    envelope = extractWorkerJson(raw)
  } catch (error) {
    return {
      ok: false,
      code: "malformed_json",
      reason: error instanceof Error ? error.message : "Malformed worker JSON result",
      rawText: raw
    }
  }
  for (const [key, value] of Object.entries(expected)) {
    if (envelope[key] !== value) {
      return {
        ok: false,
        code: "binding_mismatch",
        mismatchField: key,
        reason: `Worker result binding mismatch: ${key}`,
        rawText: raw
      }
    }
  }
  try {
    t3Object(envelope.result, "Worker result.result")
  } catch (error) {
    return {
      ok: false,
      code: "missing_result",
      reason: error instanceof Error ? error.message : "Worker result.result missing",
      rawText: raw
    }
  }
  return { ok: true, envelope }
}
