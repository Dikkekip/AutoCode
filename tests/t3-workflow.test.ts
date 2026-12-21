import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  assertCandidateAuthorization,
  assertT3CurrentSource,
  assertVerificationCoverage,
  candidateAuthorization,
  captureT3Source,
  digest,
  protectedCoverage,
  publicationMetadata,
  publicationOperations,
  readT3SourceFile,
  resolveT3Personas,
  T3_PORT_POLICY,
  T3Journal,
  type T3Policy,
  type T3Proposal,
  T3Publication,
  type T3PullRequest,
  type T3Role,
  T3WorkflowEngine
} from "@autocode/t3-runtime"
import { loadProjectProfile } from "@openclaw/project-profiles"
import { afterEach, describe, expect, it, vi } from "vitest"

import * as sourceModule from "../packages/t3-runtime/src/source.js"

const cleanups: Array<() => void> = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function fixture(overrides: Partial<T3Policy> = {}, commandMode = false) {
  const dir = mkdtempSync(join(tmpdir(), "autocode-t3-workflow-"))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const repository = join(dir, "repo")
  execFileSync("git", ["init", "--quiet", repository])
  const git = (...args: string[]) => execFileSync("git", ["-C", repository, ...args], { encoding: "utf8" }).trim()
  writeFileSync(join(repository, "code.ts"), "export const n = 1\n")
  writeFileSync(join(repository, "SKILL.md"), "Read committed source and retain evidence.\n")
  symlinkSync("/etc/passwd", join(repository, "external"))
  git("add", ".")
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "fixture")
  const source = captureT3Source(repository)
  const policy: T3Policy = {
    goal: "Fix bounded backend behavior",
    lanes: ["backend"],
    maxAdmitted: 2,
    maxDispatches: 100,
    estimatedTokenBudget: 100_000,
    maxRepairs: 1,
    deadline: Date.now() + 60_000,
    rolePersonas: {
      research: ["backend-engineer", "security-engineer"],
      planner: ["planner"],
      design: ["cto-system-architect"],
      implementation: ["backend-engineer"],
      verification: ["qa-engineer"],
      review: ["code-reviewer"],
      release: ["release-manager"]
    },
    ...overrides
  }
  const personas = resolveT3Personas(loadProjectProfile("minimal-repo"))
  const path = join(dir, "journal.sqlite")
  const journal = new T3Journal(path)
  cleanups.push(() => journal.close())
  const lease = journal.acquire("fixture")!
  const candidatePolicy = {
    version: 1 as const,
    authorityDigest: digest("protected fixture authority"),
    rules: [{ id: "fixture", verifierPolicyDigest: "d".repeat(64) }],
    exemptions: []
  }
  const engine = new T3WorkflowEngine(journal, policy, personas, Date.now, commandMode ? undefined : candidatePolicy)
  let sequence = 0
  function completed(id: string, role: T3Role, personaId = policy.rolePersonas[role][0]!) {
    const workflow = engine.get(lease.projectId, id).value
    const assignment = {
      id: `assignment-${++sequence}`,
      role,
      personaId,
      personaDigest: personas.find((p) => p.definition.id === personaId)!.digest,
      promptDigest: digest({ id, role, sequence }),
      providerInstanceId: "fixture-provider",
      revision: workflow.candidate?.revision ?? workflow.source.revision
    }
    engine.prepareAssignment(lease, id, assignment, 100)
    const taskId = `task-${sequence}`
    engine.attachTask(lease, id, assignment.id, taskId)
    engine.settleTask(lease, id, assignment.id, {
      taskId,
      runId: `run-${sequence}`,
      status: "completed",
      hasPendingChildRuns: false
    })
    return assignment.id
  }
  function proposal(id: string, fields: Partial<T3Proposal> = {}) {
    engine.startResearch(lease, id, "backend-engineer", source)
    engine.completeResearch(lease, id, completed(id, "research"), {
      proposal: {
        title: `Fix ${id}`,
        problem: `Problem ${id}`,
        goal: policy.goal,
        lane: "backend",
        scope: ["code.ts"],
        inspectedPaths: ["code.ts", "SKILL.md"],
        acceptance: ["Expected behavior is verified"],
        dependencies: [],
        risk: "low",
        estimatedTokens: 1000,
        ...fields
      }
    })
    return completed(id, "planner")
  }
  function admit(id: string, fields: Partial<T3Proposal> = {}) {
    const planner = proposal(id, fields)
    engine.plan(lease, id, planner, "admit", "Source-backed and within policy", source.digest)
  }
  function candidate(id: string, revision = "b".repeat(40)) {
    const assignment = completed(id, "implementation")
    const taskId = engine.get(lease.projectId, id).value.assignments.at(-1)!.taskId!
    engine.recordCandidate(lease, id, assignment, {
      revision,
      treeDigest: "c".repeat(64),
      changedPaths: ["code.ts"],
      implementationTaskId: taskId,
      committed: {
        base: source.revision,
        tree: "a".repeat(40),
        changes: [
          {
            path: "code.ts",
            status: "M",
            oldMode: "100644",
            newMode: "100644",
            oldObject: "a".repeat(40),
            newObject: "b".repeat(40)
          }
        ],
        changesDigest: digest(revision),
        riskReasons: []
      }
    })
    if (engine.get(lease.projectId, id).value.phase === "design")
      engine.design(lease, id, completed(id, "design"), true, "Exact candidate fixture design")
  }
  function verify(id: string, passed = true) {
    const item = engine.get(lease.projectId, id).value
    engine.recordVerification(lease, id, completed(id, "verification"), {
      authorizationDigest: item.authorization!.envelopeDigest,
      coverageDigest: item.authorization!.coverage!.digest,
      revision: item.candidate!.revision,
      treeDigest: item.candidate!.treeDigest,
      passed,
      isolation: "protected",
      policyDigest: "d".repeat(64),
      receiptDigest: "e".repeat(64)
    })
  }
  function acceptCandidate(id: string, revision: string) {
    candidate(id, revision)
    verify(id)
    engine.recordReview(lease, id, completed(id, "review"), {
      revision,
      accepted: true,
      findings: [],
      criteria: [{ criterion: "Expected behavior is verified", passed: true, evidence: "fixture" }]
    })
    engine.releaseReady(lease, id, completed(id, "release"), revision)
  }
  return {
    dir,
    repository,
    source,
    git,
    policy,
    candidatePolicy,
    personas,
    path,
    journal,
    lease,
    engine,
    completed,
    proposal,
    admit,
    candidate,
    verify,
    acceptCandidate
  }
}

describe("T3 committed-source custody", () => {
  it("rejects invalid UTF-8 source blobs and partial-length object IDs", () => {
    const f = fixture()
    writeFileSync(join(f.repository, "binary"), Buffer.from([0xff, 0xfe]))
    f.git("add", ".")
    f.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "binary")
    const source = captureT3Source(f.repository)
    expect(() => readT3SourceFile(source, "binary")).toThrow()
    expect(() => captureT3Source(f.repository, "a".repeat(41))).toThrow("full commit ID")
  })

  it("reads only captured regular blobs and detects dirty or moved source", () => {
    const f = fixture()
    expect(readT3SourceFile(f.source, "code.ts").content).toContain("n = 1")
    expect(() => readT3SourceFile(f.source, "external")).toThrow("regular file")
    expect(() => readT3SourceFile(f.source, "../code.ts")).toThrow("repository-relative")
    expect(() => readT3SourceFile(f.source, "code.ts", 2)).toThrow("read budget")
    assertT3CurrentSource(f.source)
    writeFileSync(join(f.repository, "code.ts"), "changed")
    expect(() => assertT3CurrentSource(f.source)).toThrow("uncommitted")
    expect(readT3SourceFile(f.source, "code.ts").content).toContain("n = 1")
    f.git("add", ".")
    f.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "changed")
    expect(() => assertT3CurrentSource(f.source)).toThrow("head moved")
  })

  it("uses canonical hashes and rejects manifest or persona tampering", () => {
    const f = fixture()
    expect(digest({ b: 1, a: [2] })).toBe(digest({ a: [2], b: 1 }))
    expect(() => digest({ n: Number.NaN })).toThrow("finite JSON")
    expect(() => readT3SourceFile({ ...f.source, revision: "a".repeat(40) }, "code.ts")).toThrow("digest mismatch")
    f.personas[0]!.definition.responsibilities.push("Altered after hashing")
    expect(() => new T3WorkflowEngine(f.journal, f.policy, f.personas)).toThrow("Persona digest mismatch")
  })
})

describe("T3 persona policy workflow", () => {
  it("rejects exported-command verification at recording and acceptance under protected candidate policy", () => {
    const f = fixture()
    f.admit("one")
    f.candidate("one")
    const assignmentId = f.completed("one", "verification")
    const item = f.engine.get(f.lease.projectId, "one").value
    const revision = item.candidate!.revision
    const evidence = {
      authorizationDigest: item.authorization!.envelopeDigest,
      coverageDigest: item.authorization!.coverage!.digest,
      revision,
      treeDigest: item.candidate!.treeDigest,
      passed: true,
      isolation: "exported-command" as const,
      policyDigest: "d".repeat(64),
      receiptDigest: "e".repeat(64)
    }
    expect(() => f.engine.recordVerification(f.lease, "one", assignmentId, evidence)).toThrow(
      "Exported-command verification cannot satisfy protected candidate policy"
    )
    expect(f.engine.get(f.lease.projectId, "one").value).toEqual(item)
    f.engine.recordVerification(f.lease, "one", assignmentId, { ...evidence, isolation: "protected" })
    f.engine.recordReview(f.lease, "one", f.completed("one", "review"), {
      revision,
      accepted: true,
      findings: [],
      criteria: [{ criterion: "Expected behavior is verified", passed: true, evidence: "Fixture assertion" }]
    })
    const accepted = f.engine.get(f.lease.projectId, "one").value
    expect(() => f.engine.assertAccepted(accepted, revision)).not.toThrow()
    expect(() => f.engine.assertAccepted({ ...accepted, verification: evidence }, revision)).toThrow(
      "Exported-command verification cannot satisfy protected acceptance"
    )
  })

  it("exhausts the invalid-result retry budget without settling observed usage twice", () => {
    const f = fixture({ maxInvalidRetries: 0 })
    f.engine.startResearch(f.lease, "one", "backend-engineer", f.source)
    const assignmentId = f.completed("one", "research")
    const item = f.engine.rejectCompletedAssignment(f.lease, "one", assignmentId, {
      code: "domain_validation_failed",
      reason: "Research result omitted inspected paths"
    })
    expect(item.phase).toBe("rejected")
    expect(item.assignments[0]).toMatchObject({ status: "invalid", resultApplied: false })
    expect(f.journal.read(f.lease.projectId, "completion-rejected", assignmentId)?.value).toMatchObject({
      code: "domain_validation_failed",
      retriesRemaining: 0
    })
    expect(f.journal.db.prepare("SELECT kind FROM events WHERE kind='t3.workflow.usage-unknown'").all()).toHaveLength(1)
  })

  it("preserves the research loop, deduplicates delivery IDs and retains explicit no-ops", () => {
    const f = fixture()
    const item = f.engine.startResearch(f.lease, "one", "backend-engineer", f.source)
    expect(item.board).toBe("To Research")
    expect(f.engine.startResearch(f.lease, "one", "backend-engineer", f.source)).toEqual(item)
    expect(() => f.engine.startResearch(f.lease, "one", "security-engineer", f.source)).toThrow("identity collision")
    const assignment = f.completed("one", "research")
    expect(f.engine.get("fixture", "one").value.board).toBe("Researching")
    expect(() =>
      f.engine.completeResearch(f.lease, "one", assignment, { noOp: "No issue", inspectedPaths: ["missing.ts"] })
    ).toThrow("captured inspected")
    f.engine.completeResearch(f.lease, "one", assignment, {
      noOp: "Inspected source already meets the goal",
      inspectedPaths: ["code.ts"]
    })
    expect(f.engine.get("fixture", "one").value).toMatchObject({
      board: "Planning",
      phase: "no-op",
      reason: "Inspected source already meets the goal"
    })
  })

  it("revokes only an exact inactive local command receipt and requires new verification and review", () => {
    const f = fixture({}, true)
    f.admit("one")
    f.candidate("one")
    const revision = "b".repeat(40)
    const receipt = "e".repeat(64)
    const verify = () =>
      f.engine.recordVerification(f.lease, "one", f.completed("one", "verification"), {
        revision,
        treeDigest: "c".repeat(64),
        passed: true,
        isolation: "exported-command",
        policyDigest: "d".repeat(64),
        receiptDigest: receipt
      })
    verify()
    const revoke = (sha = revision, hash = receipt) =>
      f.engine.revokeCommandVerification(f.lease, "one", sha, hash, "Invalid runner")
    expect(() => revoke()).toThrow("Pause")
    const review = f.completed("one", "review")
    f.engine.setControl(f.lease, "paused", "investigate")
    expect(() => revoke()).toThrow("Reconcile")
    f.engine.recordReview(f.lease, "one", review, {
      revision,
      accepted: true,
      findings: [],
      criteria: [{ criterion: "Expected behavior is verified", passed: true, evidence: "Fixture assertion" }]
    })
    expect(() => revoke("a".repeat(40))).toThrow("Exact unpublished")
    expect(() => revoke(revision, "0".repeat(64))).toThrow("Exact unpublished")
    const before = f.engine.get("fixture", "one").value
    revoke()
    expect(f.engine.get("fixture", "one").value).toMatchObject({
      phase: "verification",
      candidate: before.candidate,
      assignments: before.assignments,
      verification: null,
      review: null,
      repairs: 0
    })
    expect(() => revoke()).toThrow("Exact unpublished")
    f.engine.setControl(f.lease, "running", "recheck")
    verify()
    expect(f.engine.get("fixture", "one").value.phase).toBe("review")
    expect(() => f.completed("one", "release")).toThrow("not dispatchable")
  })

  it("requires high-risk design, protected verification, independent review and closure before Done", () => {
    const f = fixture()
    f.admit("one", { risk: "high" })
    expect(f.engine.get("fixture", "one").value.phase).toBe("design")
    expect(() => f.completed("one", "implementation")).toThrow("not dispatchable")
    f.engine.design(f.lease, "one", f.completed("one", "design"), true, "Risk mitigations accepted")
    f.candidate("one")
    const verification = f.completed("one", "verification")
    expect(() =>
      f.engine.recordVerification(f.lease, "one", verification, {
        authorizationDigest: f.engine.get("fixture", "one").value.authorization!.envelopeDigest,
        coverageDigest: f.engine.get("fixture", "one").value.authorization!.coverage!.digest,
        revision: "f".repeat(40),
        treeDigest: "c".repeat(64),
        passed: true,
        isolation: "protected",
        policyDigest: "d".repeat(64),
        receiptDigest: "e".repeat(64)
      })
    ).toThrow("exact candidate")
    f.engine.recordVerification(f.lease, "one", verification, {
      authorizationDigest: f.engine.get("fixture", "one").value.authorization!.envelopeDigest,
      coverageDigest: f.engine.get("fixture", "one").value.authorization!.coverage!.digest,
      revision: "b".repeat(40),
      treeDigest: "c".repeat(64),
      passed: true,
      isolation: "protected",
      policyDigest: "d".repeat(64),
      receiptDigest: "e".repeat(64)
    })
    f.engine.recordReview(f.lease, "one", f.completed("one", "review"), {
      revision: "b".repeat(40),
      accepted: true,
      findings: [],
      criteria: [{ criterion: "Expected behavior is verified", passed: true, evidence: "Fixture assertion" }]
    })
    f.engine.releaseReady(f.lease, "one", f.completed("one", "release"), "b".repeat(40))
    expect(f.engine.get("fixture", "one").value).toMatchObject({
      phase: "ready",
      board: "PR approved",
      mergedRevision: null
    })
    expect(() =>
      f.engine.recordClosure(f.lease, "one", {
        candidateRevision: "b".repeat(40),
        mergedRevision: "f".repeat(40),
        closed: false,
        evidence: "fixture observation"
      })
    ).toThrow("Actual merge and closure")
    f.engine.recordClosure(f.lease, "one", {
      candidateRevision: "b".repeat(40),
      mergedRevision: "f".repeat(40),
      closed: true,
      evidence: "fixture observation only"
    })
    expect(f.engine.get("fixture", "one").value.board).toBe("Done")
  })

  it("rejects duplicates, source drift, goal mismatch, unmet dependencies and reserved scopes", () => {
    const f = fixture()
    const first = f.proposal("one")
    expect(() => f.engine.plan(f.lease, "one", first, "admit", "Ready", "stale")).toThrow("source is stale")
    f.engine.plan(f.lease, "one", first, "admit", "Ready", f.source.digest)
    const cases: Array<[string, Partial<T3Proposal>, string]> = [
      ["duplicate", { problem: "Problem one" }, "Duplicate"],
      ["scope", {}, "Scope is reserved"],
      ["dependency", { dependencies: ["one"], scope: ["other.ts"] }, "Unclosed dependency"],
      ["goal", { goal: "Unrelated goal", scope: ["other.ts"] }, "current project goal"]
    ]
    for (const [id, fields, expected] of cases) {
      const planner = f.proposal(id, fields)
      expect(() => f.engine.plan(f.lease, id, planner, "admit", "Admit", f.source.digest)).toThrow(expected)
      expect(f.engine.get("fixture", id).value.phase).toBe("planner")
    }
  })

  it("retains structured blocking findings without approving them or changing their shape", () => {
    const f = fixture()
    f.admit("one")
    f.candidate("one")
    f.verify("one")
    const reviewer = f.completed("one", "review")
    const finding = {
      severity: "P1" as const,
      path: "src/journal.ts",
      lines: [104, 146] as [number, number],
      title: "Rejected admission releases another connection's lock",
      description: "A separate writer enters while the original transaction remains active.",
      requestedChange: "Preserve locks and add a cross-process regression."
    }
    const result = {
      revision: "b".repeat(40),
      accepted: false,
      findings: [finding],
      criteria: [{ criterion: "Expected behavior is verified", passed: false, evidence: "Cross-process lock probe" }]
    }
    const before = f.engine.get("fixture", "one")
    for (const invalid of [
      null,
      {},
      "",
      { ...finding, path: "../escape" },
      { ...finding, path: "src/\0file.ts" },
      { ...finding, lines: [146, 104] },
      { ...finding, severity: "unknown" }
    ]) {
      expect(() =>
        f.engine.recordReview(f.lease, "one", reviewer, { ...result, findings: [invalid] } as never)
      ).toThrow("cannot be approved")
      expect(f.engine.get("fixture", "one")).toEqual(before)
    }
    expect(() => f.engine.recordReview(f.lease, "one", reviewer, { ...result, accepted: true })).toThrow(
      "cannot be approved"
    )
    f.engine.recordReview(f.lease, "one", reviewer, result)
    const item = f.engine.get("fixture", "one").value
    expect(item.phase).toBe("implementation")
    expect(item.repairs).toBe(1)
    expect(item.repairFrom?.review?.findings).toEqual([finding])
    expect(item.reason).toContain("P1 src/journal.ts:104-146")
    expect(item.reason).not.toContain("[object Object]")
  })

  it("bounds repairs and revokes verification and review on head movement", () => {
    const f = fixture()
    f.admit("one")
    f.candidate("one")
    f.verify("one")
    const reviewer = f.completed("one", "review")
    expect(() =>
      f.engine.recordReview(f.lease, "one", reviewer, {
        revision: "b".repeat(40),
        accepted: true,
        findings: ["Blocking issue"],
        criteria: []
      })
    ).toThrow("cannot be approved")
    f.engine.recordReview(f.lease, "one", reviewer, {
      revision: "b".repeat(40),
      accepted: false,
      findings: ["Blocking issue"],
      criteria: [{ criterion: "Expected behavior is verified", passed: false, evidence: "Fixture blocking issue" }]
    })
    expect(f.engine.get("fixture", "one").value).toMatchObject({
      phase: "implementation",
      repairs: 1,
      candidate: null,
      verification: null,
      review: null
    })
    f.candidate("one", "f".repeat(40))
    f.verify("one")
    f.engine.recordReview(f.lease, "one", f.completed("one", "review"), {
      revision: "f".repeat(40),
      accepted: true,
      findings: [],
      criteria: [{ criterion: "Expected behavior is verified", passed: true, evidence: "Fixture assertion" }]
    })
    f.engine.invalidateHead(f.lease, "one", "a".repeat(40))
    expect(f.engine.get("fixture", "one").value).toMatchObject({
      phase: "rejected",
      repairs: 2,
      candidate: null,
      verification: null,
      review: null
    })
  })

  it("persists control and evidence across restart and disallows new work while paused", () => {
    const f = fixture()
    f.admit("one")
    f.engine.setControl(f.lease, "frozen", "Operator stop")
    expect(() => f.completed("one", "implementation")).toThrow("paused or frozen")
    expect(() => f.engine.startResearch(f.lease, "two", "backend-engineer", f.source)).toThrow("paused or frozen")
    f.journal.release(f.lease)
    const restarted = new T3Journal(f.path)
    cleanups.push(() => restarted.close())
    const engine = new T3WorkflowEngine(restarted, f.policy, f.personas, Date.now, f.candidatePolicy)
    const lease = restarted.acquire("fixture")!
    expect(engine.control("fixture")).toMatchObject({ mode: "frozen", reason: "Operator stop" })
    expect(engine.get("fixture", "one").value.phase).toBe("implementation")
    engine.setControl(lease, "running", "Explicit operator resume")
    engine.cancel(lease, "one", "Retain evidence and release reservation")
    expect(engine.get("fixture", "one").value.phase).toBe("cancelled")
  })

  it("charges dispatch reservations durably and enforces capacity and time limits", () => {
    const f = fixture({ maxDispatches: 2, maxAdmitted: 1 })
    f.admit("one")
    expect(f.engine.usage("fixture")).toMatchObject({ dispatches: 2, estimatedTokens: 200 })
    expect(() => f.completed("one", "implementation")).toThrow("budget exhausted")
    const expired = new T3WorkflowEngine(f.journal, { ...f.policy, deadline: 1 }, f.personas)
    expect(() => expired.startResearch(f.lease, "two", "backend-engineer", f.source)).toThrow("time budget")
    expect(f.engine.usage("fixture").dispatches).toBe(2)
  })

  it("rejects worker success without settled host identity or with pending descendants", () => {
    const f = fixture()
    f.engine.startResearch(f.lease, "one", "backend-engineer", f.source)
    expect(() =>
      f.engine.completeResearch(f.lease, "one", "forged", { noOp: "Done", inspectedPaths: ["code.ts"] })
    ).toThrow("Observed completed")
    const persona = f.personas.find((p) => p.definition.id === "backend-engineer")!
    f.engine.prepareAssignment(
      f.lease,
      "one",
      {
        id: "pending",
        role: "research",
        personaId: persona.definition.id,
        personaDigest: persona.digest,
        promptDigest: "a".repeat(64),
        providerInstanceId: "fixture",
        revision: f.source.revision
      },
      100
    )
    f.engine.attachTask(f.lease, "one", "pending", "task")
    expect(() =>
      f.engine.settleTask(f.lease, "one", "pending", {
        taskId: "task",
        runId: "run",
        status: "completed",
        hasPendingChildRuns: true
      })
    ).toThrow("not terminal")
    expect(() => f.engine.cancel(f.lease, "one", "Stop")).toThrow("reconcile descendants")
    f.engine.settleTask(f.lease, "one", "pending", {
      taskId: "task",
      runId: "run",
      status: "cancelled",
      hasPendingChildRuns: false
    })
    f.engine.cancel(f.lease, "one", "Stop")
    expect(f.engine.get("fixture", "one").value.phase).toBe("cancelled")
  })
})

describe("T3 pull request repair", () => {
  function closedPr(number = 1): T3PullRequest {
    return {
      number,
      url: `https://example.invalid/pull/${number}`,
      branch: `fix-${number}`,
      headSha: digest(number).slice(0, 40),
      state: "closed",
      linkedAt: 123
    }
  }

  function link(f: ReturnType<typeof fixture>, pr: T3PullRequest) {
    f.acceptCandidate("one", pr.headSha)
    return f.engine.recordPullRequest(f.lease, "one", { ...pr, state: "open" })
  }

  it("archives only linked PR fields and grants a new repair budget without reusing attempts", () => {
    const f = fixture()
    f.admit("one")
    f.candidate("one")
    f.verify("one", false)
    const pr = closedPr()
    const ready = link(f, pr)
    expect(ready).toMatchObject({ phase: "ready", repairs: 1 })
    const closed = { ...pr, linkedAt: 999, extra: "omit", ciStatus: "failed" as const, reviewDecision: "APPROVED" }
    const reason = "x".repeat(4000)
    const reopened = f.engine.reopenForPullRequestRepair(f.lease, "one", {
      closedPullRequest: closed,
      reason: " ".repeat(4100) + reason + "truncated "
    })
    expect(reopened).toMatchObject({
      phase: "implementation",
      board: "To Do",
      admitted: true,
      candidate: null,
      authorization: null,
      designApproved: false,
      repairFrom: { candidate: ready.candidate, verification: ready.verification, review: ready.review },
      pullRequest: null,
      verification: null,
      review: null,
      prRepairCount: 1,
      repairs: 2,
      prRepairBaseRepairs: 2,
      reason
    })
    expect(reopened.previousPullRequests).toStrictEqual([{ ...pr, ciStatus: "failed", reviewDecision: "APPROVED" }])
    expect(f.engine.get("fixture", "one").value).toEqual(reopened)
    const events = f.journal.db.prepare("SELECT subject,data FROM events WHERE kind='t3.workflow.pr-repair'").all()
    expect(events).toHaveLength(1)
    expect(events[0]!.subject).toBe("one")
    expect(JSON.parse(String(events[0]!.data))).toEqual({
      previousPr: pr.number,
      headSha: pr.headSha,
      prRepairCount: 1,
      reason
    })
    f.candidate("one")
    const next = f.engine.get("fixture", "one").value
    expect(next.assignments.filter((a) => a.role === "implementation").at(-1)?.revision).toBe(next.source.revision)
    expect(next.authorization?.envelope.attempt).toBe(3)
    f.verify("one", false)
    expect(f.engine.get("fixture", "one").value).toMatchObject({ repairs: 3, phase: "implementation" })
    f.candidate("one")
    f.verify("one", false)
    expect(f.engine.get("fixture", "one").value).toMatchObject({ repairs: 4, phase: "rejected" })
  })

  it("enforces configured and default caps across successive accepted candidates", () => {
    const f = fixture()
    f.admit("one")
    const reopen = (closedPullRequest: T3PullRequest, maxPrRepairs?: number) =>
      f.engine.reopenForPullRequestRepair(f.lease, "one", { closedPullRequest, maxPrRepairs, reason: "Failed CI" })
    const first = closedPr()
    link(f, first)
    for (const limit of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1])
      expect(() => reopen(first, limit)).toThrow("Invalid PR repair limit")
    expect(() => reopen(first, 0)).toThrow("PR repair limit reached")
    reopen(first)
    const second = closedPr(2)
    link(f, second)
    expect(() => reopen(second, 1)).toThrow("PR repair limit reached")
    expect(reopen(second)).toMatchObject({
      previousPullRequests: [first, second],
      prRepairCount: 2,
      reason: "Failed CI"
    })
    const third = closedPr(3)
    const before = link(f, third)
    expect(() => reopen(third)).toThrow("PR repair limit reached")
    expect(f.engine.get("fixture", "one").value).toEqual(before)
  })

  it("requires a ready workflow, a reason and exact closure metadata for the recorded PR", () => {
    const f = fixture()
    f.admit("one")
    const pr = closedPr()
    const reopen = (patch: Partial<T3PullRequest> = {}, reason = "Failed CI") =>
      f.engine.reopenForPullRequestRepair(f.lease, "one", { closedPullRequest: { ...pr, ...patch }, reason })
    expect(() => reopen()).toThrow("admitted ready workflow")
    f.acceptCandidate("one", pr.headSha)
    expect(() => reopen()).toThrow("matching closed pull request")
    const before = f.engine.recordPullRequest(f.lease, "one", { ...pr, state: "open" })
    expect(() => reopen({}, "  ")).toThrow("PR repair reason required")
    for (const patch of [
      { number: 2 },
      { url: closedPr(2).url },
      { branch: "other" },
      { headSha: closedPr(2).headSha },
      { state: "open" },
      { state: "merged" }
    ] as const)
      expect(() => reopen(patch)).toThrow("matching closed pull request")
    for (const mode of ["paused", "frozen"] as const) {
      f.engine.setControl(f.lease, mode, "hold")
      expect(() => reopen()).toThrow("paused or frozen")
    }
    expect(f.engine.get("fixture", "one").value).toEqual(before)
    f.engine.setControl(f.lease, "running", "resume")
    f.engine.recordPullRequest(f.lease, "one", { ...pr, state: "merged" })
    expect(() => reopen()).toThrow("matching closed pull request")
  })

  it("rejects reopening at the workflow deadline", () => {
    const f = fixture()
    f.admit("one")
    const pr = closedPr()
    link(f, pr)
    f.engine.policy.deadline = Date.now()
    expect(() => f.engine.reopenForPullRequestRepair(f.lease, "one", { closedPullRequest: pr, reason: "CI" })).toThrow(
      "time budget exhausted"
    )
  })

  it("blocks unadmitted workflows and prepared, running or unapplied assignments", () => {
    const f = fixture()
    f.admit("one")
    const pr = closedPr()
    const ready = link(f, pr)
    const reopen = () => f.engine.reopenForPullRequestRepair(f.lease, "one", { closedPullRequest: pr, reason: "CI" })
    const write = (item: typeof ready) =>
      f.journal.transaction(f.lease, () =>
        f.journal.write("workflow", "one", item, f.engine.get("fixture", "one").version)
      )
    write({ ...ready, admitted: false })
    expect(reopen).toThrow("admitted ready workflow")
    for (const status of ["prepared", "running", "completed"] as const) {
      const item = structuredClone(ready)
      Object.assign(item.assignments[0]!, { status, resultApplied: false })
      write(item)
      expect(reopen).toThrow("Reconcile active work")
    }
  })
})

describe("publication reservations in ordinary lifecycle", () => {
  function ready(f: ReturnType<typeof fixture>) {
    f.admit("one")
    f.acceptCandidate("one", "b".repeat(40))
    const w = f.engine.get("fixture", "one").value
    const base = {
      projectId: "fixture",
      workflowId: "one",
      revision: w.candidate!.revision,
      treeDigest: w.candidate!.treeDigest,
      scope: w.proposal!.scope,
      estimatedTokens: w.proposal!.estimatedTokens,
      workflowPolicyDigest: w.policyDigest,
      publicationPolicyDigest: digest(T3_PORT_POLICY),
      exportPolicyDigest: digest("exports"),
      evidenceDigest: digest("custody"),
      repository: T3_PORT_POLICY.repository,
      branch: T3_PORT_POLICY.branch,
      tag: "v0.2.0-t3.1",
      ...publicationMetadata(w.candidate!.revision, "v0.2.0-t3.1"),
      assets: ["source.tar", "manifest.json", "SHA256SUMS"].map((name) => ({ name, size: 1, sha256: digest(name) }))
    }
    const publication = new T3Publication(f.engine)
    const plan = publication.prepare(f.lease, { ...base, operations: publicationOperations(base) })
    return { publication, plan }
  }
  it("blocks cancellation, closure and invalidation until sends are disabled and all operations settled", () => {
    const f = fixture(),
      { publication, plan } = ready(f)
    const pr = {
      number: 1,
      url: "https://example.invalid/pull/1",
      branch: "test",
      headSha: "b".repeat(40),
      state: "closed" as const,
      linkedAt: 123
    }
    f.engine.recordPullRequest(f.lease, "one", pr)
    expect(() =>
      f.engine.reopenForPullRequestRepair(f.lease, "one", { closedPullRequest: pr, reason: "Failed checks" })
    ).toThrow("Unsettled publication")
    expect(() => f.engine.cancel(f.lease, "one", "cancel")).toThrow("Unsettled publication")
    expect(() => f.engine.invalidateHead(f.lease, "one", "f".repeat(40))).toThrow("Unsettled publication")
    expect(() =>
      f.engine.recordClosure(f.lease, "one", {
        candidateRevision: "b".repeat(40),
        mergedRevision: "f".repeat(40),
        closed: true,
        evidence: "fixture"
      })
    ).toThrow("Unsettled publication")
    publication.settle(f.lease, plan)
    expect(publication.get("fixture", plan).state).toBe("settled")
    expect(() =>
      publication.begin(f.lease, plan, 0, {
        id: "a".repeat(36),
        planDigest: plan,
        effectId: `publication:${plan}:0`,
        index: 0,
        payloadDigest: digest(publication.get("fixture", plan).identity.operations[0]!.payload),
        argvDigest: digest("fixture"),
        owner: f.lease.owner,
        fence: f.lease.fence,
        publicKey: "PUBLIC KEY fixture"
      })
    ).toThrow("disabled")
    f.engine.cancel(f.lease, "one", "disabled before sending")
  })
  it("survives restart and stale terminal workflow flags, preserving scope, capacity and estimated budget", () => {
    const f = fixture({ maxAdmitted: 1 }),
      { plan } = ready(f)
    f.journal.transaction(f.lease, () => {
      const row = f.engine.get("fixture", "one")
      row.value.phase = "cancelled"
      row.value.admitted = false
      f.journal.write("workflow", "one", row.value, row.version)
    })
    f.journal.release(f.lease)
    const j = new T3Journal(f.path)
    cleanups.push(() => j.close())
    const lease = j.acquire("fixture")!,
      engine = new T3WorkflowEngine(j, f.policy, f.personas, Date.now, f.candidatePolicy)
    expect(new T3Publication(engine).get("fixture", plan).state).toBe("open")
    // Use fixture helpers after releasing restarted owner; admission must count terminal reservation.
    j.release(lease)
    const own = f.journal.acquire("fixture")!
    Object.assign(f.lease, own)
    const planner = f.proposal("two", { scope: ["other.ts"] })
    expect(() => f.engine.plan(f.lease, "two", planner, "admit", "fixture", f.source.digest)).toThrow("capacity")
  })
  it("does not double count active workflows and rejects orphan/conflicting reservations", () => {
    const f = fixture(),
      { plan } = ready(f)
    f.admit("two", { scope: ["other.ts"] })
    const third = f.proposal("three", { scope: ["third.ts"] })
    expect(() => f.engine.plan(f.lease, "three", third, "admit", "fixture", f.source.digest)).toThrow("capacity")
    f.journal.transaction(f.lease, () => {
      const row = f.journal.read<any>("fixture", "publication", plan)!
      row.value.identity.workflowId = "missing"
      row.value.planDigest = digest(row.value.identity)
      f.journal.write("publication", row.value.planDigest, row.value, 0)
    })
    expect(() => f.engine.cancel(f.lease, "two", "cancel")).toThrow("Orphan")
  })
  it("retains scope and remaining estimate even for a terminal workflow", () => {
    const f = fixture(),
      { plan } = ready(f)
    f.journal.transaction(f.lease, () => {
      const row = f.engine.get("fixture", "one")
      row.value.phase = "cancelled"
      row.value.admitted = false
      f.journal.write("workflow", "one", row.value, row.version)
    })
    const overlap = f.proposal("scope")
    expect(() => f.engine.plan(f.lease, "scope", overlap, "admit", "fixture", f.source.digest)).toThrow(
      "Scope is reserved"
    )
    const estimate = f.proposal("budget", { scope: ["other.ts"], estimatedTokens: 99_000 })
    expect(() => f.engine.plan(f.lease, "budget", estimate, "admit", "fixture", f.source.digest)).toThrow(
      "estimated token"
    )
    expect(f.journal.read<any>("fixture", "publication", plan)!.value.state).toBe("open")
  })
})

describe("T3 candidate-bound coverage and design", () => {
  it("requires current per-path rule execution or an exact candidate exemption", () => {
    const f = fixture()
    f.admit("coverage")
    f.candidate("coverage")
    const w = f.engine.get(f.lease.projectId, "coverage").value
    assertCandidateAuthorization(w, f.candidatePolicy)
    expect(() => assertVerificationCoverage(w, f.candidatePolicy, digest("wrong verifier"))).toThrow("does not execute")
    for (const mutate of [
      (x: typeof w) => {
        x.candidate!.revision = "e".repeat(40)
      },
      (x: typeof w) => {
        x.proposal!.acceptance.push("new contract")
      },
      (x: typeof w) => {
        x.repairs++
      },
      (x: typeof w) => {
        x.candidate!.committed!.changesDigest = digest("new raw diff")
      }
    ]) {
      const changed = structuredClone(w)
      mutate(changed)
      expect(() => assertCandidateAuthorization(changed, f.candidatePolicy)).toThrow("Current candidate")
    }
    expect(() =>
      assertCandidateAuthorization(w, { ...f.candidatePolicy, authorityDigest: digest("new authority") })
    ).toThrow("Current candidate")
    const policy = {
      ...f.candidatePolicy,
      rules: [],
      exemptions: [] as Array<{ id: string; paths: string[]; envelopeDigest: string; rationale: string }>
    }
    const a = candidateAuthorization(w, w.candidate!, policy)
    expect(protectedCoverage(a, w.candidate!, policy).uncoveredPaths).toEqual(["code.ts"])
    policy.exemptions = [
      {
        id: "exact",
        paths: ["code.ts"],
        envelopeDigest: a.envelopeDigest,
        rationale: "Independent narrow fixture exception"
      }
    ]
    expect(protectedCoverage(a, w.candidate!, policy).uncoveredPaths).toEqual([])
    const changed = structuredClone(w)
    changed.candidate!.revision = "f".repeat(40)
    const next = candidateAuthorization(changed, changed.candidate!, policy)
    expect(protectedCoverage(next, changed.candidate!, policy).uncoveredPaths).toEqual(["code.ts"])
  })
  it("requires exact post-implementation design and invalidates it on repair", () => {
    const f = fixture()
    f.admit("risk")
    f.candidate("risk")
    const w = f.engine.get(f.lease.projectId, "risk").value
    w.candidate!.committed!.riskReasons = ["deleted exported type"]
    w.authorization = candidateAuthorization(w, w.candidate!, f.candidatePolicy)
    w.authorization.coverage = protectedCoverage(w.authorization, w.candidate!, f.candidatePolicy)
    expect(() => assertCandidateAuthorization(w, f.candidatePolicy)).toThrow("Exact-candidate")
    w.authorization.design = { assignmentId: "not-completed", envelopeDigest: w.authorization.envelopeDigest }
    expect(() => assertCandidateAuthorization(w, f.candidatePolicy)).toThrow("Exact-candidate")
    const designer = {
      ...w.assignments[0]!,
      id: "designer",
      role: "design" as const,
      revision: w.candidate!.revision,
      status: "completed" as const,
      resultApplied: true
    }
    w.assignments.push(designer)
    w.authorization.design = { assignmentId: designer.id, envelopeDigest: w.authorization.envelopeDigest }
    assertCandidateAuthorization(w, f.candidatePolicy)
    designer.revision = "e".repeat(40)
    expect(() => assertCandidateAuthorization(w, f.candidatePolicy)).toThrow("Exact-candidate")
  })
})

it("preserves independent negative selection outcomes through repair and engine restart", () => {
  const f = fixture()
  f.admit("selection")
  f.candidate("selection")
  f.verify("selection")
  const review = (accepted: boolean) =>
    f.engine.recordReview(f.lease, "selection", f.completed("selection", "review"), {
      revision: f.engine.get("fixture", "selection").value.candidate!.revision,
      accepted,
      findings: accepted ? [] : ["Rejected exact implementation"],
      criteria: [
        { criterion: "Expected behavior is verified", passed: accepted, evidence: "Independent fixture assessment" }
      ]
    })
  review(false)
  expect(f.engine.personaSelection("fixture", "implementation").ranked[0]).toMatchObject({
    observations: 1,
    accepted: 0
  })
  f.candidate("selection", "f".repeat(40))
  f.verify("selection")
  review(true)
  const restarted = new T3WorkflowEngine(f.journal, f.policy, f.personas, Date.now, f.candidatePolicy)
  expect(restarted.personaSelection("fixture", "implementation").ranked[0]).toMatchObject({
    observations: 2,
    accepted: 1
  })
  const planner = f.proposal("rejected-research")
  f.engine.plan(
    f.lease,
    "rejected-research",
    planner,
    "reject",
    "Independent negative admission outcome",
    f.source.digest
  )
  expect(
    restarted.personaSelection("fixture", "research").ranked.find((p) => p.id === "backend-engineer")
  ).toMatchObject({ observations: 2, accepted: 1 })
  expect(() =>
    restarted.personaSelection("fixture", "review", ["backend-engineer"], f.engine.get("fixture", "selection").value)
  ).toThrow("independent")
  const otherPolicy = new T3WorkflowEngine(
    f.journal,
    { ...f.policy, goal: "Different reviewed policy" },
    f.personas,
    Date.now,
    f.candidatePolicy
  )
  expect(otherPolicy.personaSelection("fixture", "implementation").ranked[0]).toMatchObject({
    observations: 0,
    accepted: 0
  })
  f.journal.transaction(f.lease, () => {
    const row = f.engine.get("fixture", "selection")
    f.journal.write(
      "workflow",
      "selection",
      {
        ...row.value,
        assignments: row.value.assignments.map((a) =>
          a.role === "review" ? { ...a, personaId: "backend-engineer" } : a
        )
      },
      row.version
    )
  })
  expect(restarted.personaSelection("fixture", "implementation").ranked[0]).toMatchObject({
    observations: 0,
    accepted: 0
  })
})

// Actual engine import/admission controls, rather than a dedupe-helper-only fixture.
describe("authenticated material evidence at research and planner boundaries", () => {
  const sha = (content: string) => createHash("sha256").update(content).digest("hex")
  it("rejects forged assertions atomically and suppresses equivalent representations after restart", () => {
    const f = fixture()
    f.admit("resolved", { problem: "same material" })
    f.engine.cancel(f.lease, "resolved", "authoritative reversal")
    // A fresh resolution is newer than the reversal. Terminal admitted records are
    // sufficient historical resolutions; capacity is freed by cancellation.
    f.admit("latest", { problem: "same material" })
    f.journal.transaction(f.lease, () => {
      const row = f.engine.get(f.lease.projectId, "latest")
      f.journal.write("workflow", "latest", { ...row.value, phase: "published" }, row.version)
    })
    const engine = new T3WorkflowEngine(f.journal, f.policy, f.personas, Date.now, f.candidatePolicy)
    const correct = {
      "code.ts": sha("export const n = 1\n"),
      "SKILL.md": sha("Read committed source and retain evidence.\n")
    }
    for (const [i, fields] of [
      {},
      { evidenceHashes: {} },
      { evidenceHashes: correct },
      { evidenceHashes: { "SKILL.md": correct["SKILL.md"], "code.ts": correct["code.ts"] } },
      { inspectedPaths: ["code.ts"], evidenceHashes: { "code.ts": correct["code.ts"] } }
    ].entries()) {
      const id = `equivalent-${i}`
      const planner = f.proposal(id, { problem: "same material", ...fields })
      const before = engine.get(f.lease.projectId, id)
      expect(() => engine.plan(f.lease, id, planner, "admit", "same evidence", f.source.digest)).toThrow("Duplicate")
      expect(engine.get(f.lease.projectId, id)).toEqual(before)
      expect(f.journal.read(f.lease.projectId, "dedupe-decision", id)).toBeNull()
      expect(before.value.materialEvidence!.digest).toBe(
        engine.get(f.lease.projectId, "latest").value.materialEvidence!.digest
      )
    }
    engine.startResearch(f.lease, "forged", "backend-engineer", f.source)
    const assignment = f.completed("forged", "research")
    const before = engine.get(f.lease.projectId, "forged")
    expect(() =>
      engine.completeResearch(f.lease, "forged", assignment, {
        proposal: {
          ...engine.get(f.lease.projectId, "latest").value.proposal!,
          evidenceHashes: { "code.ts": "a".repeat(64) }
        }
      })
    ).toThrow("committed bytes")
    expect(engine.get(f.lease.projectId, "forged")).toEqual(before)
  })

  it("reopens genuine material changes but not unrelated commits, and derives legacy history independently", () => {
    const f = fixture()
    f.admit("old", { problem: "material" })
    f.journal.transaction(f.lease, () => {
      const row = f.engine.get(f.lease.projectId, "old")
      const value = { ...row.value, phase: "published" as const }
      delete value.materialEvidence // Pre-canonical history: derive from captured bytes.
      f.journal.write("workflow", "old", value, row.version)
    })
    const next = (id: string) => {
      const source = captureT3Source(f.repository)
      f.engine.startResearch(f.lease, id, "backend-engineer", source)
      f.engine.completeResearch(f.lease, id, f.completed(id, "research"), {
        proposal: { ...f.engine.get(f.lease.projectId, "old").value.proposal!, inspectedPaths: ["code.ts"] }
      })
      return { source, planner: f.completed(id, "planner") }
    }
    writeFileSync(join(f.repository, "unrelated.txt"), "unrelated\n")
    f.git("add", ".")
    f.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "unrelated")
    const unchanged = next("unchanged")
    expect(() =>
      f.engine.plan(f.lease, "unchanged", unchanged.planner, "admit", "same", unchanged.source.digest)
    ).toThrow("Duplicate")
    writeFileSync(join(f.repository, "code.ts"), "export const n = 2\n")
    f.git("add", ".")
    f.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "material")
    const changed = next("changed")
    f.engine.plan(f.lease, "changed", changed.planner, "admit", "new committed bytes", changed.source.digest)
    expect(f.journal.read(f.lease.projectId, "dedupe-decision", "changed")?.value).toMatchObject({
      suppress: false,
      reason: "changed_evidence_or_reversed_resolution"
    })
  })

  it("keeps authenticated overrides expiring and honors the newest reversal", () => {
    const f = fixture()
    f.admit("old", { problem: "same" })
    const planner = f.proposal("override", { problem: "same" })
    let now = Date.now()
    const engine = new T3WorkflowEngine(f.journal, f.policy, f.personas, () => now, f.candidatePolicy)
    engine.allowDuplicate(f.lease, "override", now + 100, (binding) => ({
      binding,
      operatorId: "human",
      rationale: "fixture"
    }))
    now += 101
    expect(() => engine.plan(f.lease, "override", planner, "admit", "expired", f.source.digest)).toThrow("Duplicate")
    engine.cancel(f.lease, "old", "newest authoritative reversal")
    engine.plan(f.lease, "override", planner, "admit", "reversal", f.source.digest)
    expect(engine.get(f.lease.projectId, "override").value.admitted).toBe(true)
  })
})

it("authenticates planner material outside the writer lock and rejects stale preflight and expiry", () => {
  const f = fixture()
  const planner = f.proposal("preflight")
  const before = f.engine.get(f.lease.projectId, "preflight")
  const other = new T3Journal(f.path)
  cleanups.push(() => other.close())
  const original = sourceModule.hashT3SourceFile
  const spy = vi.spyOn(sourceModule, "hashT3SourceFile").mockImplementationOnce((source, path) => {
    // A second connection can take the writer lock during committed blob reads.
    other.db.exec("BEGIN IMMEDIATE")
    other.db
      .prepare("INSERT INTO records(project,kind,id,version,data) VALUES(?,?,?,?,?)")
      .run(f.lease.projectId, "preflight-control", "changed", 1, "{}")
    other.db.exec("COMMIT")
    return original(source, path)
  })
  expect(() => f.engine.plan(f.lease, "preflight", planner, "admit", "stale read set", f.source.digest)).toThrow(
    "changed during material evidence preflight"
  )
  expect(f.engine.get(f.lease.projectId, "preflight")).toEqual(before)
  spy.mockRestore()
  const expired = new T3WorkflowEngine(f.journal, f.policy, f.personas, () => f.policy.deadline + 1, f.candidatePolicy)
  expect(() => expired.plan(f.lease, "preflight", planner, "admit", "expired", f.source.digest)).toThrow("time budget")
  expect(f.engine.get(f.lease.projectId, "preflight")).toEqual(before)
})
