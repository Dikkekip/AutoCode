import { type GovernanceAction, type GovernanceMode, governanceModeAllows } from "@autocode/governance-runtime"
import { assertT3ProtectedRoot, readT3ProtectedArtifact, type T3HumanAdapter } from "./capabilities.js"
import { authorizeT3Decision, prepareT3Mutation } from "./decisions.js"
import type { T3Journal, T3Lease } from "./journal.js"
import { digest } from "./personas.js"
export interface T3PromotionPolicy {
  mode: GovernanceMode
  policyDigest: string
  scopeDigest: string
  observation?: { minDurationMs: number; maxDurationMs: number; maxAgeMs: number }
  target: {
    id: string
    environment: "staging" | "production"
    artifactSha256: string
    previousKnownGood: { revision: string; artifactSha256: string }
    forwardOnly: boolean
    rollbackCompatible: boolean
  }
}
export interface T3CanaryEvidence {
  version: 1
  scopeDigest: string
  policyDigest: string
  artifactSha256: string
  targetId: string
  evidenceKind: "controlled" | "live"
  environment: "staging"
  passed: boolean
  observedFrom: number
  observedUntil: number
  recordedAt: number
  previousKnownGood: T3PromotionPolicy["target"]["previousKnownGood"]
  rollbackCompatible: boolean
}
/** Application modes are separate from port prerelease publication. This class never deploys. */
export class T3PromotionGate {
  constructor(
    readonly journal: T3Journal,
    readonly artifactRoot: string,
    readonly repository: string,
    readonly agentIds: readonly string[],
    private readonly clock = Date.now
  ) {
    assertT3ProtectedRoot(artifactRoot, repository)
  }
  approve(
    lease: T3Lease,
    policy: T3PromotionPolicy,
    evidence: { path: string; sha256: string } | null,
    authorize: T3HumanAdapter
  ): void {
    policy = structuredClone(policy)
    evidence = structuredClone(evidence)
    prepareT3Mutation(this.journal, lease, (journal) => {
      const authority = authorizeT3Decision(
        journal,
        lease,
        {
          action: "mode.promote",
          subject: "project",
          policyDigest: policy.policyDigest,
          payloadDigest: digest({ policy, evidence })
        },
        this.agentIds,
        this.clock,
        authorize
      )
      if (
        !governanceModeAllows(policy.mode, "inspect") ||
        !/^[a-f0-9]{64}$/.test(policy.policyDigest) ||
        !/^[a-f0-9]{64}$/.test(policy.scopeDigest)
      )
        throw new Error("Exact reviewed promotion policy required")
      this.validateCanary(policy, evidence)
      const row = journal.read(lease.projectId, "mode-approval", "project")
      journal.write(
        "mode-approval",
        "project",
        { policy, evidence, authority, approvedAt: this.clock() },
        row?.version ?? 0
      )
    })
  }
  private validateCanary(policy: T3PromotionPolicy, evidence: { path: string; sha256: string } | null): void {
    if (governanceModeAllows(policy.mode, "release")) {
      const target = policy.target,
        window = policy.observation
      if (
        !window ||
        ![window.minDurationMs, window.maxDurationMs, window.maxAgeMs].every((n) => Number.isSafeInteger(n) && n > 0) ||
        window.minDurationMs > window.maxDurationMs ||
        window.maxDurationMs > 86400000 ||
        window.maxAgeMs > 86400000
      )
        throw new Error("Reviewed bounded canary observation window required")
      if (typeof target.rollbackCompatible !== "boolean" || (!target.rollbackCompatible && !target.forwardOnly))
        throw new Error("Incompatible rollback requires explicit forward-only authorization")
      if (
        typeof target.forwardOnly !== "boolean" ||
        !target.id ||
        !/^[a-f0-9]{64}$/.test(target.artifactSha256) ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(target.previousKnownGood.revision) ||
        !/^[a-f0-9]{64}$/.test(target.previousKnownGood.artifactSha256) ||
        !evidence
      )
        throw new Error("Target, exact artifact, known-good and canary evidence required")
      const report = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          readT3ProtectedArtifact(this.artifactRoot, evidence.path, evidence.sha256)
        )
      ) as T3CanaryEvidence
      if (
        report.version !== 1 ||
        !["controlled", "live"].includes(report.evidenceKind) ||
        report.observedFrom < 0 ||
        !report.passed ||
        report.policyDigest !== policy.policyDigest ||
        report.scopeDigest !== policy.scopeDigest ||
        report.artifactSha256 !== target.artifactSha256 ||
        report.targetId !== target.id ||
        report.environment !== "staging" ||
        ![report.observedFrom, report.observedUntil, report.recordedAt].every(Number.isFinite) ||
        report.observedUntil - report.observedFrom < window.minDurationMs ||
        report.observedUntil - report.observedFrom > window.maxDurationMs ||
        this.clock() - report.observedUntil > window.maxAgeMs ||
        this.clock() - report.observedFrom > window.maxAgeMs + window.maxDurationMs ||
        digest(report.previousKnownGood) !== digest(target.previousKnownGood) ||
        report.rollbackCompatible !== target.rollbackCompatible ||
        report.recordedAt < report.observedUntil ||
        report.recordedAt > this.clock() ||
        this.clock() - report.recordedAt > window.maxAgeMs
      )
        throw new Error("Fresh exact scoped canary evidence required")
      if (policy.mode === "staging-canary" && target.environment !== "staging")
        throw new Error("Staging mode requires staging target")
      if (
        policy.mode === "application-release" &&
        (target.environment !== "production" || report.evidenceKind !== "live")
      )
        throw new Error("Application mode requires live staging evidence and explicit production target")
    }
  }
  assert(
    projectId: string,
    mode: GovernanceMode,
    policyDigest: string,
    action: GovernanceAction,
    current?: { scopeDigest: string; target: T3PromotionPolicy["target"] }
  ): void {
    if (["deploy", "rollback"].includes(action))
      throw new Error("Real application deployment is disabled in the T3 port")
    if (!governanceModeAllows(mode, action)) throw new Error(`T3 mode ${mode} does not authorize ${action}`)
    if (action === "inspect") return
    const approval = this.journal.read<{
      policy: T3PromotionPolicy
      evidence: { path: string; sha256: string } | null
    }>(projectId, "mode-approval", "project")?.value
    if (!approval || approval.policy.mode !== mode || approval.policy.policyDigest !== policyDigest)
      throw new Error("Current independent human mode approval required")
    if (
      !current ||
      current.scopeDigest !== approval.policy.scopeDigest ||
      digest(current.target) !== digest(approval.policy.target)
    )
      throw new Error("Current scope, target, artifact and known-good binding required")
    this.validateCanary(approval.policy, approval.evidence)
  }
}
