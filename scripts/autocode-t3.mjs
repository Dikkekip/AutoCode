import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { loadProjectProfile, validateProjectProfile } from "../packages/project-profiles/dist/index.js"
import {
  captureT3Source,
  digest,
  doctorT3Project,
  initT3Project,
  inspectT3Snapshot,
  resolveT3Personas,
  T3Journal,
  T3TurnDriver,
  T3WorkflowEngine
} from "../packages/t3-runtime/dist/index.js"
import {
  assertNativeStopped,
  assertSendAllowed,
  pendingLocalCi,
  subscriptionPlan,
  subscriptionStatus,
  tick
} from "./t3-admission.mjs"
import { readQuotas } from "./t3-subscriptions.mjs"

const __dirname = dirname(fileURLToPath(import.meta.url))
const defaultRoleContractPath = join(__dirname, "..", "docs", "t3-role-contract.md")

const usage = `AutoCode T3 — turn-based autonomous coding framework for T3 Code

Usage:
  node scripts/autocode-t3.mjs init --repository ABS --state-dir ABS --project-key KEY --parent-thread ID --project-id ID --goal TEXT --provider ID --model ID [--review-provider ID --review-model ID] [--force]
  node scripts/autocode-t3.mjs doctor --config ABS
  node scripts/autocode-t3.mjs quota --config ABS
  node scripts/autocode-t3.mjs status --config ABS
  node scripts/autocode-t3.mjs tick --config ABS [--apply]
  node scripts/autocode-t3.mjs deliver --config ABS --workflow ID [--apply [--connector]]
  node scripts/autocode-t3.mjs release --config ABS [--apply]
  node scripts/autocode-t3.mjs board --config ABS [--json]
  node scripts/autocode-t3.mjs explain --config ABS --workflow ID
  node scripts/autocode-t3.mjs snapshot --config ABS
  node scripts/autocode-t3.mjs propose --config ABS (--file ABS | --title TEXT --problem TEXT --scope CSV --acceptance CSV) [--lane NAME] [--risk low|medium|high] [--estimated-tokens N] [--auto-admit] [--source-kind operator|issue] [--external-key KEY]
  node scripts/autocode-t3.mjs next --config ABS [--max-parallel N] [--skip-research] [--capabilities-file ABS]
  node scripts/autocode-t3.mjs mark-sent --config ABS --effect EFFECT_ID
  node scripts/autocode-t3.mjs confirm-dispatch --config ABS --workflow ID --assignment ID (--receipt-file ABS | --receipt-json JSON)
  node scripts/autocode-t3.mjs complete-turn --config ABS --workflow ID --assignment ID --wake EVENT_ID (--receipt-file ABS | --receipt-json JSON) [--worktree ABS]
  node scripts/autocode-t3.mjs pr --config ABS --workflow ID --url URL --number N --branch NAME --head SHA [--state open|merged|closed] [--ci-status pending|passed|failed]
  node scripts/autocode-t3.mjs close --config ABS --workflow ID --candidate SHA --merged SHA --evidence TEXT
  node scripts/autocode-t3.mjs reconcile --config ABS --effect EFFECT_ID --outcome confirmed|reconciled-absent [--workflow ID --assignment ID] [--receipt-file ABS | --receipt-json JSON | --reason TEXT]
  node scripts/autocode-t3.mjs pause|resume|freeze --config ABS [--reason TEXT]
  node scripts/autocode-t3.mjs revoke-verification --config ABS --workflow ID --candidate SHA --receipt-digest SHA256 --reason TEXT
  node scripts/autocode-t3.mjs cancel --config ABS --workflow ID --reason TEXT
  node scripts/autocode-t3.mjs schedule-spec --config ABS [--every-ms N]`

const BOOLEAN_FLAGS = new Set(["--force", "--json", "--skip-research", "--auto-admit", "--apply", "--connector"])

function parseArgs(argv) {
  const [command, ...rest] = argv
  const flags = new Map()
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]
    if (!token?.startsWith("--")) throw new Error(`Unexpected argument: ${token}\n\n${usage}`)
    if (BOOLEAN_FLAGS.has(token)) {
      flags.set(token, true)
      continue
    }
    const value = rest[i + 1]
    if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${token}\n\n${usage}`)
    if (flags.has(token)) throw new Error(`Duplicate flag: ${token}`)
    flags.set(token, value)
    i++
  }
  return { command, flags }
}

function readBounded(path, maxBytes = 1024 * 1024) {
  if (!isAbsolute(path) || !statSync(path).isFile() || statSync(path).size > maxBytes)
    throw new Error(`Invalid or oversized file: ${path}`)
  return readFileSync(path, "utf8")
}

function readJsonArg(flags, fileFlag, jsonFlag) {
  const file = flags.get(fileFlag)
  const raw = flags.get(jsonFlag)
  if (file && raw) throw new Error(`Pass only one of ${fileFlag} or ${jsonFlag}`)
  if (file) return JSON.parse(readBounded(String(file), 4 * 1024 * 1024))
  if (raw) return JSON.parse(String(raw))
  throw new Error(`One of ${fileFlag} or ${jsonFlag} is required`)
}

function readTaskReceipt(flags) {
  const receipt = readJsonArg(flags, "--receipt-file", "--receipt-json")
  if (typeof receipt?.taskId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:%-]{0,511}$/.test(receipt.taskId))
    throw new Error("Task receipt requires a valid taskId")
  return receipt
}

function assertReceiptBinding(engine, projectKey, workflowId, assignmentId, receipt, confirming) {
  const assignment = engine.get(projectKey, workflowId).value.assignments.find((entry) => entry.id === assignmentId)
  if (!assignment) throw new Error("Assignment does not belong to this workflow")

  if (confirming) {
    if (!["prepared", "running"].includes(assignment.status))
      throw new Error("Dispatch confirmation requires an active assignment")
    const retainedTaskId = engine.journal.effect(`delegate:${assignmentId}`)?.result?.taskId
    if (retainedTaskId && retainedTaskId !== receipt.taskId)
      throw new Error("Receipt taskId does not match the retained dispatch receipt")
    if (
      engine.journal
        .list(projectKey, "workflow")
        .some(({ value }) =>
          value.assignments.some((entry) => entry.id !== assignmentId && entry.taskId === receipt.taskId)
        )
    )
      throw new Error("Task reused for another responsibility")
    // A prepared assignment obtains its taskId from the first confirmed host receipt.
    if (!assignment.taskId && assignment.status === "prepared") return
  }

  if (!assignment.taskId || assignment.taskId !== receipt.taskId)
    throw new Error("Receipt taskId does not match the journaled assignment")
}

function resolveWorktree(repository, input) {
  try {
    if (!isAbsolute(input)) throw new Error("Expected an absolute worktree path")
    const worktree = realpathSync(input)
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")))
    const git = (directory, ...args) =>
      execFileSync("git", ["--no-optional-locks", "-C", directory, ...args], {
        encoding: "utf8",
        env: { ...env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 10_000
      })
    const gitPath = (directory, ...args) => realpathSync(git(directory, "rev-parse", ...args).replace(/\n$/, ""))
    const common = (directory) => gitPath(directory, "--path-format=absolute", "--git-common-dir")
    if (
      worktree === repository ||
      gitPath(repository, "--show-toplevel") !== repository ||
      gitPath(worktree, "--show-toplevel") !== worktree ||
      common(worktree) !== common(repository) ||
      !git(repository, "worktree", "list", "--porcelain", "-z").split("\0").includes(`worktree ${worktree}`)
    )
      throw new Error("Worktree is outside the configured repository's worktree family")
    return worktree
  } catch {
    throw new Error("--worktree must resolve to a separate registered Git worktree of the configured repository")
  }
}

function loadConfig(configPath) {
  if (!configPath || !isAbsolute(configPath)) throw new Error("Absolute --config path is required")
  const config = JSON.parse(readBounded(configPath))
  if (Boolean(config.continuous) !== Boolean(config.subscriptionQuota))
    throw new Error("Continuous T3 operation requires both the coordinator and subscription controls")
  for (const key of ["repository", "journalPath", "skillFile", "privateVerifierRoot"]) {
    if (typeof config?.[key] !== "string" || !isAbsolute(config[key])) throw new Error(`Absolute ${key} required`)
  }
  return config
}

function assertPrivateDirectory(directory, repository) {
  const metadata = statSync(directory)
  const canonical = realpathSync(directory)
  const fromRepository = relative(repository, canonical)
  if (
    !metadata.isDirectory() ||
    canonical !== directory ||
    metadata.uid !== process.getuid?.() ||
    (metadata.mode & 0o077) !== 0 ||
    (!fromRepository.startsWith("../") && !isAbsolute(fromRepository))
  ) {
    throw new Error("State and verifier directories must be canonical, private (0700) and outside the repository")
  }
}

function openProjectJournal(config, repository) {
  for (const directory of [dirname(config.journalPath), config.privateVerifierRoot]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    assertPrivateDirectory(directory, repository)
  }
  return new T3Journal(config.journalPath)
}

function openInspectionJournal(path, repository) {
  if (!existsSync(path)) throw new Error("Journal is absent. Run an explicit workflow command to initialize it.")
  if (resolve(path) !== path) throw new Error("Journal path must be canonical")
  assertPrivateDirectory(dirname(path), repository)
  for (const candidate of [path, `${path}-wal`, `${path}-shm`, `${path}-journal`]) {
    if (candidate !== path && !existsSync(candidate)) continue
    const metadata = lstatSync(candidate)
    if (
      !metadata.isFile() ||
      metadata.uid !== process.getuid?.() ||
      (metadata.mode & 0o077) !== 0 ||
      metadata.nlink !== 1
    )
      throw new Error("Journal and sidecars must be private, owned regular files with one link")
  }

  const db = new DatabaseSync(path, { readOnly: true })
  try {
    db.exec("BEGIN")
    if (
      db.prepare("PRAGMA application_id").get().application_id !== 0x41543331 ||
      db.prepare("PRAGMA user_version").get().user_version !== 1
    )
      throw new Error("Not a supported AutoCode T3 journal")
    // Reuse the journal's query methods without running its writer constructor.
    return {
      db,
      close: () => db.close(),
      read: T3Journal.prototype.read,
      list: T3Journal.prototype.list,
      effects: T3Journal.prototype.effects
    }
  } catch (error) {
    db.close()
    throw error
  }
}

function loadDriver(config, journal) {
  const profile = config.profilePath
    ? validateProjectProfile(JSON.parse(readBounded(config.profilePath)))
    : loadProjectProfile(config.profileId)
  const engine = new T3WorkflowEngine(
    journal,
    config.policy,
    resolveT3Personas(profile),
    Date.now,
    config.candidatePolicy,
    config.budgetPolicy
  )
  return { engine, driver: new T3TurnDriver(engine, config.coordinator), profile }
}

function formatBoardText(board) {
  const lines = [
    `AutoCode T3 Board | control=${board.control.mode} | dispatches=${board.usage.dispatches}/${board.limits.maxDispatches} | estTokens=${board.usage.estimatedTokens}/${board.limits.estimatedTokenBudget}`,
    `Deadline: ${new Date(board.limits.deadline).toISOString()} | Active tasks: ${board.activeTasks.length} | Uncertain effects: ${board.uncertainEffects.length}`,
    ""
  ]
  for (const [column, cards] of Object.entries(board.columns)) {
    if (!cards.length) continue
    lines.push(`## ${column} (${cards.length})`)
    for (const card of cards) {
      const rev = card.candidateRevision ? ` @${card.candidateRevision.slice(0, 10)}` : ""
      const pr = card.pullRequest ? ` PR#${card.pullRequest.number}(${card.pullRequest.state})` : ""
      const active = card.activeAssignment ? ` [${card.activeAssignment.role}:${card.activeAssignment.status}]` : ""
      lines.push(`  - ${card.id.slice(0, 12)} | ${card.title}${rev}${pr}${active}`)
      if (card.reason) lines.push(`      reason: ${card.reason}`)
    }
    lines.push("")
  }
  return lines.join("\n").trimEnd()
}

const { command, flags } = parseArgs(process.argv.slice(2))
if (!command || command === "help" || command === "--help") {
  console.log(usage)
  process.exit(0)
}

if (command === "init") {
  const primaryProvider = String(flags.get("--provider") ?? "")
  const primaryModel = String(flags.get("--model") ?? "")
  if (!primaryProvider || !primaryModel) throw new Error("init requires --provider and --model")
  const reviewProvider = flags.get("--review-provider") ? String(flags.get("--review-provider")) : primaryProvider
  const reviewModel = flags.get("--review-model") ? String(flags.get("--review-model")) : primaryModel
  const result = initT3Project({
    projectKey: String(flags.get("--project-key") ?? ""),
    repository: String(flags.get("--repository") ?? ""),
    stateDir: String(flags.get("--state-dir") ?? ""),
    parentThreadId: String(flags.get("--parent-thread") ?? ""),
    projectId: String(flags.get("--project-id") ?? ""),
    goal: String(flags.get("--goal") ?? ""),
    primaryRoute: { providerInstanceId: primaryProvider, model: primaryModel, options: {} },
    reviewRoute: { providerInstanceId: reviewProvider, model: reviewModel, options: {} },
    roleContractSourcePath: existsSync(defaultRoleContractPath) ? defaultRoleContractPath : undefined,
    force: Boolean(flags.get("--force"))
  })
  console.log(JSON.stringify(result, null, 2))
  process.exit(0)
}

if (command === "doctor") {
  const report = doctorT3Project(String(flags.get("--config") ?? ""))
  console.log(JSON.stringify(report, null, 2))
  if (!report.healthy) process.exitCode = 1
  process.exit()
}

const out = (value) => console.log(JSON.stringify(value, null, 2))
let lease = null
let journal

try {
  const config = loadConfig(String(flags.get("--config") ?? ""))
  const repository = realpathSync(config.repository)
  const inspecting =
    ["board", "explain", "snapshot", "status"].includes(command) || (command === "tick" && !flags.has("--apply"))
  const completing = command === "complete-turn"
  const confirming =
    command === "confirm-dispatch" || (command === "reconcile" && flags.get("--outcome") === "confirmed")
  let receipt
  let childWorktreePath

  if (completing && config.candidatePolicy != null && config.verifier?.mode === "command")
    throw new Error(
      'A protected candidatePolicy requires the protected Docker verifier. mode: "command" (exported-command) is incompatible.'
    )

  if (completing || confirming) {
    receipt = readTaskReceipt(flags)
    if (flags.has("--worktree")) childWorktreePath = resolveWorktree(repository, String(flags.get("--worktree")))
    if (!existsSync(config.journalPath)) throw new Error("No journaled assignment: project journal is absent")
  }

  if (command === "quota") {
    out(await readQuotas(config.subscriptionQuota))
  } else if (inspecting) {
    const quotas = command === "status" ? await readQuotas(config.subscriptionQuota) : undefined
    journal = openInspectionJournal(config.journalPath, repository)
    if (command === "snapshot") {
      out(inspectT3Snapshot(journal, config.projectKey))
    } else {
      const { engine, driver, profile } = loadDriver(config, journal)
      if (command === "tick") {
        out(await tick({ config, engine, driver, profile, lease: { projectId: config.projectKey } }, false))
      } else if (command === "status") {
        out(subscriptionStatus({ config, engine, driver }, quotas))
      } else if (command === "board") {
        const board = driver.boardReport(config.projectKey)
        if (flags.get("--json")) out(board)
        else console.log(formatBoardText(board))
      } else {
        const workflowId = String(flags.get("--workflow") ?? "")
        if (!workflowId) throw new Error("explain requires --workflow")
        out(driver.explainWorkflow(config.projectKey, workflowId))
      }
    }
  } else if (command === "schedule-spec") {
    const everyMs = Number(flags.get("--every-ms") ?? config.scheduleEveryMs ?? 900_000)
    if (!Number.isSafeInteger(everyMs) || everyMs < 60_000) throw new Error("--every-ms must be >= 60000")
    out({
      tool: "schedule_task",
      arguments: {
        clientRequestId: digest({
          project: config.coordinator.projectId,
          parent: config.coordinator.parentThreadId,
          everyMs
        }),
        projectId: config.coordinator.projectId,
        bindToCurrentThread: true,
        enabled: false,
        title: `AutoCode T3 loop (${config.projectKey})`,
        schedule: { type: "interval", everyMs },
        prompt: `Run the AutoCode T3 loop for config ${config.journalPath.replace(/evidence\.sqlite$/, "config.json")}. Follow skills/autocode-t3/SKILL.md: call autocode-t3 next, invoke delegate_task for planned dispatches, confirm-dispatch, and end the turn.`
      }
    })
  } else if (command === "release") {
    const delivery = config.continuous?.delivery
    if (config.projectKey !== "lawyerrag-continuous" || delivery?.release !== true || delivery.deploy !== true)
      throw new Error("No LawyerRAG autorelease configuration")
    journal = openProjectJournal(config, repository)
    const { engine, profile } = loadDriver(config, journal)
    const { runRelease } = await import("../profiles/lawyerrag/t3-release.mjs")
    const { assertPolicy } = await import("../profiles/lawyerrag/t3-checks.mjs")
    out(
      await runRelease(
        { config, engine, journal, profile, assertNativeStopped, assertPolicyFn: assertPolicy },
        { apply: Boolean(flags.get("--apply")) }
      )
    )
  } else {
    journal = openProjectJournal(config, repository)
    const { engine, driver, profile } = loadDriver(config, journal)
    const stepDefaultTimeout = config.verifier?.timeoutMs ?? 120_000
    const verifierBudget =
      config.verifier?.mode === "command" && Array.isArray(config.verifier.commands) && config.verifier.commands.length
        ? Math.min(
            config.verifier.commands.reduce((sum, step) => sum + (step?.timeoutMs ?? stepDefaultTimeout), 0),
            600_000
          )
        : stepDefaultTimeout
    // PR events and completed worker receipts are not recurring timer ticks.
    // Let a concurrent host wake finish before reading workflow state.
    const ttl = Math.max(120_000, verifierBudget + 60_000)
    const handoff = command === "deliver" || command === "complete-turn" || command === "confirm-dispatch"
    lease = handoff ? journal.acquireWithin(config.projectKey, ttl, 30_000) : journal.acquire(config.projectKey, ttl)
    if (!lease && command !== "tick")
      throw new Error("Another coordinator holds the project lease; retry once it finishes")

    const context = { config, engine, driver, lease, profile }
    if (
      config.continuous?.delivery &&
      (["pr", "close"].includes(command) ||
        (command === "reconcile" && String(flags.get("--effect")).startsWith("lawyerrag:")))
    )
      throw new Error("Managed pull requests require the trusted deliver observation")
    if (command === "tick") {
      const apply = Boolean(flags.get("--apply"))
      const result = lease ? await tick(context, apply) : { action: "coordinator-busy" }
      if (apply && lease && config.projectKey === "lawyerrag-continuous") {
        const offline = { ...context, assertNativeStopped }
        const jobs = []
        const errors = []
        if (result.action === "quota" && config.continuous?.delivery?.localCi?.preflight === true) {
          try {
            const { nextPreflight } = await import("../profiles/lawyerrag/t3-integration.mjs")
            const run = nextPreflight(offline)
            if (run) jobs.push(["preflight", run])
            else if (config.continuous.delivery.localCi.reportOnHold === true && !process.env.T3CODE_THREAD_ID) {
              const { publishPreflight } = await import("../profiles/lawyerrag/t3-delivery.mjs")
              const report = publishPreflight(offline, pendingLocalCi(offline))
              if (report) result.ciReport = report
            }
          } catch (error) {
            errors.push(error)
          }
        }
        if (
          config.continuous?.remoteUi &&
          ["quota", "no-new-work", "await-completion", "daily-limit", "awaiting-handoff", "woke-coordinator"].includes(
            result.action
          )
        ) {
          try {
            const { nextRemoteBuild } = await import("../profiles/lawyerrag/t3-remote-build.mjs")
            const build = nextRemoteBuild(offline)
            if (build) jobs.unshift(["remoteUi", build])
          } catch (error) {
            errors.push(error)
          }
        }
        if (jobs.length) {
          journal.release(lease)
          lease = null
          // Open the restricted connection before local CPU checks. Neither
          // host retains the coordinator lease for the duration of a build.
          const outcomes = await Promise.allSettled(jobs.map(async ([, run]) => run()))
          for (const [i, outcome] of outcomes.entries()) {
            if (outcome.status === "rejected") errors.push(outcome.reason)
            else result[jobs[i][0]] = outcome.value
          }
        }
        if (errors.length) throw errors[0]
      }
      out(result)
    } else if (command === "deliver") {
      if (config.continuous?.delivery?.mode !== "reviewed-pr-merge" || config.projectKey !== "lawyerrag-continuous")
        throw new Error("No reviewed PR delivery configuration")
      const id = String(flags.get("--workflow") ?? "")
      if (!/^[0-9a-f]{64}$/.test(id)) throw new Error("A full workflow ID is required")
      const { deliver } = await import("../profiles/lawyerrag/t3-delivery.mjs")
      out(
        deliver({ ...context, assertNativeStopped }, id, {
          apply: !!flags.get("--apply"),
          connector: !!flags.get("--connector")
        })
      )
    } else if (command === "pause" || command === "resume" || command === "freeze") {
      const mode = command === "pause" ? "paused" : command === "freeze" ? "frozen" : "running"
      engine.setControl(lease, mode, String(flags.get("--reason") ?? `Operator ${command}`))
      const activeTasks = driver.boardReport(config.projectKey).activeTasks
      out({
        control: engine.control(config.projectKey),
        ...(command === "freeze"
          ? {
              cancelInstructions: activeTasks
                .filter((task) => task.taskId)
                .map((task) => ({ tool: "task_cancel", arguments: { taskId: task.taskId, reason: "Operator freeze" } }))
            }
          : {})
      })
    } else if (command === "revoke-verification") {
      if (config.coordinator.publication !== "local") throw new Error("Revocation requires local-only handoff")
      const workflowId = String(flags.get("--workflow") ?? "")
      const revision = String(flags.get("--candidate") ?? "")
      const receiptDigest = String(flags.get("--receipt-digest") ?? "")
      const reason = String(flags.get("--reason") ?? "")
      if (!workflowId || !revision || !receiptDigest || !reason.trim())
        throw new Error("Supply --workflow, --candidate, --receipt-digest and --reason")
      engine.revokeCommandVerification(lease, workflowId, revision, receiptDigest, reason)
      out({ workflowId, revision, revoked: receiptDigest, phase: "verification" })
    } else if (command === "cancel") {
      const workflowId = String(flags.get("--workflow") ?? "")
      const reason = String(flags.get("--reason") ?? "")
      if (!workflowId || !reason) throw new Error("cancel requires --workflow and --reason")
      if (config.coordinator.managedHandoff) {
        const linked = engine.get(lease.projectId, workflowId).value.pullRequest
        const pending = journal
          .effects(lease.projectId)
          .some(
            (effect) =>
              effect.id.startsWith("lawyerrag:" + workflowId + ":") &&
              (effect.status === "prepared" || effect.status === "uncertain")
          )
        if (linked?.state === "open" || pending)
          throw new Error("Observe the outstanding PR or delivery operation before cancelling")
      }
      engine.cancel(lease, workflowId, reason)
      out({ workflowId, phase: "cancelled", reason })
    } else if (command === "propose") {
      if (config.subscriptionQuota && flags.get("--auto-admit")) throw new Error("Independent planner required")
      const source = captureT3Source(repository)
      let proposal
      if (flags.get("--file")) {
        proposal = JSON.parse(readBounded(String(flags.get("--file"))))
      } else {
        const title = String(flags.get("--title") ?? "")
        const problem = String(flags.get("--problem") ?? "")
        const scope = String(flags.get("--scope") ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
        const acceptance = String(flags.get("--acceptance") ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
        if (!title || !problem || !scope.length || !acceptance.length)
          throw new Error("propose requires --file or (--title, --problem, --scope, --acceptance)")
        proposal = {
          title,
          problem,
          goal: config.policy.goal,
          lane: String(flags.get("--lane") ?? config.policy.lanes[0]),
          scope,
          inspectedPaths: [source.files[0].path],
          acceptance,
          dependencies: [],
          risk: String(flags.get("--risk") ?? "low"),
          estimatedTokens: Number(flags.get("--estimated-tokens") ?? 4000)
        }
      }
      const id = digest({ intake: true, source: source.digest, proposal, key: flags.get("--external-key") ?? null })
      const workflow = engine.intakeProposal(lease, id, proposal, source, {
        autoAdmit: Boolean(flags.get("--auto-admit")),
        sourceKind: flags.get("--source-kind") === "issue" ? "issue" : "operator",
        ...(flags.get("--external-key") ? { externalKey: String(flags.get("--external-key")) } : {})
      })
      out({ workflowId: workflow.id, phase: workflow.phase, board: workflow.board, admitted: workflow.admitted })
    } else if (command === "next" && config.subscriptionQuota) {
      if (Number(flags.get("--max-parallel") ?? 1) !== 1) throw new Error("Subscription mode runs one worker at a time")
      const capabilities = flags.get("--capabilities-file")
        ? JSON.parse(readBounded(String(flags.get("--capabilities-file")), 2 * 1024 * 1024))
        : undefined
      out(await subscriptionPlan(context, capabilities, Boolean(flags.get("--skip-research"))))
    } else if (command === "next") {
      const content = readBounded(config.skillFile, 256 * 1024)
      const skill = { content, digest: createHash("sha256").update(content).digest("hex") }
      const source = captureT3Source(repository)
      const capabilities = flags.get("--capabilities-file")
        ? JSON.parse(readBounded(String(flags.get("--capabilities-file")), 2 * 1024 * 1024))
        : undefined
      const maxParallel = flags.get("--max-parallel") ? Number(flags.get("--max-parallel")) : 1
      const plan = driver.planTurn(lease, {
        source,
        skill,
        capabilities,
        estimatedTokens: config.dispatchEstimatedTokens ?? 2000,
        maxParallel,
        skipResearch: Boolean(flags.get("--skip-research"))
      })
      out(plan)
    } else if (command === "mark-sent") {
      const effectId = String(flags.get("--effect") ?? "")
      if (!effectId) throw new Error("mark-sent requires --effect")
      if (config.subscriptionQuota) await assertSendAllowed(context, effectId)
      driver.markDispatchSent(lease, effectId)
      out({ effectId, status: "uncertain" })
    } else if (command === "confirm-dispatch") {
      const workflowId = String(flags.get("--workflow") ?? "")
      const assignmentId = String(flags.get("--assignment") ?? "")
      if (!workflowId || !assignmentId) throw new Error("confirm-dispatch requires --workflow and --assignment")
      assertReceiptBinding(engine, config.projectKey, workflowId, assignmentId, receipt, true)
      out(driver.confirmDispatch(lease, workflowId, assignmentId, receipt))
    } else if (command === "complete-turn") {
      const workflowId = String(flags.get("--workflow") ?? "")
      const assignmentId = String(flags.get("--assignment") ?? "")
      const wakeId = String(flags.get("--wake") ?? "")
      if (!workflowId || !assignmentId || !wakeId)
        throw new Error("complete-turn requires --workflow, --assignment and --wake")
      assertReceiptBinding(engine, config.projectKey, workflowId, assignmentId, receipt, false)
      out(
        await driver.completeTurn(lease, {
          workflowId,
          assignmentId,
          wakeId,
          taskReceipt: receipt,
          childWorktreePath,
          verifier: config.verifier,
          privateVerifierRoot: config.privateVerifierRoot
        })
      )
    } else if (command === "pr") {
      const workflowId = String(flags.get("--workflow") ?? "")
      const url = String(flags.get("--url") ?? "")
      const number = Number(flags.get("--number") ?? 0)
      const branch = String(flags.get("--branch") ?? "")
      const headSha = String(flags.get("--head") ?? "")
      const state = String(flags.get("--state") ?? "open")
      const ciStatus = flags.get("--ci-status") ? String(flags.get("--ci-status")) : undefined
      const updated = engine.recordPullRequest(lease, workflowId, {
        url,
        number,
        branch,
        headSha,
        state,
        ...(ciStatus ? { ciStatus } : {}),
        linkedAt: Date.now()
      })
      out({
        workflowId: updated.id,
        phase: updated.phase,
        board: updated.board,
        pullRequest: updated.pullRequest,
        t3Actions: [
          { tool: "link_pull_request", arguments: { url } },
          { tool: "watch_pull_request", arguments: { url, until: "checks" } }
        ]
      })
    } else if (command === "close") {
      const workflowId = String(flags.get("--workflow") ?? "")
      const candidateRevision = String(flags.get("--candidate") ?? "")
      const mergedRevision = String(flags.get("--merged") ?? "")
      const evidence = String(flags.get("--evidence") ?? "")
      engine.recordClosure(lease, workflowId, { candidateRevision, mergedRevision, closed: true, evidence })
      const updated = engine.get(config.projectKey, workflowId).value
      out({
        workflowId: updated.id,
        phase: updated.phase,
        board: updated.board,
        mergedRevision: updated.mergedRevision
      })
    } else if (command === "reconcile") {
      const effectId = String(flags.get("--effect") ?? "")
      const outcome = String(flags.get("--outcome") ?? "")
      const workflowId = flags.get("--workflow") ? String(flags.get("--workflow")) : undefined
      const assignmentId = flags.get("--assignment") ? String(flags.get("--assignment")) : undefined
      if (!effectId || !["confirmed", "reconciled-absent"].includes(outcome))
        throw new Error("reconcile requires --effect and --outcome confirmed|reconciled-absent")
      if (outcome === "confirmed") {
        if (!workflowId || !assignmentId)
          throw new Error("confirmed reconciliation requires --workflow and --assignment")
        if (effectId !== `delegate:${assignmentId}`) throw new Error("Dispatch effect does not match the assignment")
        assertReceiptBinding(engine, config.projectKey, workflowId, assignmentId, receipt, true)
        out(driver.reconcileEffect(lease, effectId, { outcome: "confirmed", workflowId, assignmentId, receipt }))
      } else {
        const reason = String(flags.get("--reason") ?? "Operator reconciled absent")
        out(driver.reconcileEffect(lease, effectId, { outcome: "reconciled-absent", workflowId, assignmentId, reason }))
      }
    } else {
      throw new Error(`Unknown command: ${command}\n\n${usage}`)
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
} finally {
  if (lease) {
    try {
      journal.release(lease)
    } catch {
      // Lease expired or released.
    }
  }
  journal?.close()
}
