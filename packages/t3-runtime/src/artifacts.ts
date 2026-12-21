import { execFileSync, spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { classifyCommittedChange, parseCommittedChanges } from "@autocode/governance-runtime"
import { type DockerSandboxReceipt, executeDockerSandboxedCommand } from "@openclaw/os-adapters"
import { assertVerificationCoverage } from "./authorization.js"
import type { T3Journal, T3Lease } from "./journal.js"
import { digest } from "./personas.js"
import { assertT3CurrentSource, assertT3Source, captureT3Source, type T3Source } from "./source.js"
import type { T3Candidate, T3Verification, T3VerificationCommandEvidence, T3WorkflowEngine } from "./workflow.js"

function git(repository: string, args: string[], buffer = 16 * 1024 * 1024): Buffer {
  return execFileSync("git", ["--no-optional-locks", "-C", repository, ...args], {
    maxBuffer: buffer,
    timeout: 10_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1" }
  })
}
function commonDirectory(repository: string): string {
  return realpathSync(git(repository, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).toString().trim())
}
function treeDigest(source: T3Source): string {
  return digest({ revision: source.revision, files: source.files })
}

/** Collect independently from a T3-reported implementation worktree, never from the worker's JSON. */
export function collectT3Candidate(
  source: T3Source,
  worktree: string,
  expectedRevision: string,
  implementationTaskId: string
): T3Candidate {
  assertT3Source(source)
  if (
    !isAbsolute(worktree) ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expectedRevision) ||
    !implementationTaskId.trim()
  )
    throw new Error("Invalid candidate collection identity")
  if (
    realpathSync(worktree) === realpathSync(source.repository) ||
    commonDirectory(worktree) !== commonDirectory(source.repository)
  )
    throw new Error("Candidate must be a separate worktree of the admitted repository")
  const candidate = captureT3Source(worktree, expectedRevision)
  assertT3CurrentSource(candidate)
  git(worktree, ["merge-base", "--is-ancestor", source.revision, expectedRevision])
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(
    git(worktree, [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--raw",
      "--no-abbrev",
      "-z",
      source.revision,
      expectedRevision,
      "--"
    ])
  )
  const changes = parseCommittedChanges(raw)
  const riskReasons = changes.flatMap((change) => {
    const patch = git(worktree, [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--unified=0",
      source.revision,
      expectedRevision,
      "--",
      change.path
    ]).toString("utf8")
    const contents = (
      [
        [change.oldMode, change.oldObject],
        [change.newMode, change.newObject]
      ] as const
    )
      .filter(([mode]) => mode.startsWith("100"))
      .map(([, oid]) => git(worktree, ["cat-file", "blob", oid]).toString("utf8"))
    return classifyCommittedChange(change, patch, contents)
  })
  return {
    revision: expectedRevision,
    treeDigest: treeDigest(candidate),
    changedPaths: changes.map((change) => change.path),
    implementationTaskId,
    committed: {
      base: source.revision,
      tree: git(worktree, ["rev-parse", `${expectedRevision}^{tree}`])
        .toString()
        .trim(),
      changes,
      changesDigest: digest(raw),
      riskReasons
    }
  }
}

export interface T3VerifierPolicy {
  image: string
  /** A trusted executable baked into the immutable image, outside candidate-controlled /work. */
  argv: string[]
  timeoutMs: number
  maxSourceBytes: number
  maxFileBytes: number
}
export interface T3VerifierResult {
  evidence: T3Verification
  receipt: DockerSandboxReceipt
}

/** Trusted verifier host. The candidate is exported to a disposable directory without .git,
 * symlinks, submodules, credentials or host package directories. No host execution fallback. */
export async function verifyT3Candidate(input: {
  journal: T3Journal
  lease: T3Lease
  assignmentId: string
  source: T3Source
  candidate: T3Candidate
  policy: T3VerifierPolicy
  privateRoot: string
  /** Required for successful execution; invalid legacy calls fail closed. */
  engine?: T3WorkflowEngine
  workflowId?: string
  signal?: AbortSignal
}): Promise<T3VerifierResult> {
  const { journal, lease, assignmentId, source, candidate, privateRoot } = input
  const policy = structuredClone(input.policy)
  assertT3Source(source)
  if (
    !/^sha256:[a-f0-9]{64}$/.test(policy.image) ||
    !policy.argv.length ||
    !/^\/opt\/autocode\/verifier\/[a-zA-Z0-9._-]+$/.test(policy.argv[0]!)
  )
    throw new Error("Immutable image with a protected verifier executable required")
  if (policy.argv.some((arg) => typeof arg !== "string" || arg.includes("\0")))
    throw new Error("Invalid verifier argument")
  for (const [key, maximum] of [
    ["timeoutMs", 600_000],
    ["maxSourceBytes", 1024 * 1024 * 1024],
    ["maxFileBytes", 64 * 1024 * 1024]
  ] as const)
    if (!Number.isSafeInteger(policy[key]) || policy[key] < 1 || policy[key] > maximum)
      throw new Error(`Invalid verifier ${key}`)
  if (!isAbsolute(privateRoot) || realpathSync(privateRoot) !== privateRoot)
    throw new Error("Canonical private verifier directory required")
  const privateDirectory = statSync(privateRoot)
  if (
    !privateDirectory.isDirectory() ||
    privateDirectory.uid !== process.getuid?.() ||
    (privateDirectory.mode & 0o077) !== 0
  )
    throw new Error("Verifier directory must be owned by this user and private (0700)")
  journal.assertOwner(lease, policy.timeoutMs + 30_000)
  const snapshot = captureT3Source(source.repository, candidate.revision)
  if (treeDigest(snapshot) !== candidate.treeDigest) throw new Error("Candidate tree changed before verification")
  if (snapshot.files.length > 20_000) throw new Error("Verifier source export exceeds file count budget")
  if (snapshot.files.some((file) => !["100644", "100755"].includes(file.mode)))
    throw new Error("Verifier cannot safely export symlinks or submodules; explicit support required")
  if (!input.engine || input.engine.journal !== journal || !input.workflowId)
    throw new Error("Current workflow authorization required for protected verification")
  const workflow = input.engine.get(lease.projectId, input.workflowId).value
  if (
    digest(workflow.candidate) !== digest(candidate) ||
    workflow.phase !== "verification" ||
    !workflow.assignments.some(
      (a) => a.id === assignmentId && a.role === "verification" && a.revision === candidate.revision
    )
  )
    throw new Error("Protected verification assignment changed")
  input.engine.assertPolicy(workflow)
  assertVerificationCoverage(workflow, input.engine.candidatePolicy, digest(policy))
  const authorizationDigest = workflow.authorization!.envelopeDigest
  const coverageDigest = workflow.authorization!.coverage!.digest
  const effectId = `verify:${assignmentId}`
  const effect = journal.reserveEffect(lease, effectId, "protected_verification", {
    source: source.digest,
    candidate,
    policy,
    authorizationDigest,
    coverageDigest
  })
  if (effect.status !== "prepared")
    throw new Error("Verification already attempted; reconcile retained container/evidence before a new attempt")
  const workspace = mkdtempSync(join(privateRoot, "source-"))
  let observed: DockerSandboxReceipt | null = null
  try {
    let total = 0
    for (const file of snapshot.files) {
      const size = Number(git(source.repository, ["cat-file", "-s", file.objectId]).toString().trim())
      total += size
      if (!Number.isSafeInteger(size) || size < 0 || size > policy.maxFileBytes || total > policy.maxSourceBytes)
        throw new Error("Verifier source export exceeds size budget")
      const destination = join(workspace, file.path)
      mkdirSync(dirname(destination), { recursive: true, mode: 0o700 })
      writeFileSync(destination, git(source.repository, ["cat-file", "blob", file.objectId], policy.maxFileBytes + 1), {
        mode: file.mode === "100755" ? 0o700 : 0o600,
        flag: "wx"
      })
    }
    journal.markEffect(lease, effectId, "prepared", "uncertain")
    const observe = async (receipt: Readonly<DockerSandboxReceipt>) => {
      observed = structuredClone(receipt)
      journal.transaction(lease, () => {
        const previous = journal.read(lease.projectId, "verification-receipt", assignmentId)
        journal.write(
          "verification-receipt",
          assignmentId,
          { candidate, policy, workspace, receipt },
          previous?.version ?? 0
        )
      })
    }
    try {
      await executeDockerSandboxedCommand(policy.argv, {
        image: policy.image,
        workspace,
        cwd: "/work",
        timeoutMs: policy.timeoutMs,
        maxBufferBytes: 1024 * 1024,
        ...(input.signal ? { signal: input.signal } : {}),
        observer: { created: observe, settled: observe }
      })
    } catch (error) {
      // A substantive nonzero is reportable only with a terminal, identity-bound receipt and verified cleanup.
      if (!observed) throw error
    }
    const receipt = observed as DockerSandboxReceipt | null
    if (
      !receipt?.identity ||
      !receipt.cid ||
      receipt.identity.id !== receipt.cid ||
      receipt.identity.image !== policy.image ||
      receipt.cleanup.status !== "VERIFIED_ABSENT" ||
      !Number.isInteger(receipt.containerExitCode)
    )
      throw new Error("Protected verification has unresolved runtime custody; reconcile before retry")
    const current = input.engine.get(lease.projectId, input.workflowId).value
    input.engine.assertPolicy(current)
    assertVerificationCoverage(current, input.engine.candidatePolicy, digest(policy))
    if (
      current.authorization!.envelopeDigest !== authorizationDigest ||
      current.authorization!.coverage!.digest !== coverageDigest
    )
      throw new Error("Verification authorization changed during execution")
    const evidence: T3Verification = {
      authorizationDigest,
      coverageDigest,
      revision: candidate.revision,
      treeDigest: candidate.treeDigest,
      policyDigest: digest(policy),
      receiptDigest: digest(receipt),
      isolation: "protected",
      passed: receipt.containerExitCode === 0 && !receipt.failure
    }
    journal.markEffect(lease, effectId, "uncertain", "confirmed", { evidence, receipt })
    return { evidence, receipt }
  } finally {
    // Cleanup only our generated source directory; retained journal receipts survive its removal.
    rmSync(workspace, { recursive: true, force: true })
  }
}

export interface T3DiffContext {
  baseRevision: string
  candidateRevision: string
  changedPaths: string[]
  stat: string
  diff: string
  truncated: boolean
}

/** Collect a bounded committed diff summary between base source and candidate revision. */
export function collectT3DiffContext(source: T3Source, candidate: T3Candidate, maxDiffBytes = 24_000): T3DiffContext {
  assertT3Source(source)
  const stat = git(source.repository, [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--stat=100,80",
    source.revision,
    candidate.revision,
    "--"
  ]).toString("utf8")
  const rawDiff = git(source.repository, [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--unified=3",
    source.revision,
    candidate.revision,
    "--"
  ]).toString("utf8")
  const truncated = Buffer.byteLength(rawDiff, "utf8") > maxDiffBytes
  const diff = truncated
    ? `${Buffer.from(rawDiff, "utf8").subarray(0, maxDiffBytes).toString("utf8")}\n... [diff truncated at ${maxDiffBytes} bytes]`
    : rawDiff
  return {
    baseRevision: source.revision,
    candidateRevision: candidate.revision,
    changedPaths: [...candidate.changedPaths],
    stat: stat.trim(),
    diff,
    truncated
  }
}

export interface T3CommandVerifierStep {
  name: string
  argv: string[]
  /** Require the trusted launcher to attest execution of this step on the bound revisions. */
  requireCompletionMarker?: boolean
  /** Optional relative subdirectory inside the exported candidate workspace. */
  cwd?: string
  timeoutMs?: number
}

export interface T3CommandVerifierPolicy {
  mode: "command"
  workspaceMode?: "exported-blobs" | "clean-worktree"
  commands: T3CommandVerifierStep[]
  timeoutMs: number
  maxSourceBytes: number
  maxFileBytes: number
  maxOutputBytes?: number
  /** Optional extra environment variable names copied from the host process (never secrets by default). */
  allowEnv?: string[]
}

export interface T3CommandVerifierResult {
  evidence: T3Verification
  commands: T3VerificationCommandEvidence[]
}

function appendBounded(current: string, chunk: Buffer, limit: number): string {
  const next = current + chunk.toString("utf8")
  if (Buffer.byteLength(next, "utf8") <= limit) return next
  return Buffer.from(next, "utf8").subarray(-limit).toString("utf8")
}

async function runBoundedCommand(input: {
  name: string
  argv: string[]
  cwd: string
  timeoutMs: number
  maxOutputBytes: number
  env: NodeJS.ProcessEnv
  signal?: AbortSignal
}): Promise<T3VerificationCommandEvidence> {
  const startedAt = Date.now()
  return await new Promise<T3VerificationCommandEvidence>((resolvePromise, rejectPromise) => {
    const [executable, ...args] = input.argv
    const child = spawn(executable!, args, {
      cwd: input.cwd,
      env: input.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"]
    })
    let stdoutTail = ""
    let stderrTail = ""
    let timedOut = false
    let settled = false

    const killTree = () => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL")
        } catch {
          try {
            child.kill("SIGKILL")
          } catch {
            // Process already exited.
          }
        }
      }
    }

    const timer = setTimeout(() => {
      timedOut = true
      killTree()
    }, input.timeoutMs)

    const onAbort = () => {
      timedOut = true
      killTree()
    }
    input.signal?.addEventListener("abort", onAbort, { once: true })

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutTail = appendBounded(stdoutTail, chunk, input.maxOutputBytes)
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = appendBounded(stderrTail, chunk, input.maxOutputBytes)
    })
    child.on("error", (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      input.signal?.removeEventListener("abort", onAbort)
      rejectPromise(error)
    })
    child.on("close", (code, sig) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      input.signal?.removeEventListener("abort", onAbort)
      resolvePromise({
        name: input.name,
        argv: [...input.argv],
        exitCode: typeof code === "number" ? code : sig ? 128 : 1,
        durationMs: Math.max(0, Date.now() - startedAt),
        timedOut,
        stdoutTail,
        stderrTail
      })
    })
  })
}

/**
 * Host-run command verifier over an isolated exact-commit candidate snapshot.
 * Explicitly stamped isolation: "exported-command" (distinct from Docker "protected").
 * Never trusts dirty worktrees or worker-reported test claims.
 */
export async function verifyT3CandidateCommands(input: {
  journal: T3Journal
  lease: T3Lease
  assignmentId: string
  source: T3Source
  candidate: T3Candidate
  policy: T3CommandVerifierPolicy
  privateRoot: string
  signal?: AbortSignal
}): Promise<T3CommandVerifierResult> {
  const { journal, lease, assignmentId, source, candidate, privateRoot } = input
  const policy = structuredClone(input.policy)
  assertT3Source(source)
  if (policy.mode !== "command" || !Array.isArray(policy.commands) || !policy.commands.length)
    throw new Error("Command verifier requires at least one structured verification command")
  const workspaceMode = policy.workspaceMode ?? "exported-blobs"
  if (!["exported-blobs", "clean-worktree"].includes(workspaceMode))
    throw new Error("Unsupported command verifier workspaceMode")
  for (const step of policy.commands) {
    if (
      typeof step.name !== "string" ||
      !step.name.trim() ||
      (step.requireCompletionMarker !== undefined && typeof step.requireCompletionMarker !== "boolean") ||
      (step.requireCompletionMarker && !/^[a-zA-Z0-9_.-]+$/.test(step.name)) ||
      !Array.isArray(step.argv) ||
      !step.argv.length ||
      step.argv.some((arg) => typeof arg !== "string" || !arg || arg.includes("\0"))
    )
      throw new Error("Invalid command verifier step")
    if (step.cwd !== undefined && (isAbsolute(step.cwd) || step.cwd.includes("\0") || step.cwd.includes("..")))
      throw new Error("Command verifier cwd must be workspace-relative")
    if (
      step.timeoutMs !== undefined &&
      (!Number.isSafeInteger(step.timeoutMs) || step.timeoutMs < 1 || step.timeoutMs > 600_000)
    )
      throw new Error("Invalid command verifier step timeout")
  }
  for (const [key, maximum] of [
    ["timeoutMs", 600_000],
    ["maxSourceBytes", 1024 * 1024 * 1024],
    ["maxFileBytes", 64 * 1024 * 1024]
  ] as const)
    if (!Number.isSafeInteger(policy[key]) || policy[key] < 1 || policy[key] > maximum)
      throw new Error(`Invalid verifier ${key}`)
  const maxOutputBytes = policy.maxOutputBytes ?? 16_384
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 256 || maxOutputBytes > 1024 * 1024)
    throw new Error("Invalid verifier maxOutputBytes")
  if (!isAbsolute(privateRoot) || realpathSync(privateRoot) !== privateRoot)
    throw new Error("Canonical private verifier directory required")
  const privateDirectory = statSync(privateRoot)
  if (
    !privateDirectory.isDirectory() ||
    privateDirectory.uid !== process.getuid?.() ||
    (privateDirectory.mode & 0o077) !== 0
  )
    throw new Error("Verifier directory must be owned by this user and private (0700)")
  const totalBudgetMs = policy.commands.reduce((sum, step) => sum + (step.timeoutMs ?? policy.timeoutMs), 0)
  journal.assertOwner(lease, Math.min(totalBudgetMs, 600_000) + 15_000)
  const snapshot = captureT3Source(source.repository, candidate.revision)
  if (treeDigest(snapshot) !== candidate.treeDigest) throw new Error("Candidate tree changed before verification")
  if (snapshot.files.length > 20_000) throw new Error("Verifier source export exceeds file count budget")
  if (workspaceMode === "exported-blobs" && snapshot.files.some((file) => !["100644", "100755"].includes(file.mode)))
    throw new Error("Verifier cannot safely export symlinks or submodules in exported-blobs mode")

  const effectId = `verify:${assignmentId}`
  const effect = journal.reserveEffect(lease, effectId, "command_verification", {
    source: source.digest,
    candidate,
    policy
  })
  if (effect.status !== "prepared")
    throw new Error("Verification already attempted; reconcile retained evidence before a new attempt")

  const workspace = mkdtempSync(join(privateRoot, "cmd-verify-"))
  let worktreeAttached = false
  try {
    if (workspaceMode === "exported-blobs") {
      let total = 0
      for (const file of snapshot.files) {
        const size = Number(git(source.repository, ["cat-file", "-s", file.objectId]).toString().trim())
        total += size
        if (!Number.isSafeInteger(size) || size < 0 || size > policy.maxFileBytes || total > policy.maxSourceBytes)
          throw new Error("Verifier source export exceeds size budget")
        const destination = join(workspace, file.path)
        mkdirSync(dirname(destination), { recursive: true, mode: 0o700 })
        writeFileSync(
          destination,
          git(source.repository, ["cat-file", "blob", file.objectId], policy.maxFileBytes + 1),
          {
            mode: file.mode === "100755" ? 0o700 : 0o600,
            flag: "wx"
          }
        )
      }
    } else {
      git(source.repository, ["worktree", "add", "--detach", workspace, candidate.revision])
      worktreeAttached = true
    }

    journal.markEffect(lease, effectId, "prepared", "uncertain")
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: workspace,
      TMPDIR: workspace,
      CI: "true",
      GIT_TERMINAL_PROMPT: "0",
      GIT_NO_REPLACE_OBJECTS: "1"
    }
    for (const key of policy.allowEnv ?? []) {
      if (process.env[key] !== undefined) baseEnv[key] = process.env[key]
    }
    // Let a trusted command examine the exact admitted diff even if origin/main moves.
    baseEnv.AUTOCODE_BASE_SHA = source.revision
    baseEnv.AUTOCODE_CANDIDATE_SHA = candidate.revision

    const commandResults: T3VerificationCommandEvidence[] = []
    let allPassed = true
    for (const step of policy.commands) {
      const stepCwd = step.cwd ? resolve(workspace, step.cwd) : workspace
      const rel = relative(workspace, stepCwd)
      if (rel.startsWith("..") || isAbsolute(rel)) throw new Error("Command verifier cwd escaped workspace")
      const result = await runBoundedCommand({
        name: step.name,
        argv: step.argv,
        cwd: stepCwd,
        timeoutMs: step.timeoutMs ?? policy.timeoutMs,
        maxOutputBytes,
        env: baseEnv,
        ...(input.signal ? { signal: input.signal } : {})
      })
      if (step.requireCompletionMarker) {
        const marker = `AUTOCODE_VERIFIED ${source.revision} ${candidate.revision} ${step.name}`
        result.completionConfirmed = result.stdoutTail.trimEnd().split(/\r?\n/).at(-1) === marker
      }
      commandResults.push(result)
      if (result.exitCode !== 0 || result.timedOut || result.completionConfirmed === false) {
        allPassed = false
        break
      }
    }

    const evidence: T3Verification = {
      revision: candidate.revision,
      treeDigest: candidate.treeDigest,
      policyDigest: digest(policy),
      receiptDigest: digest({ candidate, commands: commandResults }),
      isolation: "exported-command",
      passed: allPassed,
      commands: commandResults
    }
    journal.transaction(lease, () => {
      const previous = journal.read(lease.projectId, "verification-receipt", assignmentId)
      journal.write(
        "verification-receipt",
        assignmentId,
        { candidate, policy, commands: commandResults, evidence },
        previous?.version ?? 0
      )
    })
    journal.markEffect(lease, effectId, "uncertain", "confirmed", { evidence, commands: commandResults })
    return { evidence, commands: commandResults }
  } finally {
    if (worktreeAttached) {
      try {
        git(source.repository, ["worktree", "remove", "--force", workspace])
      } catch {
        // Fallback to direct rmSync below.
      }
    }
    rmSync(workspace, { recursive: true, force: true })
  }
}
