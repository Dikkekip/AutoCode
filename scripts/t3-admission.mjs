import { execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { isAbsolute } from "node:path"
import { captureT3Source, T3TurnDriver } from "../packages/t3-runtime/dist/index.js"
import { canUse, checkPolicy, readQuotas, responsibilities, subscriptionRoutes } from "./t3-subscriptions.mjs"

function output(binary, args, options = {}) {
  try {
    return execFileSync(binary, args, {
      encoding: "utf8",
      timeout: 20_000,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
      ...options
    }).trim()
  } catch {
    throw new Error("AutoCode preflight or transport command failed: " + args[0])
  }
}

function jsonCommand(binary, args, options) {
  const raw = output(binary, args, options)
  try {
    return JSON.parse(raw)
  } catch {
    throw new Error("Invalid host response")
  }
}

export function nativeStopped(status, expected) {
  return (
    status?.boardId === expected.boardId &&
    status.control?.paused === true &&
    status.control?.frozen === false &&
    status.control.revision === expected.revision &&
    status.control.freezeRevision === expected.freezeRevision &&
    Array.isArray(status.activeLeases) &&
    status.activeLeases.length === 0 &&
    Array.isArray(status.operations) &&
    status.operations.every((entry) => entry.value?.state === "confirmed") &&
    status.resourcePressure?.allowed === true
  )
}

export function assertNativeStopped(config) {
  const handoff = config.continuous.nativeHandoff
  if (!handoff) return
  if (
    ![handoff.boardId, handoff.revision, handoff.freezeRevision].every((v) => typeof v === "string" && v.length) ||
    !isAbsolute(handoff.binary)
  )
    throw new Error("Invalid native handoff configuration")
  const result = jsonCommand(handoff.binary, [
    "gateway",
    "call",
    "autocode.status",
    "--json",
    "--timeout",
    "16000",
    "--params",
    JSON.stringify({ boardId: handoff.boardId })
  ])
  if (!nativeStopped(result, handoff)) throw new Error("Native board control, ownership or capacity changed")
}

function requireParent(config) {
  if (process.env.T3CODE_THREAD_ID !== config.coordinator.parentThreadId)
    throw new Error("Subscription dispatch requires the configured T3 coordinator")
}

function loadSkill(config) {
  const content = readFileSync(config.skillFile, "utf8")
  if (!content || Buffer.byteLength(content) > 256 * 1024) throw new Error("Invalid worker contract")
  return { content, digest: createHash("sha256").update(content).digest("hex") }
}

function stateOf(engine, projectId, key) {
  return engine.journal.read(projectId, "continuous", key)?.value
}

function remember(engine, lease, key, value) {
  const journal = engine.journal
  journal.transaction(lease, () => {
    const previous = journal.read(lease.projectId, "continuous", key)
    journal.write("continuous", key, value, previous?.version ?? 0)
  })
}

// Keep large committed file manifests out of the dispatcher's periodic scans.
// Only the full workflow engine reads these when it prepares or applies a result.
function workSummaries(journal, projectId) {
  return journal.db
    .prepare(
      "SELECT json_remove(data, '$.source.files') AS summary FROM records WHERE project=? AND kind='workflow' ORDER BY id"
    )
    .all(projectId)
    .map((row) => JSON.parse(row.summary))
}

function dailyStarts(journal, projectId, now) {
  const today = Math.floor(now / 86_400_000) * 86_400_000
  const starts = journal.db
    .prepare(
      "SELECT count(*) AS n FROM events WHERE project=? AND kind='effect.prepared' AND subject LIKE 'delegate:%' AND created>=?"
    )
    .get(projectId, today).n
  return { starts, reset: today + 86_400_000 }
}

// Wake once for publication and, if selected, once for local CI after linkage.
// T3's watch handles subsequent checks and reviews. The timer never polls GitHub.
export function nextHandoff(ctx, work, rows) {
  const { config, engine, lease } = ctx
  const normal = work.discovery || ["daily-limit", "awaiting-handoff", "budget"].includes(work.stop)
  // A PR event can arrive before the host's reporting lease has been released.
  // Return that one handoff to the owner before starting a different worker.
  const reported =
    !work.stop &&
    work.item &&
    !work.pending &&
    !work.effect &&
    config.continuous?.delivery?.localCi?.reportOnHold === true
  if (
    config.coordinator.publication !== "pull-request" ||
    config.coordinator.managedHandoff !== true ||
    config.continuous?.delivery?.mode !== "reviewed-pr-merge" ||
    (!normal && !reported)
  )
    return null
  const items = rows ?? workSummaries(engine.journal, lease.projectId)
  const ready = items.filter((w) => w.phase === "ready")
  const opened = ready.filter((w) => w.pullRequest?.state === "open")
  if (opened.length) {
    if (
      opened.length !== 1 ||
      config.continuous.delivery.localCi?.mode !== "isolated-backend-v1" ||
      config.continuous.delivery.localCi.publish !== true
    )
      return null
    const [item] = opened
    const revision = item.pullRequest.headSha
    const key = item.id + ":" + revision
    if (
      !/^[a-f0-9]{64}$/.test(item.id) ||
      !managedWatch(ctx, items) ||
      engine.journal.read(lease.projectId, "pr-ci-handoff", key) ||
      (!normal && !engine.journal.read(lease.projectId, "pr-ci-report", key))
    )
      return null
    return { workflowId: item.id, revision, delivery: true, localCi: true }
  }
  if (!normal) return null
  const item = ready
    .filter(
      (w) =>
        w.admitted &&
        !w.pullRequest &&
        w.candidate &&
        w.review?.accepted === true &&
        w.verification?.passed === true &&
        w.verification.revision === w.candidate.revision &&
        w.review.revision === w.candidate.revision &&
        w.policyDigest === engine.policyDigest
    )
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))[0]
  if (!item) return null
  if (!/^[0-9a-f]{64}$/.test(item.id) || !/^[0-9a-f]{40}$/.test(item.candidate.revision))
    throw new Error("Invalid delivery identity")
  return { workflowId: item.id, revision: item.candidate.revision, delivery: true }
}

// A prepared, unsent dispatch may be resumed only with its original target and request id.
// Never repeat an uncertain effect, even if a process died while sending it.
export function inspectWork({ config, engine, driver, lease }, now = Date.now()) {
  const id = lease.projectId
  const policy = engine.policy
  const quota = config.subscriptionQuota
  checkPolicy(quota)
  const daily = config.continuous?.dailyDispatchLimit
  if (!Number.isSafeInteger(daily) || daily < 1) throw new Error("Invalid daily dispatch limit")
  const control = engine.control(id)
  if (control.mode !== "running") return { stop: control.mode }
  if (now >= policy.deadline) return { stop: "deadline" }
  const effects = engine.journal.db
    .prepare("SELECT data FROM effects WHERE project=? AND json_extract(data,'$.status') IN ('prepared','uncertain')")
    .all(id)
    .map((row) => JSON.parse(row.data))
  if (effects.some((effect) => effect.status === "uncertain")) return { stop: "reconcile-effect" }
  const work = workSummaries(engine.journal, id)
  if (
    work.some((item) =>
      item.assignments.some((a) => a.status === "running" || (a.status === "completed" && !a.resultApplied))
    )
  )
    return { stop: "await-completion" }
  const active = work.filter((w) => w.assignments.some((a) => a.status === "prepared"))
  const reserved = effects.filter((effect) => effect.status === "prepared")
  if (reserved.length || active.length) {
    const item = active[0]
    const pending = item?.assignments.at(-1)
    const effect = reserved[0]
    if (
      reserved.length !== 1 ||
      active.length !== 1 ||
      pending?.status !== "prepared" ||
      effect.tool !== "delegate_task" ||
      effect.id !== "delegate:" + pending.id ||
      item.policyDigest !== engine.policyDigest ||
      item.phase !== pending.role ||
      effect.arguments?.target?.providerInstanceId !== pending.providerInstanceId ||
      !["codex", "antigravity"].includes(pending.providerInstanceId) ||
      effect.arguments.target.model !== quota.models[pending.providerInstanceId]
    )
      return { stop: "reconcile-prepared" }
    return { item, pending, effect }
  }
  const usage = engine.usage(id)
  if (
    usage.dispatches >= policy.maxDispatches ||
    usage.estimatedTokens + (config.dispatchEstimatedTokens ?? 2000) > policy.estimatedTokenBudget
  )
    return { stop: "budget" }
  const budget = dailyStarts(engine.journal, id, now)
  if (budget.starts >= daily) return { stop: "daily-limit", retryAt: budget.reset }
  const current = work.filter((item) => responsibilities.includes(item.phase))
  if (current.some((w) => w.policyDigest !== engine.policyDigest)) return { stop: "policy-changed" }
  for (const item of current) {
    const last = item.assignments.at(-1)
    if (last?.status === "cancelled" && !last.rejectionReason) return { stop: "cancelled-by-host" }
    if (last?.status !== "failed") continue
    const failures = item.assignments.slice(-3).filter((a) => a.status === "failed" && a.role === last.role)
    if (failures.length === 3) return { stop: "repeated-host-failure" }
    const observed = engine.journal.db
      .prepare("SELECT max(created) AS at FROM events WHERE project=? AND kind='completion.observed' AND subject=?")
      .get(id, last.id)
    if (!observed?.at) return { stop: "reconcile-failure" }
    const retryAt = observed.at + 300_000 * failures.length
    if (now < retryAt) return { stop: "failed-task-backoff", retryAt }
  }
  const inProgress = current
    .filter((w) => w.admitted)
    .sort((a, b) => responsibilities.indexOf(b.phase) - responsibilities.indexOf(a.phase))
  if (inProgress.length) return { item: inProgress[0] }
  if (work.filter((w) => w.phase === "ready").length >= policy.maxAdmitted) return { stop: "awaiting-handoff" }
  // A planner defer is not a request to ask the same question again every minute.
  const intake =
    current.find(
      (w) => w.phase === "planner" && !(w.assignments.at(-1)?.role === "planner" && w.assignments.at(-1)?.resultApplied)
    ) ?? current.find((w) => w.phase === "research")
  if (intake) return { item: intake }
  if (driver.config.researchBoundary !== "accept-prompt-only") return { stop: "research-disabled" }
  return { discovery: true }
}

function pickWork(ctx, work) {
  const { engine, config, driver, lease } = ctx
  const skill = loadSkill(config)
  const source = captureT3Source(config.repository)
  if (work.item) {
    if (work.item.source.digest !== source.digest) return { stop: "source-changed" }
    return { ...work, source, skill, workflowId: work.item.id }
  }
  for (const persona of engine.policy.rolePersonas.research) {
    const workflowId = driver.researchId(lease.projectId, source.digest, skill.digest, persona)
    if (!engine.journal.read(lease.projectId, "workflow", workflowId))
      return { source, skill, workflowId, discovery: true }
  }
  return { stop: "no-new-work", revision: source.revision }
}

function git(config, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")))
  return output("git", ["--no-optional-locks", "-c", "core.hooksPath=/dev/null", "-C", config.repository, ...args], {
    env: { ...env, GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" }
  })
}

function checkCheckout(config) {
  const branch = config.continuous.branch
  if (
    !branch?.startsWith("t3/") ||
    git(config, "branch", "--show-current") !== branch ||
    git(config, "status", "--porcelain", "--untracked-files=normal")
  )
    throw new Error("Coordinator branch changed or dirty")
}

function refresh(config) {
  if (config.continuous.refreshMain !== true) return
  const remote = git(config, "remote", "get-url", "origin")
  if (createHash("sha256").update(remote).digest("hex") !== config.continuous.originSha256)
    throw new Error("Configured upstream changed")
  git(config, "fetch", "--no-tags", "--no-recurse-submodules", "origin", "refs/heads/main:refs/remotes/origin/main")
  const target = git(config, "rev-parse", "refs/remotes/origin/main^{commit}")
  if (!/^[a-f0-9]{40,64}$/.test(target)) throw new Error("Invalid main revision")
  if (git(config, "rev-parse", "HEAD") !== target) {
    checkCheckout(config)
    git(config, "merge-base", "--is-ancestor", "HEAD", target)
    git(config, "merge", "--ff-only", "--no-edit", target)
    checkCheckout(config)
  }
}

export async function subscriptionPlan(ctx, capabilities, skipResearch = false, probe = readQuotas) {
  const { config, engine, driver, lease } = ctx
  requireParent(config)
  const work = inspectWork(ctx)
  if (work.stop || (skipResearch && work.discovery)) return { dispatches: [], reason: work.stop ?? "skip-research" }
  checkCheckout(config)
  const choice = pickWork(ctx, work)
  if (choice.stop) return { dispatches: [], reason: choice.stop }
  assertNativeStopped(config)
  const quotas = await probe(config.subscriptionQuota)
  const roleRoutes = subscriptionRoutes(config, quotas)
  if (!roleRoutes || (choice.pending && !canUse(quotas, choice.pending.providerInstanceId)))
    return { dispatches: [], reason: "quota", quotas }
  // A worker completing on the other provider would still wake this parent.
  // Yield before reserving work so the existing loop can switch the idle parent.
  if (!canUse(quotas, activeProvider(ctx))) return { dispatches: [], reason: "coordinator-quota", quotas }
  if (choice.pending) roleRoutes[choice.pending.role] = choice.effect.arguments.target
  const routed = new T3TurnDriver(engine, { ...driver.config, roleRoutes })
  const { workflowId, source, skill } = choice
  const dispatches = choice.pending
    ? [routed.prepareDispatch(lease, workflowId, skill, config.dispatchEstimatedTokens ?? 2000, capabilities)]
    : routed.planTurn(lease, {
        source,
        skill,
        capabilities,
        workflowId,
        maxParallel: 1,
        estimatedTokens: config.dispatchEstimatedTokens ?? 2000,
        skipResearch: !choice.discovery
      }).dispatches
  if (dispatches.length) remember(engine, lease, "admission", { effectId: dispatches[0].effectId, quotas })
  return { dispatches, quotas }
}

export async function assertSendAllowed(ctx, effectId, probe = readQuotas) {
  const { config, engine, lease } = ctx
  requireParent(config)
  const work = inspectWork(ctx)
  if (work.stop || work.effect?.id !== effectId) throw new Error("Dispatch held: " + (work.stop ?? "unexpected effect"))
  checkCheckout(config)
  if (git(config, "rev-parse", "HEAD") !== work.item.source.revision) throw new Error("Source changed")
  assertNativeStopped(config)
  const observed = stateOf(engine, lease.projectId, "admission")
  const provider = work.pending.providerInstanceId
  const report =
    observed?.effectId === effectId && canUse(observed.quotas, provider)
      ? observed.quotas
      : await probe(config.subscriptionQuota)
  if (!canUse(report, provider) || !canUse(report, activeProvider(ctx)))
    throw new Error("Dispatch held for subscription quota")
}

function ownedCoordinator(thread, config) {
  // T3 Code sets settled: true automatically when a run completes. Wake eligibility depends on
  // archive, snooze and pending requests here, plus the run and background state in coordinatorReady.
  return (
    thread?.threadId === config.coordinator.parentThreadId &&
    thread.projectId === config.coordinator.projectId &&
    thread.worktreePath === config.repository &&
    thread.branch === config.continuous.branch &&
    thread.parentThreadId === null &&
    thread.pendingRequestCount === 0 &&
    thread.archived === false &&
    thread.snoozed === false &&
    ["codex", "antigravity"].includes(thread.providerInstanceId) &&
    config.subscriptionQuota.models[thread.providerInstanceId] === thread.model
  )
}

// A T3 PR watch keeps the coordinator "waiting" even when it has no work in
// flight. Only the one reviewed, journal-owned PR may coexist with discovery.
function managedWatch(ctx, rows) {
  const { config, engine, lease } = ctx
  const delivery = config.continuous?.delivery
  if (
    config.coordinator.publication !== "pull-request" ||
    config.coordinator.managedHandoff !== true ||
    delivery?.mode !== "reviewed-pr-merge" ||
    !/^[\w.-]+\/[\w.-]+$/.test(delivery.repository)
  )
    return null
  const items = (rows ?? workSummaries(engine.journal, lease.projectId)).filter((w) => w.pullRequest?.state === "open")
  if (items.length !== 1) return null
  const [item] = items
  const { number, headSha, url } = item.pullRequest
  if (
    item.phase !== "ready" ||
    !item.admitted ||
    item.policyDigest !== engine.policyDigest ||
    !Number.isSafeInteger(number) ||
    number <= 0 ||
    url !== "https://github.com/" + delivery.repository + "/pull/" + number ||
    !/^[a-f0-9]{40}$/.test(headSha) ||
    item.candidate?.revision !== headSha ||
    item.verification?.passed !== true ||
    item.verification.revision !== headSha ||
    item.review?.accepted !== true ||
    item.review.revision !== headSha
  )
    return null
  return { number, url, repository: delivery.repository.toLowerCase(), workflow: item.id, head: headSha }
}

// A quota hold can authorize just the status for the PR already being watched.
// Recheck the T3 owner immediately before writing. No PR or review operations.
export function pendingLocalCi(ctx, inspect = hostThread) {
  const { config, engine, lease } = ctx
  const ci = config.continuous?.delivery?.localCi
  if (ci?.reportOnHold !== true || ci.preflight !== true || ci.publish !== true) return null
  const watch = managedWatch(ctx)
  if (
    !watch ||
    !/^[a-f0-9]{64}$/.test(watch.workflow) ||
    engine.journal.read(lease.projectId, "pr-ci-handoff", watch.workflow + ":" + watch.head) ||
    engine.journal.read(lease.projectId, "pr-ci-report", watch.workflow + ":" + watch.head)
  )
    return null
  const original = inspect(config)
  if (!coordinatorReady(original, config, watch)) return null
  return {
    ...watch,
    stillIdle() {
      const current = inspect(config)
      return coordinatorReady(current, config, watch) && current.latestRunId === original.latestRunId
    }
  }
}

export function coordinatorReady(thread, config, watch = null) {
  if (!ownedCoordinator(thread, config) || thread.activeRunId !== null || thread.blockedOnThreadWait) return false
  const tasks = thread.pendingBackgroundTasks ?? []
  if (!Array.isArray(tasks)) return false
  if (["idle", "completed"].includes(thread.status)) return !tasks.length && !watch
  if (!watch || thread.status !== "waiting" || tasks.length !== 1 || thread.openPullRequestCount !== 1) return false
  const [task] = tasks
  const links = Array.isArray(thread.pullRequests) ? thread.pullRequests.filter((p) => p?.watching) : []
  const [pr] = links
  return (
    task?.kind === "monitor" &&
    task.awaited === true &&
    task.taskId === "pull-request-watch:github.com/" + watch.repository + "#" + watch.number &&
    links.length === 1 &&
    pr.host === "github.com" &&
    pr.repository === watch.repository &&
    pr.number === watch.number &&
    pr.url === watch.url &&
    pr.state === "open" &&
    pr.watching === true
  )
}

function activeProvider(ctx) {
  const thread = (ctx.readParent ?? hostThread)(ctx.config)
  if (!ownedCoordinator(thread, ctx.config) || thread.status !== "running" || !thread.activeRunId)
    throw new Error("Expected an active run on the configured T3 coordinator")
  return thread.providerInstanceId
}

function hostConversation(config, limit) {
  const response = jsonCommand(config.continuous.t3Bin, [
    "thread",
    "show",
    config.coordinator.parentThreadId,
    "--messages",
    String(limit),
    "--json"
  ])
  if (response.error !== null || !response.thread) throw new Error("T3 coordinator unavailable")
  return response
}

function hostThread(config) {
  return hostConversation(config, 0).thread
}

// A transport timeout need not block an already delivered wake. Check the
// exact request in the owning parent only. Lack of a match never means absent.
function deliveredRun(config, last, read) {
  if (!last.messageDigest || last.threadId !== config.coordinator.parentThreadId) return null
  try {
    const { thread, messages } = read(config, 64)
    if (!ownedCoordinator(thread, config) || thread.providerInstanceId !== last.provider) return null
    const matches = messages.filter(
      (entry) =>
        entry.role === "user" &&
        typeof entry.runId === "string" &&
        entry.runId.length &&
        entry.runId !== last.previousRunId &&
        typeof entry.text === "string" &&
        createHash("sha256").update(entry.text.trim()).digest("hex") === last.messageDigest
    )
    return matches.length === 1 ? matches[0].runId : null
  } catch {
    return null
  }
}

function configure(config, provider) {
  const response = jsonCommand(config.continuous.t3Bin, [
    "thread",
    "configure",
    config.coordinator.parentThreadId,
    "--provider",
    provider,
    "--model",
    config.subscriptionQuota.models[provider],
    "--json"
  ])
  if (response.error) throw new Error("T3 provider not available")
}

function send(config, message) {
  const response = jsonCommand(
    config.continuous.t3Bin,
    ["thread", "send", config.coordinator.parentThreadId, "-", "--json"],
    { input: message }
  )
  if (response.error || (response.thread?.threadId ?? response.threadId) !== config.coordinator.parentThreadId)
    throw new Error("Unconfirmed coordinator wake, inspect the existing thread before retrying")
}

export function wakeDelay(last, key, now) {
  if (last?.status === "uncertain") return "reconcile-wake"
  if (last?.key !== key) return null
  if (last.attempts >= 3) return "no-progress"
  if (now - last.sentAt < 300_000 * last.attempts) return "cooldown"
  return null
}

// One invocation from the existing continuous loop. It never schedules itself or
// launches a thread. Native T3 completion events remain responsible for running work.
export async function tick(ctx, apply = false, host = {}) {
  const { config, engine, lease } = ctx
  const continuous = config.continuous
  if (!continuous || !isAbsolute(continuous.t3Bin) || !isAbsolute(continuous.operatorFile))
    throw new Error("Continuous mode requires an existing T3 coordinator and operator file")
  const inspected = inspectWork(ctx)
  const delivery = nextHandoff(ctx, inspected)
  const work = delivery ?? inspected
  if (work.stop) return { action: work.stop, retryAt: work.retryAt }
  const last = stateOf(engine, lease.projectId, "wake")
  if (last?.status === "uncertain") {
    const runId = apply && deliveredRun(config, last, host.history ?? hostConversation)
    if (!runId) return { action: "reconcile-wake" }
    remember(engine, lease, "wake", { ...last, status: "sent", confirmedRunId: runId })
    return { action: "wake-confirmed" }
  }
  const idle = stateOf(engine, lease.projectId, "idle")
  if (apply && work.discovery && idle?.until > Date.now()) return { action: idle.reason, retryAt: idle.until }
  const inspect = host.thread ?? hostThread
  const original = inspect(config)
  const watch = (!delivery || delivery.localCi) && original?.status === "waiting" ? managedWatch(ctx) : null
  if (delivery?.localCi && !watch) return { action: "await-pr-watch" }
  if (!coordinatorReady(original, config, watch)) return { action: "coordinator-held" }
  checkCheckout(config)
  // Never modify the checkout when the subscriptions or native handoff are unavailable.
  let quotas
  if (apply && work.discovery && continuous.refreshMain === true) {
    quotas = await (host.quotas ?? readQuotas)(config.subscriptionQuota)
    if (!subscriptionRoutes(config, quotas)) return { action: "quota", quotas }
    assertNativeStopped(config)
    refresh(config)
  }
  const choice = delivery ?? pickWork(ctx, work)
  if (choice.stop) {
    if (apply && choice.stop === "no-new-work")
      remember(engine, lease, "idle", { reason: choice.stop, until: Date.now() + 300_000 })
    return { action: choice.stop, revision: choice.revision }
  }
  const role = delivery?.localCi ? "local-ci" : delivery ? "delivery" : (choice.item?.phase ?? "research")
  const key = [choice.workflowId, role, delivery?.revision ?? choice.item?.assignments.length ?? 0].join("/")
  const wait = wakeDelay(last, key, Date.now())
  if (wait) return { action: wait }
  if (!quotas) {
    assertNativeStopped(config)
    quotas = await (host.quotas ?? readQuotas)(config.subscriptionQuota)
  }
  const routes = subscriptionRoutes(config, quotas)
  if (!routes || (choice.pending && !canUse(quotas, choice.pending.providerInstanceId)))
    return { action: "quota", quotas }
  const provider = canUse(quotas, original.providerInstanceId)
    ? original.providerInstanceId
    : routes.planner.providerInstanceId
  const summary = { provider, role, workflowId: choice.workflowId, quotas }
  if (!apply) return { action: "would-wake", ...summary }
  const operator = readFileSync(continuous.operatorFile, "utf8")
  if (
    !operator.trim() ||
    Buffer.byteLength(operator) > 16_384 ||
    createHash("sha256").update(operator).digest("hex") !== continuous.operatorSha256
  )
    throw new Error("Coordinator instructions changed")
  engine.journal.assertOwner(lease, 45_000)
  const stillIdle = (thread) => coordinatorReady(thread, config, watch) && thread.latestRunId === original.latestRunId
  const observed = inspect(config)
  if (!stillIdle(observed) || observed.providerInstanceId !== original.providerInstanceId)
    return { action: "coordinator-held" }
  if (provider !== original.providerInstanceId) {
    ;(host.configure ?? configure)(config, provider)
    const updated = inspect(config)
    if (!stillIdle(updated) || updated.providerInstanceId !== provider) return { action: "provider-held" }
  }
  if (!canUse(quotas, provider)) return { action: "quota-stale" }
  const task = delivery
    ? "\n\nPR HANDOFF. Only run deliver --apply --workflow " +
      delivery.workflowId +
      " for reviewed commit " +
      delivery.revision +
      ". Follow the PR instructions. Do not start a delegate on this wake."
    : ""
  const message = operator.trim() + task + "\n\nDispatch reference " + randomUUID()
  const wake = {
    key,
    threadId: original.threadId,
    messageDigest: createHash("sha256").update(message).digest("hex"),
    sentAt: Date.now(),
    attempts: last?.key === key ? last.attempts + 1 : 1,
    previousRunId: original.latestRunId,
    provider
  }
  remember(engine, lease, "wake", { ...wake, status: "uncertain" })
  ;(host.send ?? send)(config, message)
  remember(engine, lease, "wake", { ...wake, status: "sent" })
  return { action: "woke-coordinator", ...summary }
}

function releaseSummary(state) {
  if (!state || typeof state !== "object" || Array.isArray(state)) return null
  const fields = [
    "status",
    "reason",
    "liveSha",
    "targetSha",
    "deployedSha",
    "failedSha",
    "rolledBackTo",
    "rollbackPassed",
    "artifactSha256",
    "deployedAt",
    "updatedAt",
    "error"
  ]
  return Object.fromEntries(fields.filter((key) => Object.hasOwn(state, key)).map((key) => [key, state[key]]))
}

export function subscriptionStatus({ config, engine, driver }, quotas) {
  const projectId = config.projectKey
  const workflows = workSummaries(engine.journal, projectId)
  const worktrees = new Map()
  const entries = git(config, "worktree", "list", "--porcelain", "-z").split("\0\0")
  for (const entry of entries) {
    const fields = entry.split("\0")
    const path = fields.find((field) => field.startsWith("worktree "))?.slice(9)
    const head = fields.find((field) => field.startsWith("HEAD "))?.slice(5)
    const branch = fields.find((field) => field.startsWith("branch refs/heads/"))?.slice(18)
    if (path && head && branch) worktrees.set(head, { path, branch })
  }
  const current = workflows
    .filter((w) => w.phase === "ready" || responsibilities.includes(w.phase))
    .map((w) => {
      const last = w.assignments.at(-1)
      const sha = w.candidate?.revision
      return {
        workflow: w.id,
        title: w.proposal?.title ?? w.researchPersonaId,
        phase: w.phase,
        ...(w.pullRequest ? { pullRequest: w.pullRequest } : {}),
        ...(last && ["running", "prepared"].includes(last.status)
          ? { worker: last.providerInstanceId, status: last.status }
          : {}),
        ...(sha
          ? {
              revision: sha,
              ...worktrees.get(sha),
              verification: w.verification?.revision === sha ? w.verification.passed : null,
              reviewed: w.review?.revision === sha && w.review.accepted === true
            }
          : {})
      }
    })
  const ctx = { config, engine, driver, lease: { projectId } }
  const state = inspectWork(ctx)
  const delivery = nextHandoff(ctx, state, workflows)
  const last = stateOf(engine, projectId, "wake")
  const stalled = last?.status === "uncertain" ? "reconcile-wake" : null
  const idle = stateOf(engine, projectId, "idle")
  const eligible = subscriptionRoutes(config, quotas)
  const work =
    state.stop ??
    stalled ??
    (state.discovery && idle?.until > Date.now()
      ? idle.reason
      : !eligible || (state.pending && !canUse(quotas, state.pending.providerInstanceId))
        ? "quota"
        : state.discovery
          ? "discovery"
          : "pending")
  const subscriptions = {}
  for (const [provider, report] of Object.entries(quotas)) {
    subscriptions[provider] = {
      available: canUse(quotas, provider),
      reason: report.reason,
      fiveHourRemainingPercent: report.short?.remainingPercent ?? null,
      weeklyRemainingPercent: report.weekly?.remainingPercent ?? null,
      ...(report.retryAt ? { reset: new Date(report.retryAt).toISOString() } : {})
    }
  }
  const ci = config.continuous.delivery?.localCi
  const preflight =
    ci &&
    engine.journal.db
      .prepare(
        "SELECT data FROM records WHERE project=? AND kind='pr-ci-preflight' ORDER BY json_extract(data,'$.at') DESC LIMIT 1"
      )
      .get(projectId)
  const latest = preflight && JSON.parse(preflight.data)
  const opened = current.find((w) => w.pullRequest?.state === "open")
  const report =
    ci && opened && engine.journal.read(projectId, "pr-ci-report", opened.workflow + ":" + opened.revision)?.value
  const build = stateOf(engine, projectId, "remote-ui")
  return {
    mode: engine.control(projectId).mode,
    ...(config.continuous.remoteUi && {
      remoteUi: {
        state: build?.state ?? "ready",
        revision: build?.revision,
        tree: build?.tree,
        attempt: build?.attempt,
        artifact: build?.artifact?.sha256,
        completedAt: build?.completedAt,
        retryAt: build?.retryAt,
        reason: build?.reason
      }
    }),
    work: delivery && !stalled ? (eligible ? "delivery" : "quota") : work,
    publication: config.coordinator.publication,
    ...(config.continuous.delivery
      ? {
          delivery: {
            mode: config.continuous.delivery.mode,
            ...(ci && {
              localCi: {
                mode: ci.mode,
                preflight: ci.preflight === true,
                publish: ci.publish === true,
                reportOnHold: ci.reportOnHold === true,
                report: report
                  ? { state: report.state, number: report.number, head: report.head, main: report.main }
                  : null,
                context: ci.context,
                last: latest
                  ? {
                      status: latest.status,
                      at: latest.at,
                      main: latest.main,
                      head: latest.head,
                      attempt: latest.attempt
                    }
                  : null
              }
            }),
            next: delivery?.workflowId ?? null,
            open: opened?.pullRequest.url ?? null,
            merged: workflows.filter((w) => w.phase === "done" && w.pullRequest?.state === "merged").length,
            deployment: config.continuous.delivery.deploy === true,
            release: config.continuous.delivery.release === true,
            releaseState: releaseSummary(stateOf(engine, projectId, "release"))
          }
        }
      : {}),
    reservePercent: config.subscriptionQuota.reservePercent,
    subscriptions,
    current,
    dispatches: engine.usage(projectId).dispatches,
    dispatchesToday: dailyStarts(engine.journal, projectId, Date.now()).starts,
    localReadyLimit: engine.policy.maxAdmitted,
    ...(state.retryAt ? { retryAt: new Date(state.retryAt).toISOString() } : {}),
    dailyLimit: config.continuous.dailyDispatchLimit
  }
}
