import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { acknowledgeLocalIncident } from "../packages/t3-runtime/src/host-events.js"
import { T3Journal } from "../packages/t3-runtime/src/journal.js"
import { digest } from "../packages/t3-runtime/src/personas.js"
import {
  publicationOperations,
  publicationReservations,
  T3_PORT_POLICY,
  type T3PublicationIdentity,
  type T3PublicationReservation
} from "../packages/t3-runtime/src/publication.js"
import {
  applyReviewedRecoveryPlan,
  buildT3RecoveryPlan,
  inspectT3Snapshot,
  type T3RecoveryAction
} from "../packages/t3-runtime/src/recovery.js"

const cleanup: Array<() => void> = []
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose()
})

const secret = "private fixture prose"
const receipt = { taskId: "task-observed" }
const baseActions = [
  {
    target: "effect",
    id: "effect-1",
    disposition: "reconcile-confirmed",
    evidenceDigest: digest(receipt),
    result: receipt
  },
  { target: "effect", id: "effect-2", disposition: "retain" }
] as const satisfies readonly T3RecoveryAction[]

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "t3-recovery-"))
  const journal = new T3Journal(join(dir, "journal.sqlite"))
  cleanup.push(() => {
    journal.close()
    rmSync(dir, { force: true, recursive: true })
  })
  const projectId = "project"
  const lease = journal.acquire(projectId)!
  const revision = "a".repeat(40)
  const base = {
    projectId,
    workflowId: "workflow-1",
    revision,
    treeDigest: digest("tree"),
    scope: ["code.ts"],
    estimatedTokens: 500,
    workflowPolicyDigest: digest("workflow"),
    publicationPolicyDigest: digest(T3_PORT_POLICY),
    exportPolicyDigest: digest("export"),
    evidenceDigest: digest("evidence"),
    repository: T3_PORT_POLICY.repository,
    branch: T3_PORT_POLICY.branch,
    tag: "v0.2.0-t3.1",
    title: "Fixture release",
    notes: `${revision} ${secret}`,
    assets: ["app.tgz", "checksums.txt", "verify.json"].map((name) => ({ name, sha256: digest(name), size: 1 }))
  } satisfies Omit<T3PublicationIdentity, "operations">
  const identity = { ...base, operations: publicationOperations(base) }
  const reservation = {
    identity,
    planDigest: digest(identity),
    state: "open",
    sendsDisabled: false,
    senders: {},
    dispositions: {},
    observation: null
  } satisfies T3PublicationReservation
  journal.transaction(lease, () => {
    journal.write("control", "project", { mode: "paused", reason: secret }, 0)
    journal.write(
      "workflow",
      base.workflowId,
      {
        id: base.workflowId,
        phase: "release",
        board: "PR approved",
        policyDigest: base.workflowPolicyDigest,
        proposal: { scope: base.scope, estimatedTokens: base.estimatedTokens },
        candidate: { revision, treeDigest: base.treeDigest },
        assignments: [{ id: "assignment-1", taskId: "task-1", role: "release", status: "running" }]
      },
      0
    )
    journal.write("publication", reservation.planDigest, reservation, 0)
    journal.write(
      "operator-incident",
      "incident-1",
      {
        active: true,
        generation: 1,
        workflowId: base.workflowId,
        attemptId: "attempt-1",
        cause: "fixture",
        openedAt: 1000,
        summary: secret
      },
      0
    )
  })
  acknowledgeLocalIncident(journal, lease, {
    incidentId: "incident-1",
    generation: 1,
    operatorId: "alice",
    note: secret
  })
  for (const id of ["effect-1", "effect-2"]) {
    journal.reserveEffect(lease, id, "host_notification", { prompt: secret })
    journal.markEffect(lease, id, "prepared", "uncertain")
  }
  return { journal, lease, projectId, reservation }
}

function events(journal: T3Journal) {
  return journal.db.prepare("SELECT sequence,kind,subject,data FROM events ORDER BY sequence").all()
}

describe("T3 reviewed recovery", () => {
  it("produces a deterministic sanitized snapshot without a lease or writes", () => {
    const { journal, lease, projectId, reservation } = fixture()
    journal.release(lease)
    const changes = () => journal.db.prepare("SELECT total_changes() AS total").get()
    const before = changes()
    const { snapshotDigest, ...snapshot } = inspectT3Snapshot(journal, projectId)
    expect(snapshotDigest).toBe(digest(snapshot))
    expect(inspectT3Snapshot(journal, projectId)).toEqual({ ...snapshot, snapshotDigest })
    expect(changes()).toEqual(before)
    expect(snapshot).toMatchObject({
      control: { mode: "paused", paused: true, frozen: false },
      workflows: { total: 1, byPhase: { release: 1 }, byBoard: { "PR approved": 1 } },
      activeAssignments: [{ workflowId: "workflow-1", id: "assignment-1", taskId: "task-1" }],
      uncertainEffects: [{ id: "effect-1" }, { id: "effect-2" }],
      publicationReservations: [{ id: reservation.planDigest, state: "open" }],
      incidents: [{ id: "incident-1" }],
      acknowledgments: [{ incidentId: "incident-1", generation: 1 }]
    })
    expect(JSON.stringify(snapshot)).not.toContain(secret)
  })

  it("requires an explicit disposition for every uncertain effect", () => {
    const { journal, projectId } = fixture()
    expect(() => buildT3RecoveryPlan(journal, projectId, [baseActions[0]])).toThrow("Every uncertain effect")
    expect(() =>
      buildT3RecoveryPlan(journal, projectId, [
        ...baseActions,
        { target: "publication", id: "missing", disposition: "retain" }
      ])
    ).toThrow("existing")
    expect(() => buildT3RecoveryPlan(journal, projectId, [...baseActions, baseActions[0]])).toThrow("exactly one")
    expect(buildT3RecoveryPlan(journal, projectId, baseActions)).toEqual(
      buildT3RecoveryPlan(journal, projectId, [...baseActions].reverse())
    )
  })

  it("reconciles a reviewed result atomically and retains unresolved effects and open reservations", () => {
    const f = fixture()
    const plan = buildT3RecoveryPlan(
      f.journal,
      f.projectId,
      [
        ...baseActions,
        {
          target: "publication",
          id: f.reservation.planDigest,
          disposition: "reconcile-confirmed",
          evidenceDigest: digest("observation")
        }
      ],
      "alice"
    )
    applyReviewedRecoveryPlan(f.journal, f.lease, plan, { reviewerId: "bob", planDigest: plan.planDigest })
    expect(f.journal.effect("effect-1")).toMatchObject({
      status: "confirmed",
      arguments: { prompt: secret },
      result: receipt
    })
    expect(f.journal.effect("effect-2")?.status).toBe("uncertain")
    expect(publicationReservations(f.journal, f.projectId)).toEqual([{ ...f.reservation, sendsDisabled: true }])
    expect(events(f.journal).filter((event) => event.kind === "recovery.disposition")).toHaveLength(3)
    expect(events(f.journal).at(-1)).toMatchObject({ kind: "recovery.applied", subject: plan.planDigest })
    expect(() =>
      applyReviewedRecoveryPlan(f.journal, f.lease, plan, { reviewerId: "bob", planDigest: plan.planDigest })
    ).toThrow("state changed")
  })

  it("rejects state drift, mismatched review digests, same-actor review and plan tampering without writes", () => {
    const f = fixture()
    const plan = buildT3RecoveryPlan(f.journal, f.projectId, baseActions, "alice")
    const review = { reviewerId: "bob", planDigest: plan.planDigest }
    const before = events(f.journal)
    expect(() =>
      applyReviewedRecoveryPlan(f.journal, f.lease, plan, { ...review, planDigest: digest("other") })
    ).toThrow("independent review")
    expect(() => applyReviewedRecoveryPlan(f.journal, f.lease, plan, { ...review, reviewerId: "ALICE" })).toThrow(
      "independent review"
    )
    expect(() => applyReviewedRecoveryPlan(f.journal, f.lease, { ...plan, actions: [baseActions[1]] }, review)).toThrow(
      "digest mismatch"
    )
    expect(events(f.journal)).toEqual(before)
    f.journal.transaction(f.lease, () =>
      f.journal.write("control", "project", { mode: "paused", reason: "changed" }, 1)
    )
    const drifted = events(f.journal)
    expect(() => applyReviewedRecoveryPlan(f.journal, f.lease, plan, review)).toThrow("state changed")
    expect(events(f.journal)).toEqual(drifted)
    expect(f.journal.effect("effect-1")?.status).toBe("uncertain")
  })

  it("retains the original effect and records explicit reconciliation of absence", () => {
    const f = fixture()
    const plan = buildT3RecoveryPlan(f.journal, f.projectId, [
      { target: "effect", id: "effect-1", disposition: "reconcile-absent", evidenceDigest: digest("observed absent") },
      baseActions[1]
    ])
    applyReviewedRecoveryPlan(f.journal, f.lease, plan, { reviewerId: "bob", planDigest: plan.planDigest })
    expect(f.journal.effect("effect-1")).toMatchObject({
      status: "reconciled-absent",
      arguments: { prompt: secret },
      result: null
    })
    expect(publicationReservations(f.journal, f.projectId)).toEqual([f.reservation])
  })

  it("rejects generic reconcile-confirmed for delegate_task and task_cancel effects", () => {
    const f = fixture()
    f.journal.reserveEffect(f.lease, "delegate:assignment-1", "delegate_task", { task: "run" })
    f.journal.markEffect(f.lease, "delegate:assignment-1", "prepared", "uncertain")
    f.journal.reserveEffect(f.lease, "cancel:assignment-1", "task_cancel", { taskId: "task-1" })
    f.journal.markEffect(f.lease, "cancel:assignment-1", "prepared", "uncertain")
    expect(() =>
      buildT3RecoveryPlan(f.journal, f.projectId, [
        ...baseActions,
        {
          target: "effect",
          id: "delegate:assignment-1",
          disposition: "reconcile-confirmed",
          evidenceDigest: digest(receipt),
          result: receipt
        },
        { target: "effect", id: "cancel:assignment-1", disposition: "retain" }
      ])
    ).toThrow("dedicated evidence and custody path")
    expect(() =>
      buildT3RecoveryPlan(f.journal, f.projectId, [
        ...baseActions,
        { target: "effect", id: "delegate:assignment-1", disposition: "retain" },
        {
          target: "effect",
          id: "cancel:assignment-1",
          disposition: "reconcile-confirmed",
          evidenceDigest: digest(receipt),
          result: receipt
        }
      ])
    ).toThrow("dedicated evidence and custody path")
  })
})
