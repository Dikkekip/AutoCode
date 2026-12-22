// Supplemental builds of the main Reports UI tree only. A successful archive
// never counts as a verification, review, merge or release decision.
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { lstatSync, readFileSync, realpathSync } from "node:fs"
import { isIPv4 } from "node:net"
import { dirname, join } from "node:path"
import { promisify } from "node:util"
import { digest } from "../../packages/t3-runtime/dist/index.js"
import { requireThat, assertPolicy } from "./t3-checks.mjs"
import { localGit, pinnedCheckout, shortWrite } from "./t3-integration.mjs"

const execute = promisify(execFile)
const helperSha = "10fe7371feb1f8b26b0a3b28f60f5d05927e8a7bf0e219feb43b5fc3915a2b35"
const image = "node:22.23.2-bookworm-slim@sha256:48e4b67d85f87bd551df43704e24d252f56cc5f8e9718841aace50f19948f0f9"
const sha = /^[a-f0-9]{40}$/
const slot = "remote-ui"
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex")

function tailnet(ip) {
  if (typeof ip !== "string" || !isIPv4(ip)) return false
  const [a, b] = ip.split(".").map(Number)
  return a === 100 && b >= 64 && b <= 127
}

function privateFile(path, directory = false) {
  const info = lstatSync(path)
  requireThat(
    realpathSync(path) === path &&
      info.uid === process.getuid() &&
      (directory
        ? info.isDirectory() && (info.mode & 0o7777) === 0o700
        : info.isFile() && info.nlink === 1 && (info.mode & 0o7777) === 0o600 && info.size > 0 && info.size <= 4096),
    "Unsafe private build transport path"
  )
}

// Ignore system and user SSH configuration, disable authentication fallbacks,
// and bind to the approved source IP. No agent, forwarding, TTY or remote shell.
export function buildArgs(config, revision) {
  const r = config.continuous.remoteUi
  requireThat(
    r.mode === "restricted-reports-ui-v1" &&
      tailnet(r.source) &&
      tailnet(r.host) &&
      r.host !== r.source &&
      Number.isSafeInteger(r.port) &&
      r.port > 0 &&
      r.port < 65536 &&
      typeof r.user === "string" &&
      /^[a-z_][a-z0-9_-]{0,31}$/.test(r.user) &&
      sha.test(revision),
    "Invalid remote build target or revision"
  )
  const dir = join(dirname(config.journalPath), "remote-build")
  const key = join(dir, "id_ed25519")
  const known = join(dir, "known_hosts")
  privateFile(dir, true)
  for (const file of [key, key + ".pub", known]) privateFile(file)
  const expected = r.port === 22 ? r.host : "[" + r.host + "]:" + r.port
  const hostKey = readFileSync(known, "utf8")
  requireThat(
    !/[%\s]/.test(dir) &&
      hostKey.startsWith(expected + " ssh-ed25519 ") &&
      hostKey.trim().split(/\s+/).length === 3 &&
      hash(hostKey) === r.knownHostsSha256 &&
      hash(readFileSync(key + ".pub")) === r.publicKeySha256,
    "Build host or identity pin changed"
  )
  return [
    "-F",
    "/dev/null",
    "-nT",
    "-b",
    r.source,
    "-i",
    key,
    "-p",
    String(r.port),
    "-l",
    r.user,
    "-o",
    "BatchMode=yes",
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "IdentityAgent=none",
    "-o",
    "PreferredAuthentications=publickey",
    "-o",
    "ForwardAgent=no",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "HostKeyAlgorithms=ssh-ed25519",
    "-o",
    "GlobalKnownHostsFile=/dev/null",
    "-o",
    "UserKnownHostsFile=" + known,
    "-o",
    "UpdateHostKeys=no",
    "-o",
    "ConnectionAttempts=1",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    "--",
    r.host,
    "reports-ui",
    revision
  ]
}

export function parseRemoteUi(output, plan) {
  const line = output.trimEnd().split("\n").at(-1)
  requireThat(line && line.length <= 2048, "Missing build summary")
  const r = JSON.parse(line)
  requireThat(
    r?.format === "lawyerrag-reports-ui-v1" &&
      r.status === "success" &&
      r.revision === plan.revision &&
      r.ui_tree === plan.tree &&
      sha.test(r.origin_main) &&
      r.node === "22.23.2" &&
      r.npm === "10.9.8" &&
      r.image === image &&
      r.helper_sha256 === helperSha &&
      /^[0-9a-f]{64}$/.test(r.sha256) &&
      r.artifact === "reports-ui-" + r.sha256 + ".tar.gz" &&
      Number.isSafeInteger(r.bytes) &&
      r.bytes > 0 &&
      Number.isSafeInteger(r.files) &&
      r.files > 1,
    "Build result does not match the assigned source or tools"
  )
  return { sha256: r.sha256, bytes: r.bytes, files: r.files, originMain: r.origin_main }
}

export function nextRemoteBuild(ctx, now = Date.now(), run = execute) {
  const { engine, config, lease, profile } = ctx
  const { journal } = engine
  if (engine.control(lease.projectId).mode !== "running" || now >= engine.policy.deadline) return null
  assertPolicy(config, profile.promotionPolicy)
  const previous = journal.read(lease.projectId, "continuous", slot)
  const last = previous?.value
  if (last?.state === "running" && now - last.at < 1200000) return null
  const git = (...args) => localGit(config.repository, ...args)
  const revision = git("rev-parse", "refs/remotes/origin/main^{commit}")
  const tree = git("rev-parse", revision + ":apps/reports-ui")
  requireThat(sha.test(revision) && sha.test(tree), "Missing current main or Reports UI tree")
  const key = digest({ tree, helperSha, image, target: config.continuous.remoteUi })
  const same = last?.key === key
  if (same && (last.state === "built" || last.retryAt > now)) return null
  ctx.assertNativeStopped(config)
  pinnedCheckout(config)
  requireThat(
    git("cat-file", "-t", tree) === "tree" &&
      git("rev-parse", revision + ":.github/workflows") === config.continuous.delivery.workflowsTree,
    "Unknown main workflow or Reports UI source"
  )
  const args = buildArgs(config, revision)
  const plan = { key, tree, revision, at: now, attempt: same ? last.attempt + 1 : 1 }
  const version = journal.transaction(lease, () =>
    journal.write("continuous", slot, { ...plan, state: "running" }, previous?.version ?? 0)
  )
  return async () => {
    let result
    try {
      const { stdout } = await run("/usr/bin/ssh", args, {
        encoding: "utf8",
        env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
        timeout: 900000,
        killSignal: "SIGKILL",
        maxBuffer: 4 * 1024 * 1024
      })
      result = { ...plan, state: "built", completedAt: Date.now(), artifact: parseRemoteUi(stdout, plan) }
    } catch (error) {
      const reason = error.killed
        ? "timeout"
        : error.code === 255
          ? "connection"
          : error.code === 126
            ? "denied"
            : Number.isInteger(error.code)
              ? "worker"
              : "invalid-result"
      // Leave the local queue free. Keep raw SSH errors and build logs private.
      const retryAt = Date.now() + Math.min(7200000, 300000 * 2 ** Math.min(5, plan.attempt - 1))
      result = { ...plan, state: "failed", reason, retryAt }
    }
    shortWrite(ctx, () => journal.write("continuous", slot, result, version))
    return result
  }
}
