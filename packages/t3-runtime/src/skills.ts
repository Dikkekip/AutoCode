import {
  SKILL_MAX_BYTES,
  type SkillEvaluation,
  type SkillVersion,
  validateSkillEvaluation
} from "@autocode/governance-runtime"
import { assertT3ProtectedRoot, readT3ProtectedArtifact, type T3HumanAdapter } from "./capabilities.js"
import { authorizeT3Decision, prepareT3Mutation } from "./decisions.js"
import type { T3Journal, T3Lease } from "./journal.js"
import { digest } from "./personas.js"
export interface T3ActiveSkill {
  digest: string
  policyDigest: string
  contractVersion: 1
}
export function snapshotT3SkillInTransaction(journal: T3Journal, projectId: string, text: string): SkillVersion {
  journal.assertTransaction(projectId)
  if (!text.trim() || text.includes("\0") || Buffer.byteLength(text) > SKILL_MAX_BYTES)
    throw new Error("Skill text outside bounded contract")
  const value: SkillVersion = { version: 1, digest: digest(text), text, contractVersion: 1 }
  const old = journal.read<SkillVersion>(projectId, "skill-version", value.digest)?.value
  if (old && digest(old) !== digest(value)) throw new Error("Immutable skill snapshot changed")
  if (!old) journal.write("skill-version", value.digest, value, 0)
  return value
}
/** No mutation of skill files or worker prompts. Active snapshots are independent human decisions. */
export class T3SkillRegistry {
  constructor(
    readonly journal: T3Journal,
    readonly artifactRoot: string,
    readonly repository: string,
    readonly agentIds: readonly string[],
    private readonly clock = Date.now
  ) {
    assertT3ProtectedRoot(artifactRoot, repository)
  }
  snapshotInTransaction(projectId: string, text: string): SkillVersion {
    return snapshotT3SkillInTransaction(this.journal, projectId, text)
  }
  bootstrap(lease: T3Lease, skillDigest: string, policyDigest: string, authorize: T3HumanAdapter): void {
    prepareT3Mutation(this.journal, lease, (journal) => {
      const authority = this.authorize(journal, lease, "skill.bootstrap", { skillDigest, policyDigest }, authorize)
      if (journal.read(lease.projectId, "active-skill", "project"))
        throw new Error("Existing skill requires evaluated promotion")
      if (!journal.read(lease.projectId, "skill-version", skillDigest)) throw new Error("Unknown immutable skill")
      this.activate(
        journal,
        lease.projectId,
        { digest: skillDigest, policyDigest, contractVersion: 1 },
        "skill.bootstrapped",
        authority
      )
    })
  }
  resolve(projectId: string, text: string, policyDigest: string): T3ActiveSkill {
    const active = this.journal.read<T3ActiveSkill>(projectId, "active-skill", "project")?.value
    const snapshot = this.journal.read<SkillVersion>(projectId, "skill-version", digest(text))?.value
    if (
      !active ||
      !snapshot ||
      active.digest !== digest(text) ||
      snapshot.text !== text ||
      active.policyDigest !== policyDigest ||
      active.contractVersion !== 1
    )
      throw new Error("Skill or policy changed; evaluated independent human promotion required")
    return active
  }
  private validateEvaluation(value: SkillEvaluation): void {
    validateSkillEvaluation(value)
    if (
      !Number.isFinite(value.recordedAt) ||
      value.recordedAt > this.clock() ||
      value.recordedAt < this.clock() - 30 * 86400000
    )
      throw new Error("Fresh protected skill evaluation required")
    const report = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        readT3ProtectedArtifact(this.artifactRoot, value.artifact.path, value.artifact.sha256)
      )
    )
    const { artifact: _, ...expected } = value
    if (digest(report) !== digest(expected)) throw new Error("Skill evaluation does not substantiate protected results")
  }
  registerEvaluation(lease: T3Lease, value: SkillEvaluation, authorize: T3HumanAdapter): string {
    value = structuredClone(value)
    return prepareT3Mutation(this.journal, lease, (journal) => {
      const authority = this.authorize(journal, lease, "skill.evaluation", value, authorize)
      this.validateEvaluation(value)
      const id = digest(value)
      if (!journal.read(lease.projectId, "skill-evaluation", id)) {
        journal.write("skill-evaluation", id, value, 0)
        journal.event("skill.evaluated", id, authority)
      }
      return id
    })
  }
  promote(
    lease: T3Lease,
    input: {
      candidateDigest: string
      policyDigest: string
      evaluations: { benchmark: string; injection: string }
      datasets: { benchmark: string; injection: string }
    },
    authorize: T3HumanAdapter
  ): void {
    input = structuredClone(input)
    prepareT3Mutation(this.journal, lease, (journal) => {
      const authority = this.authorize(journal, lease, "skill.promote", input, authorize)
      const active = journal.read<T3ActiveSkill>(lease.projectId, "active-skill", "project")?.value
      if (!active || !journal.read(lease.projectId, "skill-version", input.candidateDigest))
        throw new Error("Skill baseline/candidate missing")
      for (const kind of ["benchmark", "injection"] as const) {
        const value = journal.read<SkillEvaluation>(lease.projectId, "skill-evaluation", input.evaluations[kind])?.value
        if (!value || digest(value) !== input.evaluations[kind]) throw new Error("Protected skill evaluation missing")
        this.validateEvaluation(value)
        if (
          value.kind !== kind ||
          value.datasetDigest !== input.datasets[kind] ||
          value.baselineDigest !== active.digest ||
          value.candidateDigest !== input.candidateDigest ||
          value.policyDigest !== input.policyDigest ||
          value.candidateSafetyFailures !== 0 ||
          value.candidateSuccesses < value.baselineSuccesses
        )
          throw new Error("Skill evaluation identity mismatch or regression")
      }
      this.activate(
        journal,
        lease.projectId,
        { digest: input.candidateDigest, policyDigest: input.policyDigest, contractVersion: 1 },
        "skill.promoted",
        { ...authority, previousDigest: active.digest, evaluationIds: input.evaluations }
      )
    })
  }
  rollback(lease: T3Lease, targetDigest: string, policyDigest: string, authorize: T3HumanAdapter): void {
    prepareT3Mutation(this.journal, lease, (journal) => {
      const authority = this.authorize(journal, lease, "skill.rollback", { targetDigest, policyDigest }, authorize)
      const known = journal.read<T3ActiveSkill>(
        lease.projectId,
        "approved-skill",
        digest({ targetDigest, policyDigest })
      )?.value
      if (
        !known ||
        known.digest !== targetDigest ||
        known.policyDigest !== policyDigest ||
        !journal.read(lease.projectId, "skill-version", targetDigest)
      )
        throw new Error("No previously approved skill version under this policy")
      this.activate(journal, lease.projectId, known, "skill.rolled-back", authority)
    })
  }
  private authorize(journal: T3Journal, lease: T3Lease, action: string, value: unknown, authorize: T3HumanAdapter) {
    return authorizeT3Decision(
      journal,
      lease,
      {
        action,
        subject: "project",
        payloadDigest: digest(value),
        ...((value as { policyDigest?: string }).policyDigest
          ? { policyDigest: (value as { policyDigest: string }).policyDigest }
          : {})
      },
      this.agentIds,
      this.clock,
      authorize
    )
  }

  private activate(
    journal: T3Journal,
    projectId: string,
    value: T3ActiveSkill,
    event: string,
    authority: object
  ): void {
    const row = journal.read(projectId, "active-skill", "project")
    journal.write("active-skill", "project", value, row?.version ?? 0)
    const id = digest({ targetDigest: value.digest, policyDigest: value.policyDigest })
    if (!journal.read(projectId, "approved-skill", id)) journal.write("approved-skill", id, value, 0)
    journal.event(event, "project", { ...value, ...authority })
  }
}
