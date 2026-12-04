import { createPublicKey, type KeyObject, verify } from "node:crypto"
import { realpathSync } from "node:fs"
import { checkMemorySafety } from "@openclaw/memory-runtime"
import { assertT3ProtectedRoot, readT3ProtectedArtifact, type T3HumanAdapter } from "./capabilities.js"
import { authorizeT3Decision, prepareT3Mutation } from "./decisions.js"
import type { T3Journal, T3Lease } from "./journal.js"
import { digest } from "./personas.js"
export interface T3RetainedSource {
  version: 1
  policyDigest: string
  treeDigest: string
  repositoryDigest: string
  workflowId: string
  attemptId: string
  state: "completed"
  mergedRevision: string
  deployedRevision: string
  implementationAgentId: string
  reviewAgentId: string
  verificationDigest: string
  completedAt: number
  observedFrom: number
  observedUntil: number
  recordedAt: number
  healthy: boolean
  regression: boolean
  rolledBack: boolean
  evidenceKind: "actual-application"
}
export type T3RetainedStage = "completion" | "verification" | "review" | "deployment" | "retention"
export interface T3RetainedReceipt {
  version: 1
  projectId: string
  stage: T3RetainedStage
  issuerId: string
  sourceDigest: string
  workflowId: string
  attemptId: string
  revision: string
  treeDigest: string
  policyDigest: string
  previousDigest: string | null
  artifact: { path: string; sha256: string }
  issuedAt: number
  expiresAt: number
  signature: string
}
export interface T3MemoryAuthority {
  /** Pinned by the authenticated host outside worker JSON. */
  issuers: Record<T3RetainedStage, { id: string; publicKey: string | KeyObject }>
}
export interface T3Lesson {
  role: string
  title: string
  content: string
  source: { path: string; sha256: string }
  expiresAt: number
  supersedes?: string
}
/** Private journal context only. A prerelease, synthetic outcome or model answer cannot supply retained source authority. */
export class T3Memory {
  constructor(
    readonly journal: T3Journal,
    readonly artifactRoot: string,
    readonly repository: string,
    readonly agentIds: readonly string[],
    readonly retentionMs = 86400000,
    private readonly clock = Date.now,
    private readonly provenance?: T3MemoryAuthority
  ) {
    assertT3ProtectedRoot(artifactRoot, repository)
    if (!Number.isSafeInteger(retentionMs) || retentionMs < 1)
      throw new Error("Positive reviewed retention window required")
  }
  private source(journal: T3Journal, projectId: string, lesson: T3Lesson): T3RetainedSource {
    if (journal.read(projectId, "lesson-source-invalid", lesson.source.sha256))
      throw new Error("Lesson source invalidated")
    const source = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        readT3ProtectedArtifact(this.artifactRoot, lesson.source.path, lesson.source.sha256)
      )
    ) as T3RetainedSource
    if (
      source.version !== 1 ||
      source.repositoryDigest !== digest(realpathSync(this.repository)) ||
      !/^[a-f0-9]{64}$/.test(source.policyDigest) ||
      !/^[a-f0-9]{64}$/.test(source.treeDigest) ||
      !source.workflowId ||
      !source.attemptId ||
      source.state !== "completed" ||
      source.evidenceKind !== "actual-application" ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(source.deployedRevision) ||
      source.mergedRevision !== source.deployedRevision ||
      !/^[a-f0-9]{64}$/.test(source.verificationDigest) ||
      !source.implementationAgentId ||
      !source.reviewAgentId ||
      source.implementationAgentId === source.reviewAgentId ||
      !source.healthy ||
      source.regression !== false ||
      source.rolledBack !== false ||
      ![source.completedAt, source.observedFrom, source.observedUntil, source.recordedAt].every(Number.isFinite) ||
      source.completedAt < 0 ||
      source.observedFrom < source.completedAt ||
      source.observedUntil - source.observedFrom < this.retentionMs ||
      source.recordedAt < source.observedUntil ||
      source.recordedAt > this.clock()
    )
      throw new Error("Actual independently reviewed completed/deployed retained source required")
    const imported = journal.read<{ sourceDigest: string; receipts: T3RetainedReceipt[] }>(
      projectId,
      "retained-source",
      lesson.source.sha256
    )?.value
    if (!imported || imported.sourceDigest !== lesson.source.sha256)
      throw new Error("Authenticated retained source import required")
    this.verifyProvenance(projectId, source, lesson.source.sha256, imported.receipts)
    return source
  }
  private verifyProvenance(
    projectId: string,
    source: T3RetainedSource,
    sourceDigest: string,
    receipts: T3RetainedReceipt[]
  ): void {
    if (!this.provenance || receipts.length !== 5) throw new Error("Pinned independent retained provenance required")
    const stages: T3RetainedStage[] = ["completion", "verification", "review", "deployment", "retention"]
    const publicKey = (stage: T3RetainedStage) => {
      const key = this.provenance!.issuers[stage].publicKey
      return typeof key === "string" ? createPublicKey(key) : key
    }
    const implementationKey = publicKey("completion").export({ type: "spki", format: "der" })
    if (
      ["verification", "review"].some((stage) =>
        implementationKey.equals(publicKey(stage as T3RetainedStage).export({ type: "spki", format: "der" }))
      )
    )
      throw new Error("Independent completion, verification and review authorities required")
    if (
      publicKey("verification")
        .export({ type: "spki", format: "der" })
        .equals(publicKey("review").export({ type: "spki", format: "der" }))
    )
      throw new Error("Independent verification and review authorities required")
    let previous: string | null = null
    for (const [index, stage] of stages.entries()) {
      const receipt = receipts[index]!,
        { signature, ...body } = receipt
      if (
        receipt.version !== 1 ||
        receipt.stage !== stage ||
        receipt.issuerId !== this.provenance.issuers[stage].id ||
        receipt.projectId !== projectId ||
        receipt.sourceDigest !== sourceDigest ||
        receipt.workflowId !== source.workflowId ||
        receipt.attemptId !== source.attemptId ||
        receipt.revision !== source.deployedRevision ||
        receipt.treeDigest !== source.treeDigest ||
        receipt.policyDigest !== source.policyDigest ||
        receipt.previousDigest !== previous ||
        ![receipt.issuedAt, receipt.expiresAt].every(Number.isFinite) ||
        receipt.issuedAt > this.clock() ||
        receipt.expiresAt <= this.clock() ||
        receipt.expiresAt <= receipt.issuedAt ||
        !verify(null, Buffer.from(digest(body)), publicKey(stage), Buffer.from(signature, "base64"))
      )
        throw new Error("Authenticated exact independent retained provenance mismatch")
      const claims = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          readT3ProtectedArtifact(this.artifactRoot, receipt.artifact.path, receipt.artifact.sha256)
        )
      )
      const expected =
        stage === "completion"
          ? { state: "completed", agentId: source.implementationAgentId, completedAt: source.completedAt }
          : stage === "verification"
            ? { passed: true, isolation: "protected", receiptDigest: source.verificationDigest }
            : stage === "review"
              ? { accepted: true, agentId: source.reviewAgentId, verificationDigest: source.verificationDigest }
              : stage === "deployment"
                ? { actual: true, mergedRevision: source.mergedRevision, deployedRevision: source.deployedRevision }
                : {
                    healthy: true,
                    regression: false,
                    rolledBack: false,
                    observedFrom: source.observedFrom,
                    observedUntil: source.observedUntil
                  }
      if (digest(claims) !== digest(expected))
        throw new Error("Retained execution artifacts do not substantiate provenance")
      previous = digest(receipt)
    }
  }
  importSource(
    lease: T3Lease,
    source: { path: string; sha256: string },
    receipts: T3RetainedReceipt[],
    authenticate: T3HumanAdapter
  ): void {
    source = structuredClone(source)
    receipts = structuredClone(receipts)
    prepareT3Mutation(this.journal, lease, (journal) => {
      const report = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          readT3ProtectedArtifact(this.artifactRoot, source.path, source.sha256)
        )
      ) as T3RetainedSource
      this.verifyProvenance(lease.projectId, report, source.sha256, receipts)
      const prior = journal.read<{ sourceDigest: string; receipts: T3RetainedReceipt[] }>(
        lease.projectId,
        "retained-source",
        source.sha256
      )
      if (prior) {
        if (prior.value.sourceDigest !== source.sha256 || digest(prior.value.receipts) !== digest(receipts))
          throw new Error("Immutable retained source import changed")
        return
      }
      const authority = authorizeT3Decision(
        journal,
        lease,
        {
          action: "lesson.import-source",
          subject: source.sha256,
          policyDigest: report.policyDigest,
          payloadDigest: digest({ source, receipts })
        },
        this.agentIds,
        this.clock,
        authenticate
      )
      this.verifyProvenance(lease.projectId, report, source.sha256, receipts)
      readT3ProtectedArtifact(this.artifactRoot, source.path, source.sha256)
      journal.write("retained-source", source.sha256, { sourceDigest: source.sha256, receipts, authority }, 0)
    })
  }
  private validate(journal: T3Journal, projectId: string, value: T3Lesson): void {
    if (
      !value.role.trim() ||
      value.role.length > 128 ||
      !value.title.trim() ||
      value.title.length > 200 ||
      !value.content.trim() ||
      Buffer.byteLength(value.content) > 8000 ||
      !Number.isFinite(value.expiresAt) ||
      value.expiresAt <= this.clock() ||
      value.expiresAt - this.clock() > 90 * 86400000 ||
      !checkMemorySafety(value.content, value.title).allowed ||
      /\b(?:case file|case number|docket|client identity|attorney.client|privileged material)\b/i.test(
        value.title + " " + value.content
      ) ||
      /[\w.+-]+@[\w.-]+\.[a-z]{2,}/i.test(value.title + " " + value.content)
    )
      throw new Error("Bounded privacy-safe expiring lesson required")
    this.source(journal, projectId, value)
  }
  propose(lease: T3Lease, value: T3Lesson): string {
    value = structuredClone(value)
    return prepareT3Mutation(this.journal, lease, (journal) => {
      this.validate(journal, lease.projectId, value)
      const id = digest(value)
      if (
        !journal.read(lease.projectId, "lesson-proposal", id) &&
        journal.list(lease.projectId, "lesson-proposal").length >= 1024
      )
        throw new Error("Private lesson storage bound reached; operator retention review required")
      if (!journal.read(lease.projectId, "lesson-proposal", id)) journal.write("lesson-proposal", id, value, 0)
      return id
    })
  }
  approve(lease: T3Lease, id: string, authorize: T3HumanAdapter): void {
    prepareT3Mutation(this.journal, lease, (journal) => {
      const value = journal.read<T3Lesson>(lease.projectId, "lesson-proposal", id)?.value
      if (!value || digest(value) !== id) throw new Error("Exact proposed lesson required")
      this.validate(journal, lease.projectId, value)
      const authority = authorizeT3Decision(
        journal,
        lease,
        {
          action: "lesson.approve",
          subject: id,
          payloadDigest: id
        },
        this.agentIds,
        this.clock,
        authorize
      )
      this.validate(journal, lease.projectId, value)
      if (value.supersedes) {
        const old = journal.read<T3Lesson>(lease.projectId, "lesson-approved", value.supersedes)
        if (!old || old.value.role !== value.role) throw new Error("Lesson supersession crosses role or project")
        const status = journal.read(lease.projectId, "lesson-status", value.supersedes)
        journal.write("lesson-status", value.supersedes, { state: "superseded", by: id }, status?.version ?? 0)
      }
      if (!journal.read(lease.projectId, "lesson-approved", id)) {
        journal.write("lesson-approved", id, value, 0)
        journal.event("lesson.approved", id, { authority, sourceDigest: value.source.sha256 })
      }
    })
  }
  invalidate(lease: T3Lease, sourceDigest: string, authorize: T3HumanAdapter): void {
    prepareT3Mutation(this.journal, lease, (journal) => {
      if (!/^[a-f0-9]{64}$/.test(sourceDigest)) throw new Error("Exact source digest required")
      const authority = authorizeT3Decision(
        journal,
        lease,
        {
          action: "lesson.invalidate-source",
          subject: sourceDigest,
          payloadDigest: digest(sourceDigest)
        },
        this.agentIds,
        this.clock,
        authorize
      )
      if (!journal.read(lease.projectId, "lesson-source-invalid", sourceDigest))
        journal.write("lesson-source-invalid", sourceDigest, { authority, at: this.clock() }, 0)
    })
  }
  inspect(projectId: string, role: string): Array<{ id: string; value: T3Lesson }> {
    return this.journal
      .list<T3Lesson>(projectId, "lesson-approved")
      .filter((row) => {
        if (row.value.role !== role || this.journal.read(projectId, "lesson-status", row.id)) return false
        try {
          this.validate(this.journal, projectId, row.value)
          return true
        } catch {
          return false
        }
      })
      .slice(0, 64)
      .map(({ id, value }) => ({ id, value }))
  }
}
