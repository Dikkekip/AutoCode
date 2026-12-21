import {
  type BudgetAmount,
  type BudgetPolicy,
  decideResolutionDuplicate,
  evidencePersonaSelection,
  problemIdentity
} from "@autocode/governance-runtime"
import {
  assertCandidateAuthorization,
  assertVerificationCoverage,
  candidateAuthorization,
  protectedCoverage,
  type T3Authorization,
  type T3CandidatePolicy,
  type T3CommittedCandidate
} from "./authorization.js"
import { T3BudgetLedger } from "./budget.js"
import { authorizeT3Decision, prepareT3Mutation, type T3HumanAdapter } from "./decisions.js"
import type { T3Journal, T3Lease, T3Record } from "./journal.js"
import { deriveT3MaterialEvidence, type T3MaterialEvidence } from "./material-evidence.js"
import { digest, type T3Persona, type T3Role } from "./personas.js"
import { assertT3Published, publicationReservations } from "./publication.js"
import { assertT3Source, sourcePath, type T3Source } from "./source.js"

export type T3Board =
  | "Planning"
  | "To Research"
  | "Researching"
  | "To Do"
  | "Doing"
  | "To Review"
  | "PR approved"
  | "Done"
export type T3Phase = T3Role | "published" | "ready" | "done" | "no-op" | "rejected" | "cancelled"
export interface T3Proposal {
  complexity?: { tier: "simple" | "routine" | "very-complex"; rationale: string }
  userWorkflow?: string
  evidenceHashes?: Record<string, string>
  title: string
  problem: string
  goal: string
  lane: string
  scope: string[]
  inspectedPaths: string[]
  acceptance: string[]
  dependencies: string[]
  risk: "low" | "medium" | "high"
  estimatedTokens: number
}
export interface T3Assignment {
  id: string
  role: T3Role
  personaId: string
  personaDigest: string
  promptDigest: string
  providerInstanceId: string
  /** Absent historical assignments cannot authorize measured model usage. */
  model?: string
  revision: string
  taskId: string | null
  runId: string | null
  status: "prepared" | "running" | "completed" | "failed" | "cancelled" | "invalid"
  resultApplied: boolean
  rejectionReason?: string
}
export interface T3CompletionRejection {
  code: string
  reason: string
  /** Older journal records omit the retry count. */
  retriesRemaining?: number
}
export interface T3Candidate {
  committed?: T3CommittedCandidate
  revision: string
  treeDigest: string
  changedPaths: string[]
  implementationTaskId: string
}
export interface T3VerificationCommandEvidence {
  name: string
  argv: string[]
  completionConfirmed?: boolean
  exitCode: number
  durationMs: number
  timedOut: boolean
  stdoutTail: string
  stderrTail: string
}
export interface T3Verification {
  authorizationDigest?: string
  coverageDigest?: string
  revision: string
  treeDigest: string
  policyDigest: string
  receiptDigest: string
  passed: boolean
  isolation: "protected" | "exported-command"
  commands?: T3VerificationCommandEvidence[]
}
export interface T3PullRequest {
  url: string
  number: number
  branch: string
  headSha: string
  state: "open" | "merged" | "closed"
  ciStatus?: "pending" | "passed" | "failed"
  reviewDecision?: string
  linkedAt: number
}
export interface T3WorkflowIntake {
  source: "research" | "operator" | "issue"
  externalKey?: string
  submittedBy?: string
}
export interface T3ReviewFinding {
  severity: "P0" | "P1" | "P2" | "P3"
  path: string
  lines: [number, number]
  title: string
  description: string
  requestedChange?: string
}

function validReviewFinding(value: unknown): value is string | T3ReviewFinding {
  if (typeof value === "string") return !!value.trim()
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const finding = value as T3ReviewFinding
  return (
    ["P0", "P1", "P2", "P3"].includes(finding.severity) &&
    typeof finding.path === "string" &&
    !!finding.path.trim() &&
    !finding.path.includes("\0") &&
    !finding.path.includes("\\") &&
    !finding.path.includes(":") &&
    finding.path.split("/").every((part) => !!part && part !== "." && part !== "..") &&
    Array.isArray(finding.lines) &&
    finding.lines.length === 2 &&
    finding.lines.every((line) => Number.isSafeInteger(line) && line > 0) &&
    finding.lines[0] <= finding.lines[1] &&
    typeof finding.title === "string" &&
    !!finding.title.trim() &&
    typeof finding.description === "string" &&
    !!finding.description.trim() &&
    (finding.requestedChange === undefined ||
      (typeof finding.requestedChange === "string" && !!finding.requestedChange.trim()))
  )
}

export interface T3Review {
  revision: string
  accepted: boolean
  findings: Array<string | T3ReviewFinding>
  criteria: Array<{ criterion: string; passed: boolean; evidence: string }>
}
export interface T3Workflow {
  id: string
  createdAt?: number
  policyDigest: string
  source: T3Source
  research: { inspectedPaths: string[]; conclusion: "proposal" | "no-op"; summary: string } | null
  researchPersonaId: string
  phase: T3Phase
  board: T3Board
  proposal: T3Proposal | null
  materialEvidence?: T3MaterialEvidence
  fingerprint: string | null
  assignments: T3Assignment[]
  candidate: T3Candidate | null
  verification: T3Verification | null
  review: (T3Review & { taskId: string }) | null
  authorization?: T3Authorization | null
  publication?: { planDigest: string; identityDigest: string }
  designApproved: boolean
  repairs: number
  reason: string | null
  admitted: boolean
  mergedRevision: string | null
  repairFrom: {
    candidate: T3Candidate | null
    verification: T3Verification | null
    review: (T3Review & { taskId: string }) | null
  } | null
  pullRequest?: T3PullRequest | null
  previousPullRequests?: T3PullRequest[]
  prRepairCount?: number
  /** Attempt offset for the ordinary repair budget after the most recent PR closure. */
  prRepairBaseRepairs?: number
  intake?: T3WorkflowIntake
  invalidAttempts?: number
}
export interface T3Policy {
  goal: string
  lanes: string[]
  maxAdmitted: number
  maxDispatches: number
  estimatedTokenBudget: number
  maxRepairs: number
  maxInvalidRetries?: number
  deadline: number
  rolePersonas: Record<T3Role, string[]>
}
export interface T3Control {
  mode: "running" | "paused" | "frozen"
  reason: string
}
export interface T3Usage {
  dispatches: number
  estimatedTokens: number
  perPersona: Record<string, number>
}

function nonempty(value: string, label: string): void {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} required`)
}
function hex(value: string, label: string, length: string): void {
  if (
    typeof value !== "string" ||
    !new RegExp(length === "40,64" ? "^(?:[a-f0-9]{40}|[a-f0-9]{64})$" : `^[a-f0-9]{${length}}$`).test(value)
  )
    throw new Error(`Invalid ${label}`)
}
function positive(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid ${label}`)
}
function overlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}
function terminal(phase: T3Phase): boolean {
  return ["published", "done", "no-op", "rejected", "cancelled"].includes(phase)
}
function hasPendingAssignment(item: T3Workflow): boolean {
  return item.assignments.some(
    (a) => a.status === "prepared" || a.status === "running" || (a.status === "completed" && !a.resultApplied)
  )
}
const board: Record<T3Phase, T3Board> = {
  research: "To Research",
  planner: "Planning",
  design: "To Do",
  implementation: "To Do",
  verification: "To Review",
  review: "To Review",
  release: "PR approved",
  ready: "PR approved",
  published: "PR approved",
  done: "Done",
  "no-op": "Planning",
  rejected: "Planning",
  cancelled: "Planning"
}

/** Trusted coordinator API. Worker text is data and must be decoded/validated before calling this API.
 * All state transitions are fenced and journaled; no method dispatches tools or trusts a worker's release claim. */
export class T3WorkflowEngine {
  readonly personas: Map<string, T3Persona>
  readonly policy: T3Policy
  readonly policyDigest: string
  readonly budget: T3BudgetLedger | undefined

  constructor(
    readonly journal: T3Journal,
    policy: T3Policy,
    personas: T3Persona[],
    private readonly clock = Date.now,
    readonly candidatePolicy?: T3CandidatePolicy,
    budgetPolicy?: BudgetPolicy
  ) {
    this.candidatePolicy = candidatePolicy ? structuredClone(candidatePolicy) : undefined
    this.budget = budgetPolicy ? new T3BudgetLedger(journal, budgetPolicy, clock) : undefined
    this.policy = structuredClone(policy)
    this.personas = new Map(structuredClone(personas).map((p) => [p.definition.id, p]))
    this.policyDigest = digest({ policy: this.policy, personas: [...this.personas.values()] })
    nonempty(policy.goal, "Project goal")
    for (const key of ["maxAdmitted", "maxDispatches", "estimatedTokenBudget", "deadline"] as const)
      positive(policy[key], key)
    if (!Number.isSafeInteger(policy.maxRepairs) || policy.maxRepairs < 0) throw new Error("Invalid repair budget")
    if (
      policy.maxInvalidRetries !== undefined &&
      (!Number.isSafeInteger(policy.maxInvalidRetries) || policy.maxInvalidRetries < 0)
    )
      throw new Error("Invalid malformed-result retry budget")
    if (!policy.lanes.length || new Set(policy.lanes).size !== policy.lanes.length)
      throw new Error("Unique project lanes required")
    for (const role of [
      "research",
      "planner",
      "design",
      "implementation",
      "verification",
      "review",
      "release"
    ] as const) {
      if (!policy.rolePersonas[role]?.length || policy.rolePersonas[role].some((id) => !this.personas.has(id)))
        throw new Error(`Configured persona required for ${role}`)
    }
    for (const persona of this.personas.values()) {
      if (digest({ definition: persona.definition, manager: persona.manager }) !== persona.digest)
        throw new Error("Persona digest mismatch")
      const weight = persona.manager?.taskQuotaWeight ?? 1
      if (!Number.isFinite(weight) || weight <= 0) throw new Error("Invalid persona quota weight")
    }
  }

  get(projectId: string, id: string): T3Record<T3Workflow> {
    const row = this.journal.read<T3Workflow>(projectId, "workflow", id)
    if (!row) throw new Error(`Unknown workflow: ${id}`)
    return row
  }

  control(projectId: string): T3Control {
    return this.journal.read<T3Control>(projectId, "control", "project")?.value ?? { mode: "running", reason: "" }
  }

  setControl(lease: T3Lease, mode: T3Control["mode"], reason: string): void {
    if (!["running", "paused", "frozen"].includes(mode)) throw new Error("Invalid project control")
    nonempty(reason, "Control reason")
    this.journal.transaction(lease, () => {
      const previous = this.journal.read<T3Control>(lease.projectId, "control", "project")
      this.journal.write("control", "project", { mode, reason }, previous?.version ?? 0)
    })
  }

  startResearch(lease: T3Lease, id: string, personaId: string, source: T3Source): T3Workflow {
    nonempty(id, "Workflow ID")
    assertT3Source(source)
    this.authorizePersona(personaId, "research")
    return this.journal.transaction(lease, () => {
      this.assertRunning(lease)
      const prior = this.journal.read<T3Workflow>(lease.projectId, "workflow", id)
      if (prior) {
        if (prior.value.policyDigest !== this.policyDigest)
          throw new Error("Research policy changed; use a new investigation identity")
        if (prior.value.researchPersonaId !== personaId || prior.value.source.digest !== source.digest)
          throw new Error("Research delivery identity collision")
        return prior.value
      }
      const item: T3Workflow = {
        id,
        createdAt: this.clock(),
        policyDigest: this.policyDigest,
        source: structuredClone(source),
        research: null,
        researchPersonaId: personaId,
        phase: "research",
        board: "To Research",
        proposal: null,
        fingerprint: null,
        assignments: [],
        candidate: null,
        verification: null,
        review: null,
        designApproved: false,
        repairs: 0,
        reason: null,
        admitted: false,
        mergedRevision: null,
        repairFrom: null
      }
      this.journal.write("workflow", id, item, 0)
      return item
    })
  }

  /** Host-only adapter authenticates the operator outside worker JSON. An override never bypasses scope/capacity/budgets. */
  allowDuplicate(lease: T3Lease, id: string, expiresAt: number, authorize: T3HumanAdapter): void {
    prepareT3Mutation(this.journal, lease, (journal) => {
      const item = journal.read<T3Workflow>(lease.projectId, "workflow", id)!.value
      this.assertPolicy(item)
      if (
        item.phase !== "planner" ||
        !item.proposal ||
        !Number.isFinite(expiresAt) ||
        expiresAt <= this.clock() ||
        expiresAt > this.clock() + 7 * 86400000
      )
        throw new Error("Current planner proposal and bounded override expiry required")
      const proposalDigest = digest(item.proposal)
      const authority = authorizeT3Decision(
        journal,
        lease,
        {
          action: "dedupe.override",
          subject: id,
          workflowId: id,
          policyDigest: this.policyDigest,
          payloadDigest: digest({ proposalDigest, expiresAt })
        },
        [...this.personas.keys()],
        this.clock,
        authorize
      )
      const row = journal.read(lease.projectId, "dedupe-override", id)
      journal.write("dedupe-override", id, { proposalDigest, expiresAt, ...authority }, row?.version ?? 0)
      journal.event("t3.workflow.operator-action", id, {
        action: "dedupe-override",
        proposalDigest,
        expiresAt,
        ...authority
      })
    })
  }

  /** Eligibility is filtered before scoring; evidence cannot grant a role or break independence. */
  personaSelection(projectId: string, role: T3Role, eligible?: readonly string[], workflow?: T3Workflow) {
    const usage = this.usage(projectId)
    const independent = (id: string) => {
      if (!workflow) return true
      if (role === "planner" && id === workflow.researchPersonaId) return false
      return !workflow.assignments.some(
        (a) =>
          a.personaId === id &&
          ((["design", "verification", "review", "release"].includes(role) && a.role === "implementation") ||
            (role === "implementation" &&
              ["planner", "design", "verification", "review", "release"].includes(a.role)) ||
            (["verification", "review", "release"].includes(role) &&
              ["verification", "review", "release"].includes(a.role) &&
              role !== a.role))
      )
    }
    const ids = this.policy.rolePersonas[role].filter((id) => (!eligible || eligible.includes(id)) && independent(id))
    if (!ids.length) throw new Error("No authorized independent persona in required coder tier; no downshift permitted")
    // Immutable terminal outcomes survive repair, unlike the current candidate projection.
    // Legacy events lacking complete bindings are unknown and excluded.
    const outcomes = this.journal.db
      .prepare(
        "SELECT subject,data FROM events WHERE project=? AND kind='t3.workflow.selection-outcome' ORDER BY sequence"
      )
      .all(projectId)
      .flatMap((row) => {
        const outcome = JSON.parse(String(row.data)) as {
          policyDigest: string
          role: T3Role
          personaId: string
          accepted: boolean
          assignmentId: string
          evaluatorId: string
          revision: string
          sourceDigest: string
        }
        const item = this.journal.read<T3Workflow>(projectId, "workflow", String(row.subject))?.value
        if (
          !item ||
          item.policyDigest !== this.policyDigest ||
          outcome.policyDigest !== this.policyDigest ||
          outcome.sourceDigest !== item.source.digest ||
          typeof outcome.accepted !== "boolean"
        )
          return []
        const producer = item.assignments.find((a) => a.id === outcome.assignmentId)
        const evaluator = item.assignments.find((a) => a.id === outcome.evaluatorId)
        if (
          !producer ||
          !evaluator ||
          producer.status !== "completed" ||
          !producer.resultApplied ||
          evaluator.status !== "completed" ||
          !evaluator.resultApplied ||
          producer.role !== outcome.role ||
          producer.personaId !== outcome.personaId ||
          producer.personaId === evaluator.personaId ||
          evaluator.revision !== outcome.revision ||
          !(outcome.role === "research"
            ? evaluator.role === "planner"
            : outcome.role === "implementation" && ["verification", "review"].includes(evaluator.role))
        )
          return []
        return [outcome]
      })
    const selection = evidencePersonaSelection(
      ids.map((id) => {
        const persona = this.personas.get(id)!
        const observations = outcomes.filter((o) => o.role === role && o.personaId === id)
        return {
          id,
          weight: persona.manager?.taskQuotaWeight ?? 1,
          dispatches: usage.perPersona[id] ?? 0,
          observations: observations.length,
          accepted: observations.filter((o) => o.accepted).length
        }
      })
    )
    return {
      ...selection,
      observationSemantics:
        role === "research"
          ? "Independent planner admission decisions; not implementation success or deployment efficacy"
          : "Independent terminal verification/review outcomes; unknown evidence excluded"
    }
  }
  selectPersona(projectId: string, role: T3Role, eligible?: readonly string[], workflow?: T3Workflow): T3Persona {
    return this.personas.get(this.personaSelection(projectId, role, eligible, workflow).personaId)!
  }

  prepareAssignment(
    lease: T3Lease,
    id: string,
    assignment: Omit<T3Assignment, "taskId" | "runId" | "status" | "resultApplied">,
    estimatedTokens: number,
    dispatch?: {
      effectId: string
      tool: string
      arguments: Record<string, unknown>
      estimate?: BudgetAmount
      governance?: unknown
    }
  ): T3Workflow {
    positive(estimatedTokens, "Dispatch token reservation")
    return this.change(lease, id, (item) => {
      this.assertRunning(lease)
      if (
        item.phase !== assignment.role ||
        item.assignments.some((a) => a.status === "prepared" || a.status === "running")
      )
        throw new Error("Workflow is not dispatchable")
      if (item.assignments.at(-1)?.status === "completed" && !item.assignments.at(-1)?.resultApplied)
        throw new Error("Import the observed result before dispatching another responsibility")
      this.authorizePersona(assignment.personaId, assignment.role)
      const persona = this.personas.get(assignment.personaId)!
      if (assignment.personaDigest !== persona.digest) throw new Error("Assignment persona changed")
      if (assignment.role === "research" && assignment.personaId !== item.researchPersonaId)
        throw new Error("Research persona changed")
      const revision = item.candidate?.revision ?? item.source.revision
      if (assignment.revision !== revision) throw new Error("Assignment source is stale")
      nonempty(assignment.id, "Assignment ID")
      nonempty(assignment.providerInstanceId, "Provider identity")
      hex(assignment.promptDigest, "prompt digest", "64")
      if (
        this.journal
          .list<T3Workflow>(lease.projectId, "workflow")
          .some((row) => row.value.assignments.some((a) => a.id === assignment.id))
      )
        throw new Error("Assignment identity already exists")
      const implementation = item.assignments.filter((a) => a.role === "implementation")
      if (
        ["design", "verification", "review", "release"].includes(assignment.role) &&
        implementation.some((a) => a.personaId === assignment.personaId)
      )
        throw new Error("Implementation must have independent verification, review and release personas")
      if (
        assignment.role === "planner" &&
        item.intake?.source !== "operator" &&
        item.intake?.source !== "issue" &&
        assignment.personaId === item.researchPersonaId
      )
        throw new Error("Planner admission must be independent from the proposing persona")
      if (
        assignment.role === "implementation" &&
        item.assignments.some(
          (a) =>
            ["planner", "design", "verification", "review", "release"].includes(a.role) &&
            a.personaId === assignment.personaId
        )
      )
        throw new Error("Implementation must be independent from governance and acceptance personas")
      if (
        ["verification", "review", "release"].includes(assignment.role) &&
        item.assignments.some(
          (a) =>
            ["verification", "review", "release"].includes(a.role) &&
            a.role !== assignment.role &&
            a.personaId === assignment.personaId
        )
      )
        throw new Error("Verification, review and release require distinct personas")
      if (
        item.proposal &&
        assignment.role === "implementation" &&
        !persona.definition.allowedLanes.includes(item.proposal.lane)
      )
        throw new Error("Implementation persona does not own this lane")
      const usage = this.usage(lease.projectId)
      if (
        usage.dispatches >= this.policy.maxDispatches ||
        usage.estimatedTokens + estimatedTokens > this.policy.estimatedTokenBudget
      )
        throw new Error("Project dispatch or estimated token budget exhausted")
      const previous = this.journal.read<T3Usage>(lease.projectId, "usage", "project")
      this.journal.write(
        "usage",
        "project",
        {
          dispatches: usage.dispatches + 1,
          estimatedTokens: usage.estimatedTokens + estimatedTokens,
          perPersona: { ...usage.perPersona, [assignment.personaId]: (usage.perPersona[assignment.personaId] ?? 0) + 1 }
        },
        previous?.version ?? 0
      )
      if (this.budget)
        this.budget.reserveInTransaction(lease.projectId, {
          id: assignment.id,
          workflowId: id,
          attempt: item.repairs + 1,
          purpose: assignment.role,
          amount: dispatch?.estimate ??
            this.budget.policy.estimates?.[assignment.role] ?? { tokens: estimatedTokens, actions: 1 }
        })
      if (dispatch) {
        this.journal.reserveEffectInTransaction(dispatch.effectId, dispatch.tool, dispatch.arguments)
        if (dispatch.governance) this.journal.write("dispatch-governance", assignment.id, dispatch.governance, 0)
      }
      if (assignment.role === "implementation")
        this.journal.event("t3.workflow.attempt", id, {
          attempt: item.repairs + 1,
          assignmentId: assignment.id,
          personaId: assignment.personaId
        })
      item.assignments.push({ ...assignment, taskId: null, runId: null, status: "prepared", resultApplied: false })
      if (assignment.role === "research") item.board = "Researching"
      if (assignment.role === "implementation") item.board = "Doing"
    })
  }

  attachTask(lease: T3Lease, id: string, assignmentId: string, taskId: string): void {
    nonempty(taskId, "Host task ID")
    this.change(lease, id, (item) => {
      const assignment = item.assignments.find((a) => a.id === assignmentId)
      if (
        !assignment ||
        !["prepared", "running"].includes(assignment.status) ||
        (assignment.taskId && assignment.taskId !== taskId)
      )
        throw new Error("Unexpected task receipt")
      if (
        this.journal
          .list<T3Workflow>(lease.projectId, "workflow")
          .some((row) => row.value.assignments.some((a) => a.id !== assignmentId && a.taskId === taskId))
      )
        throw new Error("Task reused for another responsibility")
      assignment.taskId = taskId
      assignment.status = "running"
    })
  }

  /** Call only with observed terminal host state after a completion wake, not an assistant's claimed completion. */
  settleTask(
    lease: T3Lease,
    id: string,
    assignmentId: string,
    receipt: {
      taskId: string
      runId: string | null
      status: "completed" | "failed" | "cancelled"
      hasPendingChildRuns: boolean
    },
    observation?: { envelope: Record<string, unknown>; wakeId: string; receipt: Record<string, unknown> }
  ): void {
    this.change(lease, id, (item) => {
      const assignment = item.assignments.find((a) => a.id === assignmentId)
      if (
        !assignment ||
        assignment.taskId !== receipt.taskId ||
        assignment.status !== "running" ||
        receipt.hasPendingChildRuns !== false
      )
        throw new Error("Task is not terminal or identity mismatched")
      if (receipt.runId !== null) nonempty(receipt.runId, "Observed terminal run")
      else if (receipt.status === "completed") throw new Error("Completed task requires an observed terminal run")
      if (
        receipt.runId !== null &&
        this.journal
          .list<T3Workflow>(lease.projectId, "workflow")
          .some((row) => row.value.assignments.some((a) => a.id !== assignmentId && a.runId === receipt.runId))
      )
        throw new Error("Terminal run reused for another responsibility")
      if (!["completed", "failed", "cancelled"].includes(receipt.status)) throw new Error("Invalid terminal task state")
      this.settleUnknownUsage(lease.projectId, id, assignmentId)
      assignment.runId = receipt.runId
      assignment.status = receipt.status
      if (observation) {
        this.journal.write("completion", assignmentId, observation.envelope, 0)
        this.journal.event("completion.observed", assignmentId, {
          wakeId: observation.wakeId,
          runId: receipt.runId,
          status: receipt.status,
          receipt: observation.receipt
        })
      }
      if (receipt.status !== "completed") item.reason = `Task ${receipt.status}; explicit recovery required`
    })
  }

  private settleUnknownUsage(projectId: string, workflowId: string, assignmentId: string): void {
    // The host completion schema has no trusted billing fields; unknown remains reserved.
    if (this.budget) this.budget.settleInTransaction(projectId, assignmentId, null)
    this.journal.event("t3.workflow.usage-unknown", workflowId, { assignmentId })
  }

  completeResearch(
    lease: T3Lease,
    id: string,
    assignmentId: string,
    result: { proposal: T3Proposal } | { noOp: string; inspectedPaths: string[] }
  ): void {
    this.journal.assertOutsideTransaction()
    this.journal.assertOwner(lease)
    result = structuredClone(result)
    const before = this.get(lease.projectId, id)
    const materialEvidence =
      "proposal" in result
        ? deriveT3MaterialEvidence(
            before.value.source,
            before.value.policyDigest,
            result.proposal.scope,
            result.proposal.evidenceHashes
          )
        : undefined
    this.change(lease, id, (item) => {
      if (digest(this.get(lease.projectId, id)) !== digest(before))
        throw new Error("Research changed during material evidence preflight")
      this.completed(item, assignmentId, "research")
      const paths = "proposal" in result ? result.proposal.inspectedPaths : result.inspectedPaths
      if (
        !Array.isArray(paths) ||
        !paths.length ||
        paths.some((path) => !item.source.files.some((file) => file.path === sourcePath(path)))
      )
        throw new Error("Research needs captured inspected paths")
      if ("noOp" in result) {
        nonempty(result.noOp, "No-op explanation")
        item.research = { inspectedPaths: [...paths], conclusion: "no-op", summary: result.noOp }
        item.reason = result.noOp
        this.move(item, "no-op")
        return
      }
      const proposal = result.proposal
      for (const field of ["title", "problem", "goal", "lane"] as const) nonempty(proposal[field], field)
      positive(proposal.estimatedTokens, "Proposal estimate")
      if (
        !this.policy.lanes.includes(proposal.lane) ||
        !this.personas.get(item.researchPersonaId)!.definition.allowedLanes.includes(proposal.lane)
      )
        throw new Error("Proposal lane is not authorized")
      if (!Array.isArray(proposal.scope) || !proposal.scope.length) throw new Error("Proposal scope required")
      for (const path of proposal.scope) sourcePath(path)
      if (!Array.isArray(proposal.acceptance) || !proposal.acceptance.length)
        throw new Error("Acceptance criteria required")
      for (const criterion of proposal.acceptance) nonempty(criterion, "Acceptance criterion")
      if (
        !["low", "medium", "high"].includes(proposal.risk) ||
        !Array.isArray(proposal.dependencies) ||
        proposal.dependencies.some((s) => typeof s !== "string" || !s || s === id)
      )
        throw new Error("Invalid proposal risk or dependencies")
      if (
        proposal.complexity !== undefined &&
        (!["simple", "routine", "very-complex"].includes(proposal.complexity.tier) ||
          !proposal.complexity.rationale?.trim() ||
          proposal.complexity.rationale.length > 2000)
      )
        throw new Error("Bounded evidence-based complexity rationale required")
      if (proposal.userWorkflow !== undefined) nonempty(proposal.userWorkflow, "User workflow")
      if (
        proposal.evidenceHashes !== undefined &&
        (!proposal.evidenceHashes ||
          typeof proposal.evidenceHashes !== "object" ||
          Array.isArray(proposal.evidenceHashes) ||
          Object.keys(proposal.evidenceHashes).length > 128 ||
          Object.entries(proposal.evidenceHashes).some(
            ([path, hash]) => !paths.includes(path) || !/^[a-f0-9]{64}$/.test(hash)
          ))
      )
        throw new Error("Bounded inspected evidence hashes required")
      item.materialEvidence = materialEvidence!
      item.proposal = structuredClone(proposal)
      item.research = { inspectedPaths: [...paths], conclusion: "proposal", summary: proposal.problem }
      item.fingerprint = digest({
        sourceRevision: item.source.revision,
        problem: proposal.problem.trim().toLowerCase(),
        lane: proposal.lane,
        scope: [...new Set(proposal.scope)].sort()
      })
      this.move(item, "planner")
    })
  }

  plan(
    lease: T3Lease,
    id: string,
    assignmentId: string,
    decision: "admit" | "defer" | "reject",
    reason: string,
    currentSourceDigest: string
  ): void {
    this.journal.assertOutsideTransaction()
    this.journal.assertOwner(lease)
    // Git/blob authentication is outside BEGIN IMMEDIATE. The complete record set
    // is checked under the fence, including overrides, source/policy and phantoms.
    const snapshot = this.researchReadSet(lease.projectId)
    const current = this.get(lease.projectId, id).value
    const evidence = new Map<string, string>()
    if (decision === "admit") {
      const identity = problemIdentity(
        current.proposal!.problem,
        current.proposal!.userWorkflow ?? current.proposal!.goal,
        current.proposal!.scope
      )
      const rows = this.journal.list<T3Workflow>(lease.projectId, "workflow")
      const matching = rows.filter(
        ({ value: w }) =>
          w.proposal &&
          problemIdentity(w.proposal.problem, w.proposal.userWorkflow ?? w.proposal.goal, w.proposal.scope) === identity
      )
      if (matching.length > 128) throw new Error("Material evidence history exceeds bound; operator review required")
      for (const { value: w } of matching) {
        const material = deriveT3MaterialEvidence(
          w.source,
          w.policyDigest,
          w.proposal!.scope,
          w.proposal!.evidenceHashes
        )
        // Historical records without a canonical identity are independently derived;
        // stored canonical identities must match. Never fall back to worker maps.
        if (w.materialEvidence && digest(w.materialEvidence) !== digest(material))
          throw new Error("Stored material evidence mismatch")
        evidence.set(w.id, material.digest)
      }
    }
    this.change(lease, id, (item) => {
      if (this.researchReadSet(lease.projectId) !== snapshot)
        throw new Error("Research changed during material evidence preflight")
      this.assertRunning(lease)
      this.completed(item, assignmentId, "planner")
      nonempty(reason, "Planner reason")
      if (!["admit", "defer", "reject"].includes(decision)) throw new Error("Invalid planner decision")
      item.reason = reason
      if (decision === "defer") return
      {
        const research = item.assignments.find((a) => a.role === "research" && a.resultApplied)
        if (research)
          this.journal.event("t3.workflow.selection-outcome", id, {
            policyDigest: item.policyDigest,
            sourceDigest: item.source.digest,
            role: "research",
            personaId: research.personaId,
            accepted: decision === "admit",
            assignmentId: research.id,
            evaluatorId: assignmentId,
            revision: item.source.revision
          })
      }
      if (decision === "reject") {
        this.move(item, "rejected")
        return
      }
      if (currentSourceDigest !== item.source.digest) throw new Error("Proposal source is stale; investigate again")
      const proposal = item.proposal!
      if (proposal.goal !== this.policy.goal) throw new Error("Proposal does not address current project goal")
      const others = this.journal
        .list<T3Workflow>(lease.projectId, "workflow")
        .filter((row) => row.id !== id)
        .map((row) => row.value)
      const identity = (p: T3Proposal) => problemIdentity(p.problem, p.userWorkflow ?? p.goal, p.scope)
      const updates = new Map(
        this.journal.db
          .prepare(
            "SELECT subject,MAX(sequence) AS sequence FROM events WHERE project=? AND kind='workflow' GROUP BY subject"
          )
          .all(lease.projectId)
          .map((row) => [String(row.subject), Number(row.sequence)])
      )
      const history = others
        .filter((w) => w.proposal && (w.admitted || ["done", "no-op", "rejected", "cancelled"].includes(w.phase)))
        .sort((a, b) => (updates.get(b.id) ?? 0) - (updates.get(a.id) ?? 0) || a.id.localeCompare(b.id))
      const duplicate = decideResolutionDuplicate(
        identity(proposal),
        evidence.get(item.id)!,
        history.map((w) => ({
          id: w.id,
          identity: identity(w.proposal!),
          evidenceDigest: evidence.get(w.id) ?? "uncompared-different-problem",
          resolved: w.admitted || ["done", "no-op"].includes(w.phase),
          reversed: ["rejected", "cancelled"].includes(w.phase)
        }))
      )
      const override = this.journal.read<{ proposalDigest: string; expiresAt: number }>(
        lease.projectId,
        "dedupe-override",
        id
      )?.value
      const overridden = !!override && override.proposalDigest === digest(proposal) && override.expiresAt > this.clock()
      this.journal.write(
        "dedupe-decision",
        id,
        { ...duplicate, overridden },
        this.journal.read(lease.projectId, "dedupe-decision", id)?.version ?? 0
      )
      if (duplicate.suppress && !overridden) throw new Error("Duplicate proposal")
      for (const dependency of proposal.dependencies)
        if (!others.some((other) => other.id === dependency && other.phase === "done"))
          throw new Error("Unclosed dependency")
      const reservations = publicationReservations(this.journal, lease.projectId)
      const reservedIds = new Set(reservations.map((r) => r.identity.workflowId))
      const active = others.filter((other) => (other.admitted && !terminal(other.phase)) || reservedIds.has(other.id))
      if (active.length >= this.policy.maxAdmitted) throw new Error("Project admission capacity reached")
      if (active.some((other) => other.proposal!.scope.some((a) => proposal.scope.some((b) => overlap(a, b)))))
        throw new Error("Scope is reserved by another workflow")
      if (
        this.usage(lease.projectId).estimatedTokens +
          proposal.estimatedTokens +
          active.reduce((total, other) => total + other.proposal!.estimatedTokens, 0) >
        this.policy.estimatedTokenBudget
      )
        throw new Error("Insufficient estimated token budget for proposal")
      this.journal.event("t3.workflow.admitted", id, {
        sourceRevision: item.source.revision,
        proposalDigest: digest(item.proposal),
        policyDigest: item.policyDigest,
        personaId: item.researchPersonaId
      })
      item.admitted = true
      this.move(item, proposal.risk === "high" ? "design" : "implementation")
    })
  }

  design(lease: T3Lease, id: string, assignmentId: string, approved: boolean, reason: string): void {
    this.change(lease, id, (item) => {
      this.completed(item, assignmentId, "design")
      nonempty(reason, "Design decision")
      if (typeof approved !== "boolean") throw new Error("Design verdict must be boolean")
      item.reason = reason
      if (item.candidate) {
        if (
          !item.authorization ||
          candidateAuthorization(item, item.candidate, this.candidatePolicy).envelopeDigest !==
            item.authorization.envelopeDigest
        )
          throw new Error("Candidate design envelope changed")
        item.authorization.design = approved
          ? { assignmentId, envelopeDigest: item.authorization.envelopeDigest }
          : null
        if (approved) this.move(item, "verification")
        else this.repair(item, reason)
      } else {
        item.designApproved = approved
        this.move(item, approved ? "implementation" : "rejected")
      }
    })
  }

  recordCandidate(lease: T3Lease, id: string, assignmentId: string, candidate: T3Candidate): void {
    this.change(lease, id, (item) => {
      const assignment = this.completed(item, assignmentId, "implementation")
      hex(candidate.revision, "candidate revision", "40,64")
      hex(candidate.treeDigest, "candidate tree digest", "64")
      if (candidate.implementationTaskId !== assignment.taskId || candidate.revision === item.source.revision)
        throw new Error("Candidate has no isolated implementation identity")
      if (
        !Array.isArray(candidate.changedPaths) ||
        !candidate.changedPaths.length ||
        candidate.changedPaths.some(
          (path) => !item.proposal!.scope.some((scope) => sourcePath(path) === scope || path.startsWith(`${scope}/`))
        )
      )
        throw new Error("Candidate changed paths outside admitted scope")
      const authorization = candidateAuthorization(item, candidate, this.candidatePolicy)
      item.candidate = structuredClone(candidate)
      item.authorization = authorization
      if (this.candidatePolicy)
        authorization.coverage = protectedCoverage(authorization, candidate, this.candidatePolicy)
      item.verification = null
      item.review = null
      this.move(item, authorization.envelope.risk === "high" ? "design" : "verification")
    })
  }

  private selectionOutcome(item: T3Workflow, evaluatorId: string, accepted: boolean): void {
    const producer = item.assignments.find(
      (a) => a.role === "implementation" && a.taskId === item.candidate?.implementationTaskId
    )
    if (!producer || !item.candidate) throw new Error("Exact implementation assignment required")
    this.journal.event("t3.workflow.selection-outcome", item.id, {
      policyDigest: item.policyDigest,
      sourceDigest: item.source.digest,
      role: "implementation",
      personaId: producer.personaId,
      accepted,
      assignmentId: producer.id,
      evaluatorId,
      revision: item.candidate.revision,
      attempt: item.repairs + 1,
      treeDigest: item.candidate.treeDigest,
      authorizationDigest: item.authorization!.envelopeDigest
    })
  }

  recordVerification(lease: T3Lease, id: string, assignmentId: string, evidence: T3Verification): void {
    this.change(lease, id, (item) => {
      this.completed(item, assignmentId, "verification")
      const requiresProtected = Boolean(this.candidatePolicy) || evidence.isolation === "protected"
      if (requiresProtected) {
        if (evidence.isolation !== "protected")
          throw new Error("Exported-command verification cannot satisfy protected candidate policy")
        assertVerificationCoverage(item, this.candidatePolicy, evidence.policyDigest)
        if (
          evidence.authorizationDigest !== item.authorization!.envelopeDigest ||
          evidence.coverageDigest !== item.authorization!.coverage!.digest
        )
          throw new Error("Verification authorization binding mismatch")
      }
      if (
        typeof evidence.passed !== "boolean" ||
        (evidence.isolation !== "protected" && evidence.isolation !== "exported-command") ||
        evidence.revision !== item.candidate?.revision ||
        evidence.treeDigest !== item.candidate.treeDigest
      )
        throw new Error("Verification does not bind the protected exact candidate")
      hex(evidence.policyDigest, "verification policy", "64")
      hex(evidence.receiptDigest, "verification receipt", "64")
      this.journal.event("t3.workflow.verified", id, {
        attempt: item.repairs + 1,
        revision: evidence.revision,
        passed: evidence.passed,
        authorizationDigest: evidence.authorizationDigest
      })
      if (!evidence.passed) this.selectionOutcome(item, assignmentId, false)
      item.verification = structuredClone(evidence)
      if (evidence.passed) this.move(item, "review")
      else {
        const failedCommands = (evidence.commands ?? [])
          .filter((cmd) => cmd.exitCode !== 0 || cmd.timedOut || cmd.completionConfirmed === false)
          .map((cmd) =>
            cmd.completionConfirmed === false && cmd.exitCode === 0
              ? `${cmd.name} (missing execution confirmation)`
              : `${cmd.name} (exit ${cmd.exitCode}${cmd.timedOut ? ", timed out" : ""})`
          )
          .join(", ")
        this.repair(
          item,
          failedCommands
            ? `${evidence.isolation === "protected" ? "Protected" : "Command"} verification failed: ${failedCommands}`
            : evidence.isolation === "protected"
              ? "Protected verification failed"
              : "Host verification failed"
        )
      }
    })
  }

  recordReview(lease: T3Lease, id: string, assignmentId: string, result: T3Review): void {
    this.change(lease, id, (item) => {
      const assignment = this.completed(item, assignmentId, "review")
      if (this.candidatePolicy) {
        if (item.verification?.isolation !== "protected")
          throw new Error("Protected verification required before review")
        assertCandidateAuthorization(item, this.candidatePolicy)
      }
      if (
        result.revision !== item.candidate?.revision ||
        !item.verification?.passed ||
        item.verification.revision !== result.revision
      )
        throw new Error("Review is not bound to a verified exact candidate")
      if (
        typeof result.accepted !== "boolean" ||
        !Array.isArray(result.findings) ||
        result.findings.some((finding) => !validReviewFinding(finding)) ||
        (result.accepted && result.findings.length)
      )
        throw new Error("Blocking findings cannot be approved")
      if (
        !Array.isArray(result.criteria) ||
        result.criteria.length !== item.proposal!.acceptance.length ||
        new Set(result.criteria.map((c) => c.criterion)).size !== result.criteria.length ||
        result.criteria.some(
          (c) =>
            !item.proposal!.acceptance.includes(c.criterion) ||
            typeof c.passed !== "boolean" ||
            typeof c.evidence !== "string" ||
            !c.evidence.trim()
        ) ||
        (result.accepted && result.criteria.some((c) => !c.passed))
      )
        throw new Error("Independent evidence for every acceptance criterion required")
      this.journal.event("t3.workflow.reviewed", id, {
        attempt: item.repairs + 1,
        revision: result.revision,
        accepted: result.accepted,
        assignmentId
      })
      this.selectionOutcome(item, assignmentId, result.accepted)
      item.review = { ...structuredClone(result), taskId: assignment.taskId! }
      if (result.accepted) this.move(item, "release")
      else
        this.repair(
          item,
          result.findings
            .map((finding) =>
              typeof finding === "string"
                ? finding
                : `${finding.severity} ${finding.path}:${finding.lines.join("-")} ${finding.title}: ${finding.description}${finding.requestedChange ? ` Requested change: ${finding.requestedChange}` : ""}`
            )
            .join("\n") || "Independent review rejected candidate"
        )
    })
  }

  releaseReady(lease: T3Lease, id: string, assignmentId: string, observedHead: string): void {
    this.change(lease, id, (item) => {
      this.assertRunning(lease)
      this.completed(item, assignmentId, "release")
      this.assertAccepted(item, observedHead)
      this.move(item, "ready")
    })
  }

  /** Revoke suspect local command evidence without altering the candidate or prior receipts. */
  revokeCommandVerification(lease: T3Lease, id: string, revision: string, receiptDigest: string, reason: string): void {
    this.change(lease, id, (item) => {
      nonempty(reason, "Revocation reason")
      if (this.control(lease.projectId).mode !== "paused") throw new Error("Pause before revoking verification")
      if (
        this.candidatePolicy ||
        !["review", "release", "ready"].includes(item.phase) ||
        item.publication ||
        item.candidate?.revision !== revision ||
        item.verification?.isolation !== "exported-command" ||
        !item.verification.passed ||
        item.verification.revision !== revision ||
        item.verification.receiptDigest !== receiptDigest
      )
        throw new Error("Exact unpublished command verification receipt required")
      if (hasPendingAssignment(item)) throw new Error("Reconcile active work before revoking verification")
      this.journal.event("t3.workflow.verification-revoked", id, { revision, receiptDigest, reason })
      item.reason = reason
      item.verification = null
      item.review = null
      this.move(item, "verification")
    })
  }

  /** An observed head change revokes checks and acceptance; never silently reuse them on new source. */
  invalidateHead(lease: T3Lease, id: string, observedHead: string): void {
    hex(observedHead, "observed head", "40,64")
    this.change(lease, id, (item) => {
      if (terminal(item.phase)) throw new Error("Closed workflow cannot change candidate")
      if (item.assignments.some((a) => ["prepared", "running"].includes(a.status)))
        throw new Error("Cancel and reconcile active tasks before changing candidate")
      if (!item.candidate || item.candidate.revision === observedHead) return
      const latest = item.assignments.at(-1)
      if (latest?.status === "completed") latest.resultApplied = true
      this.repair(item, `Candidate head moved to ${observedHead}; re-collect implementation and evidence`)
    })
  }

  /** Trusted local observation only; no remote operation or completion is synthesized. */
  recordPublished(lease: T3Lease, id: string, planDigest: string): void {
    this.change(lease, id, (item) => {
      if (!["ready", "published"].includes(item.phase))
        throw new Error("Release-ready candidate required for publication disposition")
      this.assertAccepted(item, item.candidate!.revision)
      const reservation = assertT3Published(this.journal, lease.projectId, planDigest, item)
      const record = { planDigest, identityDigest: digest(reservation.identity) }
      if (item.phase === "published") {
        if (digest(item.publication) !== digest(record)) throw new Error("Published replay payload changed")
        return
      }
      item.publication = record
      this.journal.event("t3.workflow.published", id, { ...record, revision: item.candidate!.revision })
      this.move(item, "published")
    })
  }

  /** This does NOT merge. A trusted release adapter must first observe actual merge AND closure. */
  recordClosure(
    lease: T3Lease,
    id: string,
    receipt: { candidateRevision: string; mergedRevision: string; closed: boolean; evidence: string }
  ): void {
    this.change(lease, id, (item) => {
      this.assertRunning(lease)
      if (!["ready", "published"].includes(item.phase) || !receipt.closed)
        throw new Error("Actual merge and closure are required for Done")
      this.assertAccepted(item, receipt.candidateRevision)
      hex(receipt.mergedRevision, "merged revision", "40,64")
      nonempty(receipt.evidence, "Merge/closure observation")
      item.mergedRevision = receipt.mergedRevision
      if (item.pullRequest) {
        item.pullRequest = { ...item.pullRequest, state: "merged" }
      }
      this.journal.event("t3.workflow.closed", id, receipt)
      this.move(item, "done")
    })
  }

  /**
   * Direct operator or issue-tracker intake into AutoCode's governed lifecycle.
   * Enforces identical scope, lane, duplicate, dependency, capacity and budget rules.
   */
  intakeProposal(
    lease: T3Lease,
    id: string,
    proposal: T3Proposal,
    source: T3Source,
    options?: { autoAdmit?: boolean; sourceKind?: "operator" | "issue"; externalKey?: string; submittedBy?: string }
  ): T3Workflow {
    nonempty(id, "Workflow ID")
    assertT3Source(source)
    for (const field of ["title", "problem", "goal", "lane"] as const) nonempty(proposal[field], field)
    positive(proposal.estimatedTokens, "Proposal estimate")
    if (!this.policy.lanes.includes(proposal.lane)) throw new Error("Proposal lane is not authorized")
    if (!Array.isArray(proposal.scope) || !proposal.scope.length) throw new Error("Proposal scope required")
    for (const path of proposal.scope) sourcePath(path)
    if (!Array.isArray(proposal.acceptance) || !proposal.acceptance.length)
      throw new Error("Acceptance criteria required")
    for (const criterion of proposal.acceptance) nonempty(criterion, "Acceptance criterion")
    if (
      !["low", "medium", "high"].includes(proposal.risk) ||
      !Array.isArray(proposal.dependencies) ||
      proposal.dependencies.some((s) => typeof s !== "string" || !s || s === id)
    )
      throw new Error("Invalid proposal risk or dependencies")
    const inspectedPaths = proposal.inspectedPaths.length ? proposal.inspectedPaths : [source.files[0]!.path]
    if (inspectedPaths.some((path) => !source.files.some((file) => file.path === sourcePath(path))))
      throw new Error("Proposal inspectedPaths must belong to captured source")
    return this.journal.transaction(lease, () => {
      this.assertRunning(lease)
      const prior = this.journal.read<T3Workflow>(lease.projectId, "workflow", id)
      if (prior) {
        if (prior.value.policyDigest !== this.policyDigest)
          throw new Error("Workflow policy changed; use a new workflow identity")
        return prior.value
      }
      const fingerprint = digest({
        sourceRevision: source.revision,
        problem: proposal.problem.trim().toLowerCase(),
        lane: proposal.lane,
        scope: [...new Set(proposal.scope)].sort()
      })
      const item: T3Workflow = {
        id,
        policyDigest: this.policyDigest,
        source: structuredClone(source),
        research: { inspectedPaths: [...inspectedPaths], conclusion: "proposal", summary: proposal.problem },
        researchPersonaId: options?.submittedBy ?? options?.sourceKind ?? "operator",
        phase: "planner",
        board: "Planning",
        proposal: structuredClone({ ...proposal, inspectedPaths }),
        fingerprint,
        assignments: [],
        candidate: null,
        verification: null,
        review: null,
        designApproved: false,
        repairs: 0,
        reason: options?.autoAdmit ? "Operator-admitted intake" : "Submitted for planner review",
        admitted: false,
        mergedRevision: null,
        repairFrom: null,
        pullRequest: null,
        intake: {
          source: options?.sourceKind ?? "operator",
          ...(options?.externalKey ? { externalKey: options.externalKey } : {}),
          ...(options?.submittedBy ? { submittedBy: options.submittedBy } : {})
        },
        invalidAttempts: 0
      }
      if (options?.autoAdmit) {
        if (proposal.goal !== this.policy.goal) throw new Error("Proposal does not address current project goal")
        const others = this.journal.list<T3Workflow>(lease.projectId, "workflow").map((row) => row.value)
        if (
          others.some(
            (other) => other.fingerprint === item.fingerprint && !["rejected", "cancelled"].includes(other.phase)
          )
        )
          throw new Error("Duplicate proposal")
        for (const dependency of proposal.dependencies)
          if (!others.some((other) => other.id === dependency && other.phase === "done"))
            throw new Error("Unclosed dependency")
        const reservations = publicationReservations(this.journal, lease.projectId)
        const reservedIds = new Set(reservations.map((r) => r.identity.workflowId))
        const active = others.filter((other) => (other.admitted && !terminal(other.phase)) || reservedIds.has(other.id))
        if (active.length >= this.policy.maxAdmitted) throw new Error("Project admission capacity reached")
        if (active.some((other) => other.proposal!.scope.some((a) => proposal.scope.some((b) => overlap(a, b)))))
          throw new Error("Scope is reserved by another workflow")
        if (
          this.usage(lease.projectId).estimatedTokens +
            proposal.estimatedTokens +
            active.reduce((total, other) => total + other.proposal!.estimatedTokens, 0) >
          this.policy.estimatedTokenBudget
        )
          throw new Error("Insufficient estimated token budget for proposal")
        item.admitted = true
        this.move(item, proposal.risk === "high" ? "design" : "implementation")
      }
      this.journal.write("workflow", id, item, 0)
      return item
    })
  }

  /**
   * Auditable invalid-result disposition: preserves raw rejected output as immutable
   * evidence and settles the offending assignment as "invalid" so a bounded retry can
   * proceed instead of permanently wedging the workflow.
   */
  rejectCompletedAssignment(
    lease: T3Lease,
    id: string,
    assignmentId: string,
    rejection: {
      code: string
      reason: string
      mismatchField?: string | undefined
      rawSummary?: string | null
      receipt?: {
        taskId: string
        runId: string | null
        hasPendingChildRuns: boolean
        wakeId?: string
        rawReceipt?: Record<string, unknown>
      }
    }
  ): T3Workflow {
    nonempty(rejection.code, "Rejection code")
    nonempty(rejection.reason, "Rejection reason")
    return this.change(lease, id, (item) => {
      const assignment = item.assignments.find((a) => a.id === assignmentId)
      if (!assignment || item.assignments.at(-1)?.id !== assignmentId)
        throw new Error("Only the active latest assignment may receive an invalid-result disposition")
      if (assignment.status === "running") {
        if (
          !rejection.receipt ||
          assignment.taskId !== rejection.receipt.taskId ||
          rejection.receipt.hasPendingChildRuns !== false ||
          rejection.receipt.runId === null
        )
          throw new Error("Terminal host receipt required to reject a running assignment")
        nonempty(rejection.receipt.runId, "Observed terminal run")
        if (
          this.journal
            .list<T3Workflow>(lease.projectId, "workflow")
            .some((row) =>
              row.value.assignments.some((a) => a.id !== assignmentId && a.runId === rejection.receipt!.runId)
            )
        )
          throw new Error("Terminal run reused for another responsibility")
        assignment.runId = rejection.receipt.runId
        this.settleUnknownUsage(lease.projectId, id, assignmentId)
      } else if (assignment.status !== "completed" || assignment.resultApplied) {
        throw new Error("Assignment is not eligible for invalid-result disposition")
      }
      assignment.status = "invalid"
      assignment.resultApplied = false
      assignment.rejectionReason = `[${rejection.code}] ${rejection.reason}`
      item.invalidAttempts = (item.invalidAttempts ?? 0) + 1
      const maxInvalidRetries = this.policy.maxInvalidRetries ?? 2
      const rejectedRecord = {
        assignmentId,
        workflowId: id,
        role: assignment.role,
        code: rejection.code,
        reason: rejection.reason,
        ...(rejection.mismatchField ? { mismatchField: rejection.mismatchField } : {}),
        retriesRemaining: Math.max(0, maxInvalidRetries - item.invalidAttempts),
        rawSummary: rejection.rawSummary ?? null,
        wakeId: rejection.receipt?.wakeId ?? null,
        runId: assignment.runId,
        rawReceipt: rejection.receipt?.rawReceipt ?? null
      }
      const existing = this.journal.read(lease.projectId, "completion-rejected", assignmentId)
      if (!existing) this.journal.write("completion-rejected", assignmentId, rejectedRecord, 0)
      this.journal.event("assignment.invalid", assignmentId, {
        workflowId: id,
        role: assignment.role,
        code: rejection.code,
        reason: rejection.reason
      })
      item.reason = `Invalid ${assignment.role} output (${rejection.code}): ${rejection.reason}`
      if (item.invalidAttempts > maxInvalidRetries) {
        item.reason = `Exceeded invalid-result retry limit (${maxInvalidRetries}) in ${assignment.role}: ${rejection.reason}`
        this.move(item, "rejected")
      }
    })
  }

  /**
   * Close a prepared assignment whose dispatch effect was reconciled as absent,
   * freeing the workflow for a clean new dispatch without rewriting past effects.
   */
  reconcileAbsentAssignment(lease: T3Lease, id: string, assignmentId: string, reason: string): T3Workflow {
    nonempty(reason, "Reconciliation reason")
    return this.change(lease, id, (item) => {
      const assignment = item.assignments.find((a) => a.id === assignmentId)
      if (!assignment || assignment.status !== "prepared")
        throw new Error("Only a prepared assignment can be reconciled as absent")
      const effect = this.journal.effect(`delegate:${assignmentId}`)
      if (effect?.status !== "reconciled-absent")
        throw new Error("Dispatch effect must be reconciled-absent before closing its prepared assignment")
      assignment.status = "cancelled"
      assignment.rejectionReason = reason
      item.reason = `Dispatch reconciled absent: ${reason}`
      this.journal.event("assignment.reconciled_absent", assignmentId, { workflowId: id, reason })
    })
  }

  /** Record or update an observed Pull Request linked to an accepted ready candidate. */
  recordPullRequest(lease: T3Lease, id: string, pr: T3PullRequest): T3Workflow {
    nonempty(pr.url, "PR URL")
    nonempty(pr.branch, "PR branch")
    hex(pr.headSha, "PR head SHA", "40,64")
    positive(pr.number, "PR number")
    if (!["open", "merged", "closed"].includes(pr.state)) throw new Error("Invalid PR state")
    return this.change(lease, id, (item) => {
      if (item.phase !== "ready" && item.phase !== "done")
        throw new Error("PR metadata can only be attached to an accepted ready workflow")
      this.assertAccepted(item, pr.headSha)
      item.pullRequest = structuredClone(pr)
      this.journal.event("pr.recorded", id, pr)
    })
  }

  reopenForPullRequestRepair(
    lease: T3Lease,
    id: string,
    input: { reason: string; maxPrRepairs?: number; closedPullRequest: T3PullRequest }
  ): T3Workflow {
    return this.change(lease, id, (item) => {
      this.assertRunning(lease)
      nonempty(input.reason, "PR repair reason")
      const boundedReason = input.reason.trim().slice(0, 4000)
      if (item.phase !== "ready" || item.admitted !== true)
        throw new Error("PR repair requires an admitted ready workflow")
      const pr = input.closedPullRequest
      if (
        !item.pullRequest ||
        item.pullRequest.state === "merged" ||
        pr?.state !== "closed" ||
        item.pullRequest.branch !== pr.branch ||
        item.pullRequest.number !== pr.number ||
        item.pullRequest.url !== pr.url ||
        item.pullRequest.headSha !== pr.headSha
      )
        throw new Error("PR repair requires a matching closed pull request")
      if (hasPendingAssignment(item)) throw new Error("Reconcile active work before PR repair")
      const count = item.prRepairCount ?? 0
      const limit = input.maxPrRepairs ?? 2
      if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("Invalid PR repair limit")
      if (count >= limit) throw new Error("PR repair limit reached")

      const { url, number, branch, headSha, linkedAt } = item.pullRequest
      if (!Number.isSafeInteger(linkedAt) || linkedAt < 0) throw new Error("Invalid PR link timestamp")
      const archived: T3PullRequest = { url, number, branch, headSha, state: "closed", linkedAt }
      const ciStatus = [pr.ciStatus, item.pullRequest.ciStatus].find(
        (status) => status === "pending" || status === "passed" || status === "failed"
      )
      const decision = [pr.reviewDecision, item.pullRequest.reviewDecision].find(
        (value) => typeof value === "string" && value.trim().length > 0
      )
      if (ciStatus) archived.ciStatus = ciStatus
      if (decision) archived.reviewDecision = decision
      item.previousPullRequests ??= []
      item.previousPullRequests.push(archived)
      item.pullRequest = null
      item.prRepairCount = count + 1
      this.resetForRepair(item, boundedReason)
      item.prRepairBaseRepairs = item.repairs
      this.journal.event("t3.workflow.pr-repair", id, {
        previousPr: pr.number,
        headSha: pr.headSha,
        prRepairCount: item.prRepairCount,
        reason: item.reason
      })
      this.move(item, "implementation")
    })
  }

  cancel(lease: T3Lease, id: string, reason: string): void {
    this.change(lease, id, (item) => {
      nonempty(reason, "Cancellation reason")
      if (item.assignments.some((a) => ["prepared", "running"].includes(a.status)))
        throw new Error("Cancel and reconcile descendants before closing workflow")
      if (terminal(item.phase)) throw new Error("Workflow is already closed")
      item.reason = reason
      this.move(item, "cancelled")
    })
  }

  usage(projectId: string): T3Usage {
    return (
      this.journal.read<T3Usage>(projectId, "usage", "project")?.value ?? {
        dispatches: 0,
        estimatedTokens: 0,
        perPersona: {}
      }
    )
  }

  assertPolicy(item: T3Workflow): void {
    if (item.policyDigest !== this.policyDigest)
      throw new Error("Workflow policy or personas changed; explicit migration or a new investigation is required")
  }

  private authorizePersona(id: string, role: T3Role): void {
    if (!this.personas.has(id) || !this.policy.rolePersonas[role].includes(id))
      throw new Error(`Persona is not authorized for ${role}`)
  }

  private assertRunning(lease: T3Lease): void {
    if (this.control(lease.projectId).mode !== "running") throw new Error("Project is paused or frozen")
    if (this.clock() >= this.policy.deadline) throw new Error("Project time budget exhausted")
  }

  private completed(item: T3Workflow, id: string, role: T3Role): T3Assignment {
    const assignment = item.assignments.find((a) => a.id === id)
    if (
      item.phase !== role ||
      !assignment ||
      item.assignments.at(-1)?.id !== id ||
      assignment.role !== role ||
      assignment.status !== "completed" ||
      assignment.resultApplied
    )
      throw new Error(`Observed completed ${role} assignment required`)
    if (assignment.revision !== (item.candidate?.revision ?? item.source.revision))
      throw new Error("Completed assignment targets a stale revision")
    assignment.resultApplied = true
    return assignment
  }

  assertAccepted(item: T3Workflow, head: string): void {
    this.assertPolicy(item)
    if (this.candidatePolicy || item.verification?.isolation === "protected") {
      if (this.candidatePolicy && item.verification?.isolation !== "protected")
        throw new Error("Exported-command verification cannot satisfy protected acceptance")
      assertCandidateAuthorization(item, this.candidatePolicy)
      if (item.verification) assertVerificationCoverage(item, this.candidatePolicy, item.verification.policyDigest)
    }
    if (
      !item.candidate ||
      item.candidate.revision !== head ||
      !item.verification?.passed ||
      item.verification.revision !== head ||
      !item.review?.accepted ||
      item.review.revision !== head
    )
      throw new Error("Exact-head independent acceptance required")
  }

  private move(item: T3Workflow, phase: T3Phase): void {
    if (item.phase !== phase) item.invalidAttempts = 0
    item.phase = phase
    item.board = board[phase]
  }

  private resetForRepair(item: T3Workflow, reason: string): void {
    item.reason = reason
    item.repairFrom = { candidate: item.candidate, verification: item.verification, review: item.review }
    item.authorization = null
    item.designApproved = false
    item.candidate = null
    item.verification = null
    item.review = null
    item.repairs++
  }

  private repair(item: T3Workflow, reason: string): void {
    this.resetForRepair(item, reason)
    const repairs = item.repairs - (item.prRepairBaseRepairs ?? 0)
    this.move(item, repairs > this.policy.maxRepairs ? "rejected" : "implementation")
  }

  private researchReadSet(projectId: string): string {
    return digest(
      this.journal.db
        .prepare("SELECT kind,id,version,data FROM records WHERE project=? ORDER BY kind,id")
        .all(projectId)
        .map((row) => ({ ...row }))
    )
  }

  private change(lease: T3Lease, id: string, action: (item: T3Workflow) => void): T3Workflow {
    return this.journal.transaction(lease, () => {
      const row = this.get(lease.projectId, id)
      this.assertPolicy(row.value)
      const previousPhase = row.value.phase
      const previousRepairs = row.value.repairs
      const reserved = publicationReservations(this.journal, lease.projectId).some((r) => r.identity.workflowId === id)
      const before = digest({ phase: row.value.phase, candidate: row.value.candidate, admitted: row.value.admitted })
      action(row.value)
      if (
        reserved &&
        before !== digest({ phase: row.value.phase, candidate: row.value.candidate, admitted: row.value.admitted })
      )
        throw new Error("Unsettled publication retains workflow reservation; reconcile and disable sends first")
      if (row.value.repairs > previousRepairs)
        this.journal.event("t3.workflow.repair", id, { attempt: row.value.repairs, reason: row.value.reason })
      this.journal.write("workflow", id, row.value, row.version)
      this.journal.event("workflow.transition", id, {
        previousPhase,
        phase: row.value.phase,
        attempt: row.value.repairs + 1,
        candidate: row.value.candidate?.revision ?? null
      })
      return row.value
    })
  }
}
