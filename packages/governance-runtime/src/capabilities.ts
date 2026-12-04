export interface MeasuredCapabilities {
  contextTokens: number | null
  structuredOutput: boolean | null
  tools: string[] | null
  cancellation: boolean | null
  sessionResume: boolean | null
  costPerVerifiedOutcome: number | null
}
export interface CapabilityEvidence {
  version: 1
  agentId: string
  model: string
  benchmarkId: string
  datasetDigest: string
  policyDigest: string
  mode: "controlled-fixture" | "live"
  capabilities: MeasuredCapabilities
  measuredAt: number
  expiresAt: number
  artifact: { path: string; sha256: string }
}
export interface CapabilityRequirement {
  contextTokens: number
  structuredOutput: boolean
  tools: string[]
  cancellation: boolean
  sessionResume: boolean
  requireKnownCost: boolean
}
export function validateCapabilityEvidence(value: CapabilityEvidence) {
  if (
    value?.version !== 1 ||
    !value.agentId ||
    !value.model ||
    !value.benchmarkId ||
    !["live", "controlled-fixture"].includes(value.mode) ||
    ![value.datasetDigest, value.policyDigest, value.artifact?.sha256].every(
      (x) => typeof x === "string" && /^[a-f0-9]{64}$/.test(x)
    ) ||
    !Number.isFinite(value.measuredAt) ||
    !Number.isFinite(value.expiresAt) ||
    value.expiresAt <= value.measuredAt
  )
    throw new Error("Invalid capability evidence identity")
  const c = value.capabilities
  if (
    !c ||
    ![c.structuredOutput, c.cancellation, c.sessionResume].every((x) => x === null || typeof x === "boolean") ||
    (c.contextTokens !== null && (!Number.isSafeInteger(c.contextTokens) || c.contextTokens < 1)) ||
    (c.tools !== null && (!Array.isArray(c.tools) || c.tools.some((x) => typeof x !== "string"))) ||
    (c.costPerVerifiedOutcome !== null && (!Number.isFinite(c.costPerVerifiedOutcome) || c.costPerVerifiedOutcome < 0))
  )
    throw new Error("Invalid capability measurements")
}
export function capabilityEligibility(
  value: CapabilityEvidence,
  required: CapabilityRequirement,
  expected: { agentId: string; model: string; policyDigest: string; allowControlled?: boolean },
  now = Date.now()
) {
  validateCapabilityEvidence(value)
  if (
    !required ||
    !Number.isSafeInteger(required.contextTokens) ||
    required.contextTokens < 1 ||
    !Array.isArray(required.tools) ||
    required.tools.some((t) => typeof t !== "string") ||
    ![required.structuredOutput, required.cancellation, required.sessionResume, required.requireKnownCost].every(
      (v) => typeof v === "boolean"
    )
  )
    throw new Error("Invalid reviewed role requirements")
  const reasons: string[] = []
  const c = value.capabilities
  if (
    value.agentId !== expected.agentId ||
    value.model !== expected.model ||
    value.policyDigest !== expected.policyDigest
  )
    reasons.push("agent/model/policy identity mismatch")
  if (value.measuredAt > now || value.expiresAt <= now) reasons.push("capability evidence expired or future-dated")
  if (value.mode !== "live" && !expected.allowControlled)
    reasons.push("controlled fixture does not measure live model capability")
  if (c.contextTokens === null || c.contextTokens < required.contextTokens)
    reasons.push("context budget unsupported or unknown")
  for (const key of ["structuredOutput", "cancellation", "sessionResume"] as const)
    if (required[key] && c[key] !== true) reasons.push(`${key} unsupported or unknown`)
  if (required.tools.some((tool) => !c.tools?.includes(tool)))
    reasons.push("required tool capability unsupported or unknown")
  if (required.requireKnownCost && c.costPerVerifiedOutcome === null) reasons.push("cost is unknown")
  return {
    eligible: reasons.length === 0,
    reasons,
    benchmarkId: value.benchmarkId,
    model: value.model,
    measuredCost: c.costPerVerifiedOutcome,
    toolsRemainUnchanged: true
  }
}
