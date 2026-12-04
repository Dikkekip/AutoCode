import { createHash } from "node:crypto"
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, realpathSync, statSync } from "node:fs"
import { dirname, isAbsolute, relative } from "node:path"
import { loadSkillText } from "../packages/governance-runtime/dist/index.js"
import { loadProjectProfile, validateProjectProfile } from "../packages/project-profiles/dist/index.js"
import {
  captureT3Source,
  resolveT3Personas,
  T3Coordinator,
  T3Host,
  T3Journal,
  T3McpHttpTransport,
  T3OperatorInbox,
  T3StdioTransport,
  T3WorkflowEngine,
  t3OutcomeReport,
  verifyT3Candidate
} from "../packages/t3-runtime/dist/index.js"

const usage =
  "Usage: node scripts/t3-coordinator.mjs <status|tick|complete|pause|freeze|resume|goal|schedule-disabled|context|excerpt|outcomes|budget|inbox> --config /absolute/private/config.json [--workflow ID --assignment ID --wake EVENT_ID] [--reason TEXT]"
const [command, ...arguments_] = process.argv.slice(2)
if (command === "--help" || command === "help") {
  console.log(usage)
  process.exit(0)
}
const allowed = new Set([
  "status",
  "tick",
  "complete",
  "pause",
  "freeze",
  "resume",
  "goal",
  "schedule-disabled",
  "context",
  "excerpt",
  "outcomes",
  "budget",
  "inbox"
])
if (!allowed.has(command) || arguments_.length % 2) {
  console.error(usage)
  process.exit(2)
}
const flags = new Map()
for (let i = 0; i < arguments_.length; i += 2) {
  const key = arguments_[i],
    value = arguments_[i + 1]
  if (
    ![
      "--config",
      "--workflow",
      "--assignment",
      "--wake",
      "--reason",
      "--path",
      "--start-line",
      "--line-count",
      "--max-bytes",
      "--byte-offset"
    ].includes(key) ||
    flags.has(key) ||
    !value
  )
    throw new Error(usage)
  flags.set(key, value)
}
const configPath = flags.get("--config")
if (!configPath || !isAbsolute(configPath)) throw new Error("An absolute private coordinator config path is required")
function readBounded(path, maxBytes) {
  if (!isAbsolute(path) || !statSync(path).isFile() || statSync(path).size > maxBytes)
    throw new Error("Invalid or oversized configured input file")
  return readFileSync(path, "utf8")
}
const config = JSON.parse(readBounded(configPath, 1024 * 1024))
for (const key of ["repository", "journalPath", "skillFile", "privateVerifierRoot"])
  if (typeof config[key] !== "string" || !isAbsolute(config[key])) throw new Error(`Absolute ${key} required`)
if (config.transport !== undefined && !["http", "stdio"].includes(config.transport))
  throw new Error("Unsupported T3 transport")
if (config.transport !== "stdio" && (typeof config.tokenFile !== "string" || !isAbsolute(config.tokenFile)))
  throw new Error("Absolute tokenFile required for HTTP transport")
const repository = realpathSync(config.repository)
const stateRoot = dirname(config.journalPath)
for (const directory of [stateRoot, config.privateVerifierRoot]) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const metadata = statSync(directory)
  const fromRepository = relative(repository, realpathSync(directory))
  if (
    realpathSync(directory) !== directory ||
    metadata.uid !== process.getuid?.() ||
    (metadata.mode & 0o077) !== 0 ||
    (!fromRepository.startsWith("../") && !isAbsolute(fromRepository))
  )
    throw new Error(
      "AutoCode state and verifier directories must be canonical, private and outside the source checkout"
    )
}
const profile = config.profilePath
  ? validateProjectProfile(JSON.parse(readBounded(config.profilePath, 1024 * 1024)))
  : loadProjectProfile(config.profileId)
const journal = new T3Journal(config.journalPath)
const engine = new T3WorkflowEngine(
  journal,
  config.policy,
  resolveT3Personas(profile),
  Date.now,
  config.candidatePolicy,
  config.budgetPolicy
)
const host = new T3Host(
  config.transport === "stdio"
    ? new T3StdioTransport(process.stdin, process.stdout)
    : new T3McpHttpTransport({
        endpoint: config.endpoint,
        bearerToken: async () => {
          // Explicit operator-delivered credential only. Never inspect another session's config, environment or database.
          const descriptor = openSync(config.tokenFile, constants.O_RDONLY | constants.O_NOFOLLOW)
          try {
            const metadata = fstatSync(descriptor)
            if (
              !metadata.isFile() ||
              metadata.uid !== process.getuid?.() ||
              (metadata.mode & 0o077) !== 0 ||
              metadata.size < 1 ||
              metadata.size > 8192
            )
              throw new Error("MCP token file must be a small regular private file owned by this user")
            return readFileSync(descriptor, "utf8").trim()
          } finally {
            closeSync(descriptor)
          }
        }
      })
)
const coordinator = new T3Coordinator(engine, host, config.coordinator)
const output = (value) => console.log(JSON.stringify(value, null, 2))
let lease
try {
  // PTY canonical mode truncates large JSON replies; raw mode also prevents echoing tool payloads.
  if (config.transport === "stdio" && process.stdin.isTTY) process.stdin.setRawMode(true)
  if (command === "status") output(coordinator.recoveryReport(config.projectKey))
  else if (command === "inbox")
    output(new T3OperatorInbox(journal, [...engine.personas.keys()]).inspect(config.projectKey))
  else if (command === "outcomes")
    output(t3OutcomeReport(journal, config.projectKey, { from: 0, to: Date.now(), asOf: Date.now() }))
  else if (command === "budget")
    output(
      engine.budget?.explain(config.projectKey) ?? {
        configured: false,
        usage: engine.usage(config.projectKey),
        billing: "unknown"
      }
    )
  else if (command === "context" || command === "excerpt") {
    const id = flags.get("--workflow"),
      path = flags.get("--path")
    if (!id || !path) throw new Error("context/excerpt require --workflow and --path")
    const maxBytes = flags.has("--max-bytes") ? Number(flags.get("--max-bytes")) : undefined
    output(
      command === "context"
        ? await coordinator.sourceContext(config.projectKey, id, [path], { maxBytes })
        : await coordinator.sourceExcerpt(config.projectKey, id, path, {
            maxBytes,
            byteOffset: flags.has("--byte-offset") ? Number(flags.get("--byte-offset")) : undefined,
            startLine: flags.has("--start-line") ? Number(flags.get("--start-line")) : undefined,
            lineCount: flags.has("--line-count") ? Number(flags.get("--line-count")) : undefined
          })
    )
  } else if (command === "goal")
    output({
      command: coordinator.goalCommand(),
      note: "Apply in the correctly bound provider thread. Goal creation is not an MCP method."
    })
  else {
    const verifierTimeout = config.verifier?.timeoutMs ?? 15_000
    if (!Number.isSafeInteger(verifierTimeout) || verifierTimeout < 1 || verifierTimeout > 600_000)
      throw new Error("Bounded verifier timeout required")
    lease = journal.acquire(config.projectKey, Math.max(120_000, verifierTimeout + 60_000))
    if (!lease) throw new Error("Another coordinator owns this project; no work was dispatched")
    if (command === "pause" || command === "resume") {
      engine.setControl(
        lease,
        command === "pause" ? "paused" : "running",
        flags.get("--reason") ?? `Operator ${command}`
      )
      output({
        control: engine.control(config.projectKey),
        nativeGoalCommand: command === "pause" ? "/goal pause" : "/goal resume",
        note: "Goal commands are Codex-specific; no schedule was enabled or provider goal modified by this command."
      })
    } else if (command === "freeze") output(await coordinator.freeze(lease, flags.get("--reason") ?? "Operator freeze"))
    else if (command === "schedule-disabled")
      output(await coordinator.saveDisabledSchedule(lease, config.scheduleEveryMs ?? 60_000))
    else if (command === "tick") {
      const content = loadSkillText(config.skillFile)
      const skill = { content, digest: createHash("sha256").update(content).digest("hex") }
      const source = captureT3Source(repository)
      coordinator.researchTick(lease, source, skill.digest)
      const next = journal
        .list(config.projectKey, "workflow")
        .map((row) => row.value)
        .find((item) => {
          if (
            item.policyDigest !== engine.policyDigest ||
            !["research", "planner", "design", "implementation", "verification", "review", "release"].includes(
              item.phase
            )
          )
            return false
          const last = item.assignments.at(-1)
          return (
            !last ||
            (last.status !== "running" &&
              last.status !== "prepared" &&
              !(last.status === "completed" && !last.resultApplied))
          )
        })
      if (next)
        output({
          workflowId: next.id,
          ...(await coordinator.dispatch(lease, next.id, skill, config.dispatchEstimatedTokens ?? 2000))
        })
      else
        output({
          next: "No dispatchable responsibility. Retain pending/uncertain work and await native completion wakes; do not poll.",
          state: coordinator.recoveryReport(config.projectKey)
        })
    } else if (command === "complete") {
      const id = flags.get("--workflow"),
        assignmentId = flags.get("--assignment"),
        wakeId = flags.get("--wake")
      if (!id || !assignmentId || !wakeId)
        throw new Error(
          "complete requires --workflow, --assignment and --wake from a real T3 completion delivery; never use it as a poll loop"
        )
      const envelope = await coordinator.onCompletionWake(lease, id, assignmentId, wakeId)
      const item = engine.get(config.projectKey, id).value
      const assignment = item.assignments.find((entry) => entry.id === assignmentId)
      if (assignment.status !== "completed")
        output({ terminal: envelope, state: coordinator.recoveryReport(config.projectKey) })
      else {
        if (
          assignment.role === "verification" &&
          !assignment.resultApplied &&
          journal.effect(`verify:${assignmentId}`)?.status !== "confirmed"
        ) {
          await verifyT3Candidate({
            journal,
            lease,
            engine,
            workflowId: id,
            assignmentId,
            source: item.source,
            candidate: item.candidate,
            policy: config.verifier,
            privateRoot: config.privateVerifierRoot
          })
        }
        const updated = await coordinator.applyCompletedResult(lease, id, assignmentId)
        output({
          workflowId: id,
          phase: updated.phase,
          board: updated.board,
          candidateRevision: updated.candidate?.revision ?? null,
          next: "Result retained. A later coordinator turn may dispatch the next responsibility; nothing was published or merged."
        })
      }
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Coordinator failed; inspect private recovery state")
  process.exitCode = 1
} finally {
  if (lease) {
    try {
      journal.release(lease)
    } catch {
      console.error("Lease expired or changed; durable intents require reconciliation")
    }
  }
  journal.close()
  if (config.transport === "stdio") {
    if (process.stdin.isTTY) process.stdin.setRawMode(false)
    process.stdin.destroy()
  }
}
