import { execFile, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { createInterface } from "node:readline"
import { promisify } from "node:util"

const exec = promisify(execFile)
export const responsibilities = ["research", "planner", "design", "implementation", "verification", "review", "release"]

// Limit probes to the two signed-in CLI profiles. Never submit a model prompt, refresh
// credits, launch a worker, or retain raw account or CLI output in AutoCode's state.
export function checkPolicy(policy) {
  if (
    !Number.isFinite(policy?.reservePercent) ||
    policy.reservePercent < 1 ||
    policy.reservePercent >= 100 ||
    !/^[a-f0-9]{64}$/.test(policy.codexAccountSha256) ||
    ![policy.codexBin, policy.agyBin].every((path) => typeof path === "string" && isAbsolute(path)) ||
    !/^gpt-[\w.-]+$/.test(policy.models?.codex ?? "") ||
    !/^gemini-[\w.-]+$/.test(policy.models?.antigravity ?? "")
  )
    throw new Error("Invalid subscription quota configuration")
}

function windowInfo(remaining, resetsAt, minutes, now) {
  if (
    !Number.isFinite(remaining) ||
    remaining < 0 ||
    remaining > 100 ||
    !Number.isSafeInteger(resetsAt) ||
    resetsAt <= now ||
    resetsAt > now + minutes * 60_000 + 300_000
  )
    throw new Error("Invalid or stale quota window")
  return { remainingPercent: Math.floor(remaining * 100 + 1e-7) / 100, resetsAt }
}

function measured(short, weekly, reserve, now) {
  const blocked = [short, weekly].filter((window) => window.remainingPercent <= reserve)
  return {
    checkedAt: now,
    short,
    weekly,
    available: !blocked.length,
    reason: blocked.some((window) => window.remainingPercent === 0)
      ? "exhausted"
      : blocked.length
        ? "reserve"
        : "available",
    ...(blocked.length ? { retryAt: Math.max(...blocked.map((window) => window.resetsAt)) } : {})
  }
}

export function codexQuota(account, report, policy, now = Date.now()) {
  const limit = report.rateLimitsByLimitId?.codex ?? report.rateLimits
  if (
    account?.type !== "chatgpt" ||
    !["plus", "pro"].includes(account.planType) ||
    typeof report.accountId !== "string" ||
    !report.accountId ||
    createHash("sha256").update(report.accountId).digest("hex") !== policy.codexAccountSha256 ||
    limit?.limitId !== "codex" ||
    limit.spendControlReached !== false ||
    limit.primary?.windowDurationMins !== 300 ||
    limit.secondary?.windowDurationMins !== 10080
  )
    throw new Error("Subscription unavailable or changed")
  const parse = (entry) => {
    if (!Number.isFinite(entry.usedPercent) || !Number.isSafeInteger(entry.resetsAt)) throw new Error("Invalid usage")
    return windowInfo(100 - entry.usedPercent, entry.resetsAt * 1000, entry.windowDurationMins, now)
  }
  const result = measured(parse(limit.primary), parse(limit.secondary), policy.reservePercent, now)
  // Codex returns an explicit denial after a subscription window reaches zero.
  // Retain the reset time for the operator, while always withholding admission.
  if (
    report.ordinaryUsageAllowed === false &&
    limit.rateLimitReachedType === "rate_limit_reached" &&
    (limit.primary.usedPercent === 100 || limit.secondary.usedPercent === 100)
  )
    return { ...result, available: false, reason: "exhausted" }
  if (report.ordinaryUsageAllowed !== true || limit.rateLimitReachedType !== null)
    throw new Error("Ordinary subscription usage unavailable")
  return result
}

export function googleQuota(report, policy, now = Date.now()) {
  if (
    report?.status !== "SUCCESS" ||
    report.num_turns !== 0 ||
    report.usage?.total_tokens !== 0 ||
    report.command?.name !== "usage"
  )
    throw new Error("Usage command unavailable")
  const groups = report.command.data.groups.filter((g) => g.name === "Gemini Models")
  if (groups.length !== 1) throw new Error("Ambiguous Gemini subscription")
  const parse = (window, minutes) => {
    const entries = groups[0].buckets.filter((b) => b.id === "gemini-" + window && b.window === window)
    const entry = entries[0]
    if (
      entries.length !== 1 ||
      !Number.isFinite(entry?.remaining_fraction) ||
      typeof entry.reset_time !== "string" ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(entry.reset_time)
    )
      throw new Error("Invalid usage")
    return windowInfo(entry.remaining_fraction * 100, Date.parse(entry.reset_time), minutes, now)
  }
  return measured(parse("5h", 300), parse("weekly", 10080), policy.reservePercent, now)
}

function probeCodex(policy) {
  if (process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY) throw new Error("API credentials configured")
  return new Promise((resolve, reject) => {
    const child = spawn(policy.codexBin, ["app-server"], { cwd: homedir(), stdio: ["pipe", "pipe", "ignore"] })
    const lines = createInterface({ input: child.stdout })
    const timeout = setTimeout(() => finish(), 20_000)
    let stage = 1
    let account
    let bytes = 0
    function finish(result) {
      if (!stage) return
      stage = 0
      clearTimeout(timeout)
      lines.close()
      child.stdin.destroy()
      child.kill("SIGKILL")
      if (result) resolve(result)
      else reject(new Error("Codex usage unavailable"))
    }
    const send = (method, params, id) => child.stdin.write(JSON.stringify({ method, params, id }) + "\n")
    child.once("error", () => finish())
    child.stdin.on("error", () => finish())
    child.once("exit", () => finish())
    child.stdout.on("data", (chunk) => {
      bytes += chunk.length
      if (bytes > 2_000_000) finish()
    })
    lines.on("line", (line) => {
      try {
        const message = JSON.parse(line)
        if (!stage || message.id !== stage) return
        if (!message.result || message.error) return finish()
        if (stage === 1) {
          send("initialized")
          send("account/read", { refreshToken: false }, ++stage)
        } else if (stage === 2) {
          account = message.result.account
          send("account/rateLimits/read", { excludeResetCreditDetails: true }, ++stage)
        } else finish(codexQuota(account, message.result, policy))
      } catch {
        finish()
      }
    })
    send(
      "initialize",
      { clientInfo: { name: "autocode-quota-read", version: "1.0" }, capabilities: { experimentalApi: true } },
      stage
    )
  })
}

async function probeGoogle(policy) {
  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.GOOGLE_GENAI_USE_VERTEXAI === "true")
    throw new Error("API credentials configured")
  const settings = join(homedir(), ".gemini", "antigravity-cli", "settings.json")
  if (existsSync(settings) && (JSON.parse(readFileSync(settings, "utf8")).useG1Credits ?? false) !== false)
    throw new Error("Overage credits enabled")
  const { stdout } = await exec(
    policy.agyBin,
    ["-p", "/usage", "--output-format", "json", "--settings", '{"useG1Credits":false}'],
    { cwd: homedir(), timeout: 20_000, killSignal: "SIGKILL", maxBuffer: 512 * 1024 }
  )
  return googleQuota(JSON.parse(stdout), policy)
}

export async function readQuotas(policy, probes = { codex: probeCodex, antigravity: probeGoogle }) {
  checkPolicy(policy)
  const read = async (provider) => {
    try {
      return await probes[provider](policy)
    } catch {
      return { available: false, reason: "unverified", checkedAt: Date.now() }
    }
  }
  const [codex, antigravity] = await Promise.all([read("codex"), read("antigravity")])
  return { codex, antigravity }
}

export function canUse(report, provider, now = Date.now()) {
  const quota = report[provider]
  return Boolean(
    quota?.available === true &&
      quota.checkedAt <= now &&
      now - quota.checkedAt <= 60_000 &&
      quota.short?.resetsAt > now &&
      quota.weekly?.resetsAt > now
  )
}

export function subscriptionRoutes(config, report, now = Date.now()) {
  const policy = config.subscriptionQuota
  checkPolicy(policy)
  const roleRoutes = {}
  for (const role of responsibilities) {
    const preferred = config.coordinator.roleRoutes?.[role]?.providerInstanceId
    if (!["codex", "antigravity"].includes(preferred)) throw new Error("Subscription route required for " + role)
    const provider = [preferred, preferred === "codex" ? "antigravity" : "codex"].find((id) => canUse(report, id, now))
    if (!provider) return null
    roleRoutes[role] = { providerInstanceId: provider, model: policy.models[provider], options: {} }
  }
  return roleRoutes
}
