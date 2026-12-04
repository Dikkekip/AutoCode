import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  captureT3Source,
  collectT3DiffContext,
  digest,
  doctorT3Project,
  extractWorkerJson,
  initT3Project,
  resolveT3Personas,
  T3Journal,
  T3TurnDriver,
  T3WorkflowEngine,
  validateWorkerEnvelope
} from "@autocode/t3-runtime"
import { afterEach, describe, expect, it } from "vitest"

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function privateTempDir(prefix: string): string {
  // Use /tmp directly so ancestor checks stay deterministic even under group-writable TMPDIR.
  const dir = mkdtempSync(join("/tmp", prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function git(repo: string, args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "AutoCode Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "AutoCode Test",
      GIT_COMMITTER_EMAIL: "test@example.com"
    }
  }).trim()
}

function createSampleRepo(): string {
  const repo = privateTempDir("autocode-t3-repo-")
  git(repo, ["init", "-b", "main"])
  writeFileSync(
    join(repo, "package.json"),
    JSON.stringify({ name: "sample-app", type: "module", scripts: { test: "node --test test.mjs" } }, null, 2)
  )
  writeFileSync(join(repo, "math.mjs"), "export function add(a, b) {\n  return a - b\n}\n")
  writeFileSync(
    join(repo, "test.mjs"),
    'import assert from "node:assert/strict"\nimport test from "node:test"\nimport { add } from "./math.mjs"\ntest("add", () => { assert.equal(add(2, 3), 5) })\n'
  )
  writeFileSync(join(repo, "README.md"), "# Sample App\n")
  git(repo, ["add", "."])
  git(repo, ["commit", "-m", "Initial buggy commit"])
  return repo
}

function createDriverFixture(repo: string) {
  const stateDir = privateTempDir("autocode-t3-state-")
  const init = initT3Project({
    projectKey: "sample-app",
    repository: repo,
    stateDir,
    parentThreadId: "thread-parent-1",
    projectId: "proj-1",
    goal: "Fix arithmetic correctness bugs with unit tests",
    primaryRoute: { providerInstanceId: "codex", model: "gpt-6.2-sol", options: {} },
    reviewRoute: { providerInstanceId: "antigravity", model: "claude-opus-5-5", options: {} },
    maxAdmitted: 2,
    maxDispatches: 20,
    estimatedTokenBudget: 60_000,
    maxRepairs: 2,
    maxInvalidRetries: 2
  })
  const config = JSON.parse(readFileSync(init.configPath, "utf8"))
  const profile = JSON.parse(readFileSync(init.profilePath, "utf8"))
  const journal = new T3Journal(init.journalPath)
  cleanups.push(() => journal.close())
  const engine = new T3WorkflowEngine(journal, config.policy, resolveT3Personas(profile))
  const driver = new T3TurnDriver(engine, config.coordinator)
  const lease = journal.acquire("sample-app", 300_000)!
  const skillContent = readFileSync(init.skillFile, "utf8")
  const skill = { content: skillContent, digest: createHash("sha256").update(skillContent).digest("hex") }
  return { init, config, journal, engine, driver, lease, skill }
}

function parseBriefBinding(taskMessage: string): Record<string, string> {
  const match = /Binding: (\{[^\n]+\})\s*$/.exec(taskMessage)
  if (!match) throw new Error("Missing Binding trailer in dispatch message")
  return JSON.parse(match[1]!) as Record<string, string>
}

describe("envelope extraction and validation", () => {
  it("extracts raw JSON, fenced JSON, and trailing JSON after prose while rejecting ambiguous output", () => {
    const payload = { assignmentId: "a1", result: { ok: true } }
    expect(extractWorkerJson(JSON.stringify(payload))).toEqual(payload)
    expect(extractWorkerJson(`Here is the result:\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``)).toEqual(payload)
    expect(extractWorkerJson(`All checks complete.\n\n${JSON.stringify(payload)}`)).toEqual(payload)
    expect(() =>
      extractWorkerJson(`\`\`\`json\n{"assignmentId":"a1"}\n\`\`\`\n\`\`\`json\n{"assignmentId":"a2"}\n\`\`\``)
    ).toThrow("ambiguous")
  })

  it("returns structured failure codes instead of throwing on promptDigest mismatch", () => {
    const expected = {
      assignmentId: "a1",
      role: "verification",
      revision: "a".repeat(40),
      personaDigest: "b".repeat(64),
      promptDigest: "c".repeat(64),
      sourceManifestDigest: "d".repeat(64)
    }
    const res = validateWorkerEnvelope(
      JSON.stringify({ ...expected, promptDigest: "e".repeat(64), result: { analysis: "ok" } }),
      expected
    )
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.code).toBe("binding_mismatch")
      expect(res.mismatchField).toBe("promptDigest")
    }
  })
})

describe("T3TurnDriver end-to-end autonomous coding framework", () => {
  it("handles malformed/mismatched worker output via invalid-result disposition and bounded retry", async () => {
    const repo = createSampleRepo()
    const { driver, engine, lease, skill } = createDriverFixture(repo)
    const source = captureT3Source(repo)

    const plan1 = driver.planTurn(lease, { source, skill, maxParallel: 1 })
    expect(plan1.dispatches).toHaveLength(1)
    const first = plan1.dispatches[0]!
    const binding1 = parseBriefBinding(String(first.arguments.task))

    driver.confirmDispatch(lease, first.workflowId, first.assignmentId, {
      taskId: "task-bad-1",
      providerInstanceId: first.providerInstanceId,
      model: first.model,
      status: "running",
      options: []
    })

    // Worker returns wrong promptDigest (exact Cycle 2 failure mode!)
    const badCompletion = await driver.completeTurn(lease, {
      workflowId: first.workflowId,
      assignmentId: first.assignmentId,
      wakeId: "wake-bad-1",
      taskReceipt: {
        taskId: "task-bad-1",
        providerInstanceId: first.providerInstanceId,
        model: first.model,
        status: "completed",
        workState: "result_available",
        hasPendingChildRuns: false,
        hasPendingQuestion: false,
        latestTerminalRunId: "run-bad-1",
        latestTerminalStatus: "completed",
        summary: JSON.stringify({
          ...binding1,
          promptDigest: "0".repeat(64),
          result: { noOp: "nothing", inspectedPaths: ["math.mjs"] }
        })
      }
    })
    expect(badCompletion.outcome).toBe("invalid_result")
    expect(badCompletion.rejection?.code).toBe("binding_mismatch")
    expect(badCompletion.rejection?.retriesRemaining).toBe(1)

    // Workflow is NOT wedged: next planTurn dispatches a fresh retry with previousInvalidAttempt in brief!
    const explanation = driver.explainWorkflow("sample-app", first.workflowId)
    expect((explanation.rejectedAttempts as unknown[]).length).toBe(1)

    const plan2 = driver.planTurn(lease, { source, skill, maxParallel: 1, skipResearch: true })
    const retry = plan2.dispatches.find((d) => d.workflowId === first.workflowId)
    expect(retry).toBeDefined()
    expect(retry!.assignmentId).not.toBe(first.assignmentId)
    const briefMatch = /Brief: "([^"]+)"/.exec(String(retry!.arguments.task))
    expect(readFileSync(briefMatch![1]!, "utf8")).toContain("previousInvalidAttempt")
    expect(readFileSync(briefMatch![1]!, "utf8")).toContain("promptDigest")

    driver.confirmDispatch(lease, retry!.workflowId, retry!.assignmentId, {
      taskId: "task-good-2",
      providerInstanceId: retry!.providerInstanceId,
      model: retry!.model,
      status: "running",
      options: []
    })
    const binding2 = parseBriefBinding(String(retry!.arguments.task))
    // Worker returns fenced markdown JSON — accepted cleanly!
    const okCompletion = await driver.completeTurn(lease, {
      workflowId: retry!.workflowId,
      assignmentId: retry!.assignmentId,
      wakeId: "wake-good-2",
      taskReceipt: {
        taskId: "task-good-2",
        providerInstanceId: retry!.providerInstanceId,
        model: retry!.model,
        status: "completed",
        workState: "result_available",
        hasPendingChildRuns: false,
        hasPendingQuestion: false,
        latestTerminalRunId: "run-good-2",
        latestTerminalStatus: "completed",
        summary: `Here is my response:\n\`\`\`json\n${JSON.stringify({
          ...binding2,
          result: { noOp: "Verified clean", inspectedPaths: ["math.mjs"] }
        })}\n\`\`\``
      }
    })
    expect(okCompletion.outcome).toBe("applied")
    expect(okCompletion.phase).toBe("no-op")
    expect(engine.get("sample-app", first.workflowId).value.invalidAttempts).toBe(0)
  })

  it("runs a complete cross-model cycle: intake -> implementation -> failing command verify -> repair -> passing verify -> independent review -> release -> PR -> Done", async () => {
    const repo = createSampleRepo()
    const { init, config, driver, engine, lease, skill } = createDriverFixture(repo)
    const source = captureT3Source(repo)

    // Doctor passes on initialized repo
    const doctor = doctorT3Project(init.configPath)
    expect(doctor.healthy).toBe(true)

    // Direct operator intake straight into To Do (autoAdmit: true)
    const wfId = digest({ task: "fix-add" })
    const wf = engine.intakeProposal(
      lease,
      wfId,
      {
        title: "Fix add() implementation",
        problem: "math.mjs subtracts instead of adding",
        goal: config.policy.goal,
        lane: "app-core",
        scope: ["math.mjs"],
        inspectedPaths: ["math.mjs", "test.mjs"],
        acceptance: ["add(2, 3) returns 5 and node --test passes"],
        dependencies: [],
        risk: "low",
        estimatedTokens: 4000
      },
      source,
      { autoAdmit: true, sourceKind: "issue", externalKey: "ISSUE-42" }
    )
    expect(wf.phase).toBe("implementation")
    expect(wf.board).toBe("To Do")

    // Delivery-first priority: implementation dispatches ahead of research when maxParallel=1!
    const implPlan = driver.planTurn(lease, { source, skill, maxParallel: 1 })
    expect(implPlan.dispatches).toHaveLength(1)
    const impl = implPlan.dispatches[0]!
    expect(impl.workflowId).toBe(wfId)
    expect(impl.role).toBe("implementation")
    expect(impl.providerInstanceId).toBe("codex")
    expect(impl.arguments.isolation).toBe("worktree")

    driver.confirmDispatch(lease, wfId, impl.assignmentId, {
      taskId: "task-impl-1",
      childThreadId: "thread-impl-1",
      providerInstanceId: impl.providerInstanceId,
      model: impl.model,
      status: "running",
      options: []
    })

    // Attempt 1: Coder commits a STILL-BUGGY change in an isolated git worktree
    const wt1 = privateTempDir("autocode-t3-wt1-")
    git(repo, ["worktree", "add", "--detach", wt1, source.revision])
    cleanups.push(() => {
      try {
        git(repo, ["worktree", "remove", "--force", wt1])
      } catch {
        // Already removed.
      }
    })
    writeFileSync(join(wt1, "math.mjs"), "export function add(a, b) {\n  return a * b\n}\n")
    git(wt1, ["add", "math.mjs"])
    git(wt1, ["commit", "-m", "Wrong fix (multiplies)"])
    const badSha = git(wt1, ["rev-parse", "HEAD"])

    const impl1Done = await driver.completeTurn(lease, {
      workflowId: wfId,
      assignmentId: impl.assignmentId,
      wakeId: "wake-impl-1",
      childWorktreePath: wt1,
      taskReceipt: {
        taskId: "task-impl-1",
        providerInstanceId: impl.providerInstanceId,
        model: impl.model,
        status: "completed",
        workState: "result_available",
        hasPendingChildRuns: false,
        hasPendingQuestion: false,
        latestTerminalRunId: "run-impl-1",
        latestTerminalStatus: "completed",
        summary: JSON.stringify({ ...parseBriefBinding(String(impl.arguments.task)), result: { revision: badSha } })
      }
    })
    expect(impl1Done.outcome).toBe("applied")
    expect(impl1Done.phase).toBe("verification")

    // Verification dispatches on reviewRoute (antigravity/claude-opus-5-5) and runs real command verifier -> FAILS -> repair!
    const ver1Plan = driver.planTurn(lease, { source, skill, maxParallel: 1, skipResearch: true })
    const ver1 = ver1Plan.dispatches[0]!
    expect(ver1.role).toBe("verification")
    expect(ver1.providerInstanceId).toBe("antigravity")
    expect(ver1.model).toBe("claude-opus-5-5")

    driver.confirmDispatch(lease, wfId, ver1.assignmentId, {
      taskId: "task-ver-1",
      providerInstanceId: ver1.providerInstanceId,
      model: ver1.model,
      status: "running",
      options: []
    })

    const ver1Done = await driver.completeTurn(lease, {
      workflowId: wfId,
      assignmentId: ver1.assignmentId,
      wakeId: "wake-ver-1",
      verifier: config.verifier,
      privateVerifierRoot: init.privateVerifierRoot,
      taskReceipt: {
        taskId: "task-ver-1",
        providerInstanceId: ver1.providerInstanceId,
        model: ver1.model,
        status: "completed",
        workState: "result_available",
        hasPendingChildRuns: false,
        hasPendingQuestion: false,
        latestTerminalRunId: "run-ver-1",
        latestTerminalStatus: "completed",
        summary: JSON.stringify({
          ...parseBriefBinding(String(ver1.arguments.task)),
          result: { analysis: "Checking math.mjs test suite" }
        })
      }
    })
    expect(ver1Done.outcome).toBe("applied")
    expect(ver1Done.verification?.passed).toBe(false)
    expect(ver1Done.verification?.isolation).toBe("exported-command")
    expect(ver1Done.verification?.commands?.[0]?.exitCode).not.toBe(0)
    expect(ver1Done.phase).toBe("implementation") // Auto-routed back to repair!

    // Repair attempt 2: Coder fixes math.mjs properly
    const impl2Plan = driver.planTurn(lease, { source, skill, maxParallel: 1, skipResearch: true })
    const impl2 = impl2Plan.dispatches[0]!
    expect(impl2.role).toBe("implementation")
    driver.confirmDispatch(lease, wfId, impl2.assignmentId, {
      taskId: "task-impl-2",
      providerInstanceId: impl2.providerInstanceId,
      model: impl2.model,
      status: "running",
      options: []
    })

    writeFileSync(join(wt1, "math.mjs"), "export function add(a, b) {\n  return a + b\n}\n")
    git(wt1, ["add", "math.mjs"])
    git(wt1, ["commit", "-m", "Fix add to sum a + b"])
    const goodSha = git(wt1, ["rev-parse", "HEAD"])

    const impl2Done = await driver.completeTurn(lease, {
      workflowId: wfId,
      assignmentId: impl2.assignmentId,
      wakeId: "wake-impl-2",
      childWorktreePath: wt1,
      taskReceipt: {
        taskId: "task-impl-2",
        providerInstanceId: impl2.providerInstanceId,
        model: impl2.model,
        status: "completed",
        workState: "result_available",
        hasPendingChildRuns: false,
        hasPendingQuestion: false,
        latestTerminalRunId: "run-impl-2",
        latestTerminalStatus: "completed",
        summary: JSON.stringify({ ...parseBriefBinding(String(impl2.arguments.task)), result: { revision: goodSha } })
      }
    })
    expect(impl2Done.phase).toBe("verification")

    // Verification 2 passes!
    const ver2 = driver.planTurn(lease, { source, skill, maxParallel: 1, skipResearch: true }).dispatches[0]!
    driver.confirmDispatch(lease, wfId, ver2.assignmentId, {
      taskId: "task-ver-2",
      providerInstanceId: ver2.providerInstanceId,
      model: ver2.model,
      status: "running",
      options: []
    })
    const ver2Done = await driver.completeTurn(lease, {
      workflowId: wfId,
      assignmentId: ver2.assignmentId,
      wakeId: "wake-ver-2",
      verifier: config.verifier,
      privateVerifierRoot: init.privateVerifierRoot,
      taskReceipt: {
        taskId: "task-ver-2",
        providerInstanceId: ver2.providerInstanceId,
        model: ver2.model,
        status: "completed",
        workState: "result_available",
        hasPendingChildRuns: false,
        hasPendingQuestion: false,
        latestTerminalRunId: "run-ver-2",
        latestTerminalStatus: "completed",
        summary: JSON.stringify({
          ...parseBriefBinding(String(ver2.arguments.task)),
          result: { analysis: "Verified repaired commit" }
        })
      }
    })
    expect(ver2Done.verification?.passed).toBe(true)
    expect(ver2Done.phase).toBe("review")

    // Independent review on cross-provider model receives exact diff context!
    const rev = driver.planTurn(lease, { source, skill, maxParallel: 1, skipResearch: true }).dispatches[0]!
    expect(rev.role).toBe("review")
    expect(rev.providerInstanceId).toBe("antigravity")
    const revBriefPath = /Brief: "([^"]+)"/.exec(String(rev.arguments.task))![1]!
    expect(readFileSync(revBriefPath, "utf8")).toContain("diffContext")
    expect(readFileSync(revBriefPath, "utf8")).toContain("return a + b")

    driver.confirmDispatch(lease, wfId, rev.assignmentId, {
      taskId: "task-rev-1",
      providerInstanceId: rev.providerInstanceId,
      model: rev.model,
      status: "running",
      options: []
    })
    const revDone = await driver.completeTurn(lease, {
      workflowId: wfId,
      assignmentId: rev.assignmentId,
      wakeId: "wake-rev-1",
      taskReceipt: {
        taskId: "task-rev-1",
        providerInstanceId: rev.providerInstanceId,
        model: rev.model,
        status: "completed",
        workState: "result_available",
        hasPendingChildRuns: false,
        hasPendingQuestion: false,
        latestTerminalRunId: "run-rev-1",
        latestTerminalStatus: "completed",
        summary: JSON.stringify({
          ...parseBriefBinding(String(rev.arguments.task)),
          result: {
            revision: goodSha,
            accepted: true,
            findings: [],
            criteria: [
              {
                criterion: "add(2, 3) returns 5 and node --test passes",
                passed: true,
                evidence: "math.mjs returns a + b and command verifier passed"
              }
            ]
          }
        })
      }
    })
    expect(revDone.phase).toBe("release")

    // Release check -> PR approved -> PR linkage -> Closure -> Done!
    const rel = driver.planTurn(lease, { source, skill, maxParallel: 1, skipResearch: true }).dispatches[0]!
    driver.confirmDispatch(lease, wfId, rel.assignmentId, {
      taskId: "task-rel-1",
      providerInstanceId: rel.providerInstanceId,
      model: rel.model,
      status: "running",
      options: []
    })
    const relDone = await driver.completeTurn(lease, {
      workflowId: wfId,
      assignmentId: rel.assignmentId,
      wakeId: "wake-rel-1",
      childWorktreePath: wt1,
      taskReceipt: {
        taskId: "task-rel-1",
        providerInstanceId: rel.providerInstanceId,
        model: rel.model,
        status: "completed",
        workState: "result_available",
        hasPendingChildRuns: false,
        hasPendingQuestion: false,
        latestTerminalRunId: "run-rel-1",
        latestTerminalStatus: "completed",
        summary: JSON.stringify({ ...parseBriefBinding(String(rel.arguments.task)), result: { ready: true } })
      }
    })
    expect(relDone.phase).toBe("ready")
    expect(relDone.board).toBe("PR approved")

    const withPr = engine.recordPullRequest(lease, wfId, {
      url: "https://github.com/example/sample-app/pull/7",
      number: 7,
      branch: "fix/add",
      headSha: goodSha,
      state: "open",
      ciStatus: "passed",
      linkedAt: Date.now()
    })
    expect(withPr.pullRequest?.number).toBe(7)

    engine.recordClosure(lease, wfId, {
      candidateRevision: goodSha,
      mergedRevision: goodSha,
      closed: true,
      evidence: "PR #7 merged on main"
    })
    const finalWf = engine.get("sample-app", wfId).value
    expect(finalWf.phase).toBe("done")
    expect(finalWf.board).toBe("Done")

    // Verify collectT3DiffContext helper directly too
    const diffCtx = collectT3DiffContext(source, finalWf.candidate!)
    expect(diffCtx.changedPaths).toEqual(["math.mjs"])
    expect(diffCtx.diff).toContain("+  return a + b")
  })

  it("supports parallel research dispatch and reconciles uncertain absent effects cleanly", () => {
    const repo = createSampleRepo()
    const { driver, lease, skill } = createDriverFixture(repo)
    const source = captureT3Source(repo)

    // Both configured research personas dispatch in parallel when maxParallel=2
    const plan = driver.planTurn(lease, { source, skill, maxParallel: 2 })
    expect(plan.dispatches).toHaveLength(2)
    expect(new Set(plan.dispatches.map((d) => d.personaId)).size).toBe(2)

    const first = plan.dispatches[0]!
    driver.markDispatchSent(lease, first.effectId)
    expect(driver.boardReport("sample-app").uncertainEffects).toHaveLength(1)

    // Reconcile absent frees the prepared assignment so the workflow can be dispatched again cleanly
    driver.reconcileEffect(lease, first.effectId, {
      outcome: "reconciled-absent",
      workflowId: first.workflowId,
      assignmentId: first.assignmentId,
      reason: "Confirmed no child thread was created on T3"
    })
    expect(driver.boardReport("sample-app").uncertainEffects).toHaveLength(0)

    const replan = driver.planTurn(lease, { source, skill, maxParallel: 1, skipResearch: true })
    expect(replan.dispatches).toHaveLength(1)
    expect(replan.dispatches[0]!.workflowId).toBe(first.workflowId)
    expect(replan.dispatches[0]!.assignmentId).not.toBe(first.assignmentId)
  })

  it("rejects a workflow cleanly once maxInvalidRetries is exceeded and catches domain validation errors", async () => {
    const repo = createSampleRepo()
    const { driver, engine, lease, skill } = createDriverFixture(repo)
    const source = captureT3Source(repo)

    const wfId = digest({ task: "invalid-cap" })
    engine.intakeProposal(
      lease,
      wfId,
      {
        title: "Test invalid retry cap",
        problem: "Needs planner decision",
        goal: engine.policy.goal,
        lane: "app-core",
        scope: ["math.mjs"],
        inspectedPaths: ["math.mjs"],
        acceptance: ["Criterion A"],
        dependencies: [],
        risk: "low",
        estimatedTokens: 2000
      },
      source,
      { autoAdmit: false }
    )

    // Attempt 1..3 fail domain validation (invalid planner decision "maybe") -> attempt 3 exceeds maxInvalidRetries (2)
    for (let attempt = 1; attempt <= 3; attempt++) {
      const plan = driver.planTurn(lease, { source, skill, maxParallel: 1, skipResearch: true })
      const d = plan.dispatches[0]!
      expect(d.workflowId).toBe(wfId)
      driver.confirmDispatch(lease, wfId, d.assignmentId, {
        taskId: `task-inv-${attempt}`,
        providerInstanceId: d.providerInstanceId,
        model: d.model,
        status: "running",
        options: []
      })
      const completion = await driver.completeTurn(lease, {
        workflowId: wfId,
        assignmentId: d.assignmentId,
        wakeId: `wake-inv-${attempt}`,
        taskReceipt: {
          taskId: `task-inv-${attempt}`,
          providerInstanceId: d.providerInstanceId,
          model: d.model,
          status: "completed",
          workState: "result_available",
          hasPendingChildRuns: false,
          hasPendingQuestion: false,
          latestTerminalRunId: `run-inv-${attempt}`,
          latestTerminalStatus: "completed",
          summary: JSON.stringify({
            ...parseBriefBinding(String(d.arguments.task)),
            result: { decision: "maybe", reason: "Not a valid decision" }
          })
        }
      })
      expect(completion.outcome).toBe("invalid_result")
      expect(completion.rejection?.code).toBe("domain_validation_failed")
      if (attempt < 3) expect(completion.phase).toBe("planner")
      else expect(completion.phase).toBe("rejected")
    }
  })

  it("drives init, doctor, propose, next, board, pause, resume, and schedule-spec through scripts/autocode-t3.mjs", () => {
    const repo = createSampleRepo()
    const stateDir = privateTempDir("autocode-t3-cli-")
    const cli = join(process.cwd(), "scripts", "autocode-t3.mjs")
    const runCli = (args: string[]) =>
      execFileSync(process.execPath, [cli, ...args], {
        encoding: "utf8",
        env: { ...process.env, TMPDIR: "/tmp" }
      })

    const initOut = JSON.parse(
      runCli([
        "init",
        "--repository",
        repo,
        "--state-dir",
        stateDir,
        "--project-key",
        "cli-sample",
        "--parent-thread",
        "thread-cli-1",
        "--project-id",
        "proj-cli-1",
        "--goal",
        "Ship tested bug fixes",
        "--provider",
        "codex",
        "--model",
        "gpt-6.2-sol",
        "--review-provider",
        "antigravity",
        "--review-model",
        "claude-opus-5-5"
      ])
    )
    expect(initOut.detectedStack.kind).toBe("node-npm")

    const doctorOut = JSON.parse(runCli(["doctor", "--config", initOut.configPath]))
    expect(doctorOut.healthy).toBe(true)

    const proposeOut = JSON.parse(
      runCli([
        "propose",
        "--config",
        initOut.configPath,
        "--title",
        "Fix math.mjs add",
        "--problem",
        "add subtracts",
        "--scope",
        "math.mjs",
        "--acceptance",
        "add(2,3) === 5",
        "--auto-admit"
      ])
    )
    expect(proposeOut.phase).toBe("implementation")

    const nextOut = JSON.parse(runCli(["next", "--config", initOut.configPath, "--max-parallel", "2"]))
    expect(nextOut.dispatches).toHaveLength(2)
    expect(nextOut.dispatches[0].role).toBe("implementation")

    const boardText = runCli(["board", "--config", initOut.configPath])
    expect(boardText).toContain("AutoCode T3 Board")
    expect(boardText).toContain("Fix math.mjs add")

    const pauseOut = JSON.parse(runCli(["pause", "--config", initOut.configPath, "--reason", "Maintenance"]))
    expect(pauseOut.control.mode).toBe("paused")

    const resumeOut = JSON.parse(runCli(["resume", "--config", initOut.configPath, "--reason", "Done"]))
    expect(resumeOut.control.mode).toBe("running")

    const scheduleOut = JSON.parse(runCli(["schedule-spec", "--config", initOut.configPath]))
    expect(scheduleOut.tool).toBe("schedule_task")
    expect(scheduleOut.arguments.enabled).toBe(false)
  })
})
