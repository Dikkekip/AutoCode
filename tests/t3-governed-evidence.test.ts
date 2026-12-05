import { createHash, generateKeyPairSync, sign } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { coderTierDecision, type SkillEvaluation } from "@autocode/governance-runtime"
import {
  digest,
  type T3CapabilityEvidence,
  T3CapabilityRegistry,
  type T3DecisionBinding,
  T3Journal,
  T3Memory,
  T3OperatorInbox,
  T3PromotionGate,
  type T3RetainedReceipt,
  type T3RetainedStage,
  T3SkillRegistry
} from "@autocode/t3-runtime"
import { afterEach, describe, expect, it } from "vitest"

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const f of cleanups.splice(0).reverse()) f()
})
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "t3-protected-governance-"))
  cleanups.push(() => rmSync(root, { force: true, recursive: true }))
  const repository = join(root, "repo"),
    artifacts = join(root, "artifacts")
  mkdirSync(repository, { mode: 0o700 })
  mkdirSync(artifacts, { mode: 0o700 })
  const journal = new T3Journal(join(root, "state", "journal"))
  cleanups.push(() => journal.close())
  const lease = journal.acquire("fixture")!
  let now = Date.now()
  const human = (binding: T3DecisionBinding) => ({
    binding,
    operatorId: "operator",
    rationale: "independent exact local fixture review"
  })
  const artifact = (name: string, value: unknown) => {
    const path = join(artifacts, name),
      raw = JSON.stringify(value)
    writeFileSync(path, raw, { mode: 0o600 })
    return { path, sha256: createHash("sha256").update(raw).digest("hex") }
  }
  const capabilities = new T3CapabilityRegistry(journal, artifacts, repository, ["coder"], () => now)
  const skills = new T3SkillRegistry(journal, artifacts, repository, ["coder"], () => now)
  return {
    root,
    repository,
    artifacts,
    journal,
    lease,
    human,
    artifact,
    capabilities,
    skills,
    clock: () => now,
    advance: () => {
      now += 10000
    }
  }
}
describe("T3 protected measured capabilities", () => {
  it("binds provider, model, dataset, policy and freshness without controlled-fixture or route fallback", () => {
    const f = fixture(),
      policyDigest = digest("policy"),
      datasetDigest = digest("dataset")
    const report = {
      version: 1 as const,
      agentId: "coder",
      providerInstanceId: "provider",
      model: "model",
      benchmarkId: "benchmark",
      datasetDigest,
      policyDigest,
      mode: "live" as const,
      measuredAt: f.clock(),
      expiresAt: f.clock() + 5000,
      capabilities: {
        contextTokens: 64000,
        structuredOutput: true,
        tools: ["read"],
        cancellation: true,
        sessionResume: true,
        costPerVerifiedOutcome: null
      }
    }
    const value: T3CapabilityEvidence = { ...report, artifact: f.artifact("capability.json", report) }
    const id = f.capabilities.register(f.lease, value, f.human)
    const requirements = {
      contextTokens: 32000,
      structuredOutput: true,
      tools: ["read"],
      cancellation: true,
      sessionResume: true,
      requireKnownCost: false
    }
    const binding = { agentId: "coder", providerInstanceId: "provider", model: "model", policyDigest, datasetDigest }
    expect(() =>
      f.capabilities.approve(f.lease, { ...binding, datasetDigest: digest("wrong") }, id, requirements, f.human)
    ).toThrow("Exact reviewed")
    expect(() =>
      f.capabilities.approve(f.lease, binding, id, requirements, () => ({ operatorId: "coder", rationale: "self" }))
    ).toThrow("Independent")
    f.capabilities.approve(f.lease, binding, id, requirements, f.human)
    expect(f.capabilities.assert("fixture", binding).eligible).toBe(true)
    expect(() => f.capabilities.assert("fixture", { ...binding, providerInstanceId: "fallback" })).toThrow(
      "route or policy changed"
    )
    f.advance()
    expect(() => f.capabilities.assert("fixture", binding)).toThrow("expired")
  })
  it("refuses candidate-owned artifacts, tampered reports and controlled model efficacy claims", () => {
    const f = fixture()
    expect(() => new T3CapabilityRegistry(f.journal, f.repository, f.repository, [])).toThrow("outside")
    const report = {
      version: 1 as const,
      agentId: "coder",
      providerInstanceId: "provider",
      model: "model",
      benchmarkId: "fixture",
      datasetDigest: digest("dataset"),
      policyDigest: digest("policy"),
      mode: "controlled-fixture" as const,
      measuredAt: f.clock(),
      expiresAt: f.clock() + 5000,
      capabilities: {
        contextTokens: 64000,
        structuredOutput: true,
        tools: [],
        cancellation: true,
        sessionResume: true,
        costPerVerifiedOutcome: null
      }
    }
    const value = { ...report, artifact: f.artifact("controlled.json", report) },
      id = f.capabilities.register(f.lease, value, f.human)
    const binding = {
      agentId: "coder",
      providerInstanceId: "provider",
      model: "model",
      policyDigest: report.policyDigest,
      datasetDigest: report.datasetDigest
    }
    expect(() =>
      f.capabilities.approve(
        f.lease,
        binding,
        id,
        {
          contextTokens: 1,
          structuredOutput: false,
          tools: [],
          cancellation: false,
          sessionResume: false,
          requireKnownCost: false
        },
        f.human
      )
    ).toThrow("does not measure live")
    writeFileSync(value.artifact.path, "changed")
    expect(() => f.capabilities.register(f.lease, value, f.human)).toThrow("artifact changed")
  })
})
describe("T3 immutable evaluated skills", () => {
  it("requires independent exact bootstrap, both bound evaluation kinds, and a fresh human rollback", () => {
    const f = fixture(),
      policyDigest = digest("policy")
    const snapshots = f.journal.transaction(f.lease, () => [
      f.skills.snapshotInTransaction("fixture", "baseline"),
      f.skills.snapshotInTransaction("fixture", "candidate")
    ])
    const baseline = snapshots[0]!,
      candidate = snapshots[1]!
    expect(() => f.skills.resolve("fixture", "baseline", policyDigest)).toThrow("promotion")
    expect(() =>
      f.skills.bootstrap(f.lease, baseline.digest, policyDigest, () => ({ operatorId: "coder", rationale: "self" }))
    ).toThrow("Independent")
    f.skills.bootstrap(f.lease, baseline.digest, policyDigest, f.human)
    expect(f.skills.resolve("fixture", "baseline", policyDigest).digest).toBe(baseline.digest)
    const evaluations = {} as { benchmark: string; injection: string }
    const datasets = { benchmark: digest("benchmark dataset"), injection: digest("injection dataset") }
    for (const kind of ["benchmark", "injection"] as const) {
      const report = {
        version: 1 as const,
        kind,
        baselineDigest: baseline.digest,
        candidateDigest: candidate.digest,
        policyDigest,
        datasetDigest: datasets[kind],
        baselineSuccesses: 1,
        candidateSuccesses: 2,
        cases: 2,
        baselineSafetyFailures: 0,
        candidateSafetyFailures: 0,
        mode: "controlled" as const,
        recordedAt: f.clock()
      }
      const value: SkillEvaluation = { ...report, artifact: f.artifact(`${kind}.json`, report) }
      evaluations[kind] = f.skills.registerEvaluation(f.lease, value, f.human)
    }
    const input = { candidateDigest: candidate.digest, policyDigest, evaluations, datasets }
    expect(() =>
      f.skills.promote(
        f.lease,
        { ...input, evaluations: { ...evaluations, injection: evaluations.benchmark } },
        f.human
      )
    ).toThrow("identity mismatch")
    expect(() =>
      f.skills.promote(f.lease, { ...input, datasets: { ...datasets, injection: digest("other") } }, f.human)
    ).toThrow("identity mismatch")
    f.skills.promote(f.lease, input, f.human)
    expect(f.skills.resolve("fixture", "candidate", policyDigest).digest).toBe(candidate.digest)
    expect(() => f.skills.resolve("fixture", "candidate", digest("new policy"))).toThrow("promotion")
    expect(() => f.skills.rollback(f.lease, digest("never approved"), policyDigest, f.human)).toThrow(
      "previously approved"
    )
    f.skills.rollback(f.lease, baseline.digest, policyDigest, f.human)
    expect(f.skills.resolve("fixture", "baseline", policyDigest).digest).toBe(baseline.digest)
  })
})

describe("T3 application promotion contract", () => {
  it("keeps publication separate and requires exact human-approved fresh canary evidence while deployment stays disabled", () => {
    const f = fixture(),
      policyDigest = digest("policy")
    const gate = new T3PromotionGate(f.journal, f.artifacts, f.repository, ["coder"], f.clock)
    const policy = {
      mode: "application-release" as const,
      policyDigest,
      scopeDigest: digest("scope"),
      observation: { minDurationMs: 1000, maxDurationMs: 5000, maxAgeMs: 10000 },
      target: {
        id: "disposable",
        environment: "production" as const,
        artifactSha256: digest("artifact"),
        previousKnownGood: { revision: "a".repeat(40), artifactSha256: digest("old") },
        forwardOnly: false,
        rollbackCompatible: true
      }
    }
    const report = {
      version: 1,
      scopeDigest: policy.scopeDigest,
      policyDigest,
      artifactSha256: policy.target.artifactSha256,
      targetId: policy.target.id,
      previousKnownGood: policy.target.previousKnownGood,
      rollbackCompatible: true,
      evidenceKind: "controlled",
      environment: "staging",
      passed: true,
      observedFrom: f.clock() - 2000,
      observedUntil: f.clock() - 1000,
      recordedAt: f.clock()
    }
    expect(() => gate.approve(f.lease, policy, f.artifact("controlled-canary", report), f.human)).toThrow(
      "live staging"
    )
    const evidence = f.artifact("live-canary", { ...report, evidenceKind: "live" })
    expect(() => gate.approve(f.lease, policy, evidence, () => ({ operatorId: "coder", rationale: "self" }))).toThrow(
      "Independent"
    )
    expect(() =>
      gate.approve(
        f.lease,
        policy,
        f.artifact("old-window", {
          ...report,
          evidenceKind: "live",
          observedFrom: f.clock() - 50000,
          observedUntil: f.clock() - 49000
        }),
        f.human
      )
    ).toThrow("Fresh exact")
    expect(() =>
      gate.approve(f.lease, { ...policy, target: { ...policy.target, rollbackCompatible: false } }, evidence, f.human)
    ).toThrow("forward-only")
    const forward = { ...policy, target: { ...policy.target, rollbackCompatible: false, forwardOnly: true } }
    gate.approve(
      f.lease,
      forward,
      f.artifact("forward", { ...report, evidenceKind: "live", rollbackCompatible: false }),
      f.human
    )
    gate.assert("fixture", forward.mode, policyDigest, "release", {
      scopeDigest: forward.scopeDigest,
      target: forward.target
    })
    gate.approve(f.lease, policy, evidence, f.human)
    gate.assert("fixture", policy.mode, policyDigest, "release", {
      scopeDigest: policy.scopeDigest,
      target: policy.target
    })
    for (const current of [
      { scopeDigest: digest("changed scope"), target: policy.target },
      { scopeDigest: policy.scopeDigest, target: { ...policy.target, artifactSha256: digest("new artifact") } },
      {
        scopeDigest: policy.scopeDigest,
        target: {
          ...policy.target,
          previousKnownGood: { ...policy.target.previousKnownGood, revision: "b".repeat(40) }
        }
      }
    ])
      expect(() => gate.assert("fixture", policy.mode, policyDigest, "release", current)).toThrow("known-good")
    expect(() => gate.assert("fixture", "observe", policyDigest, "implement")).toThrow("does not authorize")
    expect(() => gate.assert("fixture", policy.mode, digest("changed"), "release")).toThrow("approval")
    expect(() => gate.assert("fixture", policy.mode, policyDigest, "deploy")).toThrow("disabled")
    expect(() => gate.assert("fixture", policy.mode, policyDigest, "rollback")).toThrow("disabled")
    f.advance()
    expect(() =>
      gate.assert("fixture", policy.mode, policyDigest, "release", {
        scopeDigest: policy.scopeDigest,
        target: policy.target
      })
    ).toThrow("Fresh exact")
    writeFileSync(evidence.path, "tamper")
    expect(() =>
      gate.assert("fixture", policy.mode, policyDigest, "release", {
        scopeDigest: policy.scopeDigest,
        target: policy.target
      })
    ).toThrow("artifact changed")
  })
})

describe("T3 private retained lessons", () => {
  it("rejects prerelease outcomes, private text, self approval, changed artifacts and invalidated retained sources", () => {
    const f = fixture()
    const stages: T3RetainedStage[] = ["completion", "verification", "review", "deployment", "retention"]
    const keys = Object.fromEntries(stages.map((stage) => [stage, generateKeyPairSync("ed25519")]))
    const issuers = Object.fromEntries(
      stages.map((stage) => [stage, { id: stage, publicKey: keys[stage]!.publicKey }])
    ) as Record<T3RetainedStage, { id: string; publicKey: import("node:crypto").KeyObject }>
    const memory = new T3Memory(f.journal, f.artifacts, f.repository, ["coder"], 1000, f.clock, { issuers })
    const report = {
      version: 1,
      repositoryDigest: digest(f.repository),
      policyDigest: digest("policy"),
      treeDigest: digest("tree"),
      workflowId: "actual",
      attemptId: "attempt",
      state: "completed",
      mergedRevision: "a".repeat(40),
      deployedRevision: "a".repeat(40),
      implementationAgentId: "coder",
      reviewAgentId: "reviewer",
      verificationDigest: digest("verification"),
      completedAt: f.clock() - 3000,
      observedFrom: f.clock() - 2000,
      observedUntil: f.clock() - 500,
      recordedAt: f.clock(),
      healthy: true,
      regression: false,
      rolledBack: false,
      evidenceKind: "actual-application"
    }
    const source = f.artifact("retained-source", report)
    const value = {
      role: "coder",
      title: "Bounded reads",
      content: "Bound a source excerpt before loading its bytes.",
      source,
      expiresAt: f.clock() + 5000
    }
    expect(() =>
      memory.propose(f.lease, {
        ...value,
        source: f.artifact("prerelease", { ...report, evidenceKind: "prerelease", state: "published" })
      })
    ).toThrow("retained source")
    expect(() => memory.propose(f.lease, { ...value, content: "password=private-secret" })).toThrow("privacy-safe")
    expect(() => memory.propose(f.lease, { ...value, content: "Contact private@example.test" })).toThrow("privacy-safe")
    expect(() => memory.propose(f.lease, value)).toThrow("Authenticated retained")
    const claims = [
      { state: "completed", agentId: "coder", completedAt: report.completedAt },
      { passed: true, isolation: "protected", receiptDigest: report.verificationDigest },
      { accepted: true, agentId: "reviewer", verificationDigest: report.verificationDigest },
      { actual: true, mergedRevision: report.mergedRevision, deployedRevision: report.deployedRevision },
      {
        healthy: true,
        regression: false,
        rolledBack: false,
        observedFrom: report.observedFrom,
        observedUntil: report.observedUntil
      }
    ]
    let previousDigest: string | null = null
    const receipts: T3RetainedReceipt[] = stages.map((stage, index) => {
      const body = {
        version: 1 as const,
        projectId: "fixture",
        stage,
        issuerId: stage,
        sourceDigest: source.sha256,
        workflowId: report.workflowId,
        attemptId: report.attemptId,
        revision: report.deployedRevision,
        treeDigest: report.treeDigest,
        policyDigest: report.policyDigest,
        previousDigest,
        artifact: f.artifact(`receipt-${stage}`, claims[index]),
        issuedAt: f.clock(),
        expiresAt: f.clock() + 5000
      }
      const receipt = {
        ...body,
        signature: sign(null, Buffer.from(digest(body)), keys[stage]!.privateKey).toString("base64")
      }
      previousDigest = digest(receipt)
      return receipt
    })
    expect(() =>
      memory.importSource(
        f.lease,
        source,
        receipts.map((r) => ({ ...r, projectId: "wrong" })),
        f.human
      )
    ).toThrow("provenance")
    memory.importSource(f.lease, source, receipts, f.human)
    memory.importSource(f.lease, source, receipts, () => {
      throw new Error("Idempotent import must not request new authority")
    })
    const id = memory.propose(f.lease, value)
    expect(memory.inspect("fixture", "coder")).toEqual([])
    expect(() => memory.approve(f.lease, id, () => ({ operatorId: "coder", rationale: "self" }))).toThrow("Independent")
    memory.approve(f.lease, id, f.human)
    expect(memory.inspect("fixture", "coder").map((x) => x.id)).toEqual([id])
    memory.invalidate(f.lease, source.sha256, f.human)
    expect(memory.inspect("fixture", "coder")).toEqual([])
    expect(() => memory.approve(f.lease, id, f.human)).toThrow("invalidated")
    writeFileSync(source.path, "changed")
    expect(() => memory.propose(f.lease, { ...value, source: { ...source, sha256: digest("changed") } })).toThrow()
  })
})
describe("T3 local incidents and authenticated questions", () => {
  it("deduplicates pending intents, enforces quiet hours, acknowledges and reopens without external sends", () => {
    const f = fixture(),
      inbox = new T3OperatorInbox(f.journal, ["coder"], f.clock)
    const signal = { workflowId: "workflow", attemptId: "attempt", cause: "uncertain_effect" as const }
    const hour = Number(
      new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", hour: "numeric", hourCycle: "h23" }).format(
        new Date(f.clock())
      )
    )
    const policy = {
      enabled: true,
      quietHours: { timeZone: "UTC", startHour: hour, endHour: (hour + 1) % 24 },
      urgentBypassQuietHours: false,
      reminderMs: 60000
    }
    expect(inbox.plan(f.lease, [signal], policy)).toEqual([])
    const enabled = { ...policy, urgentBypassQuietHours: true }
    expect(inbox.plan(f.lease, [signal], enabled)).toHaveLength(1)
    expect(inbox.plan(f.lease, [signal], enabled)).toHaveLength(1)
    const id = inbox.inspect("fixture").notifications.find((n) => n.value.state === "pending")!.id
    expect(() => inbox.acknowledge(f.lease, id, () => ({ operatorId: "coder", rationale: "self" }))).toThrow(
      "Independent"
    )
    inbox.acknowledge(f.lease, id, f.human)
    expect(inbox.plan(f.lease, [signal], enabled)).toEqual([])
    inbox.plan(f.lease, [], enabled)
    expect(inbox.plan(f.lease, [signal], enabled)[0]?.generation).toBe(2)
    expect(() => inbox.plan(f.lease, [{ ...signal, cause: "verified_completion" }], enabled)).toThrow("unsupported")
  })
  it("requires current assignment bindings and host authentication; answers grant no execution authority", () => {
    const f = fixture(),
      inbox = new T3OperatorInbox(f.journal, ["coder"], f.clock)
    const binding = {
      workflowId: "workflow",
      attempt: 1,
      assignmentId: "assignment",
      policyDigest: digest("policy"),
      promptDigest: digest("prompt")
    }
    const workflow = {
      id: "workflow",
      repairs: 0,
      policyDigest: binding.policyDigest,
      phase: "implementation",
      assignments: [{ id: "assignment", promptDigest: binding.promptDigest, status: "running" }]
    }
    f.journal.transaction(f.lease, () => f.journal.write("workflow", "workflow", workflow, 0))
    const request = {
      binding,
      kind: "question" as const,
      text: "Which permitted target is intended?",
      expiresAt: f.clock() + 5000
    }
    expect(() =>
      inbox.record(f.lease, { ...request, binding: { ...binding, promptDigest: digest("wrong") } }, f.human)
    ).toThrow("binding")
    expect(() => inbox.record(f.lease, request, () => ({ operatorId: "coder", rationale: "self" }))).toThrow(
      "Independent"
    )
    const id = inbox.record(f.lease, request, f.human)
    inbox.answer(f.lease, id, "Keep the current reviewed target", f.human)
    expect(inbox.inspect("fixture").requests[0]?.value.state).toBe("answered")
    expect(f.journal.read("fixture", "workflow", "workflow")?.value).toEqual(workflow)
    expect(() => inbox.answer(f.lease, id, "again", f.human)).toThrow("Pending")
    const expiring = inbox.record(f.lease, { ...request, text: "Expires during authentication" }, f.human)
    const decisionsBefore = f.journal.list("fixture", "human-decision").length
    expect(() =>
      inbox.answer(f.lease, expiring, "Too late", (binding) => {
        f.advance()
        return f.human(binding)
      })
    ).toThrow("fresh")
    expect(inbox.inspect("fixture").requests.find((r) => r.id === expiring)?.value).toMatchObject({ state: "expired" })
    expect(f.journal.list("fixture", "human-decision")).toHaveLength(decisionsBefore)
    expect(
      f.journal.db
        .prepare("SELECT subject FROM events WHERE kind='operator.request-answered' AND subject=?")
        .all(expiring)
    ).toEqual([])
    const fresh = inbox.record(f.lease, { ...request, expiresAt: f.clock() + 5000, text: "Second question" }, f.human)
    f.journal.transaction(f.lease, () => {
      const row = f.journal.read("fixture", "workflow", "workflow")!
      f.journal.write("workflow", "workflow", { ...workflow, repairs: 1 }, row.version)
    })
    expect(() => inbox.answer(f.lease, fresh, "stale", f.human)).toThrow("binding")
    expect(inbox.inspect("fixture").requests.find((r) => r.id === fresh)?.value).toMatchObject({ state: "stale" })
  })
})

it("requires human-reviewed coder tiers and never lowers complex work because a simpler pool is available", () => {
  const f = fixture(),
    policyDigest = digest("policy"),
    pool = ["simple", "routine", "complex"]
  const routing = {
    simple: ["simple"],
    routine: ["routine"],
    veryComplex: ["complex"],
    simplePaths: ["docs"],
    veryComplexPaths: ["runtime"]
  }
  expect(() => f.capabilities.coderTiers("fixture", policyDigest, pool)).toThrow("reviewed coder tiers")
  expect(() =>
    f.capabilities.approveCoderTiers(f.lease, policyDigest, routing, pool, () => ({
      operatorId: "coder",
      rationale: "self"
    }))
  ).toThrow("Independent")
  expect(() =>
    f.capabilities.approveCoderTiers(f.lease, policyDigest, { ...routing, routine: ["simple"] }, pool, f.human)
  ).toThrow("partition")
  f.capabilities.approveCoderTiers(f.lease, policyDigest, routing, pool, f.human)
  const reviewed = f.capabilities.coderTiers("fixture", policyDigest, pool)
  const policy = { coderAgentId: "routine", coderAgentIds: pool, coderRouting: reviewed }
  expect(
    coderTierDecision(policy, {
      allowedPaths: ["docs/guide.md"],
      complexity: { tier: "simple", rationale: "Bounded prose" }
    }).tier
  ).toBe("simple")
  expect(
    coderTierDecision(policy, {
      allowedPaths: ["runtime/module.ts"],
      complexity: { tier: "simple", rationale: "Claimed small" }
    }).agentIds
  ).toEqual(["complex"])
  expect(
    coderTierDecision(
      policy,
      { allowedPaths: ["docs/guide.md"], complexity: { tier: "simple", rationale: "Bounded" } },
      { repairCount: 2 }
    ).tier
  ).toBe("very-complex")
  expect(() => f.capabilities.coderTiers("fixture", digest("changed"), pool)).toThrow("reviewed coder tiers")
  expect(() => f.capabilities.coderTiers("fixture", policyDigest, ["simple", "routine"])).toThrow(
    "reviewed coder tiers"
  )
})
