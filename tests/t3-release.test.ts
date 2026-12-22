import { mkdtempSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { resolveT3Personas, T3Journal, T3WorkflowEngine } from "@autocode/t3-runtime"
import { loadProjectProfile } from "@openclaw/project-profiles"
import { afterEach, describe, expect, it, vi } from "vitest"
import { adapterEnv, runRelease, validateReleaseAdapter } from "../profiles/lawyerrag/t3-release.mjs"

const LIVE_SHA = "1".repeat(40)
const TARGET_SHA = "2".repeat(40)
const NEXT_SHA = "3".repeat(40)
const LIVE_ARTIFACT = "a".repeat(64)
const TARGET_ARTIFACT = "b".repeat(64)
const NEXT_ARTIFACT = "c".repeat(64)
const TARGET_ID = "k3d-lawyerrag-live/lawyerrag"

const cleanups: (() => void)[] = []

afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllEnvs()
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function validAdapter(overrides: Record<string, unknown> = {}) {
  return {
    pythonBin: "/usr/bin/python3",
    script: "/opt/autocode/profiles/lawyerrag/native-release-adapter.py",
    configPath: "/etc/autocode/release-adapter.json",
    targetId: TARGET_ID,
    rollbackOnFailure: true,
    ...overrides
  }
}

function setup({ deadlineOffsetMs = 300_000, adapterOverrides = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "autocode-release-"))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const journal = new T3Journal(join(dir, "evidence.sqlite"))
  cleanups.push(() => journal.close())
  const projectKey = "lawyerrag-continuous"
  const engine = new T3WorkflowEngine(
    journal,
    {
      goal: "continuous release",
      lanes: ["app-core"],
      maxAdmitted: 12,
      maxDispatches: 100,
      estimatedTokenBudget: 100_000,
      maxRepairs: 2,
      deadline: Date.now() + deadlineOffsetMs,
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
    resolveT3Personas(loadProjectProfile("minimal-repo"))
  )
  const config = {
    projectKey,
    repository: "/local/lawyerrag",
    continuous: {
      delivery: {
        release: true,
        deploy: true,
        releaseAdapter: validAdapter(adapterOverrides)
      }
    }
  }
  const profile = {
    promotionPolicy: {
      autoRelease: true
    }
  }
  const assertNativeStopped = vi.fn()
  const assertPolicyFn = vi.fn()
  const readMainFn = vi.fn(() => TARGET_SHA)
  const localGitFn = vi.fn(() => "")
  return { config, engine, journal, profile, assertNativeStopped, assertPolicyFn, readMainFn, localGitFn }
}

function readEvents(journal: T3Journal, projectKey: string) {
  return journal.db
    .prepare("SELECT kind, subject, data FROM events WHERE project=? ORDER BY sequence")
    .all(projectKey)
    .map((row) => ({
      kind: String(row.kind),
      subject: String(row.subject),
      data: JSON.parse(String(row.data))
    }))
}

function assertLeaseFree(journal: T3Journal, projectKey: string) {
  const probeLease = journal.acquire(projectKey, 5_000)
  expect(probeLease).not.toBeNull()
  journal.release(probeLease!)
}

describe("validateReleaseAdapter", () => {
  it("accepts a valid release adapter configuration", () => {
    expect(() => validateReleaseAdapter(validAdapter())).not.toThrow()
    expect(() => validateReleaseAdapter(validAdapter({ rollbackOnFailure: false }))).not.toThrow()
  })

  it("rejects null, non-objects, arrays, relative paths, wrong targetId, and non-boolean rollbackOnFailure", () => {
    for (const bad of [
      null,
      undefined,
      "adapter",
      42,
      [],
      new Date(),
      validAdapter({ pythonBin: "python3" }),
      validAdapter({ pythonBin: 123 }),
      validAdapter({ script: "profiles/lawyerrag/native-release-adapter.py" }),
      validAdapter({ configPath: "./release.json" }),
      validAdapter({ targetId: "k3d-other/lawyerrag" }),
      validAdapter({ rollbackOnFailure: "true" }),
      validAdapter({ rollbackOnFailure: undefined })
    ]) {
      expect(() => validateReleaseAdapter(bad)).toThrow()
    }
  })
})

describe("adapterEnv", () => {
  it("enforces deterministic trusted PATH even when PATH is unset or restricted", () => {
    vi.stubEnv("HOME", "/home/trusted-user")
    vi.stubEnv("PATH", "/tmp/untrusted:/bin")
    expect(adapterEnv().PATH).toBe("/home/trusted-user/.local/bin:/usr/local/bin:/usr/bin:/bin")

    vi.stubEnv("PATH", "")
    expect(adapterEnv().PATH).toBe("/home/trusted-user/.local/bin:/usr/local/bin:/usr/bin:/bin")

    const origHome = process.env.HOME
    const origPath = process.env.PATH
    try {
      delete process.env.HOME
      delete process.env.PATH
      const expectedHome = homedir()
      expect(adapterEnv().PATH).toBe(`${expectedHome}/.local/bin:/usr/local/bin:/usr/bin:/bin`)
    } finally {
      if (origHome !== undefined) process.env.HOME = origHome
      if (origPath !== undefined) process.env.PATH = origPath
    }
  })
})

describe("runRelease", () => {
  it("allows a concurrent status writer to finish without replaying the release adapter", () => {
    const ctx = setup()
    ctx.readMainFn.mockReturnValue(LIVE_SHA)
    const runner = vi.fn(() => JSON.stringify({ revision: LIVE_SHA, artifactSha256: LIVE_ARTIFACT }))
    const acquire = vi.spyOn(ctx.journal, "acquire").mockReturnValueOnce(null)
    expect(runRelease({ ...ctx, runner }, { apply: true })).toMatchObject({ action: "up-to-date" })
    expect(runner).toHaveBeenCalledTimes(1)
    expect(acquire).toHaveBeenCalledTimes(2)
    expect(ctx.journal.read(ctx.config.projectKey, "continuous", "release")?.version).toBe(1)
    assertLeaseFree(ctx.journal, ctx.config.projectKey)
  })

  it("returns up-to-date when liveSha equals targetSha for dry-run and apply", () => {
    const ctx = setup()
    ctx.readMainFn.mockReturnValue(LIVE_SHA)
    const runner = vi.fn((_file, args) => {
      const op = args.at(-1)
      if (op === "bootstrap") return JSON.stringify({ revision: LIVE_SHA, artifactSha256: LIVE_ARTIFACT })
      throw new Error("unexpected op: " + op)
    })

    const dry = runRelease({ ...ctx, runner }, { apply: false })
    expect(dry).toEqual({
      action: "up-to-date",
      deployedSha: LIVE_SHA,
      artifactSha256: LIVE_ARTIFACT,
      targetId: TARGET_ID
    })
    expect(ctx.journal.read(ctx.config.projectKey, "continuous", "release")).toBeNull()

    const applied = runRelease({ ...ctx, runner }, { apply: true })
    expect(applied).toEqual({
      action: "up-to-date",
      deployedSha: LIVE_SHA,
      artifactSha256: LIVE_ARTIFACT,
      targetId: TARGET_ID
    })
    expect(ctx.journal.read(ctx.config.projectKey, "continuous", "release")?.value).toMatchObject({
      status: "up-to-date",
      liveSha: LIVE_SHA,
      targetSha: LIVE_SHA,
      deployedSha: LIVE_SHA,
      artifactSha256: LIVE_ARTIFACT
    })
    expect(ctx.assertPolicyFn).toHaveBeenCalledTimes(2)
    expect(ctx.assertNativeStopped).toHaveBeenCalledTimes(2)
    expect(ctx.localGitFn).toHaveBeenCalledWith(
      ctx.config.repository,
      "merge-base",
      "--is-ancestor",
      LIVE_SHA,
      LIVE_SHA
    )
  })

  it("keeps failed state release-held even when liveSha equals targetSha (candidate left live)", () => {
    const ctx = setup()
    ctx.readMainFn.mockReturnValue(TARGET_SHA)
    const lease = ctx.journal.acquire(ctx.config.projectKey, 30_000)!
    ctx.journal.transaction(lease, () => {
      ctx.journal.write(
        "continuous",
        "release",
        {
          status: "failed",
          failedSha: TARGET_SHA,
          liveSha: LIVE_SHA,
          targetSha: TARGET_SHA,
          rolledBackTo: null,
          rollbackPassed: false,
          rollbackStatus: "failed",
          error: "adapter-unhealthy-receipt",
          updatedAt: Date.now()
        },
        0
      )
    })
    ctx.journal.release(lease)

    const runner = vi.fn((_file, args) => {
      const op = String(args.at(-1))
      // Production reports targetSha as live because rollback failed.
      if (op === "bootstrap") return JSON.stringify({ revision: TARGET_SHA, artifactSha256: TARGET_ARTIFACT })
      throw new Error("unexpected op: " + op)
    })

    for (const apply of [false, true]) {
      const res = runRelease({ ...ctx, runner }, { apply })
      expect(res).toEqual({
        action: "release-held",
        reason: "previous-release-failed",
        failedSha: TARGET_SHA,
        liveSha: TARGET_SHA,
        error: "adapter-unhealthy-receipt"
      })
    }
    expect(ctx.journal.read(ctx.config.projectKey, "continuous", "release")?.value).toMatchObject({
      status: "failed",
      failedSha: TARGET_SHA
    })
  })

  it("returns would-release on dry-run without calling prepare/deploy or writing journal", () => {
    const ctx = setup()
    const ops: string[] = []
    const runner = vi.fn((_file, args) => {
      const op = String(args.at(-1))
      ops.push(op)
      if (op === "bootstrap") return JSON.stringify({ revision: LIVE_SHA, artifactSha256: LIVE_ARTIFACT })
      throw new Error("unexpected op: " + op)
    })

    const result = runRelease({ ...ctx, runner }, { apply: false })
    expect(result).toEqual({
      action: "would-release",
      liveSha: LIVE_SHA,
      liveArtifact: LIVE_ARTIFACT,
      targetSha: TARGET_SHA,
      targetId: TARGET_ID
    })
    expect(ops).toEqual(["bootstrap"])
    expect(ctx.journal.read(ctx.config.projectKey, "continuous", "release")).toBeNull()
  })

  it("runs bootstrap -> prepare -> bootstrap -> deploy -> deployed without holding journal lease during subprocesses or readMainFn", () => {
    vi.stubEnv("SECRET_API_TOKEN", "do-not-leak")
    vi.stubEnv("HOME", "/home/test-operator")
    vi.stubEnv("PATH", "/usr/bin")
    const ctx = setup()
    ctx.readMainFn.mockImplementation(() => {
      assertLeaseFree(ctx.journal, ctx.config.projectKey)
      return TARGET_SHA
    })
    const calls: Array<{ op: string; env: Record<string, string>; timeout: number }> = []
    const runner = vi.fn((_file, args, opts) => {
      const op = String(args.at(-1))
      calls.push({ op, env: opts.env, timeout: opts.timeout })
      expect(opts.env.SECRET_API_TOKEN).toBeUndefined()
      expect(opts.env.PATH).toBe("/home/test-operator/.local/bin:/usr/local/bin:/usr/bin:/bin")

      // Lease must NOT be held during any adapter subprocess call.
      assertLeaseFree(ctx.journal, ctx.config.projectKey)

      if (op === "bootstrap") {
        return JSON.stringify({ revision: LIVE_SHA, artifactSha256: LIVE_ARTIFACT })
      }
      if (op === "prepare") {
        expect(ctx.journal.read(ctx.config.projectKey, "continuous", "release")?.value).toMatchObject({
          status: "preparing",
          liveSha: LIVE_SHA,
          targetSha: TARGET_SHA
        })
        return JSON.stringify({
          targetId: TARGET_ID,
          revision: TARGET_SHA,
          artifactSha256: TARGET_ARTIFACT,
          staged: true
        })
      }
      if (op === "deploy") {
        expect(ctx.journal.read(ctx.config.projectKey, "continuous", "release")?.value).toMatchObject({
          status: "deploying",
          liveSha: LIVE_SHA,
          targetSha: TARGET_SHA,
          artifactSha256: TARGET_ARTIFACT
        })
        return JSON.stringify({
          targetId: TARGET_ID,
          deployedSha: TARGET_SHA,
          artifactSha256: TARGET_ARTIFACT,
          healthy: true,
          workflowPassed: true,
          rolloutState: "settled"
        })
      }
      throw new Error("unexpected op: " + op)
    })

    const result = runRelease({ ...ctx, runner }, { apply: true })
    expect(result).toEqual({
      action: "deployed",
      deployedSha: TARGET_SHA,
      artifactSha256: TARGET_ARTIFACT,
      targetId: TARGET_ID
    })
    expect(calls.map((c) => c.op)).toEqual(["bootstrap", "prepare", "bootstrap", "deploy"])
    expect(calls[0].timeout).toBe(120_000)
    expect(calls[1].timeout).toBe(7_200_000)
    expect(calls[1].env).toMatchObject({ AUTOCODE_SHA: TARGET_SHA, AUTOCODE_TARGET_ID: TARGET_ID })
    expect(calls[2].timeout).toBe(120_000)
    expect(calls[3].timeout).toBe(7_200_000)
    expect(calls[3].env).toMatchObject({
      AUTOCODE_SHA: TARGET_SHA,
      AUTOCODE_TARGET_ID: TARGET_ID,
      AUTOCODE_ARTIFACT_SHA256: TARGET_ARTIFACT
    })

    expect(ctx.journal.read(ctx.config.projectKey, "continuous", "release")?.value).toMatchObject({
      status: "deployed",
      liveSha: TARGET_SHA,
      deployedSha: TARGET_SHA,
      targetSha: TARGET_SHA,
      artifactSha256: TARGET_ARTIFACT
    })
    expect(readEvents(ctx.journal, ctx.config.projectKey).some((e) => e.kind === "release.deployed")).toBe(true)
    assertLeaseFree(ctx.journal, ctx.config.projectKey)
  })

  it("releases journal lease even when transaction throws and does not hold lease during rollback", () => {
    const ctx = setup()
    const runner = vi.fn((_file, args) => {
      const op = String(args.at(-1))
      assertLeaseFree(ctx.journal, ctx.config.projectKey)
      if (op === "bootstrap") return JSON.stringify({ revision: LIVE_SHA, artifactSha256: LIVE_ARTIFACT })
      if (op === "prepare") {
        return JSON.stringify({
          targetId: TARGET_ID,
          revision: TARGET_SHA,
          artifactSha256: TARGET_ARTIFACT,
          staged: true
        })
      }
      if (op === "deploy") {
        throw Object.assign(new Error("Command failed"), { status: 1, stderr: "deploy failed" })
      }
      if (op === "rollback") {
        assertLeaseFree(ctx.journal, ctx.config.projectKey)
        return JSON.stringify({
          targetId: TARGET_ID,
          deployedSha: LIVE_SHA,
          artifactSha256: LIVE_ARTIFACT,
          healthy: true,
          workflowPassed: true,
          rolloutState: "settled"
        })
      }
      throw new Error("unexpected op: " + op)
    })

    expect(() => runRelease({ ...ctx, runner }, { apply: true })).toThrow(/Release deploy failed/)
    assertLeaseFree(ctx.journal, ctx.config.projectKey)

    // Verify lease is also released when journal transaction throws.
    const txFailCtx = setup()
    const origTx = txFailCtx.journal.transaction.bind(txFailCtx.journal)
    vi.spyOn(txFailCtx.journal, "transaction").mockImplementation((lease, fn) => {
      if (txFailCtx.journal.read(txFailCtx.config.projectKey, "continuous", "release") === null) {
        throw new Error("simulated transaction failure")
      }
      return origTx(lease, fn)
    })
    const simpleRunner = vi.fn(() => JSON.stringify({ revision: LIVE_SHA, artifactSha256: LIVE_ARTIFACT }))
    expect(() => runRelease({ ...txFailCtx, runner: simpleRunner }, { apply: true })).toThrow(
      "simulated transaction failure"
    )
    assertLeaseFree(txFailCtx.journal, txFailCtx.config.projectKey)
  })

  it("returns release-busy on BlockingIOError during bootstrap, prepare, or deploy without rollback or failed state", () => {
    for (const busyOp of ["bootstrap", "prepare", "deploy"] as const) {
      const ctx = setup()
      const ops: string[] = []
      const runner = vi.fn((_file, args) => {
        const op = String(args.at(-1))
        ops.push(op)
        if (op === busyOp) {
          const err = Object.assign(new Error("Command failed"), {
            status: 1,
            stderr: "Autonomous release adapter: BlockingIOError: operation failed; inspect private logs"
          })
          throw err
        }
        if (op === "bootstrap") return JSON.stringify({ revision: LIVE_SHA, artifactSha256: LIVE_ARTIFACT })
        if (op === "prepare") {
          return JSON.stringify({
            targetId: TARGET_ID,
            revision: TARGET_SHA,
            artifactSha256: TARGET_ARTIFACT,
            staged: true
          })
        }
        throw new Error("unexpected op: " + op)
      })

      const result = runRelease({ ...ctx, runner }, { apply: true })
      expect(result).toEqual({ action: "release-busy" })
      expect(ops).not.toContain("rollback")
      const state = ctx.journal.read(ctx.config.projectKey, "continuous", "release")?.value as
        | { status?: string }
        | undefined
      expect(state?.status).not.toBe("failed")
    }
  })

  it("records deferred on insufficient build storage during prepare and allows subsequent retry", () => {
    const ctx = setup()
    let failStorage = true
    const runner = vi.fn((_file, args) => {
      const op = String(args.at(-1))
      if (op === "bootstrap") return JSON.stringify({ revision: LIVE_SHA, artifactSha256: LIVE_ARTIFACT })
      if (op === "prepare") {
        if (failStorage) {
          throw Object.assign(new Error("Command failed"), {
            status: 1,
            stderr: "Autonomous release adapter: RuntimeError: Release deferred: insufficient build storage"
          })
        }
        return JSON.stringify({
          targetId: TARGET_ID,
          revision: TARGET_SHA,
          artifactSha256: TARGET_ARTIFACT,
          staged: true
        })
      }
      if (op === "deploy") {
        return JSON.stringify({
          targetId: TARGET_ID,
          deployedSha: TARGET_SHA,
          artifactSha256: TARGET_ARTIFACT,
          healthy: true,
          workflowPassed: true,
          rolloutState: "settled"
        })
      }
      throw new Error("unexpected op: " + op)
    })

    const deferred = runRelease({ ...ctx, runner }, { apply: true })
    expect(deferred).toEqual({
      action: "deferred",
      reason: "insufficient-storage-or-busy",
      targetSha: TARGET_SHA,
      liveSha: LIVE_SHA
    })
    expect(ctx.journal.read(ctx.config.projectKey, "continuous", "release")?.value).toMatchObject({
      status: "deferred",
      reason: "insufficient-storage-or-busy",
      targetSha: TARGET_SHA
    })
    expect(readEvents(ctx.journal, ctx.config.projectKey).some((e) => e.kind === "release.deferred")).toBe(true)

    failStorage = false
    const retried = runRelease({ ...ctx, runner }, { apply: true })
    expect(retried).toEqual({
      action: "deployed",
      deployedSha: TARGET_SHA,
      artifactSha256: TARGET_ARTIFACT,
      targetId: TARGET_ID
    })
  })

  it("defers on exit 75 / Release deferred during deploy without rollback or failed hold", () => {
    for (const stderr of [
      "Autonomous release adapter: RuntimeError: Release deferred: deployment lock busy or storage/disk pressure (exit 75)",
      "Autonomous release adapter: RuntimeError: Deployment did not complete (exit 75); see scoped deployment log"
    ]) {
      const ctx = setup()
      const ops: string[] = []
      const runner = vi.fn((_file, args) => {
        const op = String(args.at(-1))
        ops.push(op)
        if (op === "bootstrap") return JSON.stringify({ revision: LIVE_SHA, artifactSha256: LIVE_ARTIFACT })
        if (op === "prepare") {
          return JSON.stringify({
            targetId: TARGET_ID,
            revision: TARGET_SHA,
            artifactSha256: TARGET_ARTIFACT,
            staged: true
          })
        }
        if (op === "deploy") {
          throw Object.assign(new Error("Command failed"), { status: 1, stderr })
        }
        throw new Error("unexpected op: " + op)
      })

      const result = runRelease({ ...ctx, runner }, { apply: true })
      expect(result).toEqual({
        action: "deferred",
        reason: "insufficient-storage-or-busy",
        targetSha: TARGET_SHA,
        liveSha: LIVE_SHA
      })
      expect(ops).not.toContain("rollback")
      expect(ctx.journal.read(ctx.config.projectKey, "continuous", "release")?.value).toMatchObject({
        status: "deferred",
        reason: "insufficient-storage-or-busy",
        targetSha: TARGET_SHA
      })
    }
  })

  it("rolls back with AUTOCODE_FAILED_SHA on deploy exit failure, holds same targetSha, and resumes when targetSha advances", () => {
    const ctx = setup()
    const ops: Array<{ op: string; env: Record<string, string> }> = []
    let currentTarget = TARGET_SHA
    ctx.readMainFn.mockImplementation(() => currentTarget)

    const runner = vi.fn((_file, args, opts) => {
      const op = String(args.at(-1))
      ops.push({ op, env: opts.env })
      if (op === "bootstrap") return JSON.stringify({ revision: LIVE_SHA, artifactSha256: LIVE_ARTIFACT })
      if (op === "prepare") {
        const artifact = opts.env.AUTOCODE_SHA === TARGET_SHA ? TARGET_ARTIFACT : NEXT_ARTIFACT
        return JSON.stringify({
          targetId: TARGET_ID,
          revision: opts.env.AUTOCODE_SHA,
          artifactSha256: artifact,
          staged: true
        })
      }
      if (op === "deploy") {
        if (opts.env.AUTOCODE_SHA === TARGET_SHA) {
          throw Object.assign(new Error("Command failed"), {
            status: 1,
            stderr: "Autonomous release adapter: RuntimeError: rollout timed out\x07\n"
          })
        }
        return JSON.stringify({
          targetId: TARGET_ID,
          deployedSha: NEXT_SHA,
          artifactSha256: NEXT_ARTIFACT,
          healthy: true,
          workflowPassed: true,
          rolloutState: "settled"
        })
      }
      if (op === "rollback") {
        expect(opts.timeout).toBe(2_400_000)
        return JSON.stringify({
          targetId: TARGET_ID,
          deployedSha: LIVE_SHA,
          artifactSha256: LIVE_ARTIFACT,
          healthy: true,
          workflowPassed: true,
          rolloutState: "settled"
        })
      }
      throw new Error("unexpected op: " + op)
    })

    expect(() => runRelease({ ...ctx, runner }, { apply: true })).toThrow(/Release deploy failed.*rollback.*succeeded/)
    const rollbackCall = ops.find((c) => c.op === "rollback")
    expect(rollbackCall?.env).toMatchObject({
      AUTOCODE_SHA: LIVE_SHA,
      AUTOCODE_TARGET_ID: TARGET_ID,
      AUTOCODE_ARTIFACT_SHA256: LIVE_ARTIFACT,
      AUTOCODE_FAILED_SHA: TARGET_SHA
    })
    expect(ctx.journal.read(ctx.config.projectKey, "continuous", "release")?.value).toMatchObject({
      status: "failed",
      failedSha: TARGET_SHA,
      liveSha: LIVE_SHA,
      rolledBackTo: LIVE_SHA,
      rollbackPassed: true,
      rollbackStatus: "passed",
      error: "adapter-deploy-failed"
    })
    expect(readEvents(ctx.journal, ctx.config.projectKey).some((e) => e.kind === "release.failed")).toBe(true)

    // Subsequent call for the same failed targetSha is held without re-running prepare/deploy.
    const held = runRelease({ ...ctx, runner }, { apply: true })
    expect(held).toMatchObject({
      action: "release-held",
      reason: "previous-release-failed",
      failedSha: TARGET_SHA,
      liveSha: LIVE_SHA
    })
    expect(ops.filter((c) => c.op === "prepare")).toHaveLength(1)

    // Advancing targetSha clears the hold and succeeds.
    currentTarget = NEXT_SHA
    const recovered = runRelease({ ...ctx, runner }, { apply: true })
    expect(recovered).toEqual({
      action: "deployed",
      deployedSha: NEXT_SHA,
      artifactSha256: NEXT_ARTIFACT,
      targetId: TARGET_ID
    })
  })

  it("never leaks secret strings from stderr, malformed JSON, or receipt values into journal state, events, or thrown errors", () => {
    const secret = "SUPER_SECRET_BEARER_TOKEN_987654321"
    const assertNoSecret = (journal: T3Journal, projectKey: string, err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err)
      expect(msg).not.toContain(secret)
      const record = journal.read(projectKey, "continuous", "release")
      expect(JSON.stringify(record)).not.toContain(secret)
      const events = readEvents(journal, projectKey)
      expect(JSON.stringify(events)).not.toContain(secret)
    }

    // 1. Secret in prepare stderr
    {
      const ctx = setup()
      const runner = vi.fn((_file, args) => {
        const op = String(args.at(-1))
        if (op === "bootstrap") return JSON.stringify({ revision: LIVE_SHA, artifactSha256: LIVE_ARTIFACT })
        throw Object.assign(new Error(`boom ${secret}`), { status: 1, stderr: `Authorization: Bearer ${secret}` })
      })
      let thrown: unknown
      try {
        runRelease({ ...ctx, runner }, { apply: true })
      } catch (err) {
        thrown = err
      }
      expect(thrown).toBeInstanceOf(Error)
      assertNoSecret(ctx.journal, ctx.config.projectKey, thrown)
      expect(ctx.journal.read(ctx.config.projectKey, "continuous", "release")?.value).toMatchObject({
        status: "failed",
        error: "adapter-prepare-failed"
      })
    }

    // 2. Secret in malformed JSON stdout on bootstrap
    {
      const ctx = setup()
      const runner = vi.fn(() => `not-json-${secret}`)
      let thrown: unknown
      try {
        runRelease({ ...ctx, runner }, { apply: true })
      } catch (err) {
        thrown = err
      }
      expect(thrown).toBeInstanceOf(Error)
      expect((thrown as Error).message).toContain("adapter-invalid-json")
      assertNoSecret(ctx.journal, ctx.config.projectKey, thrown)
    }

    // 3. Secret in deploy receipt fields and stderr
    {
      const ctx = setup()
      const runner = vi.fn((_file, args) => {
        const op = String(args.at(-1))
        if (op === "bootstrap") return JSON.stringify({ revision: LIVE_SHA, artifactSha256: LIVE_ARTIFACT })
        if (op === "prepare") {
          return JSON.stringify({
            targetId: TARGET_ID,
            revision: TARGET_SHA,
            artifactSha256: TARGET_ARTIFACT,
            staged: true
          })
        }
        if (op === "deploy") {
          return JSON.stringify({
            targetId: TARGET_ID,
            deployedSha: TARGET_SHA,
            artifactSha256: TARGET_ARTIFACT,
            healthy: secret,
            workflowPassed: secret,
            rolloutState: "settled"
          })
        }
        if (op === "rollback") {
          throw Object.assign(new Error(`rollback ${secret}`), { status: 1, stderr: `key=${secret}` })
        }
        throw new Error("unexpected op: " + op)
      })
      let thrown: unknown
      try {
        runRelease({ ...ctx, runner }, { apply: true })
      } catch (err) {
        thrown = err
      }
      expect(thrown).toBeInstanceOf(Error)
      assertNoSecret(ctx.journal, ctx.config.projectKey, thrown)
      expect(ctx.journal.read(ctx.config.projectKey, "continuous", "release")?.value).toMatchObject({
        status: "failed",
        error: "adapter-unhealthy-receipt",
        rollbackPassed: false,
        rollbackStatus: "failed",
        rolledBackTo: null
      })
    }
  })

  it("triggers rollback and marks failed when deploy returns unhealthy, failed workflow, or invalid receipt identity", () => {
    for (const { deployResult, expectedCode } of [
      {
        deployResult: {
          targetId: TARGET_ID,
          deployedSha: TARGET_SHA,
          artifactSha256: TARGET_ARTIFACT,
          healthy: false,
          workflowPassed: true,
          rolloutState: "settled"
        },
        expectedCode: "adapter-unhealthy-receipt"
      },
      {
        deployResult: {
          targetId: TARGET_ID,
          deployedSha: TARGET_SHA,
          artifactSha256: TARGET_ARTIFACT,
          healthy: true,
          workflowPassed: false,
          rolloutState: "settled"
        },
        expectedCode: "adapter-unhealthy-receipt"
      },
      {
        deployResult: {
          targetId: "k3d-wrong/lawyerrag",
          deployedSha: TARGET_SHA,
          artifactSha256: TARGET_ARTIFACT,
          healthy: true,
          workflowPassed: true,
          rolloutState: "settled"
        },
        expectedCode: "adapter-deploy-invalid-receipt"
      },
      {
        deployResult: {
          targetId: TARGET_ID,
          deployedSha: TARGET_SHA,
          artifactSha256: NEXT_ARTIFACT,
          healthy: true,
          workflowPassed: true,
          rolloutState: "settled"
        },
        expectedCode: "adapter-deploy-invalid-receipt"
      },
      {
        deployResult: {
          targetId: TARGET_ID,
          deployedSha: TARGET_SHA,
          artifactSha256: TARGET_ARTIFACT,
          healthy: true,
          workflowPassed: true,
          rolloutState: "progressing"
        },
        expectedCode: "adapter-deploy-invalid-receipt"
      },
      {
        deployResult: {
          deployedSha: TARGET_SHA,
          healthy: true,
          workflowPassed: true
        },
        expectedCode: "adapter-deploy-invalid-receipt"
      }
    ]) {
      const ctx = setup()
      const ops: string[] = []
      const runner = vi.fn((_file, args) => {
        const op = String(args.at(-1))
        ops.push(op)
        if (op === "bootstrap") return JSON.stringify({ revision: LIVE_SHA, artifactSha256: LIVE_ARTIFACT })
        if (op === "prepare") {
          return JSON.stringify({
            targetId: TARGET_ID,
            revision: TARGET_SHA,
            artifactSha256: TARGET_ARTIFACT,
            staged: true
          })
        }
        if (op === "deploy") return JSON.stringify(deployResult)
        if (op === "rollback") {
          return JSON.stringify({
            targetId: TARGET_ID,
            deployedSha: LIVE_SHA,
            artifactSha256: LIVE_ARTIFACT,
            healthy: true,
            workflowPassed: true,
            rolloutState: "settled"
          })
        }
        throw new Error("unexpected op: " + op)
      })

      expect(() => runRelease({ ...ctx, runner }, { apply: true })).toThrow(/Release deploy failed/)
      expect(ops).toEqual(["bootstrap", "prepare", "bootstrap", "deploy", "rollback"])
      expect(ctx.journal.read(ctx.config.projectKey, "continuous", "release")?.value).toMatchObject({
        status: "failed",
        failedSha: TARGET_SHA,
        rolledBackTo: LIVE_SHA,
        rollbackPassed: true,
        rollbackStatus: "passed",
        error: expectedCode
      })
      expect(runRelease({ ...ctx, runner }, { apply: true })).toMatchObject({
        action: "release-held",
        failedSha: TARGET_SHA
      })
    }
  })

  it("rejects rollback receipts with missing or wrong targetId, artifactSha256, or rolloutState", () => {
    for (const badRollback of [
      {
        targetId: "k3d-wrong/lawyerrag",
        deployedSha: LIVE_SHA,
        artifactSha256: LIVE_ARTIFACT,
        healthy: true,
        workflowPassed: true,
        rolloutState: "settled"
      },
      {
        targetId: TARGET_ID,
        deployedSha: LIVE_SHA,
        artifactSha256: TARGET_ARTIFACT,
        healthy: true,
        workflowPassed: true,
        rolloutState: "settled"
      },
      {
        targetId: TARGET_ID,
        deployedSha: LIVE_SHA,
        artifactSha256: LIVE_ARTIFACT,
        healthy: true,
        workflowPassed: true,
        rolloutState: "unknown"
      },
      {
        deployedSha: LIVE_SHA,
        healthy: true,
        workflowPassed: true
      }
    ]) {
      const ctx = setup()
      const runner = vi.fn((_file, args) => {
        const op = String(args.at(-1))
        if (op === "bootstrap") return JSON.stringify({ revision: LIVE_SHA, artifactSha256: LIVE_ARTIFACT })
        if (op === "prepare") {
          return JSON.stringify({
            targetId: TARGET_ID,
            revision: TARGET_SHA,
            artifactSha256: TARGET_ARTIFACT,
            staged: true
          })
        }
        if (op === "deploy") {
          throw Object.assign(new Error("Command failed"), { status: 1, stderr: "deploy failed" })
        }
        if (op === "rollback") return JSON.stringify(badRollback)
        throw new Error("unexpected op: " + op)
      })

      expect(() => runRelease({ ...ctx, runner }, { apply: true })).toThrow(/adapter-rollback-failed/)
      expect(ctx.journal.read(ctx.config.projectKey, "continuous", "release")?.value).toMatchObject({
        status: "failed",
        failedSha: TARGET_SHA,
        rolledBackTo: null,
        rollbackPassed: false,
        rollbackStatus: "failed"
      })
    }
  })

  it("records rollbackStatus busy and rolledBackTo null when rollback hits BlockingIOError", () => {
    const ctx = setup()
    const runner = vi.fn((_file, args) => {
      const op = String(args.at(-1))
      if (op === "bootstrap") return JSON.stringify({ revision: LIVE_SHA, artifactSha256: LIVE_ARTIFACT })
      if (op === "prepare") {
        return JSON.stringify({
          targetId: TARGET_ID,
          revision: TARGET_SHA,
          artifactSha256: TARGET_ARTIFACT,
          staged: true
        })
      }
      if (op === "deploy") {
        throw Object.assign(new Error("Command failed"), { status: 1, stderr: "deploy failed" })
      }
      if (op === "rollback") {
        throw Object.assign(new Error("Command failed"), {
          status: 1,
          stderr: "Autonomous release adapter: BlockingIOError: operation failed; inspect private logs"
        })
      }
      throw new Error("unexpected op: " + op)
    })

    expect(() => runRelease({ ...ctx, runner }, { apply: true })).toThrow(/adapter-rollback-busy/)
    expect(ctx.journal.read(ctx.config.projectKey, "continuous", "release")?.value).toMatchObject({
      status: "failed",
      failedSha: TARGET_SHA,
      rolledBackTo: null,
      rollbackPassed: false,
      rollbackStatus: "busy",
      error: "adapter-deploy-failed"
    })
  })

  it("stops before deploy if control becomes paused/frozen or main/baseline drifts during prepare", () => {
    // 1. Control paused/frozen during prepare
    for (const mode of ["paused", "frozen"] as const) {
      const ctx = setup()
      const ops: string[] = []
      const runner = vi.fn((_file, args) => {
        const op = String(args.at(-1))
        ops.push(op)
        if (op === "bootstrap") return JSON.stringify({ revision: LIVE_SHA, artifactSha256: LIVE_ARTIFACT })
        if (op === "prepare") {
          const lease = ctx.journal.acquire(ctx.config.projectKey, 30_000)!
          ctx.engine.setControl(lease, mode, "operator " + mode)
          ctx.journal.release(lease)
          return JSON.stringify({
            targetId: TARGET_ID,
            revision: TARGET_SHA,
            artifactSha256: TARGET_ARTIFACT,
            staged: true
          })
        }
        throw new Error("unexpected op: " + op)
      })

      expect(runRelease({ ...ctx, runner }, { apply: true })).toEqual({ action: mode })
      expect(ops).toEqual(["bootstrap", "prepare", "bootstrap"])
      expect(ctx.journal.read(ctx.config.projectKey, "continuous", "release")?.value).toMatchObject({
        status: "deferred",
        reason: "control-changed-before-deploy"
      })
    }

    // 1b. Control flipped to frozen during second bootstrap blocks deploy
    {
      const ctx = setup()
      const ops: string[] = []
      let bootstrapCalls = 0
      const runner = vi.fn((_file, args) => {
        const op = String(args.at(-1))
        ops.push(op)
        if (op === "bootstrap") {
          bootstrapCalls += 1
          if (bootstrapCalls === 2) {
            const lease = ctx.journal.acquire(ctx.config.projectKey, 30_000)!
            ctx.engine.setControl(lease, "frozen", "operator freeze during bootstrap")
            ctx.journal.release(lease)
          }
          return JSON.stringify({ revision: LIVE_SHA, artifactSha256: LIVE_ARTIFACT })
        }
        if (op === "prepare") {
          return JSON.stringify({
            targetId: TARGET_ID,
            revision: TARGET_SHA,
            artifactSha256: TARGET_ARTIFACT,
            staged: true
          })
        }
        throw new Error("unexpected op: " + op)
      })

      expect(runRelease({ ...ctx, runner }, { apply: true })).toEqual({ action: "frozen" })
      expect(ops).toEqual(["bootstrap", "prepare", "bootstrap"])
      expect(ctx.journal.read(ctx.config.projectKey, "continuous", "release")?.value).toMatchObject({
        status: "deferred",
        reason: "control-changed-before-deploy"
      })
    }

    // 1c. Deadline expiring during second bootstrap blocks deploy
    {
      const ctx = setup({ deadlineOffsetMs: 60_000 })
      const ops: string[] = []
      let bootstrapCalls = 0
      const runner = vi.fn((_file, args) => {
        const op = String(args.at(-1))
        ops.push(op)
        if (op === "bootstrap") {
          bootstrapCalls += 1
          if (bootstrapCalls === 2) {
            ctx.engine.policy.deadline = Date.now() - 1
          }
          return JSON.stringify({ revision: LIVE_SHA, artifactSha256: LIVE_ARTIFACT })
        }
        if (op === "prepare") {
          return JSON.stringify({
            targetId: TARGET_ID,
            revision: TARGET_SHA,
            artifactSha256: TARGET_ARTIFACT,
            staged: true
          })
        }
        throw new Error("unexpected op: " + op)
      })

      expect(runRelease({ ...ctx, runner }, { apply: true })).toEqual({ action: "deadline" })
      expect(ops).toEqual(["bootstrap", "prepare", "bootstrap"])
      expect(ctx.journal.read(ctx.config.projectKey, "continuous", "release")?.value).toMatchObject({
        status: "deferred",
        reason: "control-changed-before-deploy"
      })
    }

    // 2. origin/main drifts during prepare
    {
      const ctx = setup()
      const ops: string[] = []
      let mainTip = TARGET_SHA
      ctx.readMainFn.mockImplementation(() => mainTip)
      const runner = vi.fn((_file, args) => {
        const op = String(args.at(-1))
        ops.push(op)
        if (op === "bootstrap") return JSON.stringify({ revision: LIVE_SHA, artifactSha256: LIVE_ARTIFACT })
        if (op === "prepare") {
          mainTip = NEXT_SHA
          return JSON.stringify({
            targetId: TARGET_ID,
            revision: TARGET_SHA,
            artifactSha256: TARGET_ARTIFACT,
            staged: true
          })
        }
        throw new Error("unexpected op: " + op)
      })

      expect(runRelease({ ...ctx, runner }, { apply: true })).toEqual({
        action: "deferred",
        reason: "source-changed-before-deploy",
        targetSha: TARGET_SHA,
        liveSha: LIVE_SHA
      })
      expect(ops).toEqual(["bootstrap", "prepare"])
      expect(ctx.journal.read(ctx.config.projectKey, "continuous", "release")?.value).toMatchObject({
        status: "deferred",
        reason: "source-changed-before-deploy"
      })
    }

    // 3. Live baseline drifts during prepare
    {
      const ctx = setup()
      const ops: string[] = []
      let bootstrapCalls = 0
      const runner = vi.fn((_file, args) => {
        const op = String(args.at(-1))
        ops.push(op)
        if (op === "bootstrap") {
          bootstrapCalls += 1
          return bootstrapCalls === 1
            ? JSON.stringify({ revision: LIVE_SHA, artifactSha256: LIVE_ARTIFACT })
            : JSON.stringify({ revision: NEXT_SHA, artifactSha256: NEXT_ARTIFACT })
        }
        if (op === "prepare") {
          return JSON.stringify({
            targetId: TARGET_ID,
            revision: TARGET_SHA,
            artifactSha256: TARGET_ARTIFACT,
            staged: true
          })
        }
        throw new Error("unexpected op: " + op)
      })

      expect(runRelease({ ...ctx, runner }, { apply: true })).toEqual({
        action: "deferred",
        reason: "baseline-changed-before-deploy",
        targetSha: TARGET_SHA,
        liveSha: LIVE_SHA
      })
      expect(ops).toEqual(["bootstrap", "prepare", "bootstrap"])
      expect(ctx.journal.read(ctx.config.projectKey, "continuous", "release")?.value).toMatchObject({
        status: "deferred",
        reason: "baseline-changed-before-deploy"
      })
    }
  })

  it("fences concurrent journal writes with stale-release-attempt without clobbering newer record", () => {
    const ctx = setup()
    const ops: string[] = []
    const runner = vi.fn((_file, args) => {
      const op = String(args.at(-1))
      ops.push(op)
      if (op === "bootstrap") return JSON.stringify({ revision: LIVE_SHA, artifactSha256: LIVE_ARTIFACT })
      if (op === "prepare") {
        // Simulate a concurrent release attempt superseding the journal record during prepare.
        const lease = ctx.journal.acquire(ctx.config.projectKey, 30_000)!
        ctx.journal.transaction(lease, () => {
          const cur = ctx.journal.read(ctx.config.projectKey, "continuous", "release")!
          ctx.journal.write(
            "continuous",
            "release",
            {
              status: "deployed",
              liveSha: NEXT_SHA,
              deployedSha: NEXT_SHA,
              targetSha: NEXT_SHA,
              attemptId: "newer-attempt",
              updatedAt: Date.now()
            },
            cur.version
          )
        })
        ctx.journal.release(lease)
        return JSON.stringify({
          targetId: TARGET_ID,
          revision: TARGET_SHA,
          artifactSha256: TARGET_ARTIFACT,
          staged: true
        })
      }
      throw new Error("unexpected op: " + op)
    })

    expect(() => runRelease({ ...ctx, runner }, { apply: true })).toThrow("stale-release-attempt")
    expect(ops).toEqual(["bootstrap", "prepare", "bootstrap"])
    expect(ctx.journal.read(ctx.config.projectKey, "continuous", "release")?.value).toMatchObject({
      status: "deployed",
      deployedSha: NEXT_SHA,
      attemptId: "newer-attempt"
    })
    assertLeaseFree(ctx.journal, ctx.config.projectKey)
  })

  it("aborts with stale-release-attempt before running rollback if superseded during deploy", () => {
    const ctx = setup()
    const ops: string[] = []
    const runner = vi.fn((_file, args) => {
      const op = String(args.at(-1))
      ops.push(op)
      if (op === "bootstrap") return JSON.stringify({ revision: LIVE_SHA, artifactSha256: LIVE_ARTIFACT })
      if (op === "prepare") {
        return JSON.stringify({
          targetId: TARGET_ID,
          revision: TARGET_SHA,
          artifactSha256: TARGET_ARTIFACT,
          staged: true
        })
      }
      if (op === "deploy") {
        const lease = ctx.journal.acquire(ctx.config.projectKey, 30_000)!
        ctx.journal.transaction(lease, () => {
          const cur = ctx.journal.read(ctx.config.projectKey, "continuous", "release")!
          ctx.journal.write(
            "continuous",
            "release",
            {
              status: "deployed",
              liveSha: TARGET_SHA,
              deployedSha: TARGET_SHA,
              targetSha: TARGET_SHA,
              attemptId: "newer-deploy",
              updatedAt: Date.now()
            },
            cur.version
          )
        })
        ctx.journal.release(lease)
        throw Object.assign(new Error("Command failed"), { status: 1, stderr: "timeout" })
      }
      throw new Error("unexpected op: " + op)
    })

    expect(() => runRelease({ ...ctx, runner }, { apply: true })).toThrow("stale-release-attempt")
    expect(ops).toEqual(["bootstrap", "prepare", "bootstrap", "deploy"])
    expect(ctx.journal.read(ctx.config.projectKey, "continuous", "release")?.value).toMatchObject({
      status: "deployed",
      deployedSha: TARGET_SHA,
      attemptId: "newer-deploy"
    })
    assertLeaseFree(ctx.journal, ctx.config.projectKey)
  })

  it("sanitizes initial assertNativeStopped errors and legacy non-allowlisted release-held errors", () => {
    const secret = "LEAK_TEST_TOKEN_112233"
    {
      const ctx = setup()
      ctx.assertNativeStopped.mockImplementation(() => {
        throw new Error(`native error ${secret}`)
      })
      const runner = vi.fn()
      expect(() => runRelease({ ...ctx, runner }, { apply: false })).toThrow("native-handoff-active")
      expect(runner).not.toHaveBeenCalled()
    }
    {
      const ctx = setup()
      const lease = ctx.journal.acquire(ctx.config.projectKey, 30_000)!
      ctx.journal.transaction(lease, () => {
        ctx.journal.write(
          "continuous",
          "release",
          {
            status: "failed",
            failedSha: TARGET_SHA,
            liveSha: LIVE_SHA,
            targetSha: TARGET_SHA,
            error: `legacy raw error ${secret}`,
            updatedAt: Date.now()
          },
          0
        )
      })
      ctx.journal.release(lease)
      const runner = vi.fn(() => JSON.stringify({ revision: LIVE_SHA, artifactSha256: LIVE_ARTIFACT }))
      const res = runRelease({ ...ctx, runner }, { apply: false })
      expect(res).toEqual({
        action: "release-held",
        reason: "previous-release-failed",
        failedSha: TARGET_SHA,
        liveSha: LIVE_SHA,
        error: "previous-release-failed"
      })
      expect(JSON.stringify(res)).not.toContain(secret)
    }
  })

  it("stops before running adapter when control mode is paused or frozen or deadline passed", () => {
    for (const mode of ["paused", "frozen"] as const) {
      const ctx = setup()
      const lease = ctx.journal.acquire(ctx.config.projectKey, 30_000)!
      ctx.engine.setControl(lease, mode, "operator " + mode)
      ctx.journal.release(lease)
      const runner = vi.fn()

      expect(runRelease({ ...ctx, runner }, { apply: true })).toEqual({ action: mode })
      expect(runner).not.toHaveBeenCalled()
      expect(ctx.assertNativeStopped).not.toHaveBeenCalled()
    }

    const expired = setup({ deadlineOffsetMs: -1_000 })
    const runner = vi.fn()
    expect(runRelease({ ...expired, runner }, { apply: true })).toEqual({ action: "deadline" })
    expect(runner).not.toHaveBeenCalled()
  })

  it("requires explicit release, deploy, and autoRelease flags and handles rollbackOnFailure=false and prepare failure", () => {
    for (const mutate of [
      (ctx: ReturnType<typeof setup>) => {
        ctx.config.continuous.delivery.release = false
      },
      (ctx: ReturnType<typeof setup>) => {
        ctx.config.continuous.delivery.deploy = false
      },
      (ctx: ReturnType<typeof setup>) => {
        ctx.profile.promotionPolicy.autoRelease = false
      }
    ]) {
      const ctx = setup()
      mutate(ctx)
      const runner = vi.fn()
      expect(() => runRelease({ ...ctx, runner }, { apply: true })).toThrow(/authority/)
      expect(runner).not.toHaveBeenCalled()
    }

    const noRollback = setup({ adapterOverrides: { rollbackOnFailure: false } })
    const ops: string[] = []
    const noRollbackRunner = vi.fn((_file, args) => {
      const op = String(args.at(-1))
      ops.push(op)
      if (op === "bootstrap") return JSON.stringify({ revision: LIVE_SHA, artifactSha256: LIVE_ARTIFACT })
      if (op === "prepare") {
        return JSON.stringify({
          targetId: TARGET_ID,
          revision: TARGET_SHA,
          artifactSha256: TARGET_ARTIFACT,
          staged: true
        })
      }
      if (op === "deploy") {
        throw Object.assign(new Error("Command failed"), {
          status: 1,
          stderr: "deploy boom\u0007 " + "x".repeat(600)
        })
      }
      throw new Error("unexpected op: " + op)
    })
    expect(() => runRelease({ ...noRollback, runner: noRollbackRunner }, { apply: true })).toThrow(/rollback disabled/)
    expect(ops).toEqual(["bootstrap", "prepare", "bootstrap", "deploy"])
    const failedState = noRollback.journal.read(noRollback.config.projectKey, "continuous", "release")?.value as {
      status: string
      rolledBackTo: string | null
      rollbackPassed: boolean | null
      rollbackStatus: string
      error: string
    }
    expect(failedState).toMatchObject({
      status: "failed",
      rolledBackTo: null,
      rollbackPassed: null,
      rollbackStatus: "skipped",
      error: "adapter-deploy-failed"
    })
    expect(failedState.error.length).toBeLessThanOrEqual(500)
    expect([...failedState.error].some((ch) => ch.charCodeAt(0) <= 31 || ch.charCodeAt(0) === 127)).toBe(false)

    const prepFail = setup()
    const prepFailRunner = vi.fn((_file, args) => {
      const op = String(args.at(-1))
      if (op === "bootstrap") return JSON.stringify({ revision: LIVE_SHA, artifactSha256: LIVE_ARTIFACT })
      if (op === "prepare") {
        throw Object.assign(new Error("Command failed"), {
          status: 1,
          stderr: "Autonomous release adapter: RuntimeError: staging workflow failed"
        })
      }
      throw new Error("unexpected op: " + op)
    })
    expect(() => runRelease({ ...prepFail, runner: prepFailRunner }, { apply: true })).toThrow(/Release prepare failed/)
    expect(prepFail.journal.read(prepFail.config.projectKey, "continuous", "release")?.value).toMatchObject({
      status: "failed",
      failedSha: TARGET_SHA,
      liveSha: LIVE_SHA,
      error: "adapter-prepare-failed"
    })
    expect(
      readEvents(prepFail.journal, prepFail.config.projectKey).some((e) => e.kind === "release.prepare-failed")
    ).toBe(true)
  })
})
