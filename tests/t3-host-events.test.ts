import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  acknowledgeLocalIncident,
  buildDisabledScheduleIntake,
  buildDisabledWebhookIntake,
  coalesceHostWakes,
  recordHostAnswer,
  recordHostQuestion,
  type T3HostWake,
  type T3ReportedHostWait
} from "../packages/t3-runtime/src/host-events.js"
import { T3Journal } from "../packages/t3-runtime/src/journal.js"

const cleanup: Array<() => void> = []
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose()
})

const binding = { workflowId: "workflow-1", assignmentId: "assignment-1", taskId: "task-1" }
const other = { workflowId: "workflow-2", assignmentId: "assignment-2", taskId: "task-2" }
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "t3-host-events-"))
  cleanup.push(() => rmSync(dir, { force: true, recursive: true }))
  const path = join(dir, "journal.sqlite")
  const journal = new T3Journal(path)
  const lease = journal.acquire("project")!
  journal.transaction(lease, () => {
    for (const entry of [binding, other]) {
      journal.write(
        "workflow",
        entry.workflowId,
        {
          id: entry.workflowId,
          assignments: [{ id: entry.assignmentId, taskId: entry.taskId, status: "running", runId: null }]
        },
        0
      )
    }
  })
  let current = journal
  cleanup.push(() => current.close())
  return {
    journal,
    lease,
    reopen() {
      journal.release(lease)
      journal.close()
      current = new T3Journal(path)
      return { journal: current, lease: current.acquire("project")! }
    }
  }
}

const completion = {
  ...binding,
  kind: "completion",
  status: "completed",
  latestTerminalRunId: "run-1"
} as const satisfies T3HostWake

describe("T3 host events", () => {
  it("suppresses the retained actual-input wait burst and imports only the terminal run, including after restart", () => {
    const f = fixture()
    const pending: T3ReportedHostWait = {
      kind: "operator-reported-actual-input",
      pendingAssignmentId: binding.assignmentId,
      observations: {
        date: "2026-10-31",
        duplicateStatusTimesUtc: [
          "21:29:04",
          "21:29:10",
          "21:29:13",
          "21:29:17",
          "21:29:19",
          "21:29:23",
          "21:29:26",
          "21:29:29"
        ]
      }
    }
    const waits = pending.observations.duplicateStatusTimesUtc.map(
      (_, i): T3HostWake => ({
        ...binding,
        kind: i % 2 === 0 ? "wait" : "progress",
        latestTerminalRunId: null
      })
    )
    const before = f.journal.db.prepare("SELECT count(*) AS total FROM events").get()
    expect(coalesceHostWakes(f.journal, f.lease, [pending, ...waits])).toEqual(Array(9).fill("ignore_non_terminal"))
    expect(f.journal.db.prepare("SELECT count(*) AS total FROM events").get()).toEqual(before)
    // Without a synchronous consumer, duplicate wakes in one batch coalesce,
    // and redelivery remains retryable if an async importer crashes before settling.
    expect(coalesceHostWakes(f.journal, f.lease, [completion, completion])).toEqual(["import", "duplicate"])
    expect(coalesceHostWakes(f.journal, f.lease, [completion])).toEqual(["import"])
    // With a synchronous consumer, custody and marker commit atomically and dedupe across restart.
    expect(
      coalesceHostWakes(f.journal, f.lease, [completion, completion], () => {
        f.journal.write("imported-result", "run-1", { received: true }, 0)
      })
    ).toEqual(["import", "duplicate"])
    const reopened = f.reopen()
    expect(coalesceHostWakes(reopened.journal, reopened.lease, [completion])).toEqual(["duplicate"])
    expect(reopened.journal.list("project", "host-terminal-wake")).toHaveLength(1)
  })

  it("treats redelivered completed wakes for locally invalid assignments as duplicates without aborting the batch", () => {
    const f = fixture()
    f.journal.transaction(f.lease, () => {
      const wf = f.journal.read<Record<string, unknown>>("project", "workflow", binding.workflowId)!
      const assignments = (wf.value.assignments as Array<Record<string, unknown>>).map((entry) =>
        entry.id === binding.assignmentId ? { ...entry, status: "invalid", runId: "run-1" } : entry
      )
      f.journal.write("workflow", binding.workflowId, { ...wf.value, assignments }, wf.version)
    })
    const otherCompletion: T3HostWake = {
      ...other,
      kind: "completion",
      latestTerminalRunId: "run-2",
      status: "completed"
    }
    expect(coalesceHostWakes(f.journal, f.lease, [completion, otherCompletion])).toEqual(["duplicate", "import"])
  })

  it("rolls back both the import decision and result custody if the consumer fails", () => {
    const { journal, lease } = fixture()
    expect(() =>
      coalesceHostWakes(journal, lease, [completion], () => {
        journal.write("imported-result", "run-1", { received: true }, 0)
        throw new Error("import failed")
      })
    ).toThrow("import failed")
    expect(journal.list("project", "host-terminal-wake")).toEqual([])
    expect(journal.list("project", "imported-result")).toEqual([])
    expect(
      coalesceHostWakes(journal, lease, [completion], () => {
        journal.write("imported-result", "run-1", { received: true }, 0)
      })
    ).toEqual(["import"])
  })

  it("binds each answer to its exact question and rejects cross-task or duplicate answers", () => {
    const { journal, lease } = fixture()
    const question = { ...binding, requestId: "request-1", question: "Which scope is authorized?" }
    const answer = { ...binding, requestId: question.requestId, answer: "Use the admitted scope." }
    expect(() => recordHostAnswer(journal, lease, answer)).toThrow("Unknown")
    expect(recordHostQuestion(journal, lease, question)).toBe("request-1")
    expect(recordHostQuestion(journal, lease, question)).toBe("request-1")
    for (const mismatch of [
      { taskId: other.taskId },
      { workflowId: other.workflowId },
      { assignmentId: other.assignmentId },
      other
    ]) {
      expect(() => recordHostAnswer(journal, lease, { ...answer, ...mismatch })).toThrow("binding")
    }
    expect(recordHostAnswer(journal, lease, answer)).toBe("request-1")
    expect(() => recordHostAnswer(journal, lease, answer)).toThrow("already answered")
    expect(journal.read("project", "host-question", "request-1")?.value).toEqual(question)
    expect(journal.read("project", "host-answer", "request-1")?.value).toEqual(answer)
  })

  it("creates only disabled intake descriptors and strips extra input fields", () => {
    const intake = { projectId: "project", parentThreadId: "coordinator", enabled: true }
    expect(buildDisabledScheduleIntake(intake, { type: "interval", everyMs: 60_000 })).toMatchObject({
      enabled: false,
      bindToCurrentThread: true,
      schedule: { type: "interval", everyMs: 60_000 }
    })
    expect(
      buildDisabledScheduleIntake(intake, { type: "fixed_time", timeOfDay: "12:00", weekdays: [5, 1] })
    ).toMatchObject({
      enabled: false,
      schedule: { type: "fixed_time", timeOfDay: "12:00", weekdays: [1, 5] }
    })
    expect(() => buildDisabledScheduleIntake(intake, { type: "fixed_time", timeOfDay: "24:00" })).toThrow()
    expect(() =>
      buildDisabledScheduleIntake(intake, { type: "fixed_time", timeOfDay: "12:00", weekdays: [1, 1] })
    ).toThrow()
    expect(() => buildDisabledScheduleIntake(intake, { type: "interval", everyMs: 1 })).toThrow()
    const webhook = {
      maxDeliveryAgeMinutes: 5,
      signature: { header: "X-Signature", encoding: "hex", prefix: "sha256=", secretRef: "private-ref" } as const,
      webhookUrl: "https://example.invalid/private-token"
    }
    const descriptor = buildDisabledWebhookIntake(intake, webhook)
    expect(descriptor).toMatchObject({
      enabled: false,
      schedule: {
        type: "webhook",
        maxDeliveryAgeMinutes: 5,
        signature: { header: "x-signature", encoding: "hex", prefix: "sha256=" }
      }
    })
    expect(JSON.stringify(descriptor)).not.toContain("private-")
    expect(() => buildDisabledWebhookIntake(intake, { ...webhook, maxDeliveryAgeMinutes: 0 })).toThrow()
  })

  it("acknowledges only the current incident generation and retains uncertainty", () => {
    const { journal, lease } = fixture()
    const input = { incidentId: "incident-1", generation: 2, operatorId: "operator-1", note: "Reviewed locally." }
    journal.reserveEffect(lease, "effect-1", "task_cancel", {})
    journal.markEffect(lease, "effect-1", "prepared", "uncertain")
    journal.transaction(lease, () =>
      journal.write("operator-incident", input.incidentId, { active: true, generation: 2 }, 0)
    )
    expect(() => acknowledgeLocalIncident(journal, lease, { ...input, incidentId: "unknown" })).toThrow()
    expect(() => acknowledgeLocalIncident(journal, lease, { ...input, generation: 1 })).toThrow()
    expect(() => acknowledgeLocalIncident(journal, lease, { ...input, note: "a".repeat(1025) })).toThrow()
    const id = acknowledgeLocalIncident(journal, lease, input)
    expect(acknowledgeLocalIncident(journal, lease, input)).toBe(id)
    expect(journal.read("project", "host-incident-ack", id)?.value).toEqual(input)
    expect(journal.effect("effect-1")?.status).toBe("uncertain")
    expect(journal.read("project", "operator-incident", input.incidentId)?.value).toEqual({
      active: true,
      generation: 2
    })
  })

  it("accepts percent-encoded T3 taskId and double-encoded latestTerminalRunId values", () => {
    const dir = mkdtempSync(join(tmpdir(), "t3-host-events-pct-"))
    cleanup.push(() => rmSync(dir, { force: true, recursive: true }))
    const journal = new T3Journal(join(dir, "journal.sqlite"))
    cleanup.push(() => journal.close())
    const lease = journal.acquire("project")!
    const encodedBinding = {
      workflowId: "0b3e273552d0e5e302fd5bbad9d9c55613cbf43a28b22a1fe72511ada015b584",
      assignmentId: "4155033d61a3472bacf0d9127ca89593b0e4e499b2ca578eb0fbb2ec677a1da3",
      taskId:
        "node:delegated-task:command%3Amcp%3Aada5cd9a-5d7d-4408-9412-36a17357451a%3Adelegate-task%3A4155033d61a3472bacf0d9127ca89593b0e4e499b2ca578eb0fbb2ec677a1da3"
    }
    journal.transaction(lease, () => {
      journal.write(
        "workflow",
        encodedBinding.workflowId,
        {
          id: encodedBinding.workflowId,
          assignments: [
            { id: encodedBinding.assignmentId, taskId: encodedBinding.taskId, status: "running", runId: null }
          ]
        },
        0
      )
    })
    const wake: T3HostWake = {
      ...encodedBinding,
      kind: "completion",
      status: "completed",
      latestTerminalRunId:
        "run:thread:thread%3Adelegated-task%3Acommand%253Amcp%253Aada5cd9a-5d7d-4408-9412-36a17357451a%253Adelegate-task%253A4155033d61a3472bacf0d9127ca89593b0e4e499b2ca578eb0fbb2ec677a1da3:ordinal:1"
    }
    expect(coalesceHostWakes(journal, lease, [wake, wake])).toEqual(["import", "duplicate"])
  })
})
