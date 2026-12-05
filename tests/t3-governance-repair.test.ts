import { createHash } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { decideResolutionDuplicate, evidencePersonaSelection } from "@autocode/governance-runtime"
import {
  approveT3DispatchPolicy,
  digest,
  retainT3GovernanceSnapshot,
  reviewedT3DispatchPolicy,
  T3BudgetLedger,
  type T3DecisionBinding,
  T3Journal,
  T3UsageImporter,
  t3OutcomeReport
} from "@autocode/t3-runtime"
import { afterEach, expect, it } from "vitest"

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "t3-repair-"))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const repository = join(root, "repo"),
    artifacts = join(root, "artifacts")
  mkdirSync(repository, { mode: 0o700 })
  mkdirSync(artifacts, { mode: 0o700 })
  let now = Date.now()
  const journal = new T3Journal(join(root, "journal"), () => now)
  cleanups.push(() => journal.close())
  const lease = journal.acquire("project", 300000)!
  const human = (binding: T3DecisionBinding) => ({
    binding,
    operatorId: "operator",
    rationale: "Independent controlled test"
  })
  const policy = {
    version: 1 as const,
    policyDigest: digest("policy"),
    mode: "compatibility" as const,
    rationale: "Explicit reviewed compatibility"
  }
  return {
    root,
    repository,
    artifacts,
    journal,
    lease,
    human,
    policy,
    clock: () => now,
    advance: () => {
      now += 60001
    }
  }
}
it("binds authenticated decisions to exact payload, action, project, policy, source, state and nonce", () => {
  const f = fixture()
  let retained: ReturnType<typeof f.human> | undefined
  approveT3DispatchPolicy(
    f.journal,
    f.lease,
    f.policy,
    [],
    (binding) => {
      retained = f.human(binding)
      return retained
    },
    f.clock
  )
  expect(reviewedT3DispatchPolicy(f.journal, "project", f.policy.policyDigest)).toEqual(f.policy)
  for (const field of [
    "action",
    "projectId",
    "sourceDigest",
    "policyDigest",
    "payloadDigest",
    "stateDigest",
    "replayId"
  ] as const) {
    expect(() =>
      approveT3DispatchPolicy(
        f.journal,
        f.lease,
        f.policy,
        [],
        (binding) => f.human({ ...binding, [field]: "wrong" }),
        f.clock
      )
    ).toThrow("replay-bound")
  }
  expect(() => approveT3DispatchPolicy(f.journal, f.lease, f.policy, [], () => retained, f.clock)).toThrow(
    "replay-bound"
  )
  expect(() =>
    approveT3DispatchPolicy(
      f.journal,
      f.lease,
      f.policy,
      [],
      (binding) => {
        f.advance()
        return f.human(binding)
      },
      f.clock
    )
  ).toThrow("replay-bound")
  expect(f.journal.list("project", "human-decision")).toHaveLength(1)
})
it("authenticates outside the SQLite write lock and rejects concurrently changed or nested state", () => {
  const f = fixture(),
    other = new T3Journal(f.journal.path, f.clock)
  cleanups.push(() => other.close())
  expect(() =>
    approveT3DispatchPolicy(
      f.journal,
      f.lease,
      f.policy,
      [],
      (binding) => {
        // The authenticated host can independently write while the decision is pending.
        other.db.exec("BEGIN IMMEDIATE")
        other.db
          .prepare("INSERT INTO records(project,kind,id,version,data) VALUES(?,?,?,?,?)")
          .run("project", "control", "project", 1, JSON.stringify({ mode: "paused" }))
        other.db.exec("COMMIT")
        return f.human(binding)
      },
      f.clock
    )
  ).toThrow("changed during preflight")
  expect(f.journal.read("project", "dispatch-policy", "project")).toBeNull()
  expect(f.journal.list("project", "human-decision")).toEqual([])
  let called = false
  expect(() =>
    f.journal.transaction(f.lease, () =>
      approveT3DispatchPolicy(
        f.journal,
        f.lease,
        f.policy,
        [],
        (binding) => {
          called = true
          return f.human(binding)
        },
        f.clock
      )
    )
  ).toThrow("no open")
  expect(called).toBe(false)
  const original = structuredClone(f.policy)
  approveT3DispatchPolicy(
    f.journal,
    f.lease,
    f.policy,
    [],
    (binding) => {
      f.policy.rationale = "Changed by callback"
      return f.human(binding)
    },
    f.clock
  )
  expect(reviewedT3DispatchPolicy(f.journal, "project", f.policy.policyDigest)).toEqual(original)
})
it("uses independent outcome evidence and bounded exploration without changing eligibility", () => {
  const candidates = [
    { id: "accepted", weight: 1, dispatches: 10, observations: 8, accepted: 8 },
    { id: "rejected", weight: 1, dispatches: 10, observations: 8, accepted: 0 }
  ]
  expect(evidencePersonaSelection(candidates).personaId).toBe("accepted")
  expect(
    evidencePersonaSelection([...candidates, { id: "explore", weight: 1, dispatches: 0, observations: 0, accepted: 0 }])
  ).toMatchObject({ personaId: "explore", exploration: true })
  expect(evidencePersonaSelection([candidates[1]!]).personaId).toBe("rejected")
  expect(() => evidencePersonaSelection([{ ...candidates[0]!, accepted: 9 }])).toThrow("Invalid")
  const row = { id: "old", identity: "problem", evidenceDigest: "same", resolved: true, reversed: false }
  expect(decideResolutionDuplicate("problem", "same", [{ ...row, id: "latest", reversed: true }, row])).toMatchObject({
    suppress: false,
    reason: "changed_evidence_or_reversed_resolution"
  })
})
it("retains complete large immutable snapshots including effects and publication reservations", () => {
  const f = fixture()
  const snapshot = {
    workflows: Array.from({ length: 600 }, (_, id) => ({ id, proposal: { problem: "é".repeat(1000) } })),
    effects: Array.from({ length: 2100 }, (_, id) => ({ id, status: "uncertain" })),
    publicationReservations: [{ id: "held" }]
  }
  const retained = retainT3GovernanceSnapshot(f.journal.path, snapshot) as {
    complete: boolean
    path: string
    sha256: string
    counts: unknown
  }
  expect(retained).toMatchObject({
    complete: true,
    counts: { workflows: 600, effects: 2100, publicationReservations: 1 }
  })
  const raw = readFileSync(retained.path)
  expect(createHash("sha256").update(raw).digest("hex")).toBe(retained.sha256)
  expect(JSON.parse(raw.toString("utf8"))).toEqual(snapshot)
  expect(retainT3GovernanceSnapshot(f.journal.path, snapshot)).toEqual(retained)
  chmodSync(retained.path, 0o600)
  writeFileSync(retained.path, "changed")
  chmodSync(retained.path, 0o400)
  expect(() => retainT3GovernanceSnapshot(f.journal.path, snapshot)).toThrow("identity changed")
})
it("imports exact protected terminal usage, preserves unknown units, reports observations, and rejects conflicting replay", () => {
  const f = fixture(),
    limits = { tokens: 100, timeMs: 1000, currency: 10, actions: 10 }
  const ledger = new T3BudgetLedger(
    f.journal,
    {
      version: 1,
      limits: { project: limits, day: limits, workflow: limits, attempt: limits },
      safetyReserve: {},
      unknownUsage: "hold"
    },
    f.clock
  )
  const importer = new T3UsageImporter(ledger, f.artifacts, f.repository, ["coder"], f.clock)
  const assignment = {
    id: "assignment",
    role: "implementation",
    providerInstanceId: "provider",
    model: "model",
    revision: "a".repeat(40),
    status: "completed"
  }
  f.journal.transaction(f.lease, () => {
    f.journal.write(
      "workflow",
      "workflow",
      { source: { digest: digest("source") }, policyDigest: f.policy.policyDigest, assignments: [assignment] },
      0
    )
    f.journal.event("t3.workflow.admitted", "workflow", {})
    ledger.reserveInTransaction("project", {
      id: assignment.id,
      workflowId: "workflow",
      attempt: 1,
      purpose: "implementation",
      amount: { tokens: 10, timeMs: 100, currency: 1, actions: 1 }
    })
  })
  ledger.settle(f.lease, assignment.id, null)
  const report = {
    version: 1,
    projectId: "project",
    reservationId: assignment.id,
    assignmentId: assignment.id,
    workflowId: "workflow",
    attempt: 1,
    providerInstanceId: "provider",
    model: "model",
    revision: assignment.revision,
    policyDigest: f.policy.policyDigest,
    measuredAt: f.clock(),
    actual: { tokens: 8 }
  }
  let ordinal = 0
  const artifact = (value: unknown) => {
    const path = join(f.artifacts, `usage-${ordinal++}`),
      raw = JSON.stringify(value)
    writeFileSync(path, raw, { mode: 0o600 })
    return { path, sha256: createHash("sha256").update(raw).digest("hex") }
  }
  for (const field of [
    "projectId",
    "reservationId",
    "assignmentId",
    "workflowId",
    "attempt",
    "providerInstanceId",
    "model",
    "revision",
    "policyDigest"
  ]) {
    expect(() => importer.import(f.lease, artifact({ ...report, [field]: "wrong" }), f.human)).toThrow("binding")
  }
  const partial = artifact(report)
  expect(importer.import(f.lease, partial, f.human).state).toBe("unknown")
  expect(importer.import(f.lease, partial, f.human).actual).toEqual({ tokens: 8 })
  const window = { from: f.clock() - 1, to: f.clock() + 1, asOf: f.clock() + 1 }
  expect(t3OutcomeReport(f.journal, "project", window).workflows[0]).toMatchObject({
    usage: "partial",
    cost: null,
    actual: { tokens: 8, currency: null }
  })
  expect(ledger.explain("project").windows[0]!.value.reserved.currency).toBe(1)
  const complete = artifact({ ...report, actual: { tokens: 8, timeMs: 90, currency: 0.5, actions: 1 } })
  expect(importer.import(f.lease, complete, f.human).state).toBe("settled")
  expect(t3OutcomeReport(f.journal, "project", window)).toMatchObject({
    denominators: { costKnown: 1, usageKnown: 1 },
    workflows: [{ usage: "actual", cost: 0.5, actual: { tokens: 8, timeMs: 90, currency: 0.5, actions: 1 } }]
  })
  expect(() => importer.import(f.lease, artifact({ ...report, actual: { tokens: 9 } }), f.human)).toThrow(
    "cannot change"
  )
  expect(t3OutcomeReport(f.journal, "other", window).workflows).toEqual([])
  expect(
    t3OutcomeReport(f.journal, "project", { ...window, from: f.clock() + 1, to: f.clock() + 2, asOf: f.clock() + 2 })
      .workflows
  ).toEqual([])
})
