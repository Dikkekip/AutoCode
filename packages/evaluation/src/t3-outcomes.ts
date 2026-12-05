/** T3 publication is not native deployment. These cohorts never manufacture deployment or retention. */
export interface T3OutcomeEvent {
  id: number
  kind: string
  subject: string
  createdAt: number
  data: Record<string, unknown>
}
export interface T3OutcomeWindow {
  from: number
  to: number
  asOf: number
}
export function t3OutcomeMetrics(events: readonly T3OutcomeEvent[], window: T3OutcomeWindow, projectId?: string) {
  if (
    ![window.from, window.to, window.asOf].every(Number.isFinite) ||
    window.from > window.to ||
    window.to > window.asOf
  )
    throw new Error("Invalid T3 outcome window")
  const unique = new Map<number, T3OutcomeEvent>()
  for (const event of events) {
    if (!Number.isSafeInteger(event.id) || event.id < 1 || !Number.isFinite(event.createdAt))
      throw new Error("Invalid T3 outcome event")
    if (unique.has(event.id) && JSON.stringify(unique.get(event.id)) !== JSON.stringify(event))
      throw new Error("Conflicting T3 event replay")
    unique.set(event.id, event)
  }
  const ordered = [...unique.values()]
    .filter((e) => e.createdAt <= window.asOf)
    .sort((a, b) => a.createdAt - b.createdAt || a.id - b.id)
  const admitted = new Map<string, T3OutcomeEvent>()
  for (const event of ordered)
    if (event.kind === "t3.workflow.admitted" && !admitted.has(event.subject)) admitted.set(event.subject, event)
  const workflows = [...admitted.values()]
    .filter((a) => a.createdAt >= window.from && a.createdAt < window.to)
    .map((admission) => {
      // Admission selects the cohort, not the start of its cost history. Research and
      // planner dispatches normally reserve/settle before admission (and before from).
      const history = ordered.filter((e) => e.subject === admission.subject)
      const lifecycle = history.filter((e) => e.id >= admission.id)
      const repairs = lifecycle.filter((e) => e.kind === "t3.workflow.repair")
      const publications = lifecycle.filter((e) => e.kind === "t3.workflow.published")
      const closure = lifecycle.find((e) => e.kind === "t3.workflow.closed")
      const reviews = lifecycle.filter((e) => e.kind === "t3.workflow.reviewed")
      const attempts = new Set(lifecycle.filter((e) => e.kind === "t3.workflow.attempt").map((e) => e.data.attempt))
      const reservations = new Map<string, { amount: Record<string, number>; actual: Record<string, number> }>()
      const missingReservations = new Set<string>()
      for (const e of history) {
        if (projectId !== undefined && e.data.projectId !== projectId) continue
        if (e.kind === "budget.reserved" && typeof e.data.id === "string") {
          if (reservations.has(e.data.id)) throw new Error("Duplicate reservation history")
          reservations.set(e.data.id, { amount: e.data.amount as Record<string, number>, actual: {} })
        }
        if (
          ["budget.settled", "budget.unknown", "budget.overrun"].includes(e.kind) &&
          typeof e.data.reservationId === "string"
        ) {
          const reservation = reservations.get(e.data.reservationId)
          if (!reservation) {
            missingReservations.add(e.data.reservationId)
            continue
          } // Missing history remains unknown.
          const actual = e.data.actual as Record<string, number>
          if (!actual || Object.values(actual).some((n) => !Number.isFinite(n) || n < 0))
            throw new Error("Invalid measured usage")
          for (const [unit, value] of Object.entries(actual)) {
            if (reservation.actual[unit] !== undefined && reservation.actual[unit] !== value)
              throw new Error("Conflicting measured usage")
            reservation.actual[unit] = value
          }
        }
      }
      const units = ["timeMs", "tokens", "currency", "actions"]
      const actual = Object.fromEntries(
        units.map((unit) => [
          unit,
          !missingReservations.size &&
          reservations.size &&
          [...reservations.values()].every((r) => r.actual[unit] !== undefined)
            ? [...reservations.values()].reduce((sum, r) => sum + r.actual[unit]!, 0)
            : null
        ])
      )
      const knownUnits = Object.values(actual).filter((n) => n !== null).length
      return {
        workflowId: admission.subject,
        admittedAt: admission.createdAt,
        admission: admission.data,
        attempts: attempts.size,
        repairs: repairs.length,
        reviewed: reviews.length > 0,
        accepted: reviews.some((e) => e.data.accepted === true),
        published: publications.length > 0,
        publishedAt: publications[0]?.createdAt ?? null,
        firstPassPublication: publications.length > 0 && !repairs.some((e) => e.id <= publications[0]!.id),
        closed: !!closure,
        closedAt: closure?.createdAt ?? null,
        deployed: false,
        retained: null,
        cost: actual.currency ?? null,
        actual,
        usage: knownUnits === 0 ? "unknown" : knownUnits === units.length ? "actual" : "partial",
        usageReservations: reservations.size,
        missingReservationHistory: missingReservations.size,
        evidenceEventIds: history.map((e) => e.id)
      }
    })
  return {
    version: 1,
    window,
    cohort: "T3 first admission in [from,to); observation through asOf",
    denominators: {
      admitted: workflows.length,
      reviewed: workflows.filter((w) => w.reviewed).length,
      published: workflows.filter((w) => w.published).length,
      closed: workflows.filter((w) => w.closed).length,
      deploymentObserved: 0,
      retentionObserved: 0,
      costKnown: workflows.filter((w) => w.cost !== null).length,
      usageKnown: workflows.filter((w) => w.usage === "actual").length,
      usagePartial: workflows.filter((w) => w.usage === "partial").length
    },
    missingAdmissionHistory: new Set(
      ordered.filter((e) => e.kind.startsWith("t3.workflow.") && !admitted.has(e.subject)).map((e) => e.subject)
    ).size,
    workflows
  }
}
