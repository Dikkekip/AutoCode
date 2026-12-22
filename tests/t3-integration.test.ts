import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { digest, T3Journal } from "@autocode/t3-runtime"
import { afterEach, describe, expect, it } from "vitest"
import { integrationProof, localGit, preflightSlot } from "../profiles/lawyerrag/t3-integration.mjs"
import { localContext, localPolicy } from "../profiles/lawyerrag/t3-local-ci.mjs"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
})

// Use the real Git tree and journal lookup. Cache-only reporting must never
// start a new test run, write evidence, or reuse a pass from a different input.
function fixture() {
  const dir = mkdtempSync("/tmp/autocode-preflight-")
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const repository = join(dir, "repo")
  localGit(dir, "init", "--quiet", "-b", "main", repository)
  const git = (...args: string[]) =>
    localGit(repository, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args)
  const commit = (file: string) => {
    writeFileSync(join(repository, file), file + "\n")
    git("add", file)
    git("commit", "-qm", "test: add " + file)
    return git("rev-parse", "HEAD")
  }
  const main = commit("base")
  git("update-ref", "refs/remotes/origin/main", main)
  const head = commit("candidate")
  const tree = git("rev-parse", head + "^{tree}")
  const changesDigest = digest(
    git("diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--raw", "--no-abbrev", "-z", main, tree, "--")
  )
  const target = { workflow: digest("workflow"), head, base: main, receipt: digest("receipt") }
  const item = { id: target.workflow, candidate: { revision: head, committed: { tree, base: main, changesDigest } } }
  const image = "sha256:" + digest("verifier")
  const images = Object.fromEntries(
    ["backend", "postgres", "gitleaks", "actionlint", "swagger"].map((k) => [k, "sha256:" + digest(k)])
  )
  const localCi = { mode: "isolated-backend-v1", context: localContext, dependencies: digest("deps"), images }
  const config = {
    repository,
    projectKey: "test",
    verifier: { commands: [{ argv: [image, "/venv"] }] },
    continuous: { delivery: { localCi } }
  }
  const journal = new T3Journal(join(dir, "test.sqlite"))
  cleanup.push(() => journal.close())
  const ctx = { engine: { journal }, lease: { projectId: config.projectKey }, config }
  const steps = ["lint", "focused", "baseline", "schema"]
  const verifier = createHash("sha256")
    .update(readFileSync(new URL("../profiles/lawyerrag/verify-t3-backend.mjs", import.meta.url)))
    .digest("hex")
  const identity = {
    workflow: item.id,
    head,
    receipt: target.receipt,
    main,
    tree,
    verifier,
    image,
    steps,
    local: localPolicy(config)
  }
  const results = Object.fromEntries([...steps, "local"].map((k) => [k, { passed: true }]))
  const proof = { identity, results, digest: digest({ identity, results }) }
  function retain() {
    const lease = journal.acquire(config.projectKey)!
    try {
      journal.transaction(lease, () => journal.write("pr-integration", digest(identity), proof, 0))
    } finally {
      journal.release(lease)
    }
  }
  const read = () => integrationProof(ctx, item, target, main, { cacheOnly: true })
  const slot = () => preflightSlot(config, target)
  return { read, retain, slot, proof, journal, target, config, images, git, head }
}

describe("local CI evidence reuse", () => {
  it("reads only the retained integration for the current receipt, tools and upstream", () => {
    const { read, retain, slot, proof, journal, target, config, images, git, head } = fixture()
    const original = slot()
    expect(read).toThrow("Preflight evidence is no longer available")
    retain()
    expect(read()).toEqual(proof)
    for (const [object, key] of [
      [target, "receipt"],
      [images, "postgres"],
      [config.verifier.commands[0].argv, 0]
    ] as const) {
      const before = Reflect.get(object, key)
      Reflect.set(object, key, "sha256:" + digest("changed"))
      expect(slot().key).not.toBe(original.key)
      expect(read).toThrow("Preflight evidence is no longer available")
      Reflect.set(object, key, before)
    }
    git("update-ref", "refs/remotes/origin/main", head)
    expect(slot().key).not.toBe(original.key)
    expect(journal.list(config.projectKey, "pr-integration")).toHaveLength(1)
    expect(journal.effects(config.projectKey)).toHaveLength(0)
  })
  it("rejects altered results even when the tree and all pins still match", () => {
    const { read, retain, proof } = fixture()
    proof.results.local.passed = false
    retain()
    expect(read).toThrow("Invalid retained integration evidence")
  })
})

it("writes Smart Scan reports to writable temporary storage during read-only CI", () => {
  const runner = fileURLToPath(new URL("../profiles/lawyerrag/t3-ci-backend.py", import.meta.url))
  const probe = `
import importlib.util, json, sys, types
from unittest.mock import Mock

spec = importlib.util.spec_from_file_location("checks", sys.argv[1])
checks = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checks)
sys.modules["scripts.classify_ci_changes"] = types.SimpleNamespace(
    classify=lambda paths: dict(backend=True, smart_scan=True, agent_bridge=False, backend_full_contracts=False)
)
sys.argv[1] = json.dumps(["apps/backend/tests/test_smart_scan.py"])
checks.run = Mock()
checks.pytest = Mock(return_value={"passed": 1, "skipped": 0})
checks.main()
command, = [c.args for c in checks.run.call_args_list if "scripts/benchmark_smart_scan_full_vedlegg.py" in c.args]
print(json.dumps(command))
`
  const output = execFileSync("python3", ["-I", "-B", "-c", probe, runner], { encoding: "utf8" })
  const argv: string[] = JSON.parse(output.trimEnd().split("\n").at(-1)!)
  expect(argv).toContain("--quality-gate")
  expect(argv).toContain("--output-dir")
  expect(argv[argv.indexOf("--output-dir") + 1]).toBe("/tmp/smartscan-eval")
})
