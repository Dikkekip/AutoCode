import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { initT3Project, resolveT3Personas, T3Journal, T3TurnDriver, T3WorkflowEngine } from "@autocode/t3-runtime"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  assertSendAllowed,
  coordinatorReady,
  inspectWork,
  nativeStopped,
  nextHandoff,
  pendingLocalCi,
  subscriptionPlan,
  subscriptionStatus,
  tick,
  wakeDelay
} from "../scripts/t3-admission.mjs"

const cleanups: (() => void)[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function quotas(codex = true, google = true) {
  const now = Date.now()
  const window = { remainingPercent: 80, resetsAt: now + 100000 }
  const quota = { checkedAt: now, short: window, weekly: window }
  return { codex: { ...quota, available: codex }, antigravity: { ...quota, available: google } }
}

function fixture() {
  const temp = () => {
    const dir = mkdtempSync("/tmp/autocode-tick-test-")
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    return dir
  }
  const repository = temp()
  const stateDir = temp()
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-C", repository, ...args])
  git("init", "-b", "t3/worker")
  writeFileSync(join(repository, "README.md"), "test repository")
  git("add", "README.md")
  git("commit", "-m", "Initial commit")
  const init = initT3Project({
    projectKey: "example",
    repository,
    stateDir,
    parentThreadId: "parent",
    projectId: "proj",
    goal: "Offline tests",
    primaryRoute: { providerInstanceId: "codex", model: "gpt-test", options: {} },
    reviewRoute: { providerInstanceId: "antigravity", model: "gemini-test", options: {} }
  })
  const config = JSON.parse(readFileSync(init.configPath, "utf8"))
  config.subscriptionQuota = {
    reservePercent: 10,
    codexAccountSha256: "0".repeat(64),
    models: { codex: "gpt-test", antigravity: "gemini-test" },
    codexBin: "/bin/false",
    agyBin: "/bin/false"
  }
  config.continuous = {
    t3Bin: "/bin/false",
    operatorFile: init.skillFile,
    operatorSha256: createHash("sha256").update(readFileSync(init.skillFile)).digest("hex"),
    dailyDispatchLimit: 3,
    branch: "t3/worker"
  }
  config.coordinator.publication = "local"
  vi.stubEnv("T3CODE_THREAD_ID", "parent")
  const journal = new T3Journal(init.journalPath)
  cleanups.push(() => journal.close())
  const engine = new T3WorkflowEngine(
    journal,
    config.policy,
    resolveT3Personas(JSON.parse(readFileSync(init.profilePath, "utf8")))
  )
  const driver = new T3TurnDriver(engine, config.coordinator)
  const lease = journal.acquire("example", 120000)!
  const thread = {
    threadId: "parent",
    projectId: "proj",
    parentThreadId: null,
    providerInstanceId: "antigravity",
    model: "gemini-test",
    worktreePath: repository,
    branch: "t3/worker",
    settled: false,
    snoozed: false,
    archived: false,
    activeRunId: null,
    status: "completed",
    pendingRequestCount: 0,
    latestRunId: "previous"
  }
  const ctx = {
    config,
    engine,
    driver,
    lease,
    readParent: () => ({ ...thread, status: "running", activeRunId: "current" })
  }
  const host = {
    thread: vi.fn(() => ({ ...thread })),
    quotas: vi.fn(async () => quotas()),
    send: vi.fn(),
    configure: vi.fn((_: unknown, provider: "codex" | "antigravity") => {
      thread.providerInstanceId = provider
      thread.model = config.subscriptionQuota.models[provider]
    })
  }
  return { ctx, host, thread, journal, git, configPath: init.configPath }
}

describe("admission to the existing T3 coordinator", () => {
  it("reads dry-run tick state while another owner holds the project lease", () => {
    const { ctx, journal, configPath } = fixture()
    writeFileSync(configPath, JSON.stringify(ctx.config))
    ctx.engine.setControl(ctx.lease, "paused", "fixture")
    const run = (apply: boolean) =>
      JSON.parse(
        execFileSync(
          process.execPath,
          ["scripts/autocode-t3.mjs", "tick", "--config", configPath, ...(apply ? ["--apply"] : [])],
          { encoding: "utf8" }
        )
      )
    expect(run(false)).toEqual({ action: "paused" })
    expect(run(true)).toEqual({ action: "coordinator-busy" })
    journal.assertOwner(ctx.lease)
  })

  it("bounds lease waits and never displaces a valid owner or waits in a transaction", () => {
    const { ctx, journal } = fixture()
    const key = ctx.lease.projectId
    const other = new T3Journal(journal.path)
    cleanups.push(() => other.close())
    expect(() => other.acquireWithin(key, 30000, -1)).toThrow("Invalid project lease wait")
    expect(other.acquireWithin(key, 30000, 10)).toBeNull()
    journal.assertOwner(ctx.lease)
    journal.transaction(ctx.lease, () => {
      expect(() => journal.acquireWithin(key, 30000, 10)).toThrow("no open journal transaction")
    })
    journal.release(ctx.lease)
    const next = other.acquireWithin(key, 30000, 0)!
    expect(next.fence).toBeGreaterThan(ctx.lease.fence)
    expect(() => journal.assertOwner(ctx.lease)).toThrow("ownership lost")
    other.release(next)
  })

  it("sends one managed PR handoff ahead of idle discovery without delegating or polling GitHub", async () => {
    const { ctx, host, journal } = fixture()
    const revision = "c".repeat(40)
    const candidate = {
      id: "a".repeat(64),
      createdAt: 2,
      phase: "ready",
      admitted: true,
      assignments: [],
      candidate: { revision },
      review: { accepted: true, revision },
      verification: { passed: true, revision },
      policyDigest: ctx.engine.policyDigest
    }
    const idle = { discovery: true }
    expect(nextHandoff(ctx, idle, [candidate])).toBeNull()
    ctx.config.continuous.delivery = { mode: "reviewed-pr-merge", deploy: false }
    Object.assign(ctx.config.coordinator, { publication: "pull-request", managedHandoff: true })
    const newer = { ...candidate, id: "b".repeat(64), createdAt: 3 }
    for (const stop of ["daily-limit", "awaiting-handoff", "budget"]) {
      expect(nextHandoff(ctx, { stop }, [newer, candidate])?.workflowId).toBe(candidate.id)
    }
    for (const stop of ["paused", "frozen", "deadline", "await-completion", "reconcile-effect", "reconcile-prepared"]) {
      expect(nextHandoff(ctx, { stop }, [candidate])).toBeNull()
    }
    for (const change of [
      { admitted: false },
      { policyDigest: "stale" },
      { phase: "rejected" },
      { review: { accepted: false, revision } },
      { verification: { passed: true, revision: "bad" } },
      { pullRequest: { state: "closed" } }
    ]) {
      expect(nextHandoff(ctx, idle, [{ ...candidate, ...change }])).toBeNull()
    }
    expect(nextHandoff(ctx, idle, [{ ...newer, pullRequest: { state: "open" } }, candidate])).toBeNull()
    journal.transaction(ctx.lease, () => {
      journal.write("workflow", candidate.id, candidate, 0)
      journal.write("continuous", "idle", { reason: "no-new-work", until: Date.now() + 60000 }, 0)
    })
    host.quotas.mockResolvedValueOnce(quotas(false, false))
    expect((await tick(ctx, true, host)).action).toBe("quota")
    expect((await tick(ctx, false, host)).role).toBe("delivery")
    expect(host.send).not.toHaveBeenCalled()
    expect(subscriptionStatus(ctx, quotas()).delivery.next).toBe(candidate.id)
    expect((await tick(ctx, true, host)).action).toBe("woke-coordinator")
    expect(host.send.mock.calls[0][1]).toContain("deliver --apply --workflow " + candidate.id)
    expect((await tick(ctx, true, host)).action).toBe("cooldown")
    journal.transaction(ctx.lease, () =>
      journal.write("workflow", candidate.id, { ...candidate, pullRequest: { state: "open", url: "PR" } }, 1)
    )
    expect((await tick(ctx, true, host)).action).toBe("no-new-work")
    expect(subscriptionStatus(ctx, quotas()).delivery).toMatchObject({ next: null, open: "PR", deployment: false })
    expect(host.send).toHaveBeenCalledTimes(1)
    expect(journal.effects("example")).toHaveLength(0)
  })
  it("routes release through policy and control checks without taking the coordinator lease", () => {
    const { ctx, journal, configPath } = fixture()
    const { config, engine } = ctx
    config.projectKey = "lawyerrag-continuous"
    Object.assign(config.coordinator, { publication: "pull-request", managedHandoff: true })
    config.continuous.nativeHandoff = { boardId: "lawyerrag" }
    config.continuous.delivery = {
      repository: "Dikkekip/LawyerRAG",
      repositoryId: 1127097459,
      base: "main",
      mode: "reviewed-pr-merge",
      deploy: true,
      release: true,
      requiredCheck: "Required CI",
      requireRepositoryApprovals: true,
      workflowsTree: "a".repeat(40),
      releaseAdapter: {
        pythonBin: "/bin/false",
        script: "/fixture/adapter.py",
        configPath: "/fixture/config.json",
        targetId: "k3d-lawyerrag-live/lawyerrag",
        rollbackOnFailure: true
      }
    }
    const profile = JSON.parse(readFileSync(config.profilePath, "utf8"))
    profile.promotionPolicy = {
      mode: "ready_pr",
      requireCi: true,
      autoMerge: true,
      autoRelease: true,
      mergeMethod: "squash",
      allowParallelLanes: false,
      maxOpenPrsPerLane: 1,
      requireReviewDecision: "none"
    }
    writeFileSync(config.profilePath, JSON.stringify(profile))
    writeFileSync(configPath, JSON.stringify(config))
    const held = journal.acquire(config.projectKey, 120000)!
    engine.setControl(held, "paused", "fixture")
    for (const flags of [[], ["--apply"]]) {
      const result = execFileSync(
        process.execPath,
        ["scripts/autocode-t3.mjs", "release", "--config", configPath, ...flags],
        {
          encoding: "utf8"
        }
      )
      expect(JSON.parse(result)).toEqual({ action: "paused" })
      journal.assertOwner(held)
    }
    expect(journal.read(config.projectKey, "continuous", "release")).toBeNull()
    journal.release(held)
  })

  it("reports strict delivery flags and only recorded release summary fields", () => {
    const { ctx, journal } = fixture()
    const status = () => subscriptionStatus(ctx, quotas()).delivery
    expect(status()).toBeUndefined()
    ctx.config.continuous.delivery = { mode: "reviewed-pr-merge", deploy: "true", release: "true" }
    expect(status()).toMatchObject({ deployment: false, release: false, releaseState: null })

    Object.assign(ctx.config.continuous.delivery, { deploy: true, release: true })
    const releaseState = {
      status: "failed",
      liveSha: "a".repeat(40),
      targetSha: "b".repeat(40),
      failedSha: "b".repeat(40),
      rolledBackTo: "a".repeat(40),
      rollbackPassed: false,
      artifactSha256: "c".repeat(64),
      updatedAt: 123,
      error: "Health check failed"
    }
    journal.transaction(ctx.lease, () =>
      journal.write("continuous", "release", { ...releaseState, privateReceipt: "omit" }, 0)
    )
    expect(status()).toMatchObject({ deployment: true, release: true })
    expect(status().releaseState).toStrictEqual(releaseState)
    const deployed = { status: "deployed", deployedSha: releaseState.targetSha, deployedAt: 456 }
    journal.transaction(ctx.lease, () => journal.write("continuous", "release", deployed, 1))
    expect(status().releaseState).toStrictEqual(deployed)
    const deferred = { status: "deferred", reason: "insufficient-storage" }
    journal.transaction(ctx.lease, () => journal.write("continuous", "release", deferred, 2))
    expect(status().releaseState).toStrictEqual(deferred)
  })
  it("ignores malformed release state", () => {
    const { ctx, journal } = fixture()
    ctx.config.continuous.delivery = { mode: "reviewed-pr-merge" }
    for (const [version, state] of ["ready", true, 42, [{ status: "failed" }]].entries()) {
      journal.transaction(ctx.lease, () => journal.write("continuous", "release", state, version))
      expect(subscriptionStatus(ctx, quotas()).delivery.releaseState).toBeNull()
    }
  })
  it("summarizes the current role without leaking receipts or starting a second assignment", async () => {
    const { ctx, journal } = fixture()
    const plan = await subscriptionPlan(ctx, undefined, false, async () => quotas())
    const summary = subscriptionStatus(ctx, quotas())
    expect(summary.current).toMatchObject([{ phase: "research", worker: "codex", status: "prepared" }])
    expect(summary.publication).toBe("local")
    expect(summary.dispatchesToday).toBe(1)
    expect(summary.dailyLimit).toBe(3)
    expect(summary.localReadyLimit).toBe(ctx.engine.policy.maxAdmitted)
    expect(JSON.stringify(summary)).not.toContain(plan.dispatches[0].arguments.task)
    expect(journal.effects("example")).toHaveLength(1)
  })
  it("yields for a quota-limited coordinator before preparing work on an eligible peer", async () => {
    const { ctx, journal, thread } = fixture()
    expect((await subscriptionPlan(ctx, undefined, false, async () => quotas(true, false))).reason).toBe(
      "coordinator-quota"
    )
    expect(journal.effects("example")).toHaveLength(0)
    thread.pendingRequestCount = 1
    await expect(subscriptionPlan(ctx, undefined, false, async () => quotas())).rejects.toThrow("active run")
    expect(journal.list("example", "workflow")).toHaveLength(0)
  })
  it("requires the same native pause and no active native ownership or resource pressure", () => {
    const handoff = { boardId: "example", revision: "pause", freezeRevision: "freeze" }
    const status = {
      boardId: "example",
      control: { ...handoff, paused: true, frozen: false },
      activeLeases: [],
      operations: [{ value: { state: "confirmed" } }],
      resourcePressure: { allowed: true }
    }
    expect(nativeStopped(status, handoff)).toBe(true)
    for (const edit of [
      { boardId: "different" },
      { activeLeases: [{}] },
      { operations: [{ value: { state: "pending" } }] },
      { resourcePressure: { allowed: false } },
      ...[{ paused: false }, { frozen: true }, { revision: "new" }, { freezeRevision: "new" }].map((change) => ({
        control: { ...status.control, ...change }
      }))
    ])
      expect(nativeStopped({ ...status, ...edit }, handoff)).toBe(false)
  })
  it("wakes a settled coordinator after completion while respecting identity and hold checks", async () => {
    const { ctx, host, thread } = fixture()
    expect(coordinatorReady(thread, ctx.config)).toBe(true)
    expect(coordinatorReady({ ...thread, settled: true }, ctx.config)).toBe(true)
    thread.settled = true
    for (const patch of [
      { threadId: "other" },
      { parentThreadId: "parent" },
      { projectId: "other" },
      { worktreePath: "/other" },
      { branch: "main" },
      { providerInstanceId: "unapproved" },
      { model: "wrong" },
      { snoozed: true },
      { archived: true },
      { activeRunId: "running" },
      { pendingRequestCount: 1 },
      { status: "waiting" },
      { status: "interrupted" }
    ])
      expect(coordinatorReady({ ...thread, ...patch }, ctx.config)).toBe(false)
    host.thread.mockReturnValueOnce({ ...thread }).mockReturnValueOnce({ ...thread, pendingRequestCount: 1 })
    expect((await tick(ctx, true, host)).action).toBe("coordinator-held")
    expect(host.send).not.toHaveBeenCalled()
    expect((await tick(ctx, true, host)).action).toBe("woke-coordinator")
    expect(host.send).toHaveBeenCalledTimes(1)
  })
  it("continues discovery only beside the single matching managed PR monitor", async () => {
    const { ctx, thread, host, journal } = fixture()
    const url = "https://github.com/Example/App/pull/4"
    const revision = "e".repeat(40)
    const id = "f".repeat(64)
    Object.assign(ctx.config.coordinator, { publication: "pull-request", managedHandoff: true })
    ctx.config.continuous.delivery = { mode: "reviewed-pr-merge", repository: "Example/App" }
    const pr = { host: "github.com", repository: "example/app", number: 4, state: "open", url, watching: true }
    const task = { kind: "monitor", awaited: true, taskId: "pull-request-watch:github.com/example/app#4" }
    const waiting = {
      ...thread,
      status: "waiting",
      pendingBackgroundTasks: [task],
      openPullRequestCount: 1,
      pullRequests: [pr]
    }
    host.thread.mockReturnValue(waiting)
    expect((await tick(ctx, true, host)).action).toBe("coordinator-held")
    const item = {
      id,
      phase: "ready",
      admitted: true,
      assignments: [],
      candidate: { revision },
      review: { accepted: true, revision },
      verification: { passed: true, revision },
      policyDigest: ctx.engine.policyDigest,
      pullRequest: { state: "open", number: 4, url, headSha: revision }
    }
    journal.transaction(ctx.lease, () => journal.write("workflow", id, item, 0))
    for (const edit of [
      { activeRunId: "running" },
      { pendingRequestCount: 1 },
      { blockedOnThreadWait: true },
      { pendingBackgroundTasks: [] },
      { pendingBackgroundTasks: [task, { kind: "delegate" }] },
      { pendingBackgroundTasks: [{ ...task, taskId: task.taskId + "2" }] },
      { pendingBackgroundTasks: [{ ...task, awaited: false }] },
      { openPullRequestCount: 2 },
      { pullRequests: [{ ...pr, watching: false }] },
      { pullRequests: [{ ...pr, state: "closed" }] },
      { pullRequests: [{ ...pr, url: url + "2" }] }
    ]) {
      host.thread.mockReturnValueOnce({ ...waiting, ...edit })
      expect((await tick(ctx, true, host)).action).toBe("coordinator-held")
    }
    host.thread.mockReturnValueOnce(waiting).mockReturnValueOnce({ ...waiting, latestRunId: "new-event" })
    expect((await tick(ctx, true, host)).action).toBe("coordinator-held")
    expect(host.send).not.toHaveBeenCalled()
    expect(await tick(ctx, true, host)).toMatchObject({ action: "woke-coordinator", role: "research" })
    expect(host.send).toHaveBeenCalledTimes(1)
    expect(host.send.mock.calls[0][1]).not.toContain("PR HANDOFF")
    expect((await tick(ctx, true, host)).action).toBe("cooldown")
    const ci = { mode: "isolated-backend-v1", publish: false, preflight: true, reportOnHold: false }
    ctx.config.continuous.delivery.localCi = ci
    expect(nextHandoff(ctx, { discovery: true })).toBeNull()
    ci.publish = true
    expect(pendingLocalCi(ctx, host.thread)).toBeNull()
    ci.reportOnHold = true
    const queued = { item: { id: "queued", phase: "verification" } }
    expect(nextHandoff(ctx, queued)).toBeNull()
    host.thread.mockReturnValueOnce(thread)
    expect(pendingLocalCi(ctx, host.thread)).toBeNull()
    const watch = pendingLocalCi(ctx, host.thread)
    expect(watch).toMatchObject({ workflow: id, head: revision, number: 4, url })
    expect(watch.stillIdle()).toBe(true)
    host.thread.mockReturnValueOnce({ ...waiting, latestRunId: "new" })
    expect(watch.stillIdle()).toBe(false)
    host.thread.mockReturnValueOnce({ ...waiting, activeRunId: "busy" })
    expect(watch.stillIdle()).toBe(false)
    journal.transaction(ctx.lease, () =>
      journal.write("pr-ci-report", id + ":" + revision, { state: "reported", number: 4, head: revision }, 0)
    )
    expect(pendingLocalCi(ctx, host.thread)).toBeNull()
    expect(subscriptionStatus(ctx, quotas()).delivery.localCi.report).toMatchObject({ state: "reported", number: 4 })
    expect(nextHandoff(ctx, queued)).toMatchObject({ workflowId: id, localCi: true })
    expect(nextHandoff(ctx, { ...queued, pending: {} })).toBeNull()
    expect(nextHandoff(ctx, { ...queued, stop: "paused" })).toBeNull()
    expect(nextHandoff(ctx, { stop: "await-completion" })).toBeNull()
    expect(nextHandoff(ctx, { discovery: true }, [item, item])).toBeNull()
    expect(nextHandoff(ctx, { discovery: true }, [{ ...item, policyDigest: "changed" }])).toBeNull()
    expect(nextHandoff(ctx, { discovery: true }, [{ ...item, phase: "rejected" }])).toBeNull()
    host.thread.mockReturnValueOnce(thread)
    expect((await tick(ctx, true, host)).action).toBe("await-pr-watch")
    host.quotas.mockResolvedValueOnce(quotas(false, false))
    expect((await tick(ctx, true, host)).action).toBe("quota")
    expect(host.send).toHaveBeenCalledTimes(1)
    expect(await tick(ctx, true, host)).toMatchObject({ action: "woke-coordinator", role: "local-ci", workflowId: id })
    expect(host.send.mock.calls[1][1]).toContain("PR HANDOFF")
    expect(host.send.mock.calls[1][1]).toContain(id + " for reviewed commit " + revision)
    journal.transaction(ctx.lease, () =>
      journal.write("pr-ci-handoff", id + ":" + revision, { number: 4, at: Date.now() }, 0)
    )
    expect(nextHandoff(ctx, { discovery: true })).toBeNull()
    expect(nextHandoff(ctx, queued)).toBeNull()
    expect(host.send).toHaveBeenCalledTimes(2)
  })
  it("keeps prepared work bound to its target, then fences uncertain, running and failed tasks", async () => {
    const { ctx, host, journal } = fixture()
    const probe = async () => quotas(false, true)
    const plan = await subscriptionPlan(ctx, undefined, false, probe)
    expect(plan.dispatches).toHaveLength(1)
    expect(journal.list("example", "workflow")).toHaveLength(1)
    const job = plan.dispatches[0]
    expect(job.providerInstanceId).toBe("antigravity")
    expect((await subscriptionPlan(ctx, undefined, false, async () => quotas(true, false))).dispatches).toHaveLength(0)
    expect((await subscriptionPlan(ctx, undefined, false, async () => quotas())).dispatches[0]).toEqual(job)
    expect(ctx.engine.usage("example").dispatches).toBe(1)
    await expect(assertSendAllowed(ctx, "delegate:unknown", probe)).rejects.toThrow("unexpected effect")
    ctx.engine.setControl(ctx.lease, "paused", "hold")
    await expect(assertSendAllowed(ctx, job.effectId, probe)).rejects.toThrow("paused")
    ctx.engine.setControl(ctx.lease, "running", "continue")
    await assertSendAllowed(ctx, job.effectId, probe)
    ctx.driver.markDispatchSent(ctx.lease, job.effectId)
    expect((await tick(ctx, true, host)).action).toBe("reconcile-effect")
    await expect(assertSendAllowed(ctx, job.effectId, probe)).rejects.toThrow("reconcile-effect")
    ctx.driver.confirmDispatch(ctx.lease, job.workflowId, job.assignmentId, {
      taskId: "task",
      status: "running",
      providerInstanceId: "antigravity",
      model: "gemini-test"
    })
    expect((await tick(ctx, true, host)).action).toBe("await-completion")
    expect((await subscriptionPlan(ctx, undefined, false, probe)).dispatches).toHaveLength(0)
    expect(host.thread).not.toHaveBeenCalled()
    ctx.engine.settleTask(
      ctx.lease,
      job.workflowId,
      job.assignmentId,
      { taskId: "task", runId: "run", status: "failed", hasPendingChildRuns: false },
      { envelope: {}, wakeId: "wake", receipt: {} }
    )
    expect((await tick(ctx, true, host)).action).toBe("failed-task-backoff")
    ctx.config.continuous.dailyDispatchLimit = 1
    expect(inspectWork(ctx).stop).toBe("daily-limit")
    expect(inspectWork(ctx, Date.now() + 86_400_000).item.id).toBe(job.workflowId)
  })
  it("prevents bypass from a worker, checks quota before reserving, and does not rediscover a finished investigation", async () => {
    const { ctx, journal } = fixture()
    vi.stubEnv("T3CODE_THREAD_ID", "other")
    await expect(subscriptionPlan(ctx, undefined, false, async () => quotas())).rejects.toThrow(
      "configured T3 coordinator"
    )
    vi.stubEnv("T3CODE_THREAD_ID", "parent")
    expect((await subscriptionPlan(ctx, undefined, false, async () => quotas(false, false))).reason).toBe("quota")
    expect(journal.list("example", "workflow")).toHaveLength(0)
    expect(journal.effects("example")).toHaveLength(0)
    const probe = async () => quotas()
    const plan = await subscriptionPlan(ctx, undefined, false, probe)
    const job = plan.dispatches[0]
    ctx.driver.markDispatchSent(ctx.lease, job.effectId)
    ctx.driver.confirmDispatch(ctx.lease, job.workflowId, job.assignmentId, {
      taskId: "task",
      status: "running",
      providerInstanceId: "codex",
      model: "gpt-test"
    })
    ctx.engine.settleTask(ctx.lease, job.workflowId, job.assignmentId, {
      taskId: "task",
      runId: "run",
      status: "completed",
      hasPendingChildRuns: false
    })
    expect(inspectWork(ctx).stop).toBe("await-completion")
    ctx.engine.completeResearch(ctx.lease, job.workflowId, job.assignmentId, {
      noOp: "No defect",
      inspectedPaths: ["README.md"]
    })
    const next = await subscriptionPlan(ctx, undefined, false, probe)
    expect(next.dispatches[0].workflowId).not.toBe(job.workflowId)
  })
  it("keeps dry runs inert, wakes once, and respects the original lease", async () => {
    const { ctx, host, journal } = fixture()
    expect(journal.acquire("example", 120000)).toBeNull()
    expect((await tick(ctx, false, host)).action).toBe("would-wake")
    expect(host.send).not.toHaveBeenCalled()
    expect((await tick(ctx, true, host)).action).toBe("woke-coordinator")
    expect((await tick(ctx, true, host)).action).toBe("cooldown")
    expect(host.send).toHaveBeenCalledTimes(1)
    expect(wakeDelay({ key: "a", status: "sent", attempts: 3, sentAt: 1 }, "a", 10_000_000)).toBe("no-progress")
    expect(wakeDelay({ key: "a", status: "sent", attempts: 3, sentAt: 1 }, "b", 10_000_000)).toBeNull()
  })
  it("keeps uncertain wakes fenced across restarts and different keys", async () => {
    const { ctx, host, journal } = fixture()
    host.send.mockImplementation(() => {
      throw new Error("lost response")
    })
    await expect(tick(ctx, true, host)).rejects.toThrow("lost response")
    journal.release(ctx.lease)
    ctx.lease = journal.acquire("example", 120000)!
    expect((await tick(ctx, true, host)).action).toBe("reconcile-wake")
    expect(host.send).toHaveBeenCalledTimes(1)
    expect(wakeDelay({ key: "a", status: "uncertain" }, "b", Date.now())).toBe("reconcile-wake")
  })
  it("confirms a lost response only from one exact new parent message without a second send", async () => {
    const { ctx, host, thread, journal } = fixture()
    let text = ""
    host.send.mockImplementation((_config: unknown, message: string) => {
      text = message
      throw new Error("connection lost")
    })
    await expect(tick(ctx, true, host)).rejects.toThrow("connection lost")
    expect(text).toContain("Dispatch reference ")
    const receipt = { role: "user", runId: "delivered", text }
    const history = vi.fn(() => ({ thread: { ...thread, latestRunId: "delivered" }, messages: [receipt] }))
    const observed = { ...host, history }
    expect((await tick(ctx, false, observed)).action).toBe("reconcile-wake")
    expect(history).not.toHaveBeenCalled()
    for (const messages of [
      [],
      [{ ...receipt, role: "assistant" }],
      [{ ...receipt, text: text + " changed" }],
      [{ ...receipt, runId: "previous" }],
      [receipt, receipt]
    ]) {
      history.mockReturnValueOnce({ thread, messages })
      expect((await tick(ctx, true, observed)).action).toBe("reconcile-wake")
    }
    history.mockReturnValueOnce({ thread: { ...thread, threadId: "other" }, messages: [receipt] })
    expect((await tick(ctx, true, observed)).action).toBe("reconcile-wake")
    expect((await tick(ctx, true, observed)).action).toBe("wake-confirmed")
    expect(journal.read("example", "continuous", "wake")?.value).toMatchObject({
      status: "sent",
      confirmedRunId: "delivered"
    })
    expect((await tick(ctx, true, observed)).action).toBe("cooldown")
    expect(host.send).toHaveBeenCalledTimes(1)
  })
  it("never fetches or fast-forwards before checking quota and the native handoff", async () => {
    const { ctx, host } = fixture()
    // There is deliberately no remote on this test checkout.
    ctx.config.continuous.refreshMain = true
    ctx.config.continuous.nativeHandoff = {}
    host.quotas.mockResolvedValueOnce(quotas(false, false))
    expect((await tick(ctx, true, host)).action).toBe("quota")
    await expect(tick(ctx, true, host)).rejects.toThrow("Invalid native handoff")
    expect(host.send).not.toHaveBeenCalled()
  })
  it("idles on exhausted quota and switches only the unchanged idle parent to an eligible provider", async () => {
    const { ctx, host } = fixture()
    host.quotas.mockResolvedValueOnce(quotas(false, false)).mockResolvedValueOnce(quotas(true, false))
    expect((await tick(ctx, true, host)).action).toBe("quota")
    expect(host.configure).not.toHaveBeenCalled()
    expect((await tick(ctx, true, host)).provider).toBe("codex")
    expect(host.configure).toHaveBeenCalledTimes(1)
    expect(host.send).toHaveBeenCalledTimes(1)
  })
  it("stops on pause/freeze, expired deadline, tampered instructions or dirty checkout", async () => {
    const { ctx, host } = fixture()
    for (const mode of ["paused", "frozen"] as const) {
      ctx.engine.setControl(ctx.lease, mode, "test")
      expect((await tick(ctx, true, host)).action).toBe(mode)
    }
    ctx.engine.setControl(ctx.lease, "running", "test")
    expect(inspectWork(ctx, ctx.engine.policy.deadline).stop).toBe("deadline")
    writeFileSync(ctx.config.skillFile, "changed")
    await expect(tick(ctx, true, host)).rejects.toThrow("instructions changed")
    writeFileSync(join(ctx.config.repository, "README.md"), "operator changes")
    await expect(tick(ctx, true, host)).rejects.toThrow("dirty")
    expect(host.send).not.toHaveBeenCalled()
  })
})
