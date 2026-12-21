import type { T3Journal, T3Lease } from "./journal.js"
import { digest } from "./personas.js"
import type { T3Workflow } from "./workflow.js"

export interface T3HostTaskBinding {
  workflowId: string
  assignmentId: string
  taskId: string
}

export type T3HostWake = T3HostTaskBinding &
  (
    | { kind: "wait" | "progress"; latestTerminalRunId?: string | null }
    | {
        kind: "completion"
        latestTerminalRunId: string | null
        status: "completed" | "failed" | "cancelled" | "interrupted"
      }
  )

export interface T3ReportedHostWait {
  kind: "operator-reported-actual-input"
  pendingAssignmentId: string
  observations: { date: string; duplicateStatusTimesUtc: readonly string[] }
}

export type T3HostWakeDecision = "import" | "duplicate" | "ignore_non_terminal"

function identifier(value: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:%-]{0,511}$/.test(value))
    throw new Error("Bounded host identifier required")
  return value
}

function boundedText(value: string, maxBytes: number): string {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > maxBytes || value.includes("\0"))
    throw new Error("Bounded nonempty text required")
  return value
}

function taskBinding(input: T3HostTaskBinding): T3HostTaskBinding {
  return {
    workflowId: identifier(input.workflowId),
    assignmentId: identifier(input.assignmentId),
    taskId: identifier(input.taskId)
  }
}

function assignment(journal: T3Journal, projectId: string, binding: T3HostTaskBinding) {
  const workflow = journal.read<T3Workflow>(projectId, "workflow", binding.workflowId)?.value
  const current = workflow?.assignments.find((entry) => entry.id === binding.assignmentId)
  if (workflow?.id !== binding.workflowId || current?.taskId !== binding.taskId)
    throw new Error("Exact workflow, assignment and host task binding required")
  return current
}

/** Classify trusted host wakes. An optional synchronous consumer can journal result custody
 * in the same transaction as the decision. A thrown error leaves the wake available for retry.
 * Without a synchronous consumer, duplicates are coalesced within the batch and settled assignments
 * deduplicate across restarts without risking a lost wake if an async importer crashes first. */
export function coalesceHostWakes(
  journal: T3Journal,
  lease: T3Lease,
  wakes: readonly (T3HostWake | T3ReportedHostWait)[],
  consume?: (wake: Extract<T3HostWake, { kind: "completion" }>) => undefined
): T3HostWakeDecision[] {
  return journal.transaction(lease, () => {
    const seenInBatch = new Set<string>()
    return wakes.map((wake) => {
      if (wake.kind === "operator-reported-actual-input") {
        identifier(wake.pendingAssignmentId)
        return "ignore_non_terminal"
      }
      const binding = taskBinding(wake)
      const current = assignment(journal, lease.projectId, binding)
      if (wake.kind === "wait" || wake.kind === "progress") return "ignore_non_terminal"
      if (
        wake.kind !== "completion" ||
        !["completed", "failed", "cancelled", "interrupted"].includes(wake.status) ||
        (wake.latestTerminalRunId === null && !["cancelled", "interrupted"].includes(wake.status))
      )
        throw new Error("Observed terminal host wake required")
      const latestTerminalRunId = wake.latestTerminalRunId === null ? null : identifier(wake.latestTerminalRunId)
      const terminal = { ...binding, latestTerminalRunId }
      const id = digest(terminal)
      if (current.status !== "running") {
        const expectedStatuses =
          wake.status === "completed"
            ? ["completed", "invalid"]
            : [wake.status === "interrupted" ? "cancelled" : wake.status]
        if (expectedStatuses.includes(current.status) && current.runId === latestTerminalRunId) return "duplicate"
        throw new Error("Host wake conflicts with a settled assignment")
      }
      if (seenInBatch.has(id)) return "duplicate"
      const prior = journal.read<{ consumed?: boolean }>(lease.projectId, "host-terminal-wake", id)
      if (prior?.value.consumed) return "duplicate"
      seenInBatch.add(id)
      if (consume) {
        const result = consume({ ...terminal, kind: "completion", status: wake.status })
        if (result !== undefined) throw new Error("Host wake consumer must complete synchronously")
        journal.write("host-terminal-wake", id, { ...terminal, consumed: true }, prior?.version ?? 0)
      }
      return "import"
    })
  })
}

export interface T3HostRequestBinding extends T3HostTaskBinding {
  requestId: string
}

export interface T3HostQuestion extends T3HostRequestBinding {
  question: string
}

export interface T3HostAnswer extends T3HostRequestBinding {
  answer: string
}

function questionBinding(journal: T3Journal, projectId: string, input: T3HostRequestBinding) {
  const binding = { ...taskBinding(input), requestId: identifier(input.requestId) }
  if (assignment(journal, projectId, binding).status !== "running")
    throw new Error("A running host task is required for Q&A")
  return binding
}

export function recordHostQuestion(journal: T3Journal, lease: T3Lease, input: T3HostQuestion): string {
  return journal.transaction(lease, () => {
    const binding = questionBinding(journal, lease.projectId, input)
    const id = binding.requestId
    const question = boundedText(input.question, 8000)
    const prior = journal.read<T3HostQuestion>(lease.projectId, "host-question", id)
    if (prior) {
      if (digest(prior.value) !== digest({ ...binding, question })) throw new Error("Host question binding changed")
    } else {
      journal.write("host-question", id, { ...binding, question }, 0)
    }
    return id
  })
}

export function recordHostAnswer(journal: T3Journal, lease: T3Lease, input: T3HostAnswer): string {
  return journal.transaction(lease, () => {
    const binding = questionBinding(journal, lease.projectId, input)
    const id = binding.requestId
    const question = journal.read<T3HostQuestion>(lease.projectId, "host-question", id)?.value
    if (!question) throw new Error("Unknown host question")
    if (digest({ ...taskBinding(question), requestId: question.requestId }) !== digest(binding))
      throw new Error("Host answer binding does not match the question")
    if (journal.read(lease.projectId, "host-answer", id)) throw new Error("Host question already answered")
    journal.write("host-answer", id, { ...binding, answer: boundedText(input.answer, 8000) }, 0)
    return id
  })
}

export interface T3IntakeBinding {
  projectId: string
  parentThreadId: string
}

export type T3ScheduleIntake =
  | { type: "interval"; everyMs: number }
  | { type: "fixed_time"; timeOfDay: string; weekdays?: readonly number[] }

function disabledIntake<T>(input: T3IntakeBinding, schedule: T) {
  const projectId = identifier(input.projectId)
  const parentThreadId = identifier(input.parentThreadId)
  return {
    projectId,
    parentThreadId,
    bindToCurrentThread: true as const,
    enabled: false as const,
    clientRequestId: digest({ projectId, parentThreadId, schedule }),
    schedule
  }
}

export function buildDisabledScheduleIntake(binding: T3IntakeBinding, schedule: T3ScheduleIntake) {
  if (schedule.type === "interval") {
    if (!Number.isSafeInteger(schedule.everyMs) || schedule.everyMs < 60_000)
      throw new Error("Schedule interval must be at least 60000ms")
    return disabledIntake(binding, { type: schedule.type, everyMs: schedule.everyMs })
  }
  if (
    schedule.type !== "fixed_time" ||
    typeof schedule.timeOfDay !== "string" ||
    !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(schedule.timeOfDay)
  )
    throw new Error("Fixed schedule time must use HH:MM")
  const { type, timeOfDay, weekdays } = schedule
  if (weekdays === undefined) return disabledIntake(binding, { type, timeOfDay })
  if (
    !Array.isArray(weekdays) ||
    weekdays.length < 1 ||
    weekdays.length > 7 ||
    new Set(weekdays).size !== weekdays.length ||
    Array.from(weekdays).some((day) => !Number.isInteger(day) || day < 0 || day > 6)
  )
    throw new Error("Fixed schedule weekdays must be distinct integers from 0 to 6")
  return disabledIntake(binding, { type, timeOfDay, weekdays: [...weekdays].sort((a, b) => a - b) })
}

export interface T3WebhookIntake {
  maxDeliveryAgeMinutes: number
  signature: { header: string; encoding: "hex" | "base64"; prefix: "" | "sha256=" }
}

/** Metadata only. A one-use secret reference belongs in the later authorized host call. */
export function buildDisabledWebhookIntake(binding: T3IntakeBinding, input: T3WebhookIntake) {
  const { signature, maxDeliveryAgeMinutes } = input
  if (
    !signature ||
    typeof signature.header !== "string" ||
    !/^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(signature.header) ||
    !["hex", "base64"].includes(signature.encoding) ||
    !["", "sha256="].includes(signature.prefix) ||
    !Number.isSafeInteger(maxDeliveryAgeMinutes) ||
    maxDeliveryAgeMinutes < 1 ||
    maxDeliveryAgeMinutes > 1440
  )
    throw new Error("Webhook intake requires signature metadata and a bounded delivery age")
  return disabledIntake(binding, {
    type: "webhook" as const,
    maxDeliveryAgeMinutes,
    signature: { header: signature.header.toLowerCase(), encoding: signature.encoding, prefix: signature.prefix }
  })
}

export interface T3IncidentAcknowledgmentInput {
  incidentId: string
  generation: number
  operatorId: string
  note: string
}

export function acknowledgeLocalIncident(
  journal: T3Journal,
  lease: T3Lease,
  input: T3IncidentAcknowledgmentInput
): string {
  return journal.transaction(lease, () => {
    const incidentId = identifier(input.incidentId)
    const incident = journal.read<{ active: boolean; generation: number }>(
      lease.projectId,
      "operator-incident",
      incidentId
    )
    if (
      !incident?.value.active ||
      !Number.isSafeInteger(input.generation) ||
      input.generation < 1 ||
      incident.value.generation !== input.generation
    )
      throw new Error("Current journaled incident generation required")
    const value = {
      incidentId,
      generation: input.generation,
      operatorId: identifier(input.operatorId),
      note: boundedText(input.note, 1024)
    }
    const id = digest({ incidentId, generation: value.generation })
    const prior = journal.read<T3IncidentAcknowledgmentInput>(lease.projectId, "host-incident-ack", id)
    if (!prior) journal.write("host-incident-ack", id, value, 0)
    else if (digest(prior.value) !== digest(value)) throw new Error("Incident generation already acknowledged")
    return id
  })
}
