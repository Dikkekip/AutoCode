import { type T3OutcomeEvent, t3OutcomeMetrics } from "@openclaw/evaluation"
import { describe, expect, it } from "vitest"

const event = (id: number, kind: string, data: Record<string, unknown> = {}): T3OutcomeEvent => ({
  id,
  createdAt: id * 100,
  kind: `t3.workflow.${kind}`,
  data,
  subject: "one"
})
describe("T3 outcome cohorts", () => {
  it("distinguishes publication and closure from native deployment/retained success and keeps usage unknown", () => {
    const events = [
      event(1, "admitted", { sourceRevision: "a" }),
      event(2, "attempt", { attempt: 1 }),
      event(3, "reviewed", { accepted: false }),
      event(4, "repair"),
      event(5, "attempt", { attempt: 2 }),
      event(6, "reviewed", { accepted: true }),
      event(7, "published"),
      event(8, "closed")
    ]
    const report = t3OutcomeMetrics([...events, events[0]!], { from: 0, to: 200, asOf: 900 })
    expect(report.denominators).toMatchObject({
      admitted: 1,
      reviewed: 1,
      published: 1,
      closed: 1,
      deploymentObserved: 0,
      retentionObserved: 0,
      costKnown: 0
    })
    expect(report.workflows[0]).toMatchObject({
      attempts: 2,
      repairs: 1,
      published: true,
      closed: true,
      firstPassPublication: false,
      deployed: false,
      retained: null,
      cost: null,
      usage: "unknown"
    })
    expect(t3OutcomeMetrics(events, { from: 0, to: 200, asOf: 650 }).workflows[0]).toMatchObject({
      published: false,
      closed: false
    })
    expect(() =>
      t3OutcomeMetrics([...events, { ...events[0]!, subject: "conflict" }], { from: 0, to: 200, asOf: 900 })
    ).toThrow("Conflicting")
  })
  it("retains immutable first-admission cohort boundaries", () => {
    const events = [event(1, "admitted"), event(2, "admitted"), event(3, "published")]
    expect(t3OutcomeMetrics(events, { from: 200, to: 400, asOf: 400 }).denominators.admitted).toBe(0)
    expect(t3OutcomeMetrics([event(2, "published")], { from: 0, to: 400, asOf: 400 }).missingAdmissionHistory).toBe(1)
  })
})

it("aggregates multiple cumulative settlements once and preserves missing-history and cross-project uncertainty", () => {
  const budget = (id: number, kind: string, data: Record<string, unknown>): T3OutcomeEvent => ({
    id,
    kind: `budget.${kind}`,
    createdAt: id * 100,
    subject: "one",
    data: { projectId: "project", ...data }
  })
  const events = [
    event(1, "admitted"),
    budget(2, "reserved", { id: "a", amount: { tokens: 10, currency: 1 } }),
    budget(3, "reserved", { id: "b", amount: { tokens: 10, currency: 1 } }),
    budget(4, "unknown", { reservationId: "a", actual: { tokens: 8 } }),
    budget(5, "settled", { reservationId: "b", actual: { tokens: 9, timeMs: 10, currency: 0.5, actions: 1 } }),
    budget(6, "settled", { reservationId: "a", actual: { tokens: 8, timeMs: 20, currency: 0.2, actions: 1 } }),
    budget(7, "settled", { projectId: "foreign", reservationId: "a", actual: { tokens: 100 } })
  ]
  const window = { from: 0, to: 200, asOf: 900 }
  const known = t3OutcomeMetrics([...events, events[5]!], window, "project")
  expect(known.workflows[0]).toMatchObject({
    usage: "actual",
    cost: 0.7,
    actual: { tokens: 17, timeMs: 30, currency: 0.7, actions: 2 },
    usageReservations: 2
  })
  expect(t3OutcomeMetrics(events, { ...window, asOf: 550 }, "project").workflows[0]).toMatchObject({
    usage: "partial",
    cost: null,
    actual: { tokens: 17, currency: null }
  })
  expect(
    t3OutcomeMetrics(
      [...events, budget(8, "settled", { reservationId: "missing", actual: { tokens: 5 } })],
      window,
      "project"
    ).workflows[0]
  ).toMatchObject({ usage: "unknown", cost: null, missingReservationHistory: 1 })
  expect(() =>
    t3OutcomeMetrics(
      [...events, budget(8, "settled", { reservationId: "a", actual: { tokens: 5 } })],
      window,
      "project"
    )
  ).toThrow("Conflicting measured")
})
