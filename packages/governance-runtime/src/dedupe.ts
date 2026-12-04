import { governanceDigest } from "./candidate.js"

const words = (value: string) =>
  value
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu)
    ?.filter((word) => !["a", "an", "the", "in", "on", "to", "of", "for", "is", "are"].includes(word))
    .sort()
    .join(" ") ?? ""
export function problemIdentity(problem: string, workflow: string, scope: readonly string[]): string {
  return governanceDigest({ problem: words(problem), workflow: words(workflow), scope: [...scope].sort() })
}
export interface ResolutionRecord {
  id: string
  identity: string
  evidenceDigest: string
  resolved: boolean
  reversed: boolean
}
/** Rows are ordered newest authoritative resolution first. The first matching identity supersedes older history. Input is capped. A truncated search never proves uniqueness. */
export function decideResolutionDuplicate(
  identity: string,
  evidenceDigest: string,
  rows: readonly ResolutionRecord[],
  maxRows = 128
) {
  if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > 128) throw new Error("Invalid duplicate search bound")
  let reopened = false,
    compared = 0
  for (const row of rows.slice(0, maxRows)) {
    compared++
    if (row.identity !== identity) continue
    if (row.evidenceDigest !== evidenceDigest || row.reversed) {
      reopened = true
      break
    }
    if (!row.resolved) break
    return {
      version: 1,
      suppress: true,
      reason: "same_problem_scope_and_evidence",
      matchingProposalId: row.id,
      compared,
      truncated: rows.length > maxRows
    }
  }
  return {
    version: 1,
    suppress: false,
    reason: reopened ? "changed_evidence_or_reversed_resolution" : "no_proven_duplicate",
    compared,
    truncated: rows.length > maxRows
  }
}
