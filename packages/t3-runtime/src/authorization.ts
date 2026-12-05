import { type CommittedChange, pathCoverage, proposalRiskReasons } from "@autocode/governance-runtime"
import { digest } from "./personas.js"
import type { T3Candidate, T3Workflow } from "./workflow.js"

export interface T3CandidatePolicy {
  version: 1
  authorityDigest: string
  rules: Array<{ id: string; paths?: string[]; verifierPolicyDigest: string }>
  /** Reviewed exemptions are exact path + envelope bindings; never broad globs. */
  exemptions: Array<{ id: string; paths: string[]; envelopeDigest: string; rationale: string }>
}
export interface T3CommittedCandidate {
  base: string
  tree: string
  changes: CommittedChange[]
  changesDigest: string
  riskReasons: string[]
}
export interface T3Authorization {
  version: 1
  envelope: {
    repository: string
    workflowId: string
    attempt: number
    proposalDigest: string
    scopeDigest: string
    workflowPolicyDigest: string
    protectedPolicyDigest: string
    authorityDigest: string
    base: string
    head: string
    tree: string
    treeDigest: string
    changesDigest: string
    risk: "low" | "medium" | "high"
    reasons: string[]
  }
  envelopeDigest: string
  design: { assignmentId: string; envelopeDigest: string } | null
  coverage: { coverage: ReturnType<typeof pathCoverage>; uncoveredPaths: string[]; digest: string } | null
}
export function candidatePolicyDigest(policy: T3CandidatePolicy | undefined): string {
  return digest(
    policy ? { version: policy.version, authorityDigest: policy.authorityDigest, rules: policy.rules } : null
  )
}
export function candidateAuthorization(
  item: T3Workflow,
  candidate: T3Candidate,
  policy: T3CandidatePolicy | undefined
): T3Authorization {
  const committed = candidate.committed
  if (
    !committed ||
    committed.base !== item.source.revision ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(committed.tree) ||
    !/^[a-f0-9]{64}$/.test(committed.changesDigest) ||
    digest(committed.changes.map((c) => c.path)) !== digest(candidate.changedPaths)
  )
    throw new Error("Complete committed candidate identity required")
  const reasons = [
    ...committed.riskReasons,
    ...proposalRiskReasons(item.proposal!.risk, [item.proposal!.problem, ...item.proposal!.acceptance].join(" "))
  ]
  const envelope: T3Authorization["envelope"] = {
    repository: item.source.repository,
    workflowId: item.id,
    attempt: item.repairs + 1,
    proposalDigest: digest(item.proposal),
    scopeDigest: digest(item.proposal!.scope),
    workflowPolicyDigest: item.policyDigest,
    protectedPolicyDigest: candidatePolicyDigest(policy),
    authorityDigest: policy?.authorityDigest ?? digest(null),
    base: committed.base,
    head: candidate.revision,
    tree: committed.tree,
    treeDigest: candidate.treeDigest,
    changesDigest: committed.changesDigest,
    risk: reasons.length ? "high" : item.proposal!.risk,
    reasons
  }
  return { version: 1, envelope, envelopeDigest: digest(envelope), design: null, coverage: null }
}
export function protectedCoverage(authorization: T3Authorization, candidate: T3Candidate, policy: T3CandidatePolicy) {
  if (
    policy.version !== 1 ||
    !/^[a-f0-9]{64}$/.test(policy.authorityDigest) ||
    candidatePolicyDigest(policy) !== authorization.envelope.protectedPolicyDigest
  )
    throw new Error("Protected coverage policy changed")
  if (
    new Set(policy.rules.map((r) => r.id)).size !== policy.rules.length ||
    policy.rules.some((r) => !r.id.trim() || !/^[a-f0-9]{64}$/.test(r.verifierPolicyDigest))
  )
    throw new Error("Protected rule identities must be unique")
  if (
    new Set(policy.exemptions.map((e) => e.id)).size !== policy.exemptions.length ||
    policy.exemptions.some(
      (e) =>
        !e.id.trim() ||
        !/^[a-f0-9]{64}$/.test(e.envelopeDigest) ||
        !e.paths.length ||
        e.paths.some((p) => !candidate.changedPaths.includes(p))
    )
  )
    throw new Error("Invalid exact-path exemption")
  const exemptions = policy.exemptions.filter(
    (e) => e.envelopeDigest === authorization.envelopeDigest && e.rationale.trim()
  )
  const coverage = pathCoverage(candidate.changedPaths, policy.rules, exemptions)
  const uncoveredPaths = coverage.filter((p) => !p.ruleIds.length && !p.exemptionIds.length).map((p) => p.path)
  return {
    coverage,
    uncoveredPaths,
    digest: digest({ envelopeDigest: authorization.envelopeDigest, policyDigest: digest(policy), coverage })
  }
}
export function assertCandidateAuthorization(item: T3Workflow, policy: T3CandidatePolicy | undefined): void {
  const a = item.authorization
  if (
    !a ||
    !item.candidate ||
    !policy ||
    candidateAuthorization(item, item.candidate, policy).envelopeDigest !== a.envelopeDigest
  )
    throw new Error("Current candidate authorization and protected coverage policy required")
  if (
    a.envelope.risk === "high" &&
    (!a.design ||
      a.design.envelopeDigest !== a.envelopeDigest ||
      !item.assignments.some(
        (s) =>
          s.id === a.design!.assignmentId &&
          s.role === "design" &&
          s.status === "completed" &&
          s.resultApplied &&
          s.revision === item.candidate!.revision
      ))
  )
    throw new Error("Exact-candidate independent design approval required")
  if (
    !a.coverage ||
    digest(protectedCoverage(a, item.candidate, policy)) !== digest(a.coverage) ||
    a.coverage.uncoveredPaths.length
  )
    throw new Error("Protected verification coverage missing or stale")
}

export function assertVerificationCoverage(
  item: T3Workflow,
  policy: T3CandidatePolicy | undefined,
  verifierPolicyDigest: string
): void {
  assertCandidateAuthorization(item, policy)
  for (const path of item.authorization!.coverage!.coverage) {
    if (
      !path.exemptionIds.length &&
      !path.ruleIds.some((id) =>
        policy!.rules.some((rule) => rule.id === id && rule.verifierPolicyDigest === verifierPolicyDigest)
      )
    )
      throw new Error(`Protected verifier does not execute coverage for ${path.path}`)
  }
}
