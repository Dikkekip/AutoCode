export type IncidentCause =
  | "approval_required"
  | "uncertain_effect"
  | "repair_repeated"
  | "budget_exhausted"
  | "rollback"
  | "verified_completion"
export interface IncidentSignal {
  workflowId: string
  attemptId: string
  cause: IncidentCause
}
export interface NotificationPolicy {
  enabled: boolean
  quietHours: { timeZone: string; startHour: number; endHour: number }
  urgentBypassQuietHours: boolean
  reminderMs?: number
  digestMs?: number
}
export interface Notification {
  id: string
  incidentId: string
  boardId: string
  workflowId: string
  attemptId: string
  cause: IncidentCause
  urgency: "normal" | "urgent"
  summary: string
  nextAction: string
  evidencePointer: string
  state: "pending" | "delivered" | "cancelled"
  createdAt: number
  deliveredAt?: number
}
export const incidentDescriptions: Record<IncidentCause, { summary: string; nextAction: string; urgent: boolean }> = {
  approval_required: {
    summary: "Independent operator decision required",
    nextAction: "Inspect workflow evidence and its permitted recovery plan",
    urgent: false
  },
  uncertain_effect: {
    summary: "An external effect has an unresolved outcome",
    nextAction: "Inspect the external operation before any retry",
    urgent: true
  },
  repair_repeated: {
    summary: "The workflow has required repeated repair",
    nextAction: "Inspect prior attempt evidence and decide whether to continue",
    urgent: false
  },
  budget_exhausted: {
    summary: "The workflow budget is exhausted",
    nextAction: "Inspect usage and the reviewed budget before admitting more work",
    urgent: false
  },
  rollback: {
    summary: "Deployment rollback was observed",
    nextAction: "Inspect restored revision and health evidence",
    urgent: true
  },
  verified_completion: {
    summary: "Exact-revision deployment was verified",
    nextAction: "Inspect deployment and retention observation evidence",
    urgent: false
  }
}
export function notificationQuiet(policy: NotificationPolicy, now: number) {
  const { startHour, endHour, timeZone } = policy.quietHours
  if (![startHour, endHour].every((hour) => Number.isInteger(hour) && hour >= 0 && hour < 24))
    throw new Error("Invalid notification quiet hours")
  const hour = Number(
    new Intl.DateTimeFormat("en-GB", { timeZone, hour: "numeric", hourCycle: "h23" }).format(new Date(now))
  )
  return startHour === endHour
    ? false
    : startHour < endHour
      ? hour >= startHour && hour < endHour
      : hour >= startHour || hour < endHour
}
