import {
  type IncidentSignal,
  incidentDescriptions,
  type NotificationPolicy,
  notificationQuiet
} from "@autocode/governance-runtime"
import type { T3HumanAdapter } from "./capabilities.js"
import { authorizeT3Decision, prepareT3Mutation } from "./decisions.js"
import type { T3Journal, T3Lease } from "./journal.js"
import { digest } from "./personas.js"
import type { T3Workflow } from "./workflow.js"

interface Incident extends IncidentSignal {
  active: boolean
  generation: number
  count: number
  openedAt: number
  lastPlannedAt?: number
}
export interface T3LocalNotification {
  incidentId: string
  generation: number
  workflowId: string
  attemptId: string
  cause: IncidentSignal["cause"]
  state: "pending" | "acknowledged" | "cancelled"
  createdAt: number
  summary: string
  nextAction: string
}
export interface T3OperatorBinding {
  workflowId: string
  attempt: number
  assignmentId: string
  policyDigest: string
  promptDigest: string
}
export interface T3OperatorRequest {
  binding: T3OperatorBinding
  kind: "question" | "intake"
  text: string
  expiresAt: number
  state: "pending" | "answered" | "stale" | "expired" | "uncertain"
  dispositionReason?: string
  answer?: string
}
/** Local outbox and human decisions only. No transport, resume, tool grant or workflow-policy mutation. */
export class T3OperatorInbox {
  constructor(
    readonly journal: T3Journal,
    readonly agentIds: readonly string[],
    private readonly clock = Date.now
  ) {}
  plan(lease: T3Lease, signals: IncidentSignal[], policy: NotificationPolicy): T3LocalNotification[] {
    return prepareT3Mutation(this.journal, lease, (journal) => {
      if (signals.length > 512) throw new Error("Bounded incident set required")
      const now = this.clock(),
        inQuiet = notificationQuiet(policy, now)
      if (
        !Number.isFinite(now) ||
        (policy.reminderMs !== undefined && (!Number.isSafeInteger(policy.reminderMs) || policy.reminderMs < 60000)) ||
        (policy.digestMs !== undefined && (!Number.isSafeInteger(policy.digestMs) || policy.digestMs < 0))
      )
        throw new Error("Invalid local notification policy")
      const active = new Map(
        signals.map((signal) => {
          if (["verified_completion", "rollback"].includes(signal.cause))
            throw new Error("Application deployment incidents are unsupported by the port")
          if (!signal.workflowId || !signal.attemptId || !Object.hasOwn(incidentDescriptions, signal.cause))
            throw new Error("Invalid incident signal")
          return [digest(signal), signal] as const
        })
      )
      for (const row of journal.list<Incident>(lease.projectId, "operator-incident"))
        if (row.value.active && !active.has(row.id)) {
          journal.write("operator-incident", row.id, { ...row.value, active: false }, row.version)
          for (const n of journal.list<T3LocalNotification>(lease.projectId, "operator-outbox"))
            if (n.value.incidentId === row.id && n.value.state === "pending")
              journal.write("operator-outbox", n.id, { ...n.value, state: "cancelled" }, n.version)
        }
      for (const [id, signal] of active) {
        const row = journal.read<Incident>(lease.projectId, "operator-incident", id),
          prior = row?.value
        const incident: Incident = prior?.active
          ? prior
          : { ...signal, active: true, generation: (prior?.generation ?? 0) + 1, count: 0, openedAt: now }
        const desc = incidentDescriptions[signal.cause]
        const pending = journal
          .list<T3LocalNotification>(lease.projectId, "operator-outbox")
          .some((n) => n.value.incidentId === id && n.value.state === "pending")
        const due =
          incident.lastPlannedAt === undefined ||
          (policy.reminderMs !== undefined && now - incident.lastPlannedAt >= policy.reminderMs)
        if (
          policy.enabled &&
          !pending &&
          due &&
          (desc.urgent || now - incident.openedAt >= (policy.digestMs ?? 0)) &&
          (!inQuiet || (desc.urgent && policy.urgentBypassQuietHours))
        ) {
          const notificationId = digest({ id, generation: incident.generation, count: incident.count })
          journal.write(
            "operator-outbox",
            notificationId,
            {
              ...signal,
              incidentId: id,
              generation: incident.generation,
              state: "pending",
              createdAt: now,
              summary: desc.summary,
              nextAction: desc.nextAction
            },
            0
          )
          incident.count++
          incident.lastPlannedAt = now
          journal.event("operator.notification-planned", id, { notificationId })
        }
        journal.write("operator-incident", id, incident, row?.version ?? 0)
      }
      return journal
        .list<T3LocalNotification>(lease.projectId, "operator-outbox")
        .filter(
          (n) =>
            n.value.state === "pending" &&
            policy.enabled &&
            (!inQuiet || (incidentDescriptions[n.value.cause].urgent && policy.urgentBypassQuietHours))
        )
        .map((n) => n.value)
    })
  }
  acknowledge(lease: T3Lease, id: string, authorize: T3HumanAdapter): void {
    prepareT3Mutation(this.journal, lease, (journal) => {
      const row = journal.read<T3LocalNotification>(lease.projectId, "operator-outbox", id)
      if (!row || row.value.state !== "pending") return
      const authority = authorizeT3Decision(
        journal,
        lease,
        {
          action: "notification.acknowledge",
          subject: id,
          payloadDigest: digest(row.value)
        },
        this.agentIds,
        this.clock,
        authorize
      )
      journal.write("operator-outbox", id, { ...row.value, state: "acknowledged" }, row.version)
      journal.event("operator.notification-acknowledged", id, { authority })
    })
  }
  private current(journal: T3Journal, projectId: string, b: T3OperatorBinding): void {
    const w = journal.read<T3Workflow>(projectId, "workflow", b.workflowId)?.value
    const a = w?.assignments.find((a) => a.id === b.assignmentId)
    if (
      !w ||
      w.repairs + 1 !== b.attempt ||
      w.policyDigest !== b.policyDigest ||
      !a ||
      a.promptDigest !== b.promptDigest ||
      !["prepared", "running"].includes(a.status)
    )
      throw new Error("Current workflow, attempt, policy and task prompt binding required")
  }
  record(lease: T3Lease, request: Omit<T3OperatorRequest, "state" | "answer">, authorize: T3HumanAdapter): string {
    request = structuredClone(request)
    return prepareT3Mutation(this.journal, lease, (journal) => {
      this.current(journal, lease.projectId, request.binding)
      if (
        !["question", "intake"].includes(request.kind) ||
        !request.text.trim() ||
        Buffer.byteLength(request.text) > 8000 ||
        !Number.isFinite(request.expiresAt) ||
        request.expiresAt <= this.clock() ||
        request.expiresAt - this.clock() > 7 * 86400000
      )
        throw new Error("Bounded expiring operator request required")
      const id = digest(request),
        authority = authorizeT3Decision(
          journal,
          lease,
          {
            action: "request.record",
            workflowId: request.binding.workflowId,
            policyDigest: request.binding.policyDigest,
            subject: id,
            payloadDigest: id
          },
          this.agentIds,
          this.clock,
          authorize
        )
      if (!journal.read(lease.projectId, "operator-request", id)) {
        journal.write("operator-request", id, { ...request, state: "pending" }, 0)
        journal.event("operator.request-recorded", id, { authority })
      }
      return id
    })
  }
  answer(lease: T3Lease, id: string, answer: string, authorize: T3HumanAdapter): void {
    const pending = this.journal.read<T3OperatorRequest>(lease.projectId, "operator-request", id)
    if (pending?.value.state === "pending") {
      let reason: string | null = pending.value.expiresAt <= this.clock() ? "expired" : null
      try {
        this.current(this.journal, lease.projectId, pending.value.binding)
      } catch {
        reason = "stale"
      }
      if (reason) {
        this.journal.transaction(lease, () => {
          const row = this.journal.read<T3OperatorRequest>(lease.projectId, "operator-request", id)
          if (row?.version !== pending.version) throw new Error("Question changed")
          this.journal.write(
            "operator-request",
            id,
            {
              ...row.value,
              state: reason,
              dispositionReason: "Current workflow, attempt, policy and task prompt binding required"
            },
            row.version
          )
          this.journal.event("operator.request-disposition", id, { state: reason })
        })
        throw new Error("Current workflow binding or question expiry changed")
      }
    }
    try {
      prepareT3Mutation(this.journal, lease, (journal) => {
        const row = journal.read<T3OperatorRequest>(lease.projectId, "operator-request", id)
        if (
          !row ||
          row.value.state !== "pending" ||
          row.value.expiresAt <= this.clock() ||
          !answer.trim() ||
          Buffer.byteLength(answer) > 8000
        )
          throw new Error("Pending fresh bounded answer required")
        this.current(journal, lease.projectId, row.value.binding)
        const authority = authorizeT3Decision(
          journal,
          lease,
          {
            action: "request.answer",
            expiresAt: row.value.expiresAt,
            workflowId: row.value.binding.workflowId,
            policyDigest: row.value.binding.policyDigest,
            subject: id,
            payloadDigest: digest({ request: row.value, answer })
          },
          this.agentIds,
          this.clock,
          authorize
        )
        journal.write("operator-request", id, { ...row.value, state: "answered", answer }, row.version)
        journal.event("operator.request-answered", id, { authority })
      })
    } catch (error) {
      this.journal.transaction(lease, () => {
        const row = this.journal.read<T3OperatorRequest>(lease.projectId, "operator-request", id)
        if (row?.value.state === "pending" && row.value.expiresAt <= this.clock()) {
          this.journal.write(
            "operator-request",
            id,
            { ...row.value, state: "expired", dispositionReason: "Question expired before answer consumption" },
            row.version
          )
          this.journal.event("operator.request-disposition", id, { state: "expired" })
        }
      })
      throw error
    }
  }

  inspect(projectId: string) {
    return {
      notifications: this.journal.list<T3LocalNotification>(projectId, "operator-outbox"),
      requests: this.journal.list<T3OperatorRequest>(projectId, "operator-request")
    }
  }
}
