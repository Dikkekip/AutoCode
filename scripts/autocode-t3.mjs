import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { dirname, isAbsolute, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { loadProjectProfile, validateProjectProfile } from "../packages/project-profiles/dist/index.js"
import {
  captureT3Source,
  digest,
  doctorT3Project,
  initT3Project,
  resolveT3Personas,
  T3Journal,
  T3TurnDriver,
  T3WorkflowEngine
} from "../packages/t3-runtime/dist/index.js"

const __dirname = dirname(fileURLToPath(import.meta.url))
const defaultRoleContractPath = join(__dirname, "..", "docs", "t3-role-contract.md")

const usage = `AutoCode T3 — turn-based autonomous coding framework for T3 Code

Usage:
  node scripts/autocode-t3.mjs init --repository ABS --state-dir ABS --project-key KEY --parent-thread ID --project-id ID --goal TEXT --provider ID --model ID [--review-provider ID --review-model ID] [--force]
  node scripts/autocode-t3.mjs doctor --config ABS
  node scripts/autocode-t3.mjs board --config ABS [--json]
  node scripts/autocode-t3.mjs explain --config ABS --workflow ID
  node scripts/autocode-t3.mjs propose --config ABS (--file ABS | --title TEXT --problem TEXT --scope CSV --acceptance CSV) [--lane NAME] [--risk low|medium|high] [--estimated-tokens N] [--auto-admit] [--source-kind operator|issue] [--external-key KEY]
  node scripts/autocode-t3.mjs next --config ABS [--max-parallel N] [--skip-research] [--capabilities-file ABS]
  node scripts/autocode-t3.mjs mark-sent --config ABS --effect EFFECT_ID
  node scripts/autocode-t3.mjs confirm-dispatch --config ABS --workflow ID --assignment ID (--receipt-file ABS | --receipt-json JSON)
  node scripts/autocode-t3.mjs complete-turn --config ABS --workflow ID --assignment ID --wake EVENT_ID (--receipt-file ABS | --receipt-json JSON) [--worktree ABS]
  node scripts/autocode-t3.mjs pr --config ABS --workflow ID --url URL --number N --branch NAME --head SHA [--state open|merged|closed] [--ci-status pending|passed|failed]
  node scripts/autocode-t3.mjs close --config ABS --workflow ID --candidate SHA --merged SHA --evidence TEXT
  node scripts/autocode-t3.mjs reconcile --config ABS --effect EFFECT_ID --outcome confirmed|reconciled-absent [--workflow ID --assignment ID] [--receipt-file ABS | --receipt-json JSON | --reason TEXT]
  node scripts/autocode-t3.mjs pause|resume|freeze --config ABS [--reason TEXT]
  node scripts/autocode-t3.mjs cancel --config ABS --workflow ID --reason TEXT
  node scripts/autocode-t3.mjs schedule-spec --config ABS [--every-ms N]`

const BOOLEAN_FLAGS = new Set(["--force", "--json", "--skip-research", "--auto-admit"])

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

function loadRuntime(configPath) {
  if (!configPath || !isAbsolute(configPath)) throw new Error("Absolute --config path is required")
  const config = JSON.parse(readBounded(configPath))
  for (const key of ["repository", "journalPath", "skillFile", "privateVerifierRoot"]) {
    if (typeof config[key] !== "string" || !isAbsolute(config[key])) throw new Error(`Absolute ${key} required`)
  }
  const repository = realpathSync(config.repository)
  for (const directory of [dirname(config.journalPath), config.privateVerifierRoot]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const metadata = statSync(directory)
    const fromRepository = relative(repository, realpathSync(directory))
    if (
      realpathSync(directory) !== directory ||
      metadata.uid !== process.getuid?.() ||
      (metadata.mode & 0o077) !== 0 ||
      (!fromRepository.startsWith("../") && !isAbsolute(fromRepository))
    ) {
      throw new Error("State and verifier directories must be canonical, private (0700) and outside the repository")
    }
  }
  const profile = config.profilePath
    ? validateProjectProfile(JSON.parse(readBounded(config.profilePath)))
    : loadProjectProfile(config.profileId)
  const journal = new T3Journal(config.journalPath)
  const engine = new T3WorkflowEngine(journal, config.policy, resolveT3Personas(profile))
  const driver = new T3TurnDriver(engine, config.coordinator)
  return { config, repository, journal, engine, driver }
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

const { config, repository, journal, engine, driver } = loadRuntime(String(flags.get("--config") ?? ""))
const out = (value) => console.log(JSON.stringify(value, null, 2))
let lease = null

try {
  if (command === "board") {
    const board = driver.boardReport(config.projectKey)
    if (flags.get("--json")) out(board)
    else console.log(formatBoardText(board))
  } else if (command === "explain") {
    const workflowId = String(flags.get("--workflow") ?? "")
    if (!workflowId) throw new Error("explain requires --workflow")
    out(driver.explainWorkflow(config.projectKey, workflowId))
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
  } else {
    const verifierTimeout = config.verifier?.timeoutMs ?? 120_000
    lease = journal.acquire(config.projectKey, Math.max(120_000, verifierTimeout + 60_000))
    if (!lease) throw new Error("Another coordinator holds the project lease; retry once it finishes")

    if (command === "pause" || command === "resume" || command === "freeze") {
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
    } else if (command === "cancel") {
      const workflowId = String(flags.get("--workflow") ?? "")
      const reason = String(flags.get("--reason") ?? "")
      if (!workflowId || !reason) throw new Error("cancel requires --workflow and --reason")
      engine.cancel(lease, workflowId, reason)
      out({ workflowId, phase: "cancelled", reason })
    } else if (command === "propose") {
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
      driver.markDispatchSent(lease, effectId)
      out({ effectId, status: "uncertain" })
    } else if (command === "confirm-dispatch") {
      const workflowId = String(flags.get("--workflow") ?? "")
      const assignmentId = String(flags.get("--assignment") ?? "")
      if (!workflowId || !assignmentId) throw new Error("confirm-dispatch requires --workflow and --assignment")
      const receipt = readJsonArg(flags, "--receipt-file", "--receipt-json")
      out(driver.confirmDispatch(lease, workflowId, assignmentId, receipt))
    } else if (command === "complete-turn") {
      const workflowId = String(flags.get("--workflow") ?? "")
      const assignmentId = String(flags.get("--assignment") ?? "")
      const wakeId = String(flags.get("--wake") ?? "")
      if (!workflowId || !assignmentId || !wakeId)
        throw new Error("complete-turn requires --workflow, --assignment and --wake")
      const taskReceipt = readJsonArg(flags, "--receipt-file", "--receipt-json")
      const childWorktreePath = flags.get("--worktree") ? String(flags.get("--worktree")) : undefined
      out(
        await driver.completeTurn(lease, {
          workflowId,
          assignmentId,
          wakeId,
          taskReceipt,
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
        const receipt = readJsonArg(flags, "--receipt-file", "--receipt-json")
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
  journal.close()
}
