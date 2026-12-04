import type { T3IncidentAcknowledgmentInput } from "./host-events.js"
import { type T3Effect, type T3Journal, type T3Lease, T3RevisionConflict } from "./journal.js"
import type { T3LocalNotification } from "./operator.js"
import { digest } from "./personas.js"
import { publicationReservations, type T3PublicationReservation } from "./publication.js"
import type { T3Control, T3Workflow } from "./workflow.js"

interface IncidentSummary {
  active: boolean
  generation: number
  workflowId: string
  attemptId: string
  cause: T3LocalNotification["cause"]
  openedAt: number
}

function consistentRead<T>(journal: T3Journal, inspect: () => T): T {
  if (journal.db.isTransaction) return inspect()
  journal.db.exec("BEGIN")
  try {
    return inspect()
  } finally {
    journal.db.exec("ROLLBACK")
  }
}

function recentRecords<T>(journal: T3Journal, projectId: string, kind: string) {
  return journal.db
    .prepare(`SELECT id,data FROM records JOIN (
      SELECT subject, max(sequence) AS latest FROM events WHERE project=? AND kind=?
      GROUP BY subject ORDER BY latest DESC LIMIT 50
    ) ON subject=id WHERE project=? AND kind=? ORDER BY latest DESC`)
    .all(projectId, kind, projectId, kind)
    .map((row) => ({ id: String(row.id), value: JSON.parse(String(row.data)) as T }))
}

function count(values: readonly string[]): Record<string, number> {
  const counts = new Map<string, number>()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  return Object.fromEntries(counts)
}

/** Portable projection of one SQLite read snapshot. Omit prompts, notes, paths and effect payloads. */
export function inspectT3Snapshot(journal: T3Journal, projectId: string) {
  return consistentRead(journal, () => {
    const mode = journal.read<T3Control>(projectId, "control", "project")?.value.mode ?? "running"
    const workflows = journal.list<T3Workflow>(projectId, "workflow").map((row) => row.value)
    const snapshot = {
      version: 1 as const,
      projectId,
      control: { mode, paused: mode === "paused", frozen: mode === "frozen" },
      workflows: {
        total: workflows.length,
        byPhase: count(workflows.map((workflow) => workflow.phase)),
        byBoard: count(workflows.map((workflow) => workflow.board))
      },
      activeAssignments: workflows.flatMap((workflow) =>
        workflow.assignments
          .filter((entry) => entry.status === "prepared" || entry.status === "running")
          .map(({ id, taskId, role, status }) => ({ workflowId: workflow.id, id, taskId, role, status }))
      ),
      uncertainEffects: journal
        .effects(projectId)
        .filter((effect) => effect.status === "uncertain")
        .map(({ id, tool, status }) => ({ id, tool, status })),
      publicationReservations: publicationReservations(journal, projectId).map((reservation) => ({
        id: reservation.planDigest,
        workflowId: reservation.identity.workflowId,
        state: reservation.state,
        sendsDisabled: reservation.sendsDisabled,
        pendingSenders: Object.values(reservation.senders).filter((sender) => !sender.terminal).length
      })),
      incidents: recentRecords<IncidentSummary>(journal, projectId, "operator-incident").map(
        ({ id, value: { active, generation, workflowId, attemptId, cause, openedAt } }) => ({
          id,
          active,
          generation,
          workflowId,
          attemptId,
          cause,
          openedAt
        })
      ),
      acknowledgments: recentRecords<T3IncidentAcknowledgmentInput>(journal, projectId, "host-incident-ack").map(
        ({ id, value: { incidentId, generation, operatorId } }) => ({ id, incidentId, generation, operatorId })
      )
    }
    return { ...snapshot, snapshotDigest: digest(snapshot) }
  })
}

export type T3RecoveryDisposition = "retain" | "reconcile-absent" | "reconcile-confirmed"

export type T3RecoveryAction =
  | { target: "effect" | "publication"; id: string; disposition: "retain" }
  | { target: "effect" | "publication"; id: string; disposition: "reconcile-absent"; evidenceDigest: string }
  | { target: "publication"; id: string; disposition: "reconcile-confirmed"; evidenceDigest: string }
  | {
      target: "effect"
      id: string
      disposition: "reconcile-confirmed"
      evidenceDigest: string
      result: Record<string, unknown>
    }

export interface T3RecoveryPlan {
  version: 1
  projectId: string
  proposedBy: string
  stateDigest: string
  actions: T3RecoveryAction[]
  planDigest: string
}

export interface T3RecoveryReview {
  reviewerId: string
  planDigest: string
}

function identity(value: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,255}$/.test(value))
    throw new Error("Bounded recovery operator identity required")
  return value
}

function key(action: T3RecoveryAction): string {
  return `${action.target}:${action.id}`
}

function recoveryState(journal: T3Journal, projectId: string) {
  const effects = journal.effects(projectId)
  const publications = publicationReservations(journal, projectId)
  const records = journal.db
    .prepare("SELECT kind,id,version,data FROM records WHERE project=? ORDER BY kind,id")
    .all(projectId)
    .map(({ kind, id, version, data }) => ({ kind, id, version, value: JSON.parse(String(data)) }))
  const eventHead = journal.db
    .prepare("SELECT coalesce(max(sequence),0) AS head FROM events WHERE project=?")
    .get(projectId)?.head
  return {
    effects: effects.filter((effect) => effect.status === "uncertain"),
    publications,
    stateDigest: digest({ projectId, records, effects, eventHead })
  }
}

function normalizeActions(
  actions: readonly T3RecoveryAction[],
  { effects, publications }: ReturnType<typeof recoveryState>
): T3RecoveryAction[] {
  const pending = new Map(effects.map((effect) => [effect.id, effect]))
  const reserved = new Set(publications.map((reservation) => reservation.planDigest))
  const seen = new Set<string>()
  const normalized: T3RecoveryAction[] = []
  for (const action of actions) {
    const { target, id, disposition } = action
    if (seen.has(key(action))) throw new Error("Each recovery target needs exactly one disposition")
    seen.add(key(action))
    const effect = target === "effect" ? pending.get(id) : undefined
    if (!effect && !(target === "publication" && reserved.has(id)))
      throw new Error("Recovery action must target an existing uncertain effect or active publication reservation")
    if (effect) pending.delete(id)
    if (disposition === "retain") {
      normalized.push({ target, id, disposition })
      continue
    }
    if (disposition !== "reconcile-absent" && disposition !== "reconcile-confirmed")
      throw new Error("Explicit recovery disposition required")
    if (typeof action.evidenceDigest !== "string" || !/^[a-f0-9]{64}$/.test(action.evidenceDigest))
      throw new Error("Recovery reconciliation requires an evidence digest")
    if (
      effect?.tool.startsWith("publication.") ||
      (disposition === "reconcile-confirmed" &&
        (effect?.tool === "protected_verification" ||
          effect?.tool === "command_verification" ||
          effect?.tool === "delegate_task" ||
          effect?.tool === "task_cancel" ||
          effect?.id.startsWith("delegate:") ||
          effect?.id.startsWith("cancel:")))
    )
      throw new Error("This effect requires its dedicated evidence and custody path")
    const actionBase = { id, evidenceDigest: action.evidenceDigest }
    if (disposition === "reconcile-confirmed" && target === "effect") {
      const result = "result" in action ? action.result : undefined
      if (
        !result ||
        Object.getPrototypeOf(result) !== Object.prototype ||
        Buffer.byteLength(JSON.stringify(result)) > 64 * 1024
      )
        throw new Error("Confirmed effect requires a bounded observed result")
      normalized.push({ ...actionBase, target, disposition, result: structuredClone(result) })
    } else if (disposition === "reconcile-absent") {
      normalized.push({ ...actionBase, target, disposition })
    } else {
      normalized.push({ ...actionBase, target: "publication", disposition })
    }
  }
  if (pending.size) throw new Error("Every uncertain effect requires an explicit recovery disposition")
  return normalized.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0))
}

export function buildT3RecoveryPlan(
  journal: T3Journal,
  projectId: string,
  actions: readonly T3RecoveryAction[],
  proposedBy: string = journal.owner
): T3RecoveryPlan {
  return consistentRead(journal, () => {
    const state = recoveryState(journal, projectId)
    const body = {
      version: 1 as const,
      projectId,
      proposedBy: identity(proposedBy),
      stateDigest: state.stateDigest,
      actions: normalizeActions(actions, state)
    }
    return { ...body, planDigest: digest(body) }
  })
}

function reconcileEffect(
  journal: T3Journal,
  projectId: string,
  action:
    | Extract<T3RecoveryAction, { target: "effect"; disposition: "reconcile-confirmed" }>
    | { id: string; disposition: "reconcile-absent" }
): void {
  // The public markEffect starts its own transaction. Perform the same uncertain-only
  // transition here so effect state, the plan and all audit events commit together.
  journal.assertTransaction(projectId)
  const effect = journal.effect(action.id)
  if (!effect || effect.projectId !== projectId || effect.status !== "uncertain")
    throw new T3RevisionConflict("Uncertain effect changed")
  const status: T3Effect["status"] = action.disposition === "reconcile-confirmed" ? "confirmed" : "reconciled-absent"
  const result = action.disposition === "reconcile-confirmed" ? action.result : null
  journal.db
    .prepare("UPDATE effects SET data=? WHERE project=? AND id=?")
    .run(JSON.stringify({ ...effect, status, result }), projectId, effect.id)
  journal.event(`effect.${status}`, effect.id, { result })
}

export function applyReviewedRecoveryPlan(
  journal: T3Journal,
  lease: T3Lease,
  plan: T3RecoveryPlan,
  review: T3RecoveryReview
): void {
  journal.transaction(lease, () => {
    const { planDigest, ...body } = plan
    if (body.projectId !== lease.projectId || body.version !== 1 || digest(body) !== planDigest)
      throw new Error("Recovery plan binding or digest mismatch")
    const reviewerId = identity(review.reviewerId)
    if (reviewerId.toLowerCase() === identity(body.proposedBy).toLowerCase() || review.planDigest !== planDigest)
      throw new Error("An independent review of the exact recovery plan digest is required")
    const state = recoveryState(journal, lease.projectId)
    if (state.stateDigest !== body.stateDigest) throw new T3RevisionConflict("Recovery state changed since review")
    const actions = normalizeActions(body.actions, state)
    if (digest(actions) !== digest(body.actions)) throw new Error("Recovery action payload changed")
    for (const action of actions) {
      if (action.disposition !== "retain") {
        if (action.target === "effect") {
          reconcileEffect(journal, lease.projectId, action)
        } else {
          // A reviewed observation can stop future sends. Only publication custody
          // can settle the reservation after validating the sender and remote state.
          const row = journal.read<T3PublicationReservation>(lease.projectId, "publication", action.id)!
          if (!row.value.sendsDisabled)
            journal.write("publication", action.id, { ...row.value, sendsDisabled: true }, row.version)
        }
      }
      journal.event("recovery.disposition", action.id, {
        planDigest,
        target: action.target,
        disposition: action.disposition,
        evidenceDigest: "evidenceDigest" in action ? action.evidenceDigest : null
      })
    }
    journal.event("recovery.applied", planDigest, {
      stateDigest: body.stateDigest,
      proposedBy: body.proposedBy,
      reviewerId,
      actionCount: actions.length
    })
  })
}
