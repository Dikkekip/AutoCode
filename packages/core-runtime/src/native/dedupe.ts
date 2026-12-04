import { decideResolutionDuplicate, problemIdentity } from "@autocode/governance-runtime"
// New: bounded deterministic problem/evidence decisions, with privileged reversible overrides.
import type { NativeProposal } from "@openclaw/domain"
import { nativeGovernanceDigest as digest, type NativeHumanAuthority, requireNativeHuman } from "./governance.js"
import type { NativeEvidenceStore } from "./store.js"

export function nativeDuplicateIdentity(proposal: NativeProposal) {
  if (!proposal.quality) return null
  return problemIdentity(proposal.quality.problem, proposal.quality.userWorkflow, proposal.allowedPaths)
}
export function allowNativeDuplicateOverride(
  store: NativeEvidenceStore,
  proposalId: string,
  proposal: NativeProposal,
  expiresAt: number,
  authority: NativeHumanAuthority,
  agentIds: readonly string[],
  now = Date.now()
) {
  requireNativeHuman(authority, agentIds)
  if (!Number.isFinite(expiresAt) || expiresAt <= now || expiresAt > now + 7 * 86400000)
    throw new Error("Dedupe override must expire within seven days")
  store.put("dedupe-override", proposalId, {
    proposalDigest: digest(proposal),
    expiresAt,
    operatorId: authority.operatorId,
    rationale: authority.rationale
  })
}
export function decideNativeDuplicate(
  store: NativeEvidenceStore,
  proposalId: string,
  proposal: NativeProposal,
  windowHours: number,
  now = Date.now()
) {
  if (!Number.isFinite(windowHours) || windowHours < 0) throw new Error("Invalid duplicate search window")
  const identity = nativeDuplicateIdentity(proposal)
  const override = store.get<{ proposalDigest: string; expiresAt: number }>("dedupe-override", proposalId)
  if (override && override.expiresAt > now && override.proposalDigest === digest(proposal)) {
    const result = { version: 1, suppress: false, reason: "operator_override", compared: 0 }
    store.put("dedupe-decision", proposalId, result)
    return result
  }
  const rows = store.db
    .prepare(
      "SELECT id,data FROM native_records WHERE kind='proposal' AND updated_at>=? ORDER BY updated_at DESC,id LIMIT 129"
    )
    .all(now - windowHours * 3600000)
  const history = rows.slice(0, 128).flatMap((row) => {
    if (String(row.id) === proposalId) return []
    const other = JSON.parse(String(row.data)) as { proposal: NativeProposal }
    if (!other.proposal?.quality) return []
    const decision = store.get<{ outcome: string; workflowId?: string }>("decision", String(row.id))
    const workflowId = decision?.workflowId
    const workflow = workflowId ? store.get<{ lifecycle?: { state: string } }>("workflow", workflowId) : null
    const reversal =
      workflowId &&
      store.db
        .prepare(
          "SELECT 1 FROM native_events WHERE subject=? AND kind IN ('workflow.regression','workflow.rolled-back') LIMIT 1"
        )
        .get(workflowId)
    return [
      {
        id: String(row.id),
        identity: nativeDuplicateIdentity(other.proposal)!,
        evidenceDigest: digest(Object.entries(other.proposal.quality.evidenceHashes).sort()),
        resolved: !!decision,
        reversed: !!reversal || workflow?.lifecycle?.state === "cancelled"
      }
    ]
  })
  const result = {
    ...decideResolutionDuplicate(
      identity ?? "",
      digest(Object.entries(proposal.quality?.evidenceHashes ?? {}).sort()),
      history
    ),
    truncated: rows.length > 128
  }
  store.put("dedupe-decision", proposalId, result)
  return result
}
