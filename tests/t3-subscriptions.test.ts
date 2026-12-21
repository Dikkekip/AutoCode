import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { captureT3Source, digest, T3Journal, verifyT3CandidateCommands } from "@autocode/t3-runtime"
import { describe, expect, it } from "vitest"
import { validateDiff } from "../profiles/lawyerrag/verify-t3-backend.mjs"
import {
  canUse,
  checkPolicy,
  codexQuota,
  googleQuota,
  readQuotas,
  responsibilities,
  subscriptionRoutes
} from "../scripts/t3-subscriptions.mjs"

const now = 1800000000000
const policy = {
  reservePercent: 10,
  codexAccountSha256: createHash("sha256").update("account").digest("hex"),
  models: { codex: "gpt-test", antigravity: "gemini-test" },
  codexBin: "/bin/false",
  agyBin: "/bin/false"
}
const account = { type: "chatgpt", planType: "plus" }
function limits(used = 0, weekly = 0) {
  return {
    accountId: "account",
    ordinaryUsageAllowed: true,
    rateLimits: {
      limitId: "codex",
      spendControlReached: false,
      rateLimitReachedType: null,
      credits: { hasCredits: true, balance: "999" },
      primary: { usedPercent: used, windowDurationMins: 300, resetsAt: now / 1000 + 1200 },
      secondary: { usedPercent: weekly, windowDurationMins: 10080, resetsAt: now / 1000 + 500000 }
    }
  }
}
function google(short = 1, weekly = 1) {
  return {
    status: "SUCCESS",
    num_turns: 0,
    usage: { total_tokens: 0 },
    command: {
      name: "usage",
      data: {
        groups: [
          { name: "Non-Gemini", buckets: [] },
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-weekly",
                window: "weekly",
                remaining_fraction: weekly,
                reset_time: new Date(now + 500000000).toISOString()
              },
              {
                id: "gemini-5h",
                window: "5h",
                remaining_fraction: short,
                reset_time: new Date(now + 1200000).toISOString()
              }
            ]
          }
        ]
      }
    }
  }
}
const config = {
  subscriptionQuota: policy,
  coordinator: {
    roleRoutes: Object.fromEntries(
      responsibilities.map((role: string) => [
        role,
        { providerInstanceId: role === "implementation" ? "codex" : "antigravity" }
      ])
    )
  }
}

describe("T3 ordinary subscription admission", () => {
  it("uses only signed-in ordinary windows and ignores a positive credit balance", () => {
    expect(codexQuota(account, limits(20, 89), policy, now).available).toBe(true)
    expect(codexQuota(account, limits(90), policy, now).available).toBe(false)
    expect(codexQuota(account, limits(0, 100), policy, now)).toMatchObject({
      available: false,
      retryAt: now + 500000000
    })
    expect(googleQuota(google(0.1), policy, now).available).toBe(false)
    expect(googleQuota(google(0.8, 0.05), policy, now).available).toBe(false)
    expect(googleQuota(google(0.11, 0.12), policy, now).available).toBe(true)
  })
  it("retains the reset time for an explicit exhausted subscription and requires a fresh post-reset reading", () => {
    const denied = (used: number, weekly: number) => {
      const report = limits(used, weekly)
      return {
        ...report,
        ordinaryUsageAllowed: false,
        rateLimits: { ...report.rateLimits, rateLimitReachedType: "rate_limit_reached" }
      }
    }
    const report = { codex: codexQuota(account, denied(100, 31), policy, now) }
    expect(report.codex).toMatchObject({
      reason: "exhausted",
      available: false,
      short: { remainingPercent: 0 },
      weekly: { remainingPercent: 69 },
      retryAt: now + 1200000
    })
    expect(canUse(report, "codex", now + 1200001)).toBe(false)
    expect(codexQuota(account, denied(100, 100), policy, now).retryAt).toBe(now + 500000000)
    expect(() => codexQuota(account, denied(12, 31), policy, now)).toThrow()
    const fresh = limits(1, 31)
    fresh.rateLimits.primary.resetsAt += 18000
    expect(codexQuota(account, fresh, policy, now + 1200001).available).toBe(true)
  })
  it("does not confuse other limits, API accounts, disabled spending or invalid windows with quota", () => {
    const source = limits()
    const changed = (values: Record<string, unknown>) => ({
      ...source,
      rateLimits: { ...source.rateLimits, ...values }
    })
    for (const entry of [
      { ...source, accountId: "other" },
      { ...source, ordinaryUsageAllowed: false },
      changed({ spendControlReached: true }),
      changed({ limitId: "review" }),
      changed({ rateLimitReachedType: "usage" }),
      changed({ secondary: null }),
      changed({ primary: { ...source.rateLimits.primary, resetsAt: now / 1000 } }),
      changed({ primary: { ...source.rateLimits.primary, windowDurationMins: 10 } }),
      limits(-1),
      limits(Number.NaN),
      limits(120)
    ])
      expect(() => codexQuota(account, entry, policy, now)).toThrow()
    expect(() => codexQuota({ type: "apiKey" }, source, policy, now)).toThrow()
    expect(() =>
      codexQuota(
        account,
        { ...source, rateLimitsByLimitId: { codex: { ...source.rateLimits, spendControlReached: true } } },
        policy,
        now
      )
    ).toThrow()
    expect(() => checkPolicy({ ...policy, reservePercent: 0 })).toThrow()
    expect(() => checkPolicy({ ...policy, models: { ...policy.models, antigravity: "another-model" } })).toThrow()
  })
  it("requires two unambiguous, zero-token Gemini usage buckets", () => {
    const missing = google()
    missing.command.data.groups[1]!.buckets.pop()
    const ambiguous = google()
    ambiguous.command.data.groups.push(ambiguous.command.data.groups[1]!)
    const badTime = google()
    badTime.command.data.groups[1]!.buckets[0]!.reset_time = "never"
    for (const entry of [
      missing,
      ambiguous,
      badTime,
      google(1.2),
      google(Number.NaN),
      google(1, -1),
      { ...google(), num_turns: 1 },
      { ...google(), usage: { total_tokens: 4 } }
    ])
      expect(() => googleQuota(entry, policy, now)).toThrow()
  })
  it("rejects stale evidence, then resumes only on a fresh measurement", () => {
    const good = { codex: codexQuota(account, limits(), policy, now) }
    expect(canUse(good, "codex", now + 60_001)).toBe(false)
    expect(canUse(good, "codex", now - 1)).toBe(false)
    expect(canUse({ codex: codexQuota(account, limits(100), policy, now) }, "codex", now + 1300000)).toBe(false)
    const fresh = limits()
    fresh.rateLimits.primary.resetsAt += 1400
    expect(canUse({ codex: codexQuota(account, fresh, policy, now + 1300000) }, "codex", now + 1300000)).toBe(true)
  })
  it("fails each unreadable provider closed without printing raw provider errors", async () => {
    const failure = () => {
      throw new Error("private account information")
    }
    const report = await readQuotas(policy, { codex: failure, antigravity: () => googleQuota(google(), policy, now) })
    expect(JSON.stringify(report)).not.toContain("private")
    expect(subscriptionRoutes(config, report, now).implementation.providerInstanceId).toBe("antigravity")
    expect(
      subscriptionRoutes(config, await readQuotas(policy, { codex: failure, antigravity: failure }), now)
    ).toBeNull()
  })
  it("preserves primary and review roles while moving exhausted work only to the authorized peer", () => {
    const report = {
      codex: codexQuota(account, limits(), policy, now),
      antigravity: googleQuota(google(), policy, now)
    }
    expect(subscriptionRoutes(config, report, now).implementation.model).toBe("gpt-test")
    expect(subscriptionRoutes(config, report, now).review.model).toBe("gemini-test")
    const routes = subscriptionRoutes(config, { ...report, antigravity: googleQuota(google(0), policy, now) }, now)
    expect(routes.review.model).toBe("gpt-test")
    expect(subscriptionRoutes(config, report, now + 70_000)).toBeNull()
  })
})

describe("offline LawyerRAG candidate command", () => {
  it("always runs through an atomic symlink and rejects bad inputs", () => {
    const dir = mkdtempSync("/tmp/command-entry-")
    try {
      symlinkSync(resolve("profiles/lawyerrag"), join(dir, "runtime"))
      for (const path of [resolve("profiles/lawyerrag"), join(dir, "runtime")]) {
        const command = spawnSync(process.execPath, [join(path, "verify-t3-backend.mjs"), "invalid"], {
          encoding: "utf8"
        })
        expect(command.status).toBe(1)
        expect(command.stderr).toContain("Invalid verification inputs")
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  it("rejects silent success and swapped command proofs, then accepts the exact revisions and step", async () => {
    const root = mkdtempSync("/tmp/command-proof-")
    const journal = new T3Journal(join(root, "evidence.sqlite"))
    try {
      const repo = join(root, "repo")
      execFileSync("git", ["init", "-q", repo])
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", repo, "-c", "user.name=Fixture", "-c", "user.email=test@example.com", ...args])
      const commit = (text: string) => {
        writeFileSync(join(repo, "test.py"), text)
        git("add", "test.py")
        git("commit", "-q", "-m", text)
        return captureT3Source(repo)
      }
      const source = commit("base")
      const { revision, files } = commit("change")
      const lease = journal.acquire("example", 60000)!
      for (const [name, script] of [
        ["silent", "void 0"],
        [
          "swapped",
          "console.log('AUTOCODE_VERIFIED', process.env.AUTOCODE_CANDIDATE_SHA, process.env.AUTOCODE_BASE_SHA, 'test')"
        ],
        [
          "wrong",
          "console.log('AUTOCODE_VERIFIED', process.env.AUTOCODE_BASE_SHA, process.env.AUTOCODE_CANDIDATE_SHA, 'lint')"
        ],
        [
          "good",
          "console.log('AUTOCODE_VERIFIED', process.env.AUTOCODE_BASE_SHA, process.env.AUTOCODE_CANDIDATE_SHA, 'test')"
        ]
      ] as const) {
        const { evidence } = await verifyT3CandidateCommands({
          journal,
          lease,
          source,
          privateRoot: root,
          assignmentId: name,
          candidate: {
            revision,
            treeDigest: digest({ revision, files }),
            implementationTaskId: "task",
            changedPaths: ["test.py"]
          },
          policy: {
            mode: "command",
            commands: [{ name: "test", argv: [process.execPath, "-e", script], requireCompletionMarker: true }],
            timeoutMs: 5000,
            maxSourceBytes: 8192,
            maxFileBytes: 4096
          }
        })
        expect(evidence.commands?.[0]).toMatchObject({ exitCode: 0, completionConfirmed: name === "good" })
        expect(evidence.passed).toBe(name === "good")
      }
    } finally {
      journal.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
  const file = (path: string, mode = "100644") => ":100644 " + mode + " a12345 b12345 M\0" + path + "\0"
  const test = file("apps/backend/tests/unit/test_feature.py")
  it("accepts literal backend paths with tests, rejects tampering, path expansion and missing tests", () => {
    const source = file("apps/backend/lawyer_rag/module.py")
    expect(validateDiff(source + test).tests).toEqual(["apps/backend/tests/unit/test_feature.py"])
    expect(() => validateDiff(source)).toThrow()
    for (const bad of [
      "apps/backend/tests/conftest.py",
      "apps/backend/../elsewhere.py",
      "apps/reports-ui/test.py",
      "apps/backend/lawyer_rag/$(run).py",
      "apps/backend/tests/sitecustomize.py",
      "apps/backend/tests/--flag.py"
    ])
      expect(() => validateDiff(test + file(bad))).toThrow()
    expect(() => validateDiff(test + file("apps/backend/tests/test_symlink.py", "120000"))).toThrow()
    expect(() => validateDiff(test.slice(0, -1))).toThrow()
  })
})
