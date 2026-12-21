import {
  collectT3Candidate,
  collectT3DiffContext,
  type T3CommandVerifierPolicy,
  type T3DiffContext,
  type T3VerifierPolicy,
  verifyT3Candidate,
  verifyT3CandidateCommands
} from "./artifacts.js"
import { retainT3DispatchBrief, type T3CoordinatorConfig, type T3Route } from "./coordinator.js"
import { validateWorkerEnvelope } from "./envelope.js"
import type { T3Lease } from "./journal.js"
import { digest, renderT3PersonaPrompt, type T3Role } from "./personas.js"
import { assertT3CurrentSource, type T3Source } from "./source.js"
import { type T3Capabilities, t3Object } from "./transport.js"
import type {
  T3Board,
  T3CompletionRejection,
  T3Phase,
  T3Proposal,
  T3Review,
  T3Verification,
  T3Workflow,
  T3WorkflowEngine
} from "./workflow.js"

const PHASE_PRIORITY: Record<T3Role, number> = {
  release: 0,
  review: 1,
  verification: 2,
  implementation: 3,
  design: 4,
  planner: 5,
  research: 6
}

const DISPATCHABLE_PHASES = new Set<string>([
  "research",
  "planner",
  "design",
  "implementation",
  "verification",
  "review",
  "release"
])

function nonemptyText(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} missing`)
  return value
}

function hostRole(role: T3Role): string {
  return role === "verification" ? "test" : role === "planner" || role === "release" ? "general" : role
}

export type T3AnyVerifierPolicy = T3VerifierPolicy | T3CommandVerifierPolicy

export interface T3PlannedDispatch {
  workflowId: string
  assignmentId: string
  effectId: string
  role: T3Role
  personaId: string
  providerInstanceId: string
  model: string
  tool: "delegate_task"
  arguments: Record<string, unknown>
}

export interface T3TurnPlanResult {
  dispatches: T3PlannedDispatch[]
  board: T3BoardSummary
  nextActions: string[]
}

export interface T3BoardCard {
  id: string
  title: string
  phase: T3Phase
  board: T3Board
  lane: string | null
  risk: string | null
  candidateRevision: string | null
  repairs: number
  invalidAttempts: number
  reason: string | null
  pullRequest: T3Workflow["pullRequest"]
  activeAssignment: {
    id: string
    role: T3Role
    personaId: string
    status: string
    taskId: string | null
  } | null
}

export interface T3BoardSummary {
  control: { mode: string; reason: string }
  usage: { dispatches: number; estimatedTokens: number; perPersona: Record<string, number> }
  limits: {
    maxAdmitted: number
    maxDispatches: number
    estimatedTokenBudget: number
    maxRepairs: number
    maxInvalidRetries: number
    deadline: number
  }
  columns: Record<T3Board, T3BoardCard[]>
  activeTasks: Array<{
    workflowId: string
    assignmentId: string
    role: T3Role
    status: string
    taskId: string | null
  }>
  uncertainEffects: Array<{ id: string; tool: string; instruction: string }>
  readyForPullRequest: Array<{
    workflowId: string
    title: string
    candidateRevision: string
    pullRequest: T3Workflow["pullRequest"]
  }>
}

export interface T3TurnCompletionResult {
  outcome: "applied" | "already_applied" | "invalid_result" | "task_failed"
  workflowId: string
  assignmentId: string
  phase: T3Phase
  board: T3Board
  candidateRevision: string | null
  verification?: T3Verification
  rejection?: { code: string; reason: string; retriesRemaining: number }
  nextActions: string[]
}

/**
 * Stateless, turn-based T3 orchestration driver.
 * Designed for native T3 Code agents calling delegate_task / task_status /
 * link_pull_request / watch_pull_request directly without an interactive stdio pipe.
 */
export class T3TurnDriver {
  readonly config: T3CoordinatorConfig

  constructor(
    readonly engine: T3WorkflowEngine,
    config: T3CoordinatorConfig
  ) {
    this.config = structuredClone(config)
    nonemptyText(config.parentThreadId, "Parent thread")
    nonemptyText(config.projectId, "Project")
    if (!["require-tool-allowlist", "accept-prompt-only"].includes(config.researchBoundary))
      throw new Error("Research boundary must be explicit")
  }

  researchId(projectId: string, sourceDigest: string, skillDigest: string, personaId: string): string {
    const persona = this.engine.personas.get(personaId)!
    return digest({
      project: projectId,
      source: sourceDigest,
      persona: persona.digest,
      goal: this.engine.policy.goal,
      policy: this.engine.policyDigest,
      skill: skillDigest
    })
  }

  /** Create only the selected research assignment when a single-workflow gate is used. */
  researchTick(lease: T3Lease, source: T3Source, skillDigest: string, workflowId?: string): T3Workflow[] {
    if (!/^[a-f0-9]{64}$/.test(skillDigest)) throw new Error("Research skill digest required")
    assertT3CurrentSource(source)
    return this.engine.policy.rolePersonas.research.flatMap((personaId) => {
      const id = this.researchId(lease.projectId, source.digest, skillDigest, personaId)
      if (workflowId && id !== workflowId) return []
      return [this.engine.startResearch(lease, id, personaId, source)]
    })
  }

  /**
   * Prepare up to `maxParallel` ready dispatches (delivery-first priority:
   * release > review > verification > implementation > design > planner > research)
   * and return exact T3 `delegate_task` argument payloads.
   */
  planTurn(
    lease: T3Lease,
    input: {
      source: T3Source
      skill: { content: string; digest: string }
      capabilities?: T3Capabilities
      estimatedTokens?: number
      maxParallel?: number
      skipResearch?: boolean
      workflowId?: string
    }
  ): T3TurnPlanResult {
    this.engine.journal.assertOwner(lease)
    const maxParallel = input.maxParallel ?? 1
    if (!Number.isSafeInteger(maxParallel) || maxParallel < 1 || maxParallel > 20)
      throw new Error("maxParallel must be between 1 and 20")
    const estimatedTokens = input.estimatedTokens ?? 2000

    if (this.engine.control(lease.projectId).mode !== "running") {
      const board = this.boardReport(lease.projectId)
      return {
        dispatches: [],
        board,
        nextActions: [`Project is ${board.control.mode} (${board.control.reason}). Resume before dispatching.`]
      }
    }

    if (input.capabilities) {
      if (input.capabilities.parentThreadId !== this.config.parentThreadId)
        throw new Error("Authenticated T3 caller is bound to another parent thread")
      if (!input.capabilities.features.appOwnedSubagents) throw new Error("T3 app-owned subagents unavailable")
    }

    if (!input.skipResearch) {
      if (this.config.researchBoundary === "accept-prompt-only") {
        this.researchTick(lease, input.source, input.skill.digest, input.workflowId)
      }
    }

    const candidates = this.engine.journal
      .list<T3Workflow>(lease.projectId, "workflow")
      .map((row) => row.value)
      .filter((item) => {
        if (input.workflowId && item.id !== input.workflowId) return false
        if (item.policyDigest !== this.engine.policyDigest || !DISPATCHABLE_PHASES.has(item.phase)) return false
        if (item.phase === "research" && this.config.researchBoundary === "require-tool-allowlist") return false
        const last = item.assignments.at(-1)
        if (!last) return true
        return (
          last.status !== "running" &&
          last.status !== "prepared" &&
          !(last.status === "completed" && !last.resultApplied)
        )
      })
      .sort((a, b) => {
        const prio = PHASE_PRIORITY[a.phase as T3Role] - PHASE_PRIORITY[b.phase as T3Role]
        return prio !== 0 ? prio : a.id.localeCompare(b.id)
      })

    const dispatches: T3PlannedDispatch[] = []
    for (const item of candidates) {
      if (dispatches.length >= maxParallel) break
      const usage = this.engine.usage(lease.projectId)
      if (
        usage.dispatches >= this.engine.policy.maxDispatches ||
        usage.estimatedTokens + estimatedTokens > this.engine.policy.estimatedTokenBudget
      ) {
        break
      }
      dispatches.push(this.prepareDispatch(lease, item.id, input.skill, estimatedTokens, input.capabilities))
    }

    const board = this.boardReport(lease.projectId)
    const nextActions = this.buildNextActions(board, dispatches)
    return { dispatches, board, nextActions }
  }

  /** Prepare one durable assignment + brief + prepared delegate_task effect. */
  prepareDispatch(
    lease: T3Lease,
    workflowId: string,
    skill: { content: string; digest: string },
    estimatedTokens: number,
    capabilities?: T3Capabilities
  ): T3PlannedDispatch {
    this.engine.journal.assertOwner(lease)
    if (this.engine.control(lease.projectId).mode !== "running") throw new Error("Project is paused or frozen")
    const item = this.engine.get(lease.projectId, workflowId).value
    this.engine.assertPolicy(item)
    if (!DISPATCHABLE_PHASES.has(item.phase)) throw new Error("Workflow has no dispatchable responsibility")
    const role = item.phase as T3Role
    if (role === "research" && this.config.researchBoundary === "require-tool-allowlist")
      throw new Error(
        "Unsupported T3 capability: enforced research tool allowlist; prompt-only operation requires explicit configuration"
      )

    const pending = item.assignments.find((a) => a.status === "prepared" || a.status === "running")
    const persona = pending
      ? this.engine.personas.get(pending.personaId)!
      : role === "research"
        ? this.engine.personas.get(item.researchPersonaId)!
        : this.engine.selectPersona(lease.projectId, role)
    const preference = persona.manager?.preferredAdapterType ?? persona.definition.defaultAdapterPreference
    const route = this.config.roleRoutes?.[role] ?? this.config.routes[preference]
    if (!route) throw new Error(`No authorized T3 provider mapping for ${role}/${preference}`)
    if (capabilities) this.assertRoute(capabilities, route)

    const revision = item.candidate?.revision ?? item.source.revision
    const assignmentId =
      pending?.id ?? digest({ project: lease.projectId, workflow: workflowId, ordinal: item.assignments.length + 1 })
    const previousInvalid = [...item.assignments]
      .reverse()
      .find((entry) => entry.role === role && entry.status === "invalid")
    let diffContext: T3DiffContext | null = null
    const diffCandidate =
      role === "verification" || role === "review" || role === "release"
        ? item.candidate
        : role === "implementation"
          ? (item.repairFrom?.candidate ?? null)
          : null
    if (diffCandidate) {
      try {
        diffContext = collectT3DiffContext(item.source, diffCandidate)
      } catch {
        // Synthetic unit fixtures without real git candidate objects proceed without diff enrichment.
      }
    }

    const retained = this.engine.journal.read(lease.projectId, "dispatch-governance", assignmentId)
    let governance = retained?.value
    if (!governance) {
      governance = {
        policy: this.engine.policy,
        usage: this.engine.usage(lease.projectId),
        workflows: this.engine.journal.list<T3Workflow>(lease.projectId, "workflow").map(({ value }) => ({
          id: value.id,
          phase: value.phase,
          board: value.board,
          sourceRevision: value.source.revision,
          proposal: value.proposal
        }))
      }
    }

    const prompt = renderT3PersonaPrompt({
      persona,
      role,
      projectGoal: this.engine.policy.goal,
      repository: item.source.repository,
      revision,
      sourceManifestDigest: item.source.digest,
      skill,
      context: {
        assignmentId,
        workflowId,
        proposal: item.proposal,
        candidate: item.candidate,
        ...(diffContext ? { diffContext } : {}),
        verification: item.verification,
        review: item.review,
        repairs: item.repairs,
        reason: item.reason,
        repairFrom: item.repairFrom,
        ...(previousInvalid?.rejectionReason
          ? { previousInvalidAttempt: { assignmentId: previousInvalid.id, reason: previousInvalid.rejectionReason } }
          : {}),
        governance,
        researchBoundary: this.config.researchBoundary,
        resultContract:
          "Return JSON with assignmentId, role, revision, personaDigest, promptDigest and sourceManifestDigest plus result. Never claim a host receipt or sandbox receipt.",
        candidateAccess:
          "For verification/review/release, inspect the explicit repository and commit, not an assumed child checkout HEAD. Only implementation may edit code. Never publish, merge, deploy or enable schedules."
      }
    })

    const binding = {
      assignmentId,
      role,
      revision,
      personaDigest: persona.digest,
      promptDigest: prompt.digest,
      sourceManifestDigest: item.source.digest
    }
    const fullTask = `${prompt.text}\n\nBinding: ${JSON.stringify(binding)}`
    const task = retainT3DispatchBrief(this.engine.journal.path, assignmentId, fullTask, binding)
    const args: Record<string, unknown> = {
      clientRequestId: assignmentId,
      task,
      title: `AutoCode ${role}: ${item.proposal?.title ?? persona.definition.name}`,
      role: hostRole(role),
      mode: "async",
      isolation: role === "implementation" ? "worktree" : "shared",
      runtimeMode: "inherit",
      interactionMode: "default",
      target: { providerInstanceId: route.providerInstanceId, model: route.model, options: route.options }
    }
    const effectId = `delegate:${assignmentId}`
    if (!pending) {
      this.engine.prepareAssignment(
        lease,
        workflowId,
        {
          id: assignmentId,
          role,
          personaId: persona.definition.id,
          personaDigest: persona.digest,
          promptDigest: prompt.digest,
          providerInstanceId: route.providerInstanceId,
          revision
        },
        estimatedTokens,
        { effectId, tool: "delegate_task", arguments: args, ...(retained ? {} : { governance }) }
      )
    } else if (pending.promptDigest !== prompt.digest || pending.providerInstanceId !== route.providerInstanceId) {
      throw new Error("Prepared assignment configuration changed; reconcile before changing it")
    }
    const effect = this.engine.journal.effect(effectId)
    if (
      !effect ||
      effect.projectId !== lease.projectId ||
      effect.tool !== "delegate_task" ||
      digest(effect.arguments) !== digest(args)
    )
      throw new Error("Prepared assignment and retained dispatch differ")
    if (effect.status === "uncertain")
      throw new Error("Dispatch outcome uncertain; observe and reconcile the original request before further work")
    if (effect.status === "reconciled-absent")
      throw new Error("Dispatch observed absent; reconcile the prepared assignment before making a new request")

    return {
      workflowId,
      assignmentId,
      effectId,
      role,
      personaId: persona.definition.id,
      providerInstanceId: route.providerInstanceId,
      model: route.model,
      tool: "delegate_task",
      arguments: args
    }
  }

  /** Optional crash-safe step: mark a prepared dispatch effect uncertain immediately BEFORE calling delegate_task. */
  markDispatchSent(lease: T3Lease, effectId: string): void {
    const effect = this.engine.journal.effect(effectId)
    if (!effect || effect.projectId !== lease.projectId) throw new Error(`Unknown effect: ${effectId}`)
    if (effect.status === "prepared") this.engine.journal.markEffect(lease, effectId, "prepared", "uncertain")
  }

  /** Confirm a delegate_task receipt from T3 and attach the taskId to the workflow assignment. */
  confirmDispatch(
    lease: T3Lease,
    workflowId: string,
    assignmentId: string,
    receipt: Record<string, unknown>
  ): { assignmentId: string; taskId: string; childThreadId: string | null; link: string | null; next: string | null } {
    this.engine.journal.assertOwner(lease)
    const item = this.engine.get(lease.projectId, workflowId).value
    const assignment = item.assignments.find((entry) => entry.id === assignmentId)
    if (!assignment) throw new Error("Assignment does not belong to this workflow")
    const effectId = `delegate:${assignmentId}`
    const effect = this.engine.journal.effect(effectId)
    if (!effect || effect.projectId !== lease.projectId) throw new Error(`Unknown dispatch effect: ${effectId}`)
    const target = t3Object(effect.arguments.target, "Dispatch target")
    const route: T3Route = {
      providerInstanceId: nonemptyText(target.providerInstanceId, "Target providerInstanceId"),
      model: nonemptyText(target.model, "Target model"),
      options: (target.options as Record<string, string | boolean>) ?? {}
    }
    this.validateDispatchReceipt(receipt, route)
    if (effect.status === "prepared") {
      this.engine.journal.markEffect(lease, effectId, "prepared", "uncertain")
      this.engine.journal.markEffect(lease, effectId, "uncertain", "confirmed", receipt)
    } else if (effect.status === "uncertain") {
      this.engine.journal.markEffect(lease, effectId, "uncertain", "confirmed", receipt)
    } else if (effect.status !== "confirmed") {
      throw new Error(`Cannot confirm dispatch effect in status ${effect.status}`)
    }
    const taskId = nonemptyText(receipt.taskId, "Task ID")
    this.engine.attachTask(lease, workflowId, assignmentId, taskId)
    return {
      assignmentId,
      taskId,
      childThreadId: typeof receipt.childThreadId === "string" ? receipt.childThreadId : null,
      link: typeof receipt.link === "string" ? receipt.link : null,
      next: typeof receipt.next === "string" ? receipt.next : null
    }
  }

  /** Reconcile an uncertain effect using operator/agent observation (confirmed or reconciled-absent). */
  reconcileEffect(
    lease: T3Lease,
    effectId: string,
    resolution:
      | { outcome: "confirmed"; workflowId: string; assignmentId: string; receipt: Record<string, unknown> }
      | { outcome: "reconciled-absent"; workflowId?: string; assignmentId?: string; reason: string }
  ): Record<string, unknown> {
    this.engine.journal.assertOwner(lease)
    const effect = this.engine.journal.effect(effectId)
    if (!effect || effect.projectId !== lease.projectId) throw new Error(`Unknown effect: ${effectId}`)
    if (resolution.outcome === "confirmed") {
      return this.confirmDispatch(lease, resolution.workflowId, resolution.assignmentId, resolution.receipt)
    }
    if (effect.status === "uncertain") {
      this.engine.journal.markEffect(lease, effectId, "uncertain", "reconciled-absent", { reason: resolution.reason })
    } else if (effect.status !== "reconciled-absent") {
      throw new Error(`Effect ${effectId} is ${effect.status}, not uncertain`)
    }
    if (resolution.workflowId && resolution.assignmentId) {
      const updated = this.engine.reconcileAbsentAssignment(
        lease,
        resolution.workflowId,
        resolution.assignmentId,
        resolution.reason
      )
      return { effectId, status: "reconciled-absent", workflowId: updated.id, phase: updated.phase }
    }
    return { effectId, status: "reconciled-absent" }
  }

  private invalidCompletion(projectId: string, item: T3Workflow, assignmentId: string): T3TurnCompletionResult {
    const rejected = this.engine.journal.read<T3CompletionRejection>(projectId, "completion-rejected", assignmentId)
    if (!rejected) throw new Error("Retained invalid-result disposition required")
    const { code, reason, retriesRemaining } = rejected.value
    const maxInvalid = this.engine.policy.maxInvalidRetries ?? 2
    return {
      outcome: "invalid_result",
      workflowId: item.id,
      assignmentId,
      phase: item.phase,
      board: item.board,
      candidateRevision: item.candidate?.revision ?? null,
      rejection: {
        code,
        reason,
        retriesRemaining:
          retriesRemaining ?? (item.phase === "rejected" ? 0 : Math.max(0, maxInvalid - (item.invalidAttempts ?? 0)))
      },
      nextActions: this.buildNextActions(this.boardReport(projectId), [])
    }
  }

  /**
   * Process a real T3 `task_status` completion receipt in a single turn:
   * - Validates host terminal identity
   * - Extracts & verifies the worker JSON envelope (settling malformed/mismatched
   *   completions cleanly as "invalid" for bounded retry instead of wedging!)
   * - Runs host verification (Docker or exported-command) for verification role
   * - Advances workflow state and returns next actions.
   */
  async completeTurn(
    lease: T3Lease,
    input: {
      workflowId: string
      assignmentId: string
      wakeId: string
      taskReceipt: Record<string, unknown>
      childWorktreePath?: string
      verifier?: T3AnyVerifierPolicy
      privateVerifierRoot?: string
      signal?: AbortSignal
    }
  ): Promise<T3TurnCompletionResult> {
    nonemptyText(input.wakeId, "Completion wake identity")
    this.engine.journal.assertOwner(lease)
    const item = this.engine.get(lease.projectId, input.workflowId).value
    const assignment = item.assignments.find((entry) => entry.id === input.assignmentId)
    if (!assignment) throw new Error("Completion does not belong to this workflow")
    if (assignment.status === "invalid") return this.invalidCompletion(lease.projectId, item, assignment.id)
    if (assignment.resultApplied) {
      return {
        outcome: "already_applied",
        workflowId: item.id,
        assignmentId: assignment.id,
        phase: item.phase,
        board: item.board,
        candidateRevision: item.candidate?.revision ?? null,
        nextActions: this.buildNextActions(this.boardReport(lease.projectId), [])
      }
    }

    const receipt = t3Object(input.taskReceipt, "Task status receipt")
    const dispatchReceipt = this.engine.journal.effect(`delegate:${input.assignmentId}`)?.result
    if (assignment.status === "running") {
      if (
        !assignment.taskId ||
        receipt.taskId !== assignment.taskId ||
        receipt.providerInstanceId !== assignment.providerInstanceId ||
        !dispatchReceipt ||
        receipt.model !== dispatchReceipt.model ||
        receipt.hasPendingChildRuns !== false ||
        receipt.hasPendingQuestion !== false ||
        receipt.workState !== "result_available"
      )
        throw new Error(
          "Completion has pending work, a question or mismatched host identity; follow the host's next instruction"
        )
      const status = receipt.status === "interrupted" ? "cancelled" : receipt.status
      if (status !== "completed" && status !== "failed" && status !== "cancelled")
        throw new Error("Task is not terminal; do not poll")
      const runId =
        receipt.latestTerminalRunId === null ? null : nonemptyText(receipt.latestTerminalRunId, "Terminal run")
      if (runId === null) {
        if (
          status === "completed" ||
          receipt.childRunId !== null ||
          (receipt.latestTerminalStatus !== null && receipt.latestTerminalStatus !== receipt.status)
        )
          throw new Error("No observed terminal run or queued cancellation identity")
      } else if (receipt.latestTerminalStatus !== receipt.status) {
        throw new Error("Terminal run status mismatch")
      }

      if (status !== "completed") {
        const envelope = {
          assignmentId: input.assignmentId,
          status,
          observedStatus: receipt.status,
          reason: receipt.summary ?? null
        }
        this.engine.settleTask(
          lease,
          input.workflowId,
          input.assignmentId,
          { taskId: assignment.taskId, runId, status, hasPendingChildRuns: false },
          { envelope, wakeId: input.wakeId, receipt }
        )
        const updated = this.engine.get(lease.projectId, input.workflowId).value
        return {
          outcome: "task_failed",
          workflowId: updated.id,
          assignmentId: input.assignmentId,
          phase: updated.phase,
          board: updated.board,
          candidateRevision: updated.candidate?.revision ?? null,
          nextActions: this.buildNextActions(this.boardReport(lease.projectId), [])
        }
      }

      const validated = validateWorkerEnvelope(receipt.summary, {
        assignmentId: input.assignmentId,
        role: assignment.role,
        revision: assignment.revision,
        personaDigest: assignment.personaDigest,
        promptDigest: assignment.promptDigest,
        sourceManifestDigest: item.source.digest
      })
      if (!validated.ok) {
        const updated = this.engine.rejectCompletedAssignment(lease, input.workflowId, input.assignmentId, {
          code: validated.code,
          reason: validated.reason,
          mismatchField: validated.mismatchField,
          rawSummary: validated.rawText,
          receipt: {
            taskId: assignment.taskId,
            runId,
            hasPendingChildRuns: false,
            wakeId: input.wakeId,
            rawReceipt: receipt
          }
        })
        return this.invalidCompletion(lease.projectId, updated, input.assignmentId)
      }

      this.engine.settleTask(
        lease,
        input.workflowId,
        input.assignmentId,
        { taskId: assignment.taskId, runId, status: "completed", hasPendingChildRuns: false },
        { envelope: validated.envelope, wakeId: input.wakeId, receipt }
      )
    }

    const settledWorkflow = this.engine.get(lease.projectId, input.workflowId).value
    const settledAssignment = settledWorkflow.assignments.find((entry) => entry.id === input.assignmentId)
    if (!settledAssignment || settledAssignment.status !== "completed")
      throw new Error("Observed completed assignment required")

    let verificationEvidence: T3Verification | undefined
    if (
      settledAssignment.role === "verification" &&
      this.engine.journal.effect(`verify:${input.assignmentId}`)?.status !== "confirmed"
    ) {
      if (!settledWorkflow.candidate || !input.verifier || !input.privateVerifierRoot)
        throw new Error("Host verifier policy and privateVerifierRoot are required for verification completion")
      if ("mode" in input.verifier && input.verifier.mode === "command") {
        if (this.engine.candidatePolicy)
          throw new Error("Exported-command verification cannot satisfy protected candidate policy")
        const result = await verifyT3CandidateCommands({
          journal: this.engine.journal,
          lease,
          assignmentId: input.assignmentId,
          source: settledWorkflow.source,
          candidate: settledWorkflow.candidate,
          policy: input.verifier,
          privateRoot: input.privateVerifierRoot,
          ...(input.signal ? { signal: input.signal } : {})
        })
        verificationEvidence = result.evidence
      } else {
        const result = await verifyT3Candidate({
          journal: this.engine.journal,
          lease,
          engine: this.engine,
          workflowId: input.workflowId,
          assignmentId: input.assignmentId,
          source: settledWorkflow.source,
          candidate: settledWorkflow.candidate,
          policy: input.verifier as T3VerifierPolicy,
          privateRoot: input.privateVerifierRoot,
          ...(input.signal ? { signal: input.signal } : {})
        })
        verificationEvidence = result.evidence
      }
    }

    const envelope = this.engine.journal.read<Record<string, unknown>>(
      lease.projectId,
      "completion",
      input.assignmentId
    )?.value
    if (!envelope) throw new Error("Retained worker result required")
    const result = t3Object(envelope.result, "Worker result.result")

    try {
      switch (settledAssignment.role) {
        case "research":
          if (typeof result.noOp === "string") {
            this.engine.completeResearch(lease, input.workflowId, input.assignmentId, {
              noOp: result.noOp,
              inspectedPaths: result.inspectedPaths as string[]
            })
          } else {
            this.engine.completeResearch(lease, input.workflowId, input.assignmentId, {
              proposal: t3Object(result.proposal, "Research proposal") as unknown as T3Proposal
            })
          }
          break
        case "planner":
          assertT3CurrentSource(settledWorkflow.source)
          this.engine.plan(
            lease,
            input.workflowId,
            input.assignmentId,
            result.decision as "admit" | "defer" | "reject",
            nonemptyText(result.reason, "Planner reason"),
            settledWorkflow.source.digest
          )
          break
        case "design":
          this.engine.design(
            lease,
            input.workflowId,
            input.assignmentId,
            result.approved as boolean,
            nonemptyText(result.reason, "Design reason")
          )
          break
        case "implementation": {
          const worktree = nonemptyText(input.childWorktreePath, "Host-managed implementation worktree")
          const candidate = collectT3Candidate(
            settledWorkflow.source,
            worktree,
            nonemptyText(result.revision, "Candidate revision"),
            settledAssignment.taskId!
          )
          this.engine.recordCandidate(lease, input.workflowId, input.assignmentId, candidate)
          break
        }
        case "verification": {
          const verifyEffect = this.engine.journal.effect(`verify:${input.assignmentId}`)
          if (
            verifyEffect?.status !== "confirmed" ||
            verifyEffect.projectId !== lease.projectId ||
            (verifyEffect.tool !== "protected_verification" && verifyEffect.tool !== "command_verification") ||
            !verifyEffect.result
          )
            throw new Error("A confirmed host verifier receipt is required; worker claims are insufficient")
          verificationEvidence = t3Object(
            verifyEffect.result.evidence,
            "Host verification evidence"
          ) as unknown as T3Verification
          this.engine.recordVerification(lease, input.workflowId, input.assignmentId, verificationEvidence)
          break
        }
        case "review":
          this.engine.recordReview(lease, input.workflowId, input.assignmentId, result as unknown as T3Review)
          break
        case "release": {
          const implementation = settledWorkflow.assignments
            .filter((entry) => entry.role === "implementation" && entry.status === "completed")
            .at(-1)
          if (!implementation || !settledWorkflow.candidate) throw new Error("Retained implementation required")
          const worktree = nonemptyText(input.childWorktreePath, "Host-managed implementation worktree")
          const observed = collectT3Candidate(
            settledWorkflow.source,
            worktree,
            settledWorkflow.candidate.revision,
            implementation.taskId!
          )
          if (observed.treeDigest !== settledWorkflow.candidate.treeDigest || result.ready !== true)
            throw new Error("Release candidate is not ready or its tree changed")
          this.engine.releaseReady(lease, input.workflowId, input.assignmentId, observed.revision)
          break
        }
      }
    } catch (error) {
      // Turn worker schema/scope/criteria violations into an auditable invalid-result
      // disposition so the workflow can retry cleanly instead of hanging forever.
      const message = error instanceof Error ? error.message : "Worker result failed validation"
      const updated = this.engine.rejectCompletedAssignment(lease, input.workflowId, input.assignmentId, {
        code: "domain_validation_failed",
        reason: message,
        rawSummary: JSON.stringify(envelope)
      })
      return this.invalidCompletion(lease.projectId, updated, input.assignmentId)
    }

    const updated = this.engine.get(lease.projectId, input.workflowId).value
    return {
      outcome: "applied",
      workflowId: updated.id,
      assignmentId: input.assignmentId,
      phase: updated.phase,
      board: updated.board,
      candidateRevision: updated.candidate?.revision ?? null,
      ...(verificationEvidence ? { verification: verificationEvidence } : {}),
      nextActions: this.buildNextActions(this.boardReport(lease.projectId), [])
    }
  }

  boardReport(projectId: string): T3BoardSummary {
    const columns: Record<T3Board, T3BoardCard[]> = {
      Planning: [],
      "To Research": [],
      Researching: [],
      "To Do": [],
      Doing: [],
      "To Review": [],
      "PR approved": [],
      Done: []
    }
    const activeTasks: T3BoardSummary["activeTasks"] = []
    const readyForPullRequest: T3BoardSummary["readyForPullRequest"] = []

    for (const row of this.engine.journal.list<T3Workflow>(projectId, "workflow")) {
      const wf = row.value
      const active = wf.assignments.find((entry) => entry.status === "prepared" || entry.status === "running") ?? null
      if (active) {
        activeTasks.push({
          workflowId: wf.id,
          assignmentId: active.id,
          role: active.role,
          status: active.status,
          taskId: active.taskId
        })
      }
      if (wf.phase === "ready" && wf.candidate) {
        readyForPullRequest.push({
          workflowId: wf.id,
          title: wf.proposal?.title ?? wf.id,
          candidateRevision: wf.candidate.revision,
          pullRequest: wf.pullRequest ?? null
        })
      }
      columns[wf.board].push({
        id: wf.id,
        title: wf.proposal?.title ?? `${wf.researchPersonaId} (${wf.phase})`,
        phase: wf.phase,
        board: wf.board,
        lane: wf.proposal?.lane ?? null,
        risk: wf.proposal?.risk ?? null,
        candidateRevision: wf.candidate?.revision ?? null,
        repairs: wf.repairs,
        invalidAttempts: wf.invalidAttempts ?? 0,
        reason: wf.reason,
        pullRequest: wf.pullRequest ?? null,
        activeAssignment: active
          ? {
              id: active.id,
              role: active.role,
              personaId: active.personaId,
              status: active.status,
              taskId: active.taskId
            }
          : null
      })
    }

    const uncertainEffects = this.engine.journal
      .effects(projectId)
      .filter((effect) => effect.status === "uncertain")
      .map((effect) => ({
        id: effect.id,
        tool: effect.tool,
        instruction: "Observe authoritative host outcome and run `reconcile` before retrying."
      }))

    return {
      control: this.engine.control(projectId),
      usage: this.engine.usage(projectId),
      limits: {
        maxAdmitted: this.engine.policy.maxAdmitted,
        maxDispatches: this.engine.policy.maxDispatches,
        estimatedTokenBudget: this.engine.policy.estimatedTokenBudget,
        maxRepairs: this.engine.policy.maxRepairs,
        maxInvalidRetries: this.engine.policy.maxInvalidRetries ?? 2,
        deadline: this.engine.policy.deadline
      },
      columns,
      activeTasks,
      uncertainEffects,
      readyForPullRequest
    }
  }

  explainWorkflow(projectId: string, workflowId: string): Record<string, unknown> {
    const wf = this.engine.get(projectId, workflowId).value
    const rejectedAttempts = wf.assignments
      .filter((entry) => entry.status === "invalid")
      .map((entry) => ({
        assignmentId: entry.id,
        role: entry.role,
        reason: entry.rejectionReason ?? null,
        evidence: this.engine.journal.read(projectId, "completion-rejected", entry.id)?.value ?? null
      }))
    const verificationReceipt = wf.assignments
      .filter((entry) => entry.role === "verification")
      .map((entry) => this.engine.journal.read(projectId, "verification-receipt", entry.id)?.value ?? null)
      .filter(Boolean)
      .at(-1)
    return {
      workflow: wf,
      rejectedAttempts,
      verificationReceipt: verificationReceipt ?? null
    }
  }

  private buildNextActions(board: T3BoardSummary, dispatches: T3PlannedDispatch[]): string[] {
    const actions: string[] = []
    if (board.uncertainEffects.length) {
      actions.push(
        `Reconcile ${board.uncertainEffects.length} uncertain effect(s): ${board.uncertainEffects.map((e) => e.id).join(", ")}`
      )
    }
    if (dispatches.length) {
      actions.push(
        `Invoke delegate_task for ${dispatches.length} planned dispatch(es), call confirm-dispatch for each receipt, then end the turn to wait for native completion wakeups.`
      )
    } else if (board.activeTasks.length) {
      actions.push(
        `${board.activeTasks.length} active assignment(s) in flight. End the turn and wait for T3 completion wakeups; do not poll.`
      )
    }
    for (const item of board.readyForPullRequest) {
      if (this.config.publication === "local") {
        actions.push(
          `Workflow ${item.workflowId} is ready locally at ${item.candidateRevision}. Retain it for the operator. No publication or deployment is authorized.`
        )
        continue
      }
      if (this.config.managedHandoff) {
        actions.push(
          `Workflow ${item.workflowId} uses the managed PR handoff. Use deliver only on a handoff request or its PR event. Do not push or record PR or closure evidence manually.`
        )
        continue
      }
      if (!item.pullRequest) {
        actions.push(
          `Workflow ${item.workflowId} (${item.title}) is PR approved at ${item.candidateRevision.slice(0, 12)}: push branch, open PR, call link_pull_request + watch_pull_request, and record it with \`pr\`.`
        )
      } else if (item.pullRequest.state === "open") {
        actions.push(
          `Workflow ${item.workflowId} PR #${item.pullRequest.number} (${item.pullRequest.url}) is open: keep watching via watch_pull_request and record closure once merged.`
        )
      }
    }
    if (!actions.length) {
      actions.push("Board is idle. Submit a task with `propose` or run `next` after new commits/goals.")
    }
    return actions
  }

  private assertRoute(capabilities: T3Capabilities, route: T3Route): void {
    const provider = capabilities.providers.find((p) => p.providerInstanceId === route.providerInstanceId)
    if (
      !provider?.canRunChildTask ||
      (capabilities.inheritedProviderInstanceId !== provider.providerInstanceId &&
        !provider.canRunCrossProviderChildTask)
    )
      throw new Error("Configured T3 provider unavailable; no fallback is authorized")
    const model = provider.models.find((m) => m.id === route.model)
    if (!model)
      throw new Error("Configured model not in negotiated T3 catalogue; explicitly negotiate it before dispatch")
    for (const [id, value] of Object.entries(route.options))
      if (!model.options.some((option) => option.id === id && option.values.includes(value)))
        throw new Error(`Unavailable T3 model option: ${id}`)
  }

  private validateDispatchReceipt(receipt: Record<string, unknown>, route: T3Route): void {
    nonemptyText(receipt.taskId, "Task ID")
    if (
      receipt.providerInstanceId !== route.providerInstanceId ||
      receipt.model !== route.model ||
      ![
        "preparing",
        "queued",
        "starting",
        "running",
        "waiting",
        "completed",
        "failed",
        "cancelled",
        "interrupted"
      ].includes(String(receipt.status))
    )
      throw new Error("T3 dispatch receipt identity or state mismatch")
    for (const [id, value] of Object.entries(route.options))
      if (
        !Array.isArray(receipt.options) ||
        !receipt.options.some((entry) => {
          const option = t3Object(entry, "Observed T3 option")
          return option.id === id && option.value === value
        })
      )
        throw new Error("T3 did not confirm the requested model options")
  }
}
