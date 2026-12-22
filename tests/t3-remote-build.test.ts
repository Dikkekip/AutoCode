import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { T3Journal } from "@autocode/t3-runtime"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ORIGIN, REPO, REPO_ID } from "../profiles/lawyerrag/t3-checks.mjs"
import { buildArgs, nextRemoteBuild, parseRemoteUi } from "../profiles/lawyerrag/t3-remote-build.mjs"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
})
const hash = (data: Buffer | string) => createHash("sha256").update(data).digest("hex")

function setup() {
  const dir = mkdtempSync("/tmp/autocode-linked-ui-")
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const repository = join(dir, "repo")
  const secure = join(dir, "remote-build")
  mkdirSync(secure, { mode: 0o700 })
  const key = join(secure, "id_ed25519")
  const known = join(secure, "known_hosts")
  const host = "100.64.0.2"
  const source = "100.64.0.1"
  const pin = host + " ssh-ed25519 example\n"
  const identity = "ssh-ed25519 example\n"
  for (const [file, value] of [
    [key, "test stub"],
    [key + ".pub", identity],
    [known, pin]
  ])
    writeFileSync(file, value, { mode: 0o600 })
  mkdirSync(repository)
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repository, "-c", "user.email=test@example.com", "-c", "user.name=test", ...args], {
      encoding: "utf8"
    }).trim()
  git("init", "--quiet", "-b", "t3/coordinator")
  git("remote", "add", "origin", ORIGIN)
  mkdirSync(join(repository, "apps/reports-ui"), { recursive: true })
  mkdirSync(join(repository, ".github/workflows"), { recursive: true })
  writeFileSync(join(repository, ".github/workflows/ci.yml"), "test")
  const commit = (file: string, data: string) => {
    writeFileSync(join(repository, file), data)
    git("add", ".")
    git("commit", "-qm", "Main")
    git("update-ref", "refs/remotes/origin/main", "HEAD")
  }
  commit("apps/reports-ui/main.ts", "export {}")
  const config = {
    repository,
    projectKey: "lawyerrag-continuous",
    journalPath: join(dir, "test.sqlite"),
    coordinator: { publication: "pull-request", managedHandoff: true },
    continuous: {
      originSha256: hash(ORIGIN),
      branch: "t3/coordinator",
      nativeHandoff: { boardId: "lawyerrag" },
      delivery: {
        mode: "reviewed-pr-merge",
        repository: REPO,
        repositoryId: REPO_ID,
        base: "main",
        deploy: false,
        release: false,
        requiredCheck: "Required CI",
        requireRepositoryApprovals: true,
        workflowsTree: git("rev-parse", "HEAD:.github/workflows")
      },
      remoteUi: {
        mode: "restricted-reports-ui-v1",
        source,
        host,
        port: 22,
        user: "builder",
        knownHostsSha256: hash(pin),
        publicKeySha256: hash(identity)
      }
    }
  }
  const journal = new T3Journal(config.journalPath)
  cleanup.push(() => journal.close())
  const profile = {
    promotionPolicy: {
      mode: "ready_pr",
      requireCi: true,
      autoMerge: true,
      autoRelease: false,
      mergeMethod: "squash",
      allowParallelLanes: false,
      maxOpenPrsPerLane: 1,
      requireReviewDecision: "none"
    }
  }
  const engine = { journal, control: () => ({ mode: "running" }), policy: { deadline: Date.now() + 9000000 } }
  const assertNativeStopped = vi.fn()
  const prepare = (runner: ReturnType<typeof vi.fn>, now = Date.now()) => {
    const lease = journal.acquire(config.projectKey, 30000)!
    try {
      return nextRemoteBuild({ config, engine, profile, lease, assertNativeStopped }, now, runner)
    } finally {
      journal.release(lease)
    }
  }
  const revision = git("rev-parse", "HEAD")
  const tree = git("rev-parse", "HEAD:apps/reports-ui")
  const result = {
    format: "lawyerrag-reports-ui-v1",
    status: "success",
    revision,
    ui_tree: tree,
    origin_main: revision,
    node: "22.23.2",
    npm: "10.9.8",
    image: "node:22.23.2-bookworm-slim@sha256:48e4b67d85f87bd551df43704e24d252f56cc5f8e9718841aace50f19948f0f9",
    helper_sha256: hash(readFileSync(new URL("../profiles/lawyerrag/remote/build-reports-ui", import.meta.url))),
    sha256: "1".repeat(64),
    artifact: "reports-ui-" + "1".repeat(64) + ".tar.gz",
    bytes: 2048,
    files: 2
  }
  const runner = vi.fn(async () => ({ stdout: "Build progress\n" + JSON.stringify(result) + "\n" }))
  return { config, engine, prepare, journal, key, known, runner, assertNativeStopped, revision, tree, result, commit }
}

describe("restricted Reports UI builds", () => {
  it("pins the same worker helper in the SSH wrapper and the dispatcher", () => {
    const { revision, tree, result } = setup()
    const wrapper = readFileSync(
      new URL("../profiles/lawyerrag/remote/reports-ui-wrapper.py.in", import.meta.url),
      "utf8"
    )
    expect(wrapper.match(/^DIGEST = "([0-9a-f]{64})"$/m)?.[1]).toBe(result.helper_sha256)
    expect(parseRemoteUi(JSON.stringify(result), { revision, tree })).toMatchObject({ sha256: result.sha256 })
  })
  it("allows one fixed command with a private identity and pinned host", () => {
    const { config, revision, key, known } = setup()
    const r = config.continuous.remoteUi
    const args = buildArgs(config, revision)
    expect(args.slice(-4)).toEqual(["--", r.host, "reports-ui", revision])
    for (const arg of [
      "-nT",
      r.source,
      key,
      "BatchMode=yes",
      "IdentityAgent=none",
      "IdentitiesOnly=yes",
      "HostKeyAlgorithms=ssh-ed25519",
      "StrictHostKeyChecking=yes",
      "UserKnownHostsFile=" + known,
      "ClearAllForwardings=yes",
      "ForwardAgent=no"
    ])
      expect(args).toContain(arg)
    for (const bad of ["HEAD", revision + "\n", revision + " --option", "-oProxyCommand=test"])
      expect(() => buildArgs(config, bad)).toThrow()
    for (const change of [
      { host: "192.0.2.1" },
      { host: r.source },
      { source: "localhost" },
      { user: "-o" },
      { port: 0 },
      { port: 2222 },
      { knownHostsSha256: "changed" }
    ])
      expect(() => buildArgs({ ...config, continuous: { remoteUi: { ...r, ...change } } }, revision)).toThrow()
    chmodSync(key, 0o644)
    expect(() => buildArgs(config, revision)).toThrow("Unsafe")
    chmodSync(key, 0o600)
    writeFileSync(known, r.host + " ssh-ed25519 different\n")
    expect(() => buildArgs(config, revision)).toThrow("pin changed")
  })
  it("runs without a project lease or credentials in its environment and reuses unchanged UI trees", async () => {
    const { config, journal, runner, prepare, commit, result, assertNativeStopped } = setup()
    const run = prepare(runner)!
    expect(prepare(runner)).toBeNull()
    expect(await run()).toMatchObject({
      state: "built",
      revision: result.revision,
      tree: result.ui_tree,
      artifact: { sha256: result.sha256 }
    })
    expect(runner).toHaveBeenCalledWith(
      "/usr/bin/ssh",
      expect.any(Array),
      expect.objectContaining({ env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } })
    )
    expect(prepare(runner)).toBeNull()
    commit("README.md", "backend-only change")
    expect(prepare(runner)).toBeNull()
    expect(assertNativeStopped).toHaveBeenCalledTimes(1)
    expect(journal.list(config.projectKey, "pr-integration")).toHaveLength(0)
    expect(journal.effects(config.projectKey)).toHaveLength(0)
    commit("apps/reports-ui/main.ts", "export const changed = true")
    expect(prepare(runner)).toBeTypeOf("function")
  })
  it("rejects a different commit, tree, helper, toolchain or archive", () => {
    const { revision, tree, result } = setup()
    for (const edit of [
      { ui_tree: "wrong" },
      { revision: "wrong" },
      { helper_sha256: "unverified" },
      { image: "latest" },
      { artifact: "/tmp/x" },
      { bytes: 0 },
      { files: -1 }
    ]) {
      expect(() => parseRemoteUi(JSON.stringify({ ...result, ...edit }), { revision, tree })).toThrow()
    }
  })
  it("keeps the local queue available after an SSH failure and bounds retry frequency", async () => {
    const { config, engine, prepare, journal } = setup()
    const fail = vi.fn(async () => {
      throw Object.assign(Error("private ssh output"), { code: 255 })
    })
    const failed = await prepare(fail)!()
    expect(failed).toMatchObject({ state: "failed", reason: "connection", attempt: 1 })
    expect(prepare(fail)).toBeNull()
    expect(prepare(fail, failed.retryAt + 1)).toBeTypeOf("function")
    expect(JSON.stringify(journal.list(config.projectKey, "continuous"))).not.toContain("private ssh output")
    expect(engine.control().mode).toBe("running")
    expect(journal.effects(config.projectKey)).toHaveLength(0)
  })
  it("honors a paused project and changed release controls", () => {
    const { engine, runner, prepare, commit } = setup()
    engine.control = () => ({ mode: "paused" })
    expect(prepare(runner)).toBeNull()
    engine.control = () => ({ mode: "running" })
    commit(".github/workflows/ci.yml", "changed")
    expect(() => prepare(runner)).toThrow("workflow")
    expect(runner).not.toHaveBeenCalled()
  })
})
