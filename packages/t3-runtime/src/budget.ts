import {
  type BudgetAmount,
  type BudgetPolicy,
  type BudgetWindow,
  budgetUnits,
  reserveBudgetWindow,
  settleBudgetWindow
} from "@autocode/governance-runtime"
import { validateNativeBudgetAmount, validateNativeBudgetPolicy } from "@openclaw/domain"
import { assertT3ProtectedRoot, readT3ProtectedArtifact } from "./capabilities.js"
import { authorizeT3Decision, prepareT3Mutation, type T3HumanAdapter } from "./decisions.js"
import type { T3Journal, T3Lease } from "./journal.js"
import { digest } from "./personas.js"
import type { T3Workflow } from "./workflow.js"

export interface T3BudgetReservation {
  version: 1
  id: string
  projectId: string
  workflowId: string
  attempt: number
  purpose: string
  policyDigest: string
  amount: BudgetAmount
  actual: BudgetAmount
  windows: string[]
  state: "reserved" | "unknown" | "settled"
  createdAt: number
}
/** All mutation methods compose inside the caller's synchronous fenced transaction.
 * There is no refund, reset, rollover, or worker-provided safety override API. */
export class T3BudgetLedger {
  readonly policy: BudgetPolicy
  constructor(
    readonly journal: T3Journal,
    policy: BudgetPolicy,
    private readonly clock = Date.now
  ) {
    this.policy = validateNativeBudgetPolicy(policy)
  }
  reserveInTransaction(
    projectId: string,
    input: { id: string; workflowId: string; attempt: number; purpose: string; amount: BudgetAmount }
  ): T3BudgetReservation {
    this.journal.assertTransaction(projectId)
    for (const key of ["id", "workflowId", "purpose"] as const)
      if (!input[key]?.trim() || input[key].length > 512) throw new Error("Budget identity required")
    if (!Number.isSafeInteger(input.attempt) || input.attempt < 1) throw new Error("Budget attempt required")
    validateNativeBudgetAmount(input.amount)
    if (!Object.keys(input.amount).length) throw new Error("Known dispatch estimates required")
    const prior = this.journal.read<T3BudgetReservation>(projectId, "budget-reservation", input.id)?.value
    const policyDigest = digest(this.policy)
    if (prior) {
      if (
        digest({
          id: prior.id,
          workflowId: prior.workflowId,
          attempt: prior.attempt,
          purpose: prior.purpose,
          amount: prior.amount,
          policyDigest: prior.policyDigest
        }) !== digest({ ...input, policyDigest })
      )
        throw new Error("Budget reservation identity reused with changed context")
      return prior
    }
    if (
      this.policy.unknownUsage === "deny" &&
      this.journal.list<T3BudgetReservation>(projectId, "budget-reservation").some((r) => r.value.state === "unknown")
    )
      throw new Error("Unknown prior usage blocks optional T3 work")
    const now = this.clock()
    const keys = {
      project: "project",
      day: `day:${new Date(now).toISOString().slice(0, 10)}`,
      workflow: `workflow:${digest(input.workflowId)}`,
      attempt: `attempt:${digest([input.workflowId, input.attempt])}`
    }
    for (const scope of ["project", "day", "workflow", "attempt"] as const) {
      const row = this.journal.read<BudgetWindow>(projectId, "budget-window", keys[scope])
      const next = reserveBudgetWindow(
        row?.value ?? { reserved: {}, consumed: {} },
        input.amount,
        this.policy.limits[scope],
        this.policy.safetyReserve
      )
      this.journal.write("budget-window", keys[scope], next, row?.version ?? 0)
    }
    const reservation: T3BudgetReservation = {
      version: 1,
      projectId,
      ...structuredClone(input),
      policyDigest,
      actual: {},
      windows: Object.values(keys),
      state: "reserved",
      createdAt: now
    }
    this.journal.write("budget-reservation", input.id, reservation, 0)
    this.journal.event("budget.reserved", input.workflowId, reservation)
    return reservation
  }
  settle(lease: T3Lease, id: string, actual: BudgetAmount | null): T3BudgetReservation {
    return this.journal.transaction(lease, () => this.settleInTransaction(lease.projectId, id, actual))
  }
  /** Measurements are cumulative per unit. Unknown units retain their original reservation.
   * Overruns are accounted in full, even above a cap, and block future reservations. */
  settleInTransaction(projectId: string, id: string, actual: BudgetAmount | null): T3BudgetReservation {
    this.journal.assertTransaction(projectId)
    const row = this.journal.read<T3BudgetReservation>(projectId, "budget-reservation", id)
    if (!row) throw new Error("Unknown T3 budget reservation")
    const r = row.value
    if (r.projectId !== projectId) throw new Error("Budget project identity mismatch")
    if (actual !== null) validateNativeBudgetAmount(actual)
    const fresh: BudgetAmount = {}
    for (const unit of budgetUnits) {
      if (actual?.[unit] === undefined) continue
      if (r.actual[unit] !== undefined && r.actual[unit] !== actual[unit])
        throw new Error("Observed usage cannot change")
      if (r.actual[unit] === undefined) fresh[unit] = actual[unit]!
    }
    if (!Object.keys(fresh).length && r.state !== "reserved") return r
    for (const windowId of r.windows) {
      const w = this.journal.read<BudgetWindow>(projectId, "budget-window", windowId)!
      this.journal.write("budget-window", windowId, settleBudgetWindow(w.value, r.amount, fresh), w.version)
    }
    r.actual = { ...r.actual, ...fresh }
    r.state = budgetUnits.some((unit) => r.amount[unit] !== undefined && r.actual[unit] === undefined)
      ? "unknown"
      : "settled"
    this.journal.write("budget-reservation", id, r, row.version)
    const overrun = budgetUnits.some((unit) => (r.actual[unit] ?? 0) > (r.amount[unit] ?? 0))
    this.journal.event(
      overrun ? "budget.overrun" : r.state === "unknown" ? "budget.unknown" : "budget.settled",
      r.workflowId,
      {
        projectId,
        reservationId: id,
        workflowId: r.workflowId,
        attempt: r.attempt,
        policyDigest: r.policyDigest,
        purpose: r.purpose,
        state: r.state,
        actual: r.actual,
        reserved: r.amount
      }
    )
    return r
  }
  explain(projectId: string) {
    return {
      version: 1,
      policyDigest: digest(this.policy),
      windows: this.journal.list<BudgetWindow>(projectId, "budget-window"),
      reservations: this.journal.list<T3BudgetReservation>(projectId, "budget-reservation")
    }
  }
}

export interface T3UsageMeasurement {
  version: 1
  projectId: string
  reservationId: string
  workflowId: string
  attempt: number
  assignmentId: string
  providerInstanceId: string
  model: string
  revision: string
  policyDigest: string
  measuredAt: number
  actual: BudgetAmount
}
/** Trusted host import. A model completion can only settle unknown usage. */
export class T3UsageImporter {
  constructor(
    readonly ledger: T3BudgetLedger,
    readonly artifactRoot: string,
    readonly repository: string,
    readonly agentIds: readonly string[],
    private readonly clock = Date.now
  ) {
    assertT3ProtectedRoot(artifactRoot, repository)
  }
  import(
    lease: T3Lease,
    artifact: { path: string; sha256: string },
    authenticate: T3HumanAdapter
  ): T3BudgetReservation {
    artifact = structuredClone(artifact)
    return prepareT3Mutation(this.ledger.journal, lease, (journal) => {
      const value = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          readT3ProtectedArtifact(this.artifactRoot, artifact.path, artifact.sha256)
        )
      ) as T3UsageMeasurement
      const reservation = journal.read<T3BudgetReservation>(
        lease.projectId,
        "budget-reservation",
        value.reservationId
      )?.value
      const workflow = journal.read<T3Workflow>(lease.projectId, "workflow", value.workflowId)?.value
      const assignment = workflow?.assignments.find((a) => a.id === value.assignmentId)
      if (
        value.version !== 1 ||
        value.projectId !== lease.projectId ||
        !reservation ||
        !assignment ||
        reservation.projectId !== value.projectId ||
        reservation.policyDigest !== digest(this.ledger.policy) ||
        reservation.workflowId !== value.workflowId ||
        reservation.attempt !== value.attempt ||
        value.assignmentId !== value.reservationId ||
        reservation.purpose !== assignment.role ||
        assignment.providerInstanceId !== value.providerInstanceId ||
        !assignment.model ||
        assignment.model !== value.model ||
        assignment.revision !== value.revision ||
        !["completed", "failed", "cancelled"].includes(assignment.status) ||
        workflow!.policyDigest !== value.policyDigest ||
        !Number.isFinite(value.measuredAt) ||
        value.measuredAt < reservation.createdAt ||
        value.measuredAt > this.clock()
      )
        throw new Error("Exact authenticated terminal assignment usage binding required")
      validateNativeBudgetAmount(value.actual)
      if (!Object.keys(value.actual).length) throw new Error("Measured usage units required")
      const authority = authorizeT3Decision(
        journal,
        lease,
        {
          action: "usage.import",
          subject: value.assignmentId,
          workflowId: value.workflowId,
          policyDigest: value.policyDigest,
          payloadDigest: digest({ value, artifact })
        },
        this.agentIds,
        this.clock,
        authenticate
      )
      readT3ProtectedArtifact(this.artifactRoot, artifact.path, artifact.sha256)
      const result = new T3BudgetLedger(journal, this.ledger.policy, this.clock).settleInTransaction(
        lease.projectId,
        value.reservationId,
        value.actual
      )
      journal.event("budget.measurement-imported", value.workflowId, {
        reservationId: value.reservationId,
        artifactDigest: artifact.sha256,
        authority
      })
      return result
    })
  }
}
