// Test the actual blobs that would be squashed into current main. Never amend, rebase,
// checkout or push a worker branch, or expose credentials to a candidate test.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { digest } from "../../packages/t3-runtime/dist/index.js"
import { acceptedCandidate, assertPolicy, ORIGIN, requireThat } from "./t3-checks.mjs"
import { localPolicy, runLocalCi } from "./t3-local-ci.mjs"
import { validateDiff } from "./verify-t3-backend.mjs"

const verifier = fileURLToPath(new URL("./verify-t3-backend.mjs", import.meta.url))
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")
const SHA = /^[a-f0-9]{40}$/
const cleanEnv = {
  PATH: "/usr/local/bin:/usr/bin:/bin",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_NO_LAZY_FETCH: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_ALLOW_PROTOCOL: "https:file"
}

function executable(file, args, cwd, env, timeout = 30000) {
  return execFileSync(file, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"]
  })
}

export function localGit(cwd, ...args) {
  return executable(
    "/usr/bin/git",
    [
      "--no-optional-locks",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "gc.auto=0",
      "-c",
      "protocol.ext.allow=never",
      ...args
    ],
    cwd,
    cleanEnv
  ).trimEnd()
}

export function pinnedCheckout(config) {
  const git = (...args) => localGit(config.repository, ...args)
  requireThat(
    sha256(ORIGIN) === config.continuous.originSha256 &&
      git("remote", "get-url", "--all", "origin") === ORIGIN &&
      git("remote", "get-url", "--push", "--all", "origin") === ORIGIN &&
      git("branch", "--show-current") === config.continuous.branch &&
      !git("status", "--porcelain", "--untracked-files=normal"),
    "Unexpected or dirty coordinator checkout or changed remote"
  )
}

export function upstream(config, ...args) {
  pinnedCheckout(config)
  // Use only the pinned HTTPS origin and its configured credential helper. No git
  // hooks, submodule recursion, implicit branch pushes or tags.
  const env = { ...cleanEnv, HOME: process.env.HOME, GIT_ALLOW_PROTOCOL: "https" }
  delete env.GIT_CONFIG_GLOBAL
  delete env.GIT_CONFIG_NOSYSTEM
  const git = (...cmd) =>
    executable(
      "/usr/bin/git",
      [
        "--no-optional-locks",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "http.followRedirects=false",
        "-c",
        "push.followTags=false",
        "-c",
        "push.recurseSubmodules=no",
        ...cmd
      ],
      config.repository,
      env
    ).trimEnd()
  requireThat(
    git("remote", "get-url", "--all", "origin") === ORIGIN &&
      git("remote", "get-url", "--push", "--all", "origin") === ORIGIN &&
      git("ls-remote", "--get-url", ORIGIN) === ORIGIN,
    "Upstream redirection is not authorized"
  )
  return git(...args)
}

export function readMain(config) {
  upstream(
    config,
    "fetch",
    "--no-tags",
    "--no-write-fetch-head",
    "--no-recurse-submodules",
    ORIGIN,
    "refs/heads/main:refs/remotes/origin/main"
  )
  const main = localGit(config.repository, "rev-parse", "refs/remotes/origin/main^{commit}")
  requireThat(
    SHA.test(main) &&
      localGit(config.repository, "rev-parse", main + ":.github/workflows") ===
        config.continuous.delivery.workflowsTree,
    "The reviewed GitHub workflow definitions have changed"
  )
  return main
}

function rawChanges(repo, base, head) {
  return localGit(
    repo,
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--raw",
    "--no-abbrev",
    "-z",
    base,
    head,
    "--"
  )
}

export function inspectCandidate(config, item, target) {
  const { head, base } = target
  const repo = config.repository
  requireThat(
    SHA.test(head) &&
      SHA.test(base) &&
      localGit(repo, "rev-parse", head + "^{tree}") === item.candidate.committed.tree &&
      localGit(repo, "rev-parse", head + ":.github/workflows") === config.continuous.delivery.workflowsTree,
    "Unexpected source tree or workflow definition"
  )
  const commits = localGit(repo, "rev-list", "--parents", base + ".." + head).split("\n")
  requireThat(
    commits.length > 0 &&
      commits.length <= 12 &&
      commits.every((row, i) => {
        const [commit, parent, ...extra] = row.split(" ")
        return SHA.test(commit) && !extra.length && parent === (commits[i + 1]?.split(" ")[0] ?? base)
      }),
    "A linear reviewed candidate history is required"
  )
  // Pushing also publishes intermediate history. Require every published path
  // and blob to match the accepted final tree, even for multi-commit work.
  const raw = rawChanges(repo, base, head)
  const { changed, tests } = validateDiff(raw)
  requireThat(
    digest(raw) === item.candidate.committed.changesDigest && digest(changed) === digest(item.candidate.changedPaths),
    "Candidate diff differs from acceptance"
  )
  for (const row of commits) {
    const [commit, parent] = row.split(" ")
    const files = localGit(repo, "diff", "--no-renames", "--name-only", "-z", parent, commit, "--")
      .split("\0")
      .filter(Boolean)
    requireThat(
      files.every((p) => changed.includes(p)),
      "Unreviewed file in branch history"
    )
    if (commit !== head && files.length)
      requireThat(
        !localGit(repo, "diff", "--no-renames", "--name-only", "-z", commit, head, "--", ...files),
        "Unreviewed content in branch history"
      )
  }
  const subject = localGit(repo, "show", "--no-patch", "--format=%s", head)
  requireThat(
    /^(?:fix|feat|test|refactor|perf|chore)(?:\([\w.-]+\))?!?: [\p{L}\p{N} .,()_'/+–—%:-]{3,165}$/u.test(subject),
    "A short conventional commit subject with no links or mentions is required"
  )
  return { subject, changed, tests }
}

export function assertSameChange(config, item, main, tree) {
  requireThat(
    SHA.test(main) &&
      SHA.test(tree) &&
      digest(rawChanges(config.repository, main, tree)) === item.candidate.committed.changesDigest,
    "Integration changes the reviewed patch or overlaps new work on main"
  )
}

function proposedTree(config, item, main) {
  const git = (...args) => localGit(config.repository, ...args)
  const { revision: head, committed } = item.candidate
  git("merge-base", "--is-ancestor", committed.base, main)
  const tree = committed.base === main ? committed.tree : git("merge-tree", "--write-tree", main, head)
  assertSameChange(config, item, main, tree)
  return tree
}

function summary(output, step, base, head) {
  const lines = output.trimEnd().split(/\r?\n/)
  requireThat(
    lines.at(-1) === "AUTOCODE_VERIFIED " + base + " " + head + " backend-" + step,
    "Missing verification completion marker"
  )
  if (step === "lint") {
    requireThat(lines.at(-2) === "All checks passed!", "Ruff did not execute")
    return "passed"
  }
  const count = Number(/^(\d+) passed(?:, \d+ warnings?)? in [\d.]+s/.exec(lines.at(-2) ?? "")?.[1])
  requireThat(count > 0 && (step !== "schema" || count === 6), "No tests ran, or a test was skipped")
  return count + " passed"
}

export function preflightSlot(config, target) {
  const main = localGit(config.repository, "rev-parse", "refs/remotes/origin/main^{commit}")
  const key = digest({
    target,
    main,
    runner: localPolicy(config),
    verifier: sha256(readFileSync(verifier)),
    image: config.verifier.commands[0].argv.at(-2)
  })
  return { key, main }
}

// During a subscription hold the existing timer can prepare the next check.
// Select one candidate without contacting GitHub. Never keep the coordinator
// lease during this job. A later handoff still fetches main and checks review.
export function nextPreflight(ctx) {
  const { config, engine, lease, profile } = ctx
  assertPolicy(config, profile.promotionPolicy)
  const journal = engine.journal
  const row = journal.db
    .prepare(`
    SELECT id FROM records WHERE project=? AND kind='workflow'
      AND json_extract(data,'$.phase')='ready'
      AND json_extract(data,'$.admitted')=1
      AND coalesce(json_extract(data,'$.pullRequest.state'),'open')='open'
    ORDER BY json_extract(data,'$.pullRequest.state') IS NULL,
      json_extract(data,'$.createdAt'), id LIMIT 1
  `)
    .get(lease.projectId)
  if (!row) return null
  const item = engine.get(lease.projectId, row.id).value
  const target = acceptedCandidate(ctx, item)
  const { key, main } = preflightSlot(config, target)
  const last = journal.read(lease.projectId, "pr-ci-preflight", key)
  if (last && (last.value.status === "passed" || last.value.attempt >= 2 || Date.now() - last.value.at < 1800000))
    return null
  ctx.assertNativeStopped(config)
  pinnedCheckout(config)
  requireThat(
    SHA.test(main) &&
      localGit(config.repository, "rev-parse", main + ":.github/workflows") ===
        config.continuous.delivery.workflowsTree,
    "Workflow definitions changed before preflight"
  )
  inspectCandidate(config, item, target)
  const start = { main, head: target.head, at: Date.now(), status: "running", attempt: (last?.value.attempt ?? 0) + 1 }
  const version = journal.transaction(lease, () => journal.write("pr-ci-preflight", key, start, last?.version ?? 0))
  return () => {
    let result
    try {
      const proof = integrationProof(ctx, item, target, main, { detached: true })
      result = { ...start, status: "passed", proof: proof.digest, tree: proof.identity.tree }
    } catch (error) {
      result = { ...start, status: "failed", reason: error.message.split("\n")[0].slice(0, 160) }
    }
    shortWrite(ctx, () => journal.write("pr-ci-preflight", key, result, version))
    return result
  }
}

export function shortWrite(ctx, write) {
  const { engine, config } = ctx
  const journal = engine.journal
  // A release or worker receipt may briefly own the lease when a build ends.
  // Wait outside any transaction and keep the original record version fence.
  const current = journal.acquireWithin(config.projectKey, 30000, 30000)
  requireThat(current, "Coordinator busy while recording offline checks")
  try {
    return journal.transaction(current, write)
  } finally {
    journal.release(current)
  }
}

export function integrationProof(ctx, item, target, main, { detached = false, cacheOnly = false } = {}) {
  const { engine, lease, config } = ctx
  const journal = engine.journal
  const save = (write) => (detached ? shortWrite(ctx, write) : journal.transaction(lease, write))
  const renew = (ms) => {
    if (!detached) journal.renew(lease, ms)
    else
      requireThat(
        engine.control(lease.projectId).mode === "running" && Date.now() < engine.policy.deadline,
        "Offline checks paused"
      )
  }
  const tree = proposedTree(config, item, main)
  const [image, venv] = config.verifier.commands[0].argv.slice(-2)
  const steps = ["lint", "focused", "baseline", "schema"]
  const local = config.continuous.delivery.localCi === undefined ? null : localPolicy(config)
  const identity = {
    workflow: item.id,
    head: target.head,
    receipt: target.receipt,
    main,
    tree,
    verifier: sha256(readFileSync(verifier)),
    image,
    steps,
    ...(local && { local })
  }
  const id = digest(identity)
  const prior = journal.read(lease.projectId, "pr-integration", id)?.value
  if (prior) {
    requireThat(
      digest(prior.identity) === id &&
        prior.digest === digest({ identity, results: prior.results }) &&
        steps.every((step) => prior.results[step]?.passed === true) &&
        (!local || prior.results.local?.passed === true),
      "Invalid retained integration evidence"
    )
    return prior
  }
  requireThat(!cacheOnly, "Preflight evidence is no longer available")
  const dir = mkdtempSync(join(config.privateVerifierRoot, "pr-integration-"))
  try {
    // Clone only for verification. A synthetic commit, if needed, exists solely
    // in this disposable clone. The actual PR always carries the reviewed SHA.
    localGit(dir, "clone", "--quiet", "--shared", "--no-checkout", "--", config.repository, ".")
    const git = (...args) => localGit(dir, ...args)
    const commit =
      main === target.base
        ? target.head
        : git(
            "-c",
            "user.name=Integration test",
            "-c",
            "user.email=local@example.invalid",
            "commit-tree",
            tree,
            "-p",
            main,
            "-m",
            "Offline integration check"
          )
    requireThat(
      SHA.test(commit) && git("rev-parse", commit + "^{tree}") === tree,
      "Could not materialize integration tree"
    )
    git("checkout", "--quiet", "--detach", commit)
    const results = {}
    for (const step of steps) {
      renew(420000)
      const env = { ...cleanEnv, HOME: dir, AUTOCODE_BASE_SHA: main, AUTOCODE_CANDIDATE_SHA: commit }
      let output
      try {
        output = executable("/usr/bin/node", [verifier, step, image, venv], dir, env, 120000)
      } catch (error) {
        const failure = {
          identity,
          step,
          exit: error.status ?? null,
          stdout: String(error.stdout ?? "").slice(-8192),
          stderr: String(error.stderr ?? "").slice(-2048)
        }
        save(() => journal.event("pr.integration-failed", item.id, failure))
        throw new Error("Offline " + step + " checks failed for " + target.head + " on " + main)
      }
      results[step] = { passed: true, summary: summary(output, step, main, commit), outputSha256: sha256(output) }
    }
    if (local) {
      const { changed } = validateDiff(rawChanges(dir, main, tree))
      try {
        results.local = runLocalCi(dir, changed, local, () => renew(660000))
      } catch (error) {
        // Never publish test output, and never put potential leaked secrets in the journal.
        const failure = { identity, step: "local-ci", reason: error.message.slice(0, 200) }
        save(() => journal.event("pr.integration-failed", item.id, failure))
        throw error
      }
    }
    requireThat(git("rev-parse", "HEAD^{tree}") === tree && !git("status", "--porcelain"), "Test tree changed")
    const proof = { identity, results, digest: digest({ identity, results }) }
    save(() => {
      if (!journal.read(lease.projectId, "pr-integration", id)) journal.write("pr-integration", id, proof, 0)
    })
    return proof
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
