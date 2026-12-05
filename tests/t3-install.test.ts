import { execFileSync, spawnSync } from "node:child_process"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs"
import { join, relative } from "node:path"
import { initT3Project, runT3Doctor } from "@autocode/t3-runtime"
import { afterEach, describe, expect, it } from "vitest"

const cliPath = join(process.cwd(), "scripts", "autocode-t3.mjs")
const fixtures: string[] = []

afterEach(() => {
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true })
})

function git(repository: string, ...args: string[]) {
  execFileSync("git", ["-C", repository, ...args], { stdio: "pipe" })
}

function createRepository(path: string) {
  mkdirSync(path)
  git(path, "init", "-b", "main")
  writeFileSync(join(path, "README.md"), "# T3 install fixture\n")
  git(path, "add", "README.md")
  git(path, "-c", "user.name=AutoCode Test", "-c", "user.email=test@example.com", "commit", "-m", "Initial source")
}

function install() {
  const root = mkdtempSync("/tmp/autocode-t3-install-")
  fixtures.push(root)
  const repository = join(root, "repo")
  createRepository(repository)
  const init = initT3Project({
    repository,
    stateDir: join(root, "state"),
    projectKey: "install-fixture",
    goal: "Verify T3 CLI trust binding",
    parentThreadId: "parent-1",
    projectId: "project-1",
    primaryRoute: { providerInstanceId: "codex", model: "test", options: {} }
  })
  const config = JSON.parse(readFileSync(init.configPath, "utf8"))
  const cli = (command: string, ...args: string[]) =>
    spawnSync(process.execPath, [cliPath, command, "--config", init.configPath, ...args], {
      encoding: "utf8",
      env: { ...process.env, TMPDIR: "/tmp" }
    })
  return { root, repository, init, config, cli }
}

function fileTimes(root: string) {
  const timestamps: Record<string, bigint> = {}
  function visit(path: string) {
    const info = lstatSync(path, { bigint: true })
    timestamps[relative(root, path)] = info.mtimeNs
    if (info.isDirectory()) for (const name of readdirSync(path)) visit(join(path, name))
  }
  visit(root)
  return timestamps
}

function successfulJson(result: ReturnType<ReturnType<typeof install>["cli"]>) {
  expect(result.status, result.stderr).toBe(0)
  return JSON.parse(result.stdout)
}

function dispatch(fixture: ReturnType<typeof install>) {
  const { workflowId } = successfulJson(
    fixture.cli(
      "propose",
      "--title",
      "Update the README",
      "--problem",
      "The example is missing",
      "--scope",
      "README.md",
      "--acceptance",
      "Document the example",
      "--auto-admit"
    )
  )
  const next = successfulJson(fixture.cli("next", "--skip-research"))
  const { assignmentId, providerInstanceId, model } = next.dispatches[0]
  const binding = ["--workflow", workflowId, "--assignment", assignmentId]
  const dispatchReceipt = { taskId: "task-install-1", providerInstanceId, model, status: "running" }
  successfulJson(fixture.cli("confirm-dispatch", ...binding, "--receipt-json", JSON.stringify(dispatchReceipt)))
  const completionReceipt = {
    ...dispatchReceipt,
    status: "cancelled",
    hasPendingChildRuns: false,
    hasPendingQuestion: false,
    workState: "result_available",
    latestTerminalRunId: null,
    childRunId: null,
    latestTerminalStatus: null
  }
  return { workflowId, binding, dispatchReceipt, completionReceipt }
}

describe("T3 install preflight", () => {
  it("validates all 15 built-ins and inherited profiles offline without changing file or directory mtimes", () => {
    const { root, repository, init, config } = install()
    const marker = join(root, "side-effect")
    const monitor = join(root, "fsmonitor")
    writeFileSync(monitor, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o700 })
    git(repository, "config", "core.fsmonitor", monitor)
    config.verifier.commands = [{ name: "would-write", argv: ["touch", marker] }]
    writeFileSync(init.configPath, JSON.stringify(config))

    const profile = JSON.parse(readFileSync(init.profilePath, "utf8"))
    profile.personas.push({
      id: "fixture-inherited",
      extends: "t3-security-researcher",
      requiredReading: ["README.md"]
    })
    writeFileSync(init.profilePath, JSON.stringify(profile))
    const before = fileTimes(root)
    const report = runT3Doctor(init.configPath)
    expect(report.healthy).toBe(true)
    expect(report.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "personas.builtin", status: "pass", detail: expect.stringContaining("15") }),
        expect.objectContaining({
          name: "profile",
          status: "pass",
          detail: "Validated profile with 19 resolved personas (4 custom)"
        }),
        expect.objectContaining({
          name: "verifier",
          status: "pass",
          detail: expect.stringContaining("exported-command")
        })
      ])
    )
    expect(fileTimes(root)).toEqual(before)
    expect(existsSync(init.journalPath)).toBe(false)
    expect(existsSync(marker)).toBe(false)

    profile.personas.at(-1).extends = "missing-parent"
    writeFileSync(init.profilePath, JSON.stringify(profile))
    const malformedBefore = fileTimes(root)
    const malformed = runT3Doctor(init.configPath)
    expect(malformed.healthy).toBe(false)
    expect(malformed.checks).toContainEqual(
      expect.objectContaining({
        name: "profile",
        status: "fail",
        detail: expect.stringContaining("missing-parent")
      })
    )
    expect(fileTimes(root)).toEqual(malformedBefore)
  })

  it("distinguishes protected Docker configuration from exported-command configuration", () => {
    const { root, init, config } = install()
    config.candidatePolicy = { version: 1, authorityDigest: "a".repeat(64), rules: [], exemptions: [] }
    writeFileSync(init.configPath, JSON.stringify(config))
    expect(runT3Doctor(init.configPath).checks).toContainEqual(
      expect.objectContaining({
        name: "verifier",
        status: "fail",
        detail: expect.stringContaining("exported-command verifier is incompatible")
      })
    )
    config.verifier = {
      image: `sha256:${"b".repeat(64)}`,
      argv: ["/opt/autocode/verifier/check"],
      timeoutMs: 1000,
      maxFileBytes: 1024,
      maxSourceBytes: 4096
    }
    writeFileSync(init.configPath, JSON.stringify(config))
    const before = fileTimes(root)
    expect(runT3Doctor(init.configPath).checks).toContainEqual(
      expect.objectContaining({
        name: "verifier",
        status: "pass",
        detail: expect.stringContaining("protected Docker")
      })
    )
    expect(fileTimes(root)).toEqual(before)
  })

  it("inspects fresh and missing state without creating any files", () => {
    const { root, init, config, cli } = install()
    const before = fileTimes(root)
    expect(successfulJson(cli("doctor")).healthy).toBe(true)
    for (const command of ["snapshot", "board", "explain"]) {
      const result = cli(command)
      expect(result.status).toBe(1)
      expect(result.stderr).toContain("Journal is absent")
    }
    expect(fileTimes(root)).toEqual(before)

    config.journalPath = join(root, "missing", "evidence.sqlite")
    config.privateVerifierRoot = join(root, "missing", "verifier")
    writeFileSync(init.configPath, JSON.stringify(config))
    const missingBefore = fileTimes(root)
    expect(cli("doctor").status).toBe(1)
    expect(cli("snapshot").status).toBe(1)
    expect(fileTimes(root)).toEqual(missingBefore)
  })
})

describe("T3 CLI trust binding", () => {
  it("rejects missing, malformed and mismatched receipts and preserves the active assignment", () => {
    const fixture = install()
    const { cli } = fixture
    const { binding, dispatchReceipt, completionReceipt } = dispatch(fixture)
    const before = successfulJson(cli("snapshot"))
    const stateBeforeDoctor = fileTimes(fixture.root)
    expect(successfulJson(cli("doctor")).healthy).toBe(true)
    expect(fileTimes(fixture.root)).toEqual(stateBeforeDoctor)
    expect(before.activeAssignments).toEqual([
      expect.objectContaining({ id: binding[3], taskId: dispatchReceipt.taskId, status: "running" })
    ])

    for (const raw of [
      null,
      "{",
      "null",
      "{}",
      '{"taskId":" "}',
      JSON.stringify({ ...completionReceipt, taskId: "forged-task" })
    ]) {
      const args = raw === null ? [] : ["--receipt-json", raw]
      const rejected = cli("complete-turn", ...binding, "--wake", "wake-1", ...args)
      expect(rejected.status).toBe(1)
      expect(rejected.stderr).toMatch(/receipt|JSON/i)
    }

    const replay = cli(
      "confirm-dispatch",
      ...binding,
      "--receipt-json",
      JSON.stringify({ ...dispatchReceipt, taskId: "forged-task" })
    )
    expect(replay.status).toBe(1)
    expect(replay.stderr).toContain("taskId does not match")
    expect(successfulJson(cli("snapshot"))).toEqual(before)
  })

  it("rejects unrelated worktrees before settlement and accepts a registered linked worktree", () => {
    const fixture = install()
    const { cli, root, repository } = fixture
    const { binding, completionReceipt } = dispatch(fixture)
    const externalRepo = join(root, "external")
    createRepository(externalRepo)
    const linked = join(root, "linked")
    git(repository, "worktree", "add", "--detach", linked, "HEAD")
    const subdir = join(linked, "subdir")
    mkdirSync(subdir)
    const args = [...binding, "--wake", "wake-1", "--receipt-json", JSON.stringify(completionReceipt)]
    const before = successfulJson(cli("snapshot"))
    for (const path of [root, externalRepo, repository, subdir, join(root, "missing")]) {
      const rejected = cli("complete-turn", ...args, "--worktree", path)
      expect(rejected.status).toBe(1)
      expect(rejected.stderr).toContain("registered Git worktree of the configured repository")
    }
    expect(successfulJson(cli("snapshot"))).toEqual(before)
    expect(successfulJson(cli("complete-turn", ...args, "--worktree", linked)).outcome).toBe("task_failed")
  })

  it("blocks command verification before touching workflow state when candidatePolicy is configured", () => {
    const fixture = install()
    const { cli, config, init } = fixture
    const { binding, completionReceipt } = dispatch(fixture)
    const before = successfulJson(cli("snapshot"))
    config.candidatePolicy = { version: 1, authorityDigest: "a".repeat(64), rules: [], exemptions: [] }
    writeFileSync(init.configPath, JSON.stringify(config))
    const rejected = cli(
      "complete-turn",
      ...binding,
      "--wake",
      "wake-1",
      "--receipt-json",
      JSON.stringify(completionReceipt)
    )
    expect(rejected.status).toBe(1)
    expect(rejected.stderr).toContain("exported-command")
    expect(rejected.stderr).toContain("candidatePolicy")
    expect(successfulJson(cli("snapshot"))).toEqual(before)
  })
})
