import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  approveT3DispatchPolicy,
  captureT3Source,
  digest,
  resolveT3Personas,
  retainT3DispatchBrief,
  T3CallbackTransport,
  T3Coordinator,
  T3Host,
  T3Journal,
  type T3Proposal,
  type T3Role,
  T3UsageImporter,
  T3WorkflowEngine,
  t3OutcomeReport
} from "@autocode/t3-runtime"
import { loadProjectProfile } from "@openclaw/project-profiles"
import { afterEach, describe, expect, it } from "vitest"

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function fixture(clock = Date.now) {
  const dir = mkdtempSync(join(tmpdir(), "autocode-t3-coordinator-"))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const repository = join(dir, "repo")
  execFileSync("git", ["init", "--quiet", repository])
  writeFileSync(join(repository, "source.ts"), "export const ready = true\n")
  execFileSync("git", ["-C", repository, "add", "."])
  execFileSync("git", [
    "-C",
    repository,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--quiet",
    "-m",
    "fixture"
  ])
  const source = captureT3Source(repository)
  const journalPath = join(dir, "journal.sqlite")
  const journal = new T3Journal(journalPath, clock)
  cleanups.push(() => {
    if (journal.db.isOpen) journal.close()
  })
  const lease = journal.acquire("autocode-project")!
  const personas = resolveT3Personas(loadProjectProfile("minimal-repo"))
  const engine = new T3WorkflowEngine(
    journal,
    {
      goal: "Fix backend",
      lanes: ["backend"],
      maxAdmitted: 1,
      maxDispatches: 20,
      estimatedTokenBudget: 20_000,
      maxRepairs: 1,
      deadline: Date.now() + 60_000,
      rolePersonas: {
        research: ["backend-engineer"],
        planner: ["planner"],
        design: ["cto-system-architect"],
        implementation: ["backend-engineer"],
        verification: ["qa-engineer"],
        review: ["code-reviewer"],
        release: ["release-manager"]
      }
    },
    personas,
    clock
  )
  engine.startResearch(lease, "research-one", "backend-engineer", source)
  const capabilities = {
    parentThreadId: "parent",
    inheritedProviderInstanceId: "codex-instance",
    runtimeMode: "full-access",
    features: { appOwnedSubagents: true, cancellation: true, scheduledTasks: true },
    providers: [
      {
        providerInstanceId: "codex-instance",
        driverKind: "codex",
        canRunChildTask: true,
        canRunCrossProviderChildTask: true,
        constraints: [],
        models: [{ id: "fixture-model", options: [{ id: "effort", values: ["medium"] }] }]
      }
    ]
  }
  const calls: Array<{ name: string; args: Record<string, unknown> }> = []
  let behavior: ((name: string, args: Record<string, unknown>) => unknown) | undefined
  const host = new T3Host(
    new T3CallbackTransport(async (name, args) => {
      calls.push({ name, args })
      const custom = behavior?.(name, args)
      if (custom !== undefined) return custom
      if (name === "orchestrator_capabilities") return capabilities
      if (name === "t3_thread_read")
        return { thread: { threadId: "parent", projectId: "t3-project", archived: false, worktreePath: null } }
      if (name === "t3_project_read") return { workspaceRoot: repository }
      if (name === "delegate_task")
        return {
          taskId: "host-task",
          model: "fixture-model",
          options: [{ id: "effort", value: "medium" }],
          providerInstanceId: "codex-instance",
          status: "running",
          next: "Completion wakes this thread, so end your turn. Do not wait on it or poll it.",
          link: "t3://fixture-child"
        }
      if (name === "task_cancel") return { taskId: "host-task", status: "cancel_requested" }
      throw new Error(`Unexpected fixture tool ${name}`)
    })
  )
  const config = {
    parentThreadId: "parent",
    projectId: "t3-project",
    researchBoundary: "accept-prompt-only" as const,
    routes: {
      codex_local: { providerInstanceId: "codex-instance", model: "fixture-model", options: { effort: "medium" } }
    }
  }
  approveT3DispatchPolicy(
    journal,
    lease,
    {
      version: 1,
      policyDigest: engine.policyDigest,
      mode: "compatibility",
      rationale: "Explicit legacy fixture compatibility"
    },
    [...engine.personas.keys()],
    (binding) => ({ binding, operatorId: "fixture-operator", rationale: "Controlled fixture" })
  )
  const coordinator = new T3Coordinator(engine, host, config)
  const content = "Inspect source without implementing."
  const skill = { content, digest: createHash("sha256").update(content).digest("hex") }
  function completedResult() {
    const assignment = engine.get(lease.projectId, "research-one").value.assignments.at(-1)!
    return {
      taskId: "host-task",
      model: "fixture-model",
      options: [{ id: "effort", value: "medium" }],
      providerInstanceId: "codex-instance",
      status: "completed",
      hasPendingChildRuns: false,
      hasPendingQuestion: false,
      workState: "result_available",
      latestTerminalStatus: "completed",
      latestTerminalRunId: "host-run",
      summary: JSON.stringify({
        assignmentId: assignment.id,
        role: assignment.role,
        revision: assignment.revision,
        personaDigest: assignment.personaDigest,
        promptDigest: assignment.promptDigest,
        sourceManifestDigest: source.digest,
        result: { noOp: "Source satisfies goal", inspectedPaths: ["source.ts"] }
      })
    }
  }
  return {
    source,
    repository,
    engine,
    journal,
    journalPath,
    lease,
    coordinator,
    host,
    config,
    capabilities,
    calls,
    skill,
    completedResult,
    setBehavior: (callback: typeof behavior) => {
      behavior = callback
    }
  }
}

describe("event-driven T3 coordinator", () => {
  it("rejects missing reviewed dispatch policy and governed configuration before any host action", async () => {
    const f = fixture()
    f.journal.db.prepare("DELETE FROM records WHERE project=? AND kind='dispatch-policy'").run(f.lease.projectId)
    await expect(f.coordinator.dispatch(f.lease, "research-one", f.skill, 100)).rejects.toThrow(
      "reviewed dispatch policy"
    )
    expect(f.calls).toEqual([])
    approveT3DispatchPolicy(
      f.journal,
      f.lease,
      { version: 1, policyDigest: f.engine.policyDigest, mode: "governed", rationale: "Require all service gates" },
      [],
      (binding) => ({ binding, operatorId: "operator", rationale: "Fixture" })
    )
    await expect(f.coordinator.dispatch(f.lease, "research-one", f.skill, 100)).rejects.toThrow("Required governed")
    expect(f.calls).toEqual([])
    expect(f.journal.effects(f.lease.projectId)).toEqual([])
  })
  it("dispatches the actual persona prompt once and reattaches a durable receipt after restart", async () => {
    const f = fixture()
    const result = await f.coordinator.dispatch(f.lease, "research-one", f.skill, 100)
    expect(result.next).toContain("end your turn")
    const delegate = f.calls.find((call) => call.name === "delegate_task")!
    expect(delegate.args).toMatchObject({
      isolation: "shared",
      mode: "async",
      target: { providerInstanceId: "codex-instance", options: { effort: "medium" } }
    })
    const launch = String(delegate.args.task)
    expect(launch.length).toBeLessThan(3000)
    const brief = readFileSync(JSON.parse(launch.match(/Brief: (.+)/)![1]!), "utf8")
    expect(brief).toContain("Backend Engineer")
    expect(brief).toContain("accept-prompt-only")
    expect(brief).toContain('"governance"')
    expect(launch).toContain(createHash("sha256").update(brief).digest("hex"))
    const restarted = new T3Coordinator(f.engine, f.host, f.config)
    expect((await restarted.dispatch(f.lease, "research-one", f.skill, 100)).taskId).toBe(result.taskId)
    expect(f.calls.filter((call) => call.name === "delegate_task")).toHaveLength(1)
    expect(f.calls.some((call) => call.name === "task_status")).toBe(false)
    expect(f.engine.usage(f.lease.projectId).dispatches).toBe(1)
  })

  it("records uncertain sends and refuses to replay even when the reply was lost", async () => {
    const f = fixture()
    f.setBehavior((name) => {
      if (name === "delegate_task") throw new Error("Lost connection after send")
    })
    await expect(f.coordinator.dispatch(f.lease, "research-one", f.skill, 100)).rejects.toThrow("Lost connection")
    await expect(f.coordinator.dispatch(f.lease, "research-one", f.skill, 100)).rejects.toThrow("outcome uncertain")
    const assignment = f.engine.get(f.lease.projectId, "research-one").value.assignments.at(-1)!
    expect(f.journal.effect(`delegate:${assignment.id}`)?.status).toBe("uncertain")
    expect(f.calls.filter((call) => call.name === "delegate_task")).toHaveLength(1)
  })

  it("atomically imports a bound completion wake, deduplicates it, and requires result application", async () => {
    const f = fixture()
    const { assignmentId } = await f.coordinator.dispatch(f.lease, "research-one", f.skill, 100)
    f.setBehavior((name) => (name === "task_status" ? f.completedResult() : undefined))
    const result = await f.coordinator.onCompletionWake(f.lease, "research-one", assignmentId, "wake-one")
    expect(result.result).toMatchObject({ noOp: "Source satisfies goal" })
    expect(await f.coordinator.onCompletionWake(f.lease, "research-one", assignmentId, "wake-two")).toEqual(result)
    expect(f.calls.filter((call) => call.name === "task_status")).toHaveLength(1)
    await expect(f.coordinator.dispatch(f.lease, "research-one", f.skill, 100)).rejects.toThrow(
      "Import the observed result"
    )
    f.engine.completeResearch(f.lease, "research-one", assignmentId, {
      noOp: "Source satisfies goal",
      inspectedPaths: ["source.ts"]
    })
    expect(f.engine.get(f.lease.projectId, "research-one").value.phase).toBe("no-op")
  })

  it.each([
    ["task identity", { taskId: "another-task" }, "mismatched host identity"],
    ["provider", { providerInstanceId: "another-provider" }, "mismatched host identity"],
    ["model", { model: "another-model" }, "mismatched host identity"],
    ["non-terminal status", { status: "running" }, "not terminal"],
    ["pending descendants", { hasPendingChildRuns: true }, "pending work"],
    ["pending question", { hasPendingQuestion: true }, "a question"]
  ] as const)("refuses a receipt with %s before settling", async (_name, override, error) => {
    const f = fixture()
    const { assignmentId } = await f.coordinator.dispatch(f.lease, "research-one", f.skill, 100)
    f.setBehavior((name) => (name === "task_status" ? { ...f.completedResult(), ...override } : undefined))
    await expect(f.coordinator.onCompletionWake(f.lease, "research-one", assignmentId, "wake")).rejects.toThrow(error)
    expect(f.engine.get(f.lease.projectId, "research-one").value.assignments.at(-1)?.status).toBe("running")
    expect(f.journal.read(f.lease.projectId, "completion", assignmentId)).toBeNull()
    expect(f.journal.read(f.lease.projectId, "completion-rejected", assignmentId)).toBeNull()
  })

  it.each([
    "binding_mismatch",
    "malformed_json"
  ])("retains and deduplicates an invalid completion (%s)", async (code) => {
    const f = fixture()
    const { assignmentId } = await f.coordinator.dispatch(f.lease, "research-one", f.skill, 100)
    const projectId = f.lease.projectId
    f.journal.transaction(f.lease, () => {
      const row = f.engine.get(projectId, "research-one")
      row.value.assignments[0]!.promptDigest = "62fa9ba18bd51d0ae1e9c6b2dfa5d008a6caae85b6f75351c4397c8be73f045a"
      f.journal.write("workflow", "research-one", row.value, row.version)
    })
    const receipt = f.completedResult()
    receipt.summary =
      code === "binding_mismatch"
        ? JSON.stringify({
            ...JSON.parse(receipt.summary),
            promptDigest: "62fa9ba18bd51d0ae1e9c6b2dfa5d008a6c7de5878088"
          })
        : "{invalid"
    f.setBehavior((name) => (name === "task_status" ? receipt : undefined))
    const wake = () => f.coordinator.onCompletionWake(f.lease, "research-one", assignmentId, "wake-one")
    const [result, concurrent] = await Promise.all([wake(), wake()])
    expect(concurrent).toEqual(result)
    expect(result).toMatchObject({ assignmentId, status: "invalid", observedStatus: "completed", code })
    expect(await wake()).toEqual(result)
    expect(f.journal.read(projectId, "completion", assignmentId)).toBeNull()
    expect(f.journal.read(projectId, "completion-rejected", assignmentId)?.value).toMatchObject({
      code,
      ...(code === "binding_mismatch" ? { mismatchField: "promptDigest" } : {}),
      rawSummary: receipt.summary,
      rawReceipt: receipt,
      wakeId: "wake-one",
      runId: "host-run"
    })
    await expect(f.coordinator.applyCompletedResult(f.lease, "research-one", assignmentId)).rejects.toThrow(
      "Observed completed assignment required"
    )
    f.journal.release(f.lease)
    f.journal.close()
    const journal = new T3Journal(f.journalPath)
    cleanups.push(() => journal.close())
    const lease = journal.acquire(projectId)!
    const engine = new T3WorkflowEngine(journal, f.engine.policy, [...f.engine.personas.values()])
    const restarted = new T3Coordinator(engine, f.host, f.config)
    expect(await restarted.onCompletionWake(lease, "research-one", assignmentId, "wake-restarted")).toEqual(result)
    expect(f.calls.filter((call) => call.name === "task_status")).toHaveLength(2)
    expect(engine.get(projectId, "research-one").value).toMatchObject({
      invalidAttempts: 1,
      assignments: [{ id: assignmentId, status: "invalid", runId: "host-run", resultApplied: false }],
      verification: null
    })
    for (const kind of ["assignment.invalid", "t3.workflow.usage-unknown"])
      expect(
        journal.db.prepare("SELECT kind FROM events WHERE project=? AND kind=?").all(projectId, kind)
      ).toHaveLength(1)
    f.setBehavior((name) =>
      name === "delegate_task"
        ? {
            taskId: "replacement-task",
            model: "fixture-model",
            providerInstanceId: "codex-instance",
            status: "running",
            options: [{ id: "effort", value: "medium" }]
          }
        : undefined
    )
    expect((await restarted.dispatch(lease, "research-one", f.skill, 100)).assignmentId).not.toBe(assignmentId)
  })

  it("fails closed on unsupported tool restrictions, unavailable providers and wrong checkout binding", async () => {
    const f = fixture()
    const restricted = new T3Coordinator(f.engine, f.host, { ...f.config, researchBoundary: "require-tool-allowlist" })
    await expect(restricted.dispatch(f.lease, "research-one", f.skill, 100)).rejects.toThrow(
      "Unsupported T3 capability"
    )
    expect(f.calls).toHaveLength(0)
    f.capabilities.providers[0]!.canRunChildTask = false
    await expect(f.coordinator.dispatch(f.lease, "research-one", f.skill, 100)).rejects.toThrow("provider unavailable")
    f.capabilities.providers[0]!.canRunChildTask = true
    f.setBehavior((name) => (name === "t3_project_read" ? { workspaceRoot: tmpdir() } : undefined))
    const moved = new T3Coordinator(f.engine, f.host, f.config)
    await expect(moved.dispatch(f.lease, "research-one", f.skill, 100)).rejects.toThrow("checkout does not match")
    expect(f.calls.some((call) => call.name === "delegate_task")).toBe(false)
  })

  it("freezes admission immediately while cancellation remains pending until a terminal wake", async () => {
    const f = fixture()
    const { assignmentId } = await f.coordinator.dispatch(f.lease, "research-one", f.skill, 100)
    f.engine.setControl(f.lease, "frozen", "Operator stop")
    await f.coordinator.cancelAssignment(f.lease, "research-one", assignmentId, "Operator stop")
    await f.coordinator.cancelAssignment(f.lease, "research-one", assignmentId, "Operator stop")
    expect(f.calls.filter((call) => call.name === "task_cancel")).toHaveLength(1)
    expect(f.engine.get(f.lease.projectId, "research-one").value.assignments.at(-1)?.status).toBe("running")
    await expect(f.coordinator.dispatch(f.lease, "research-one", f.skill, 100)).rejects.toThrow("paused or frozen")
    f.setBehavior((name) =>
      name === "task_status"
        ? { ...f.completedResult(), status: "cancelled", latestTerminalStatus: "cancelled", summary: null }
        : undefined
    )
    await f.coordinator.onCompletionWake(f.lease, "research-one", assignmentId, "cancel-wake")
    f.engine.cancel(f.lease, "research-one", "Cancellation observed")
    expect(f.engine.get(f.lease.projectId, "research-one").value.phase).toBe("cancelled")
  })

  it("prepares a disabled schedule and native goal command without creating host work", () => {
    const f = fixture()
    expect(() => f.coordinator.scheduleRequest(1000)).toThrow("at least 60000ms")
    expect(f.coordinator.scheduleRequest(60_000)).toMatchObject({
      enabled: false,
      bindToCurrentThread: true,
      schedule: { type: "interval", everyMs: 60_000 }
    })
    expect(f.coordinator.goalCommand()).toBe("/goal Fix backend")
    expect(f.calls).toHaveLength(0)
  })

  it("persists a disabled schedule once and retains an uncertain lost reply", async () => {
    const f = fixture()
    f.setBehavior((name) =>
      name === "schedule_task"
        ? {
            scheduledTaskId: "schedule-one",
            enabled: false,
            projectId: "t3-project",
            boundThreadId: "parent"
          }
        : undefined
    )
    expect(await f.coordinator.saveDisabledSchedule(f.lease, 60_000)).toMatchObject({ enabled: false })
    await f.coordinator.saveDisabledSchedule(f.lease, 60_000)
    expect(f.calls.filter((call) => call.name === "schedule_task")).toHaveLength(1)
    f.setBehavior((name) => {
      if (name === "schedule_task") throw new Error("Lost schedule reply")
    })
    await expect(f.coordinator.saveDisabledSchedule(f.lease, 120_000)).rejects.toThrow("Lost schedule reply")
    await expect(f.coordinator.saveDisabledSchedule(f.lease, 120_000)).rejects.toThrow("outcome uncertain")
    expect(f.calls.filter((call) => call.name === "schedule_task")).toHaveLength(2)
  })

  it("settles a pre-run interruption without inventing a run identity", async () => {
    const f = fixture()
    const { assignmentId } = await f.coordinator.dispatch(f.lease, "research-one", f.skill, 100)
    f.setBehavior((name) =>
      name === "task_status"
        ? {
            ...f.completedResult(),
            status: "interrupted",
            latestTerminalStatus: null,
            latestTerminalRunId: null,
            childRunId: null,
            summary: null
          }
        : undefined
    )
    await f.coordinator.onCompletionWake(f.lease, "research-one", assignmentId, "interruption-wake")
    expect(f.engine.get(f.lease.projectId, "research-one").value.assignments.at(-1)).toMatchObject({
      status: "cancelled",
      runId: null
    })
  })

  it("retains an uncertain dispatch when the host returns a different model", async () => {
    const f = fixture()
    f.setBehavior((name) =>
      name === "delegate_task"
        ? {
            taskId: "host-task",
            providerInstanceId: "codex-instance",
            model: "unexpected-model",
            status: "running",
            next: "End your turn",
            link: "t3://fixture-child"
          }
        : undefined
    )
    await expect(f.coordinator.dispatch(f.lease, "research-one", f.skill, 100)).rejects.toThrow()
    const assignment = f.engine.get(f.lease.projectId, "research-one").value.assignments.at(-1)!
    expect(f.journal.effect(`delegate:${assignment.id}`)?.status).toBe("uncertain")
    await expect(f.coordinator.dispatch(f.lease, "research-one", f.skill, 100)).rejects.toThrow("outcome uncertain")
    expect(f.calls.filter((call) => call.name === "delegate_task")).toHaveLength(1)
  })

  it("deduplicates ticks while giving a changed policy a distinct investigation", () => {
    const f = fixture()
    const first = f.coordinator.researchTick(f.lease, f.source, f.skill.digest)[0]!
    expect(f.coordinator.researchTick(f.lease, f.source, f.skill.digest)[0]?.id).toBe(first.id)
    const changed = new T3WorkflowEngine(f.journal, { ...f.engine.policy, maxDispatches: 21 }, [
      ...f.engine.personas.values()
    ])
    const coordinator = new T3Coordinator(changed, f.host, f.config)
    expect(coordinator.researchTick(f.lease, f.source, f.skill.digest)[0]?.id).not.toBe(first.id)
    expect(() => changed.assertPolicy(first)).toThrow("policy")
  })
})

it("retains long briefs intact across retries and rejects substituted files or unsafe directories", () => {
  const dir = mkdtempSync(join(tmpdir(), "autocode-t3-brief-"))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, "journal.sqlite")
  const id = "a".repeat(64)
  const content = "complete proposal and persona ".repeat(2000)
  const first = retainT3DispatchBrief(path, id, content, { assignmentId: id })
  expect(retainT3DispatchBrief(path, id, content, { assignmentId: id })).toBe(first)
  expect(first.length).toBeLessThan(3000)
  const brief = join(dir, "briefs", `${id}.txt`)
  expect(readFileSync(brief, "utf8")).toBe(content)
  expect(() => retainT3DispatchBrief(path, id, "different", {})).toThrow("changed")
  rmSync(brief)
  symlinkSync(path, brief)
  expect(() => retainT3DispatchBrief(path, id, content, {})).toThrow()
  chmodSync(dir, 0o755)
  expect(() => retainT3DispatchBrief(path, "b".repeat(64), content, {})).toThrow("private")
})

it.each(["bound", "invalid"])("retains unknown usage for a %s completion after atomic dispatch", async (kind) => {
  const f = fixture()
  const budget = {
    version: 1 as const,
    limits: {
      project: { tokens: 1000, actions: 10 },
      day: { tokens: 1000, actions: 10 },
      workflow: { tokens: 1000, actions: 10 },
      attempt: { tokens: 1000, actions: 10 }
    },
    safetyReserve: {},
    unknownUsage: "hold" as const
  }
  const engine = new T3WorkflowEngine(
    f.journal,
    f.engine.policy,
    [...f.engine.personas.values()],
    Date.now,
    undefined,
    budget
  )
  const coordinator = new T3Coordinator(engine, f.host, f.config)
  await expect(coordinator.dispatch(f.lease, "research-one", f.skill, 1001)).rejects.toThrow("budget exhausted")
  expect(engine.get(f.lease.projectId, "research-one").value.assignments).toEqual([])
  expect(f.journal.effects(f.lease.projectId)).toEqual([])
  expect(f.journal.list(f.lease.projectId, "dispatch-governance")).toEqual([])
  expect(f.journal.list(f.lease.projectId, "budget-window")).toEqual([])
  expect(f.calls.filter((c) => c.name === "delegate_task")).toEqual([])
  const dispatched = await coordinator.dispatch(f.lease, "research-one", f.skill, 100)
  expect(f.journal.read(f.lease.projectId, "dispatch-governance", dispatched.assignmentId)?.value).toMatchObject({
    control: { mode: "running" },
    budgets: {}
  })
  expect(engine.get(f.lease.projectId, "research-one").value.assignments).toHaveLength(1)
  expect(f.journal.effect(`delegate:${dispatched.assignmentId}`)?.status).toBe("confirmed")
  expect(f.journal.list(f.lease.projectId, "budget-window")).toHaveLength(4)
  const receipt = f.completedResult()
  if (kind === "invalid") receipt.summary = "{invalid"
  f.setBehavior((name) => (name === "task_status" ? receipt : undefined))
  await coordinator.onCompletionWake(f.lease, "research-one", dispatched.assignmentId, "budget-completed")
  await coordinator.onCompletionWake(f.lease, "research-one", dispatched.assignmentId, "budget-duplicate")
  expect(f.journal.read(f.lease.projectId, "budget-reservation", dispatched.assignmentId)?.value).toMatchObject({
    state: "unknown",
    actual: {}
  })
  expect(f.journal.list(f.lease.projectId, "budget-window").map((r) => r.value)).toEqual(
    Array.from({ length: 4 }, () => ({ reserved: { tokens: 100, actions: 1 }, consumed: {} }))
  )
  expect(f.journal.db.prepare("SELECT kind FROM events WHERE kind='budget.unknown'").all()).toHaveLength(1)
})

it("imports bound research/planner results and reports complete pre-admission usage through each cutoff", async () => {
  let now = Date.now()
  const clock = () => now
  const f = fixture(clock)
  const limits = { tokens: 10000, actions: 100 }
  const budgetPolicy = {
    version: 1 as const,
    limits: { project: limits, day: limits, workflow: limits, attempt: limits },
    safetyReserve: {},
    unknownUsage: "hold" as const
  }
  const engine = new T3WorkflowEngine(
    f.journal,
    f.engine.policy,
    [...f.engine.personas.values()],
    clock,
    undefined,
    budgetPolicy
  )
  const coordinator = new T3Coordinator(engine, f.host, f.config)
  const artifacts = join(f.repository, "..", "usage")
  mkdirSync(artifacts, { mode: 0o700 })
  const importer = new T3UsageImporter(engine.budget!, artifacts, f.repository, [...engine.personas.keys()], clock)
  let seq = 0
  async function complete(result: Record<string, unknown>) {
    const taskId = `actual-task-${++seq}`,
      runId = `actual-run-${seq}`
    f.setBehavior((name) =>
      name === "delegate_task"
        ? {
            taskId,
            model: "fixture-model",
            providerInstanceId: "codex-instance",
            status: "running",
            options: [{ id: "effort", value: "medium" }]
          }
        : undefined
    )
    const dispatched = await coordinator.dispatch(f.lease, "research-one", f.skill, 100)
    const assignment = engine.get(f.lease.projectId, "research-one").value.assignments.at(-1)!
    f.setBehavior((name) =>
      name === "task_status"
        ? {
            taskId,
            model: "fixture-model",
            providerInstanceId: "codex-instance",
            status: "completed",
            hasPendingChildRuns: false,
            hasPendingQuestion: false,
            workState: "result_available",
            latestTerminalStatus: "completed",
            latestTerminalRunId: runId,
            summary: JSON.stringify({
              assignmentId: assignment.id,
              role: assignment.role,
              revision: assignment.revision,
              personaDigest: assignment.personaDigest,
              promptDigest: assignment.promptDigest,
              sourceManifestDigest: f.source.digest,
              result
            })
          }
        : undefined
    )
    now += 10
    await coordinator.onCompletionWake(f.lease, "research-one", dispatched.assignmentId, `wake-${seq}`)
    await coordinator.applyCompletedResult(f.lease, "research-one", dispatched.assignmentId)
    return assignment
  }
  function measure(assignment: { id: string; role: T3Role; revision: string }, actual: Record<string, number>) {
    const value = {
      version: 1,
      projectId: f.lease.projectId,
      reservationId: assignment.id,
      assignmentId: assignment.id,
      workflowId: "research-one",
      attempt: 1,
      providerInstanceId: "codex-instance",
      model: "fixture-model",
      revision: assignment.revision,
      policyDigest: engine.policyDigest,
      measuredAt: now,
      actual
    }
    const path = join(artifacts, `usage-${assignment.id}-${digest(actual)}.json`)
    const bytes = JSON.stringify(value)
    writeFileSync(path, bytes, { mode: 0o600 })
    return importer.import(f.lease, { path, sha256: createHash("sha256").update(bytes).digest("hex") }, (binding) => ({
      binding,
      operatorId: "independent-operator",
      rationale: "Controlled measured usage"
    }))
  }
  const proposal: T3Proposal = {
    title: "bounded",
    problem: "source behavior",
    goal: engine.policy.goal,
    lane: "backend",
    scope: ["source.ts"],
    inspectedPaths: ["source.ts"],
    acceptance: ["verified"],
    dependencies: [],
    risk: "low",
    estimatedTokens: 1000
  }
  const research = await complete({ proposal })
  measure(research, { tokens: 80 }) // partial measurement before first admission
  const beforeAdmission = now
  now += 10
  const planner = await complete({ decision: "admit", reason: "Within reviewed bounds" })
  const admittedAt = now
  const report = (asOf = now) =>
    t3OutcomeReport(f.journal, f.lease.projectId, { from: admittedAt, to: admittedAt + 1, asOf })
  now += 10
  expect(report().workflows[0]).toMatchObject({
    usageReservations: 2,
    usage: "unknown",
    actual: { tokens: null },
    missingReservationHistory: 0
  })
  expect(report().denominators).toMatchObject({ admitted: 1, usageKnown: 0, costKnown: 0 })
  const implementation = await complete({ revision: "b".repeat(40) }).catch(() => null)
  // Completion import above cannot invent a managed candidate; its terminal budget
  // reservation is still genuine and unknown even though source collection rejects it.
  expect(implementation).toBeNull()
  const implementer = engine.get(f.lease.projectId, "research-one").value.assignments.at(-1)!
  measure(implementer, { tokens: 90, timeMs: 30, currency: 3, actions: 1 })
  expect(report().workflows[0]).toMatchObject({ usageReservations: 3, usage: "unknown", cost: null })
  now += 10
  measure(planner, { tokens: 70, timeMs: 20, currency: 2, actions: 1 })
  measure(research, { tokens: 80, timeMs: 10, currency: 1, actions: 1 })
  measure(research, { tokens: 80, timeMs: 10, currency: 1, actions: 1 }) // replay never adds cost
  expect(report().workflows[0]).toMatchObject({
    usageReservations: 3,
    usage: "actual",
    actual: { tokens: 240, timeMs: 60, currency: 6, actions: 3 },
    missingReservationHistory: 0
  })
  expect(report().denominators).toMatchObject({ usageKnown: 1, costKnown: 1 })
  expect(report(admittedAt + 1).workflows[0]).toMatchObject({ usageReservations: 2, usage: "unknown" })
  expect(
    t3OutcomeReport(f.journal, f.lease.projectId, { from: beforeAdmission, to: admittedAt, asOf: now }).denominators
      .admitted
  ).toBe(0)
})

it("rejects forged committed hashes through retained bound completion import without applying research", async () => {
  const f = fixture()
  const dispatched = await f.coordinator.dispatch(f.lease, "research-one", f.skill, 100)
  const receipt = f.completedResult()
  const envelope = JSON.parse(receipt.summary)
  envelope.result = {
    proposal: {
      title: "bounded",
      problem: "source behavior",
      goal: f.engine.policy.goal,
      lane: "backend",
      scope: ["source.ts"],
      inspectedPaths: ["source.ts"],
      evidenceHashes: { "source.ts": "a".repeat(64) },
      acceptance: ["verified"],
      dependencies: [],
      risk: "low",
      estimatedTokens: 1000
    }
  }
  receipt.summary = JSON.stringify(envelope)
  f.setBehavior((name) => (name === "task_status" ? receipt : undefined))
  await f.coordinator.onCompletionWake(f.lease, "research-one", dispatched.assignmentId, "forged-material")
  const before = f.engine.get(f.lease.projectId, "research-one")
  const restarted = new T3Coordinator(f.engine, f.host, f.config)
  await expect(restarted.applyCompletedResult(f.lease, "research-one", dispatched.assignmentId)).rejects.toThrow(
    "committed bytes"
  )
  expect(f.engine.get(f.lease.projectId, "research-one")).toEqual(before)
  expect(f.journal.read(f.lease.projectId, "completion", dispatched.assignmentId)?.value).toEqual(envelope)
})

it.each([
  "omitted",
  "empty",
  "correct",
  "reordered",
  "subset"
])("suppresses resolved duplicates through bound research import and planner admission: %s", async (representation) => {
  const f = fixture()
  // A second inspected file is outside the literal material scope. Its assertion
  // cannot select a different inventory, even when omitted from inspectedPaths.
  writeFileSync(join(f.repository, "notes.txt"), "context\n")
  execFileSync("git", ["-C", f.repository, "add", "."])
  execFileSync("git", [
    "-C",
    f.repository,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--quiet",
    "-m",
    "context"
  ])
  const source = captureT3Source(f.repository)
  f.engine.startResearch(f.lease, "resolved", "backend-engineer", source)
  let seq = 0
  async function bound(id: string, result: Record<string, unknown>, reject = false) {
    const taskId = `bound-task-${++seq}`,
      runId = `bound-run-${seq}`
    f.setBehavior((name) =>
      name === "delegate_task"
        ? {
            taskId,
            model: "fixture-model",
            providerInstanceId: "codex-instance",
            status: "running",
            options: [{ id: "effort", value: "medium" }]
          }
        : undefined
    )
    const dispatched = await f.coordinator.dispatch(f.lease, id, f.skill, 100)
    const assignment = f.engine.get(f.lease.projectId, id).value.assignments.at(-1)!
    const receipt = {
      taskId,
      model: "fixture-model",
      providerInstanceId: "codex-instance",
      status: "completed",
      hasPendingChildRuns: false,
      hasPendingQuestion: false,
      workState: "result_available",
      latestTerminalStatus: "completed",
      latestTerminalRunId: runId,
      summary: JSON.stringify({
        assignmentId: assignment.id,
        role: assignment.role,
        revision: assignment.revision,
        personaDigest: assignment.personaDigest,
        promptDigest: assignment.promptDigest,
        sourceManifestDigest: source.digest,
        result
      })
    }
    f.setBehavior((name) => (name === "task_status" ? receipt : undefined))
    await f.coordinator.onCompletionWake(f.lease, id, dispatched.assignmentId, `bound-wake-${seq}`)
    const before = f.engine.get(f.lease.projectId, id)
    const restarted = new T3Coordinator(f.engine, f.host, f.config)
    if (reject) {
      await expect(restarted.applyCompletedResult(f.lease, id, assignment.id)).rejects.toThrow("Duplicate")
      expect(f.engine.get(f.lease.projectId, id)).toEqual(before)
    } else await restarted.applyCompletedResult(f.lease, id, assignment.id)
  }
  const proposal: T3Proposal = {
    title: "bounded",
    problem: "same committed material",
    goal: f.engine.policy.goal,
    lane: "backend",
    scope: ["source.ts"],
    inspectedPaths: ["source.ts", "notes.txt"],
    acceptance: ["verified"],
    dependencies: [],
    risk: "low",
    estimatedTokens: 1000
  }
  await bound("resolved", { proposal })
  await bound("resolved", { decision: "admit", reason: "source-backed resolution" })
  const sourceHash = createHash("sha256").update("export const ready = true\n").digest("hex")
  const notesHash = createHash("sha256").update("context\n").digest("hex")
  const assertions =
    representation === "omitted"
      ? {}
      : {
          evidenceHashes:
            representation === "empty"
              ? {}
              : representation === "subset"
                ? { "source.ts": sourceHash }
                : representation === "reordered"
                  ? { "notes.txt": notesHash, "source.ts": sourceHash }
                  : { "source.ts": sourceHash, "notes.txt": notesHash }
        }
  f.engine.startResearch(f.lease, "duplicate", "backend-engineer", source)
  await bound("duplicate", {
    proposal: { ...proposal, ...assertions, ...(representation === "subset" ? { inspectedPaths: ["source.ts"] } : {}) }
  })
  await bound("duplicate", { decision: "admit", reason: "must retain same resolution" }, true)
})
