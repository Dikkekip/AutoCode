import {
  type CapabilityEvidence as NativeCapabilityEvidence,
  type CapabilityRequirement as NativeCapabilityRequirement,
  capabilityEligibility as nativeCapabilityEligibility,
  validateCapabilityEvidence as validateEvidence
} from "@autocode/governance-runtime"

export { nativeCapabilityEligibility }

// New: provider-neutral eligibility from protected measured evidence, never account/cooldown ownership.
import { createHash } from "node:crypto"
import { lstatSync, readFileSync, realpathSync } from "node:fs"
import { isAbsolute, relative, sep } from "node:path"
import type { NativeAutonomyPolicy } from "@openclaw/domain"
import { nativeCoderAgentIds, nativePolicyDigest } from "@openclaw/domain"
import { type NativeHumanAuthority, requireNativeHuman } from "./governance.js"
import type { NativeEvidenceStore } from "./store.js"

export type {
  CapabilityEvidence as NativeCapabilityEvidence,
  CapabilityRequirement as NativeCapabilityRequirement,
  MeasuredCapabilities as NativeCapabilities
} from "@autocode/governance-runtime"

const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex")
export function verifyNativeCapabilityArtifact(value: NativeCapabilityEvidence) {
  validateEvidence(value)
  if (
    !isAbsolute(value.artifact.path) ||
    !lstatSync(value.artifact.path).isFile() ||
    lstatSync(value.artifact.path).isSymbolicLink()
  )
    throw new Error("Capability artifact must be protected regular file")
  const raw = readFileSync(value.artifact.path)
  if (digest(raw) !== value.artifact.sha256) throw new Error("Capability artifact changed")
  const { artifact: _, ...expected } = value
  if (JSON.stringify(JSON.parse(raw.toString("utf8"))) !== JSON.stringify(expected))
    throw new Error("Capability artifact does not substantiate measurements")
}
export function registerNativeCapabilityEvidence(
  store: NativeEvidenceStore,
  value: NativeCapabilityEvidence,
  artifactRoot: string,
  authority: NativeHumanAuthority,
  agentIds: readonly string[]
) {
  requireNativeHuman(authority, agentIds)
  const path = relative(realpathSync(artifactRoot), realpathSync(value.artifact.path))
  if (!isAbsolute(artifactRoot) || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path))
    throw new Error("Capability artifact outside protected root")
  verifyNativeCapabilityArtifact(value)
  const id = digest(JSON.stringify(value))
  if (!store.get("capability-evidence", id))
    store.commit([{ kind: "capability-evidence", id, value, expectedVersion: 0 }], {
      kind: "capability.reviewed",
      subject: id,
      value: {
        agentId: value.agentId,
        model: value.model,
        benchmarkId: value.benchmarkId,
        operatorId: authority.operatorId
      }
    })
  return id
}
/** Fixed reviewed role assignments remain the only allowed route; upstream owns model/provider fallback. */
export function assertConfiguredNativeCapabilities(
  store: Pick<NativeEvidenceStore, "get">,
  policy: NativeAutonomyPolicy,
  models: Record<string, string>,
  now = Date.now()
) {
  const requirements = store.get<{
    policyDigest: string
    roles: Record<string, { evidenceId: string; requirements: NativeCapabilityRequirement }>
  }>("capability-requirements", policy.boardId)
  const policyDigest = nativePolicyDigest(policy)
  if (!requirements || requirements.policyDigest !== policyDigest)
    throw new Error("Reviewed role capability requirements missing or stale")
  const decisions = []
  for (const agentId of new Set([
    policy.plannerAgentId,
    ...nativeCoderAgentIds(policy),
    policy.reviewerAgentId,
    ...policy.personas.map((p) => p.investigationAgentId ?? p.personaId)
  ])) {
    const role = requirements.roles[agentId],
      value = role && store.get<NativeCapabilityEvidence>("capability-evidence", role.evidenceId)
    if (!value || digest(JSON.stringify(value)) !== role.evidenceId || !models[agentId])
      throw new Error(`Live model evidence missing for configured role ${agentId}`)
    verifyNativeCapabilityArtifact(value)
    const result = nativeCapabilityEligibility(
      value,
      role.requirements,
      { agentId, model: models[agentId]!, policyDigest },
      now
    )
    if (!result.eligible) throw new Error(`Configured role ${agentId} is ineligible: ${result.reasons.join("; ")}`)
    decisions.push(result)
  }
  return decisions
}

/** Operator-owned requirements; this API must never be exposed as an agent tool. */
export function approveNativeCapabilityRequirements(
  store: NativeEvidenceStore,
  policy: NativeAutonomyPolicy,
  roles: Record<string, { evidenceId: string; requirements: NativeCapabilityRequirement }>,
  models: Record<string, string>,
  authority: NativeHumanAuthority
) {
  requireNativeHuman(authority, [
    policy.plannerAgentId,
    ...nativeCoderAgentIds(policy),
    policy.reviewerAgentId,
    ...policy.personas.flatMap((p) => [p.personaId, p.investigationAgentId ?? p.personaId])
  ])
  const value = { policyDigest: nativePolicyDigest(policy), roles }
  const reader: Pick<NativeEvidenceStore, "get"> = {
    get: <T>(kind: string, id: string) =>
      kind === "capability-requirements" && id === policy.boardId ? (value as T) : store.get<T>(kind, id)
  }
  const decisions = assertConfiguredNativeCapabilities(reader, policy, models)
  store.commit([{ kind: "capability-requirements", id: policy.boardId, value }], {
    kind: "capability.requirements-approved",
    subject: policy.boardId,
    value: { operatorId: authority.operatorId, rationale: authority.rationale, policyDigest: value.policyDigest }
  })
  return decisions
}

export function configuredNativeModels(config: any, policy: NativeAutonomyPolicy): Record<string, string> {
  const models: Record<string, string> = {}
  for (const id of new Set([
    policy.plannerAgentId,
    ...nativeCoderAgentIds(policy),
    policy.reviewerAgentId,
    ...policy.personas.map((p) => p.investigationAgentId ?? p.personaId)
  ])) {
    const agent = config?.agents?.entries?.[id] ?? config?.agents?.list?.find((a: any) => a.id === id)
    const model = agent?.model ?? config?.agents?.defaults?.model
    const primary = typeof model === "string" ? model : model?.primary
    if (typeof primary !== "string" || !primary.trim()) throw new Error(`Configured model unknown for role ${id}`)
    // Unmeasured automatic model fallback cannot inherit the primary model's evidence.
    if (typeof model === "object" && model?.fallbacks?.length)
      throw new Error(`Unmeasured model fallbacks for role ${id}`)
    models[id] = primary
  }
  return models
}
