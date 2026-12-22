// Trusted K3s release runner for LawyerRAG. Acquires only short journal leases
// around state transitions and never holds a lease across adapter subprocesses.
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { isAbsolute } from "node:path"
import { localGit, readMain } from "./t3-integration.mjs"

const TARGET_ID = "k3d-lawyerrag-live/lawyerrag"
const SHA40 = /^[0-9a-f]{40}$/
const SHA64 = /^[0-9a-f]{64}$/
const SHORT_LEASE_MS = 30_000
const BOOTSTRAP_TIMEOUT_MS = 120_000
const PREPARE_TIMEOUT_MS = 7_200_000
const DEPLOY_TIMEOUT_MS = 7_200_000
const ROLLBACK_TIMEOUT_MS = 2_400_000
const ALLOWED_ERROR_CODES = new Set([
  "adapter-bootstrap-failed",
  "adapter-bootstrap-invalid-receipt",
  "adapter-invalid-json",
  "adapter-prepare-failed",
  "adapter-prepare-invalid-receipt",
  "adapter-deploy-failed",
  "adapter-deploy-invalid-receipt",
  "adapter-unhealthy-receipt",
  "adapter-rollback-failed",
  "adapter-rollback-busy",
  "adapter-rollback-skipped",
  "git-read-main-failed",
  "git-ancestry-failed",
  "control-changed-before-deploy",
  "source-changed-before-deploy",
  "baseline-changed-before-deploy",
  "stale-release-attempt",
  "native-handoff-active",
  "previous-release-failed"
])

class ReleaseCodeError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export function validateReleaseAdapter(adapter) {
  if (!isPlainObject(adapter)) {
    throw new Error("Release adapter must be a plain object")
  }
  if (typeof adapter.pythonBin !== "string" || !isAbsolute(adapter.pythonBin)) {
    throw new Error("Release adapter pythonBin must be an absolute path")
  }
  if (typeof adapter.script !== "string" || !isAbsolute(adapter.script)) {
    throw new Error("Release adapter script must be an absolute path")
  }
  if (typeof adapter.configPath !== "string" || !isAbsolute(adapter.configPath)) {
    throw new Error("Release adapter configPath must be an absolute path")
  }
  if (adapter.targetId !== TARGET_ID) {
    throw new Error("Release adapter targetId must be " + TARGET_ID)
  }
  if (typeof adapter.rollbackOnFailure !== "boolean") {
    throw new Error("Release adapter rollbackOnFailure must be a boolean")
  }
}

function withShortLease(journal, projectKey, fn) {
  // A status write or coordinator wake can briefly own the same journal.
  // Retain the expected release version across this wait.
  const lease = journal.acquireWithin(projectKey, SHORT_LEASE_MS, 30_000)
  if (!lease) {
    throw new Error("Could not acquire short journal lease for release state")
  }
  try {
    return fn(lease)
  } finally {
    journal.release(lease)
  }
}

function errorText(err) {
  if (err === null || err === undefined) return ""
  const stderr = typeof err === "object" && err.stderr ? String(err.stderr) : ""
  const message = typeof err === "object" && err.message ? String(err.message) : String(err)
  return stderr + "\n" + message
}

function isBusyError(err) {
  return errorText(err).includes("BlockingIOError")
}

function isDeferredError(err) {
  const text = errorText(err).toLowerCase()
  return text.includes("release deferred:") || text.includes("(exit 75)") || text.includes("insufficient build storage")
}

function isRevisionConflict(err) {
  return err?.name === "T3RevisionConflict" || err?.constructor?.name === "T3RevisionConflict"
}

function defaultRunner(file, args, { env, timeout } = {}) {
  try {
    return execFileSync(file, args, {
      env,
      encoding: "utf8",
      timeout,
      maxBuffer: 5 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"]
    })
  } catch (error) {
    const captured = new Error(error?.message ? String(error.message) : "Release adapter subprocess failed")
    captured.status = error?.status ?? null
    captured.stdout = typeof error?.stdout === "string" ? error.stdout : String(error?.stdout ?? "")
    captured.stderr = typeof error?.stderr === "string" ? error.stderr : String(error?.stderr ?? "")
    throw captured
  }
}

export function adapterEnv(extra = {}) {
  const home = process.env.HOME || homedir()
  const env = {
    PATH: `${home}/.local/bin:/usr/local/bin:/usr/bin:/bin`
  }
  for (const key of ["HOME", "USER", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) env[key] = value
  }
  return env
}

export function runRelease(
  { config, engine, journal, profile, assertNativeStopped, assertPolicyFn, readMainFn, localGitFn, runner },
  { apply = false } = {}
) {
  if (assertPolicyFn) assertPolicyFn(config, profile?.promotionPolicy)
  if (
    config?.continuous?.delivery?.release !== true ||
    config?.continuous?.delivery?.deploy !== true ||
    profile?.promotionPolicy?.autoRelease !== true
  ) {
    throw new Error("Explicit continuous delivery release, deploy, and autoRelease authority is required")
  }
  const adapter = config.continuous.delivery.releaseAdapter
  validateReleaseAdapter(adapter)

  const stateJournal = journal ?? engine?.journal
  if (!stateJournal) {
    throw new Error("Release runner requires a T3Journal")
  }

  const control = engine.control(config.projectKey)
  if (control.mode !== "running") return { action: control.mode }
  if (Date.now() >= engine.policy.deadline) return { action: "deadline" }
  try {
    assertNativeStopped(config)
  } catch {
    throw new Error("native-handoff-active")
  }

  const attemptId = randomUUID()
  const execRunner = runner ?? defaultRunner
  const runAdapter = (op, extraEnv, timeoutMs) => {
    const stdout = execRunner(adapter.pythonBin, [adapter.script, "--config", adapter.configPath, op], {
      env: adapterEnv(extraEnv),
      timeout: timeoutMs
    })
    let parsed
    try {
      parsed = JSON.parse(String(stdout ?? ""))
    } catch {
      throw new ReleaseCodeError("adapter-invalid-json")
    }
    if (!isPlainObject(parsed)) {
      throw new ReleaseCodeError("adapter-invalid-json")
    }
    return parsed
  }

  let bootstrapped
  try {
    bootstrapped = runAdapter("bootstrap", {}, BOOTSTRAP_TIMEOUT_MS)
  } catch (err) {
    if (isBusyError(err)) return { action: "release-busy" }
    const code = err instanceof ReleaseCodeError ? err.code : "adapter-bootstrap-failed"
    throw new Error("Release bootstrap failed: " + code)
  }

  const liveSha = bootstrapped.revision
  const liveArtifact = bootstrapped.artifactSha256
  if (typeof liveSha !== "string" || !SHA40.test(liveSha)) {
    throw new Error("Release bootstrap failed: adapter-bootstrap-invalid-receipt")
  }
  if (typeof liveArtifact !== "string" || !SHA64.test(liveArtifact)) {
    throw new Error("Release bootstrap failed: adapter-bootstrap-invalid-receipt")
  }

  let targetSha
  try {
    targetSha = (readMainFn ?? readMain)(config)
  } catch {
    throw new Error("git-read-main-failed")
  }
  if (typeof targetSha !== "string" || !SHA40.test(targetSha)) {
    throw new Error("git-read-main-failed")
  }

  const git = localGitFn ?? localGit
  try {
    git(config.repository, "merge-base", "--is-ancestor", liveSha, targetSha)
  } catch {
    throw new Error("git-ancestry-failed")
  }

  const priorRecord = stateJournal.read(config.projectKey, "continuous", "release")
  let expectedVersion = priorRecord?.version ?? 0
  const prior = priorRecord?.value

  const saveReleaseState = (value, eventKind, eventData) => {
    const payload = { ...value, attemptId }
    try {
      const nextVersion = withShortLease(stateJournal, config.projectKey, (lease) =>
        stateJournal.transaction(lease, () => {
          const version = stateJournal.write("continuous", "release", payload, expectedVersion)
          if (eventKind) stateJournal.event(eventKind, config.projectKey, eventData ?? payload)
          return version
        })
      )
      expectedVersion = nextVersion
    } catch (err) {
      if (isRevisionConflict(err)) {
        throw new Error("stale-release-attempt")
      }
      throw err
    }
  }

  if (prior?.status === "failed" && prior.failedSha === targetSha) {
    return {
      action: "release-held",
      reason: "previous-release-failed",
      failedSha: targetSha,
      liveSha,
      error: typeof prior.error === "string" && ALLOWED_ERROR_CODES.has(prior.error) ? prior.error : "previous-release-failed"
    }
  }

  if (liveSha === targetSha) {
    if (apply) {
      saveReleaseState({
        status: "up-to-date",
        liveSha,
        targetSha,
        deployedSha: liveSha,
        artifactSha256: liveArtifact,
        updatedAt: Date.now()
      })
    }
    return { action: "up-to-date", deployedSha: liveSha, artifactSha256: liveArtifact, targetId: adapter.targetId }
  }

  if (!apply) {
    return { action: "would-release", liveSha, liveArtifact, targetSha, targetId: adapter.targetId }
  }

  saveReleaseState({
    status: "preparing",
    liveSha,
    liveArtifact,
    targetSha,
    updatedAt: Date.now()
  })

  let prepared
  try {
    prepared = runAdapter(
      "prepare",
      { AUTOCODE_SHA: targetSha, AUTOCODE_TARGET_ID: adapter.targetId },
      PREPARE_TIMEOUT_MS
    )
    if (
      prepared?.revision !== targetSha ||
      prepared?.staged !== true ||
      prepared?.targetId !== adapter.targetId ||
      typeof prepared?.artifactSha256 !== "string" ||
      !SHA64.test(prepared.artifactSha256)
    ) {
      throw new ReleaseCodeError("adapter-prepare-invalid-receipt")
    }
  } catch (err) {
    if (isBusyError(err)) return { action: "release-busy" }
    if (isDeferredError(err)) {
      saveReleaseState(
        {
          status: "deferred",
          liveSha,
          liveArtifact,
          targetSha,
          reason: "insufficient-storage-or-busy",
          updatedAt: Date.now()
        },
        "release.deferred"
      )
      return { action: "deferred", reason: "insufficient-storage-or-busy", targetSha, liveSha }
    }
    const code = err instanceof ReleaseCodeError ? err.code : "adapter-prepare-failed"
    saveReleaseState(
      {
        status: "failed",
        failedSha: targetSha,
        liveSha,
        targetSha,
        error: code,
        updatedAt: Date.now()
      },
      "release.prepare-failed"
    )
    throw new Error("Release prepare failed for " + targetSha + ": " + code)
  }

  // Pre-deploy recheck: run slow checks (main tip and second bootstrap) first, then verify
  // fast guards (control, deadline, native stop) immediately before mutating production.
  let latestTargetSha
  try {
    latestTargetSha = (readMainFn ?? readMain)(config)
  } catch {
    saveReleaseState(
      {
        status: "deferred",
        liveSha,
        liveArtifact,
        targetSha,
        reason: "source-changed-before-deploy",
        updatedAt: Date.now()
      },
      "release.deferred"
    )
    return { action: "deferred", reason: "source-changed-before-deploy", targetSha, liveSha }
  }
  if (typeof latestTargetSha !== "string" || !SHA40.test(latestTargetSha) || latestTargetSha !== targetSha) {
    saveReleaseState(
      {
        status: "deferred",
        liveSha,
        liveArtifact,
        targetSha,
        reason: "source-changed-before-deploy",
        updatedAt: Date.now()
      },
      "release.deferred"
    )
    return { action: "deferred", reason: "source-changed-before-deploy", targetSha, liveSha }
  }

  let latestBootstrapped
  try {
    latestBootstrapped = runAdapter("bootstrap", {}, BOOTSTRAP_TIMEOUT_MS)
  } catch (err) {
    if (isBusyError(err)) return { action: "release-busy" }
    saveReleaseState(
      {
        status: "deferred",
        liveSha,
        liveArtifact,
        targetSha,
        reason: "baseline-changed-before-deploy",
        updatedAt: Date.now()
      },
      "release.deferred"
    )
    return { action: "deferred", reason: "baseline-changed-before-deploy", targetSha, liveSha }
  }
  if (latestBootstrapped.revision !== liveSha || latestBootstrapped.artifactSha256 !== liveArtifact) {
    saveReleaseState(
      {
        status: "deferred",
        liveSha,
        liveArtifact,
        targetSha,
        reason: "baseline-changed-before-deploy",
        updatedAt: Date.now()
      },
      "release.deferred"
    )
    return { action: "deferred", reason: "baseline-changed-before-deploy", targetSha, liveSha }
  }

  const preDeployControl = engine.control(config.projectKey)
  if (preDeployControl.mode !== "running") {
    saveReleaseState(
      {
        status: "deferred",
        liveSha,
        liveArtifact,
        targetSha,
        reason: "control-changed-before-deploy",
        updatedAt: Date.now()
      },
      "release.deferred"
    )
    return { action: preDeployControl.mode }
  }
  if (Date.now() >= engine.policy.deadline) {
    saveReleaseState(
      {
        status: "deferred",
        liveSha,
        liveArtifact,
        targetSha,
        reason: "control-changed-before-deploy",
        updatedAt: Date.now()
      },
      "release.deferred"
    )
    return { action: "deadline" }
  }
  try {
    assertNativeStopped(config)
  } catch {
    saveReleaseState(
      {
        status: "deferred",
        liveSha,
        liveArtifact,
        targetSha,
        reason: "control-changed-before-deploy",
        updatedAt: Date.now()
      },
      "release.deferred"
    )
    throw new Error("control-changed-before-deploy")
  }

  saveReleaseState({
    status: "deploying",
    liveSha,
    liveArtifact,
    targetSha,
    artifactSha256: prepared.artifactSha256,
    updatedAt: Date.now()
  })

  let deployed
  let deployErrorCode = null
  try {
    deployed = runAdapter(
      "deploy",
      {
        AUTOCODE_SHA: targetSha,
        AUTOCODE_TARGET_ID: adapter.targetId,
        AUTOCODE_ARTIFACT_SHA256: prepared.artifactSha256
      },
      DEPLOY_TIMEOUT_MS
    )
  } catch (err) {
    if (isBusyError(err)) return { action: "release-busy" }
    if (isDeferredError(err)) {
      saveReleaseState(
        {
          status: "deferred",
          liveSha,
          liveArtifact,
          targetSha,
          reason: "insufficient-storage-or-busy",
          updatedAt: Date.now()
        },
        "release.deferred"
      )
      return { action: "deferred", reason: "insufficient-storage-or-busy", targetSha, liveSha }
    }
    deployErrorCode = err instanceof ReleaseCodeError ? err.code : "adapter-deploy-failed"
  }

  if (!deployErrorCode) {
    const receiptValid =
      deployed?.targetId === adapter.targetId &&
      deployed?.deployedSha === targetSha &&
      deployed?.artifactSha256 === prepared.artifactSha256 &&
      deployed?.rolloutState === "settled"
    if (!receiptValid) {
      deployErrorCode = "adapter-deploy-invalid-receipt"
    } else if (deployed?.healthy !== true || deployed?.workflowPassed !== true) {
      deployErrorCode = "adapter-unhealthy-receipt"
    } else {
      const now = Date.now()
      saveReleaseState(
        {
          status: "deployed",
          liveSha: targetSha,
          deployedSha: targetSha,
          targetSha,
          artifactSha256: prepared.artifactSha256,
          deployedAt: now,
          updatedAt: now
        },
        "release.deployed"
      )
      return {
        action: "deployed",
        deployedSha: targetSha,
        artifactSha256: prepared.artifactSha256,
        targetId: adapter.targetId
      }
    }
  }

  let rollbackPassed = null
  let rollbackStatus = "skipped"
  if (adapter.rollbackOnFailure) {
    // Fence against a concurrent attempt superseding this record before mutating production.
    saveReleaseState({
      status: "rolling-back",
      failedSha: targetSha,
      liveSha,
      targetSha,
      error: deployErrorCode,
      updatedAt: Date.now()
    })
    try {
      const rolled = runAdapter(
        "rollback",
        {
          AUTOCODE_SHA: liveSha,
          AUTOCODE_TARGET_ID: adapter.targetId,
          AUTOCODE_ARTIFACT_SHA256: liveArtifact,
          AUTOCODE_FAILED_SHA: targetSha
        },
        ROLLBACK_TIMEOUT_MS
      )
      const rollbackValid =
        rolled?.targetId === adapter.targetId &&
        rolled?.deployedSha === liveSha &&
        rolled?.artifactSha256 === liveArtifact &&
        rolled?.healthy === true &&
        rolled?.workflowPassed === true &&
        rolled?.rolloutState === "settled"
      rollbackPassed = rollbackValid
      rollbackStatus = rollbackValid ? "passed" : "failed"
    } catch (err) {
      rollbackPassed = false
      rollbackStatus = isBusyError(err) ? "busy" : "failed"
    }
  }

  const rolledBackTo = rollbackPassed === true ? liveSha : null
  saveReleaseState(
    {
      status: "failed",
      failedSha: targetSha,
      liveSha,
      targetSha,
      rolledBackTo,
      rollbackPassed,
      rollbackStatus,
      error: deployErrorCode,
      updatedAt: Date.now()
    },
    "release.failed"
  )

  const rollbackSummary =
    rollbackStatus === "passed"
      ? "rollback to " + liveSha + " succeeded"
      : rollbackStatus === "busy"
        ? "rollback to " + liveSha + " busy (adapter-rollback-busy)"
        : rollbackStatus === "failed"
          ? "rollback to " + liveSha + " failed (adapter-rollback-failed)"
          : "rollback disabled (adapter-rollback-skipped)"
  throw new Error("Release deploy failed for " + targetSha + " (" + rollbackSummary + "): " + deployErrorCode)
}
