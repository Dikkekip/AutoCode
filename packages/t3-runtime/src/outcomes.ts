import { type T3OutcomeEvent, type T3OutcomeWindow, t3OutcomeMetrics } from "@openclaw/evaluation"
import type { T3Journal } from "./journal.js"
/** Read-only projection; journal sequence IDs make duplicate wake imports idempotent. */
export function t3OutcomeReport(journal: T3Journal, projectId: string, window: T3OutcomeWindow) {
  const events = journal.db
    .prepare(
      "SELECT sequence,kind,subject,data,created FROM events WHERE project=? AND (kind LIKE 't3.workflow.%' OR kind LIKE 'budget.%') ORDER BY sequence"
    )
    .all(projectId)
    .map((r) => ({
      id: Number(r.sequence),
      kind: String(r.kind),
      subject: String(r.subject),
      createdAt: Number(r.created),
      data: JSON.parse(String(r.data))
    })) as T3OutcomeEvent[]
  return t3OutcomeMetrics(events, window, projectId)
}
