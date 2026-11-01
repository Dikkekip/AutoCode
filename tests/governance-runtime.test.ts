import { execFileSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  buildCommittedContextPack,
  classifyCommittedChange,
  decideResolutionDuplicate,
  governanceModeAllows,
  parseCommittedChanges,
  pathCoverage,
  problemIdentity,
  readCommittedExcerpt,
  requireIndependentHuman
} from "@autocode/governance-runtime"
import { afterEach, describe, expect, it } from "vitest"
import { readNativeExcerpt } from "../packages/core-runtime/src/native/context-pack.js"
import { nativeDuplicateIdentity } from "../packages/core-runtime/src/native/dedupe.js"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "shared-governance-"))
  roots.push(root)
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" }
    })
  git("init", "-q")
  mkdirSync(join(root, "src"))
  writeFileSync(join(root, "src/a.ts"), 'import "./b.js"\nconst value = 1\n')
  writeFileSync(join(root, "src/b.ts"), "const b = 2\n")
  writeFileSync(join(root, "src/a.test.ts"), "// tests\n")
  writeFileSync(join(root, "bad"), Buffer.from([0xff]))
  symlinkSync("/etc/passwd", join(root, "link"))
  const commit = () => {
    git("add", ".")
    git("-c", "user.name=Fixture", "-c", "user.email=f@example.invalid", "commit", "-qm", "fixture")
    return git("rev-parse", "HEAD").trim()
  }
  const base = commit()
  return { root, git, commit, base, source: { root, revision: base, allowedPaths: ["src", "bad", "link"] } }
}
describe("public shared committed-source governance", () => {
  it("classifies all rename endpoints, executable changes and deleted public declarations from real raw Git changes", () => {
    const f = fixture()
    f.git("mv", "src/a.ts", "src/renamed.ts")
    chmodSync(join(f.root, "src/b.ts"), 0o755)
    const head = f.commit()
    const raw = f.git(
      "diff",
      "--no-renames",
      "--raw",
      "--no-abbrev",
      "--no-ext-diff",
      "--no-textconv",
      "-z",
      f.base,
      head,
      "--"
    )
    const changes = parseCommittedChanges(raw)
    expect(changes.map((c) => [c.path, c.status])).toEqual([
      ["src/a.ts", "D"],
      ["src/b.ts", "M"],
      ["src/renamed.ts", "A"]
    ])
    expect(classifyCommittedChange(changes[1]!, "", [])).toContain(
      "M src/b.ts: file permissions or type 100644 -> 100755"
    )
    expect(classifyCommittedChange(changes[0]!, "", ["export interface OldContract {}"])).toContain(
      "D src/a.ts: file declares a public type contract"
    )
    expect(
      pathCoverage(
        changes.map((c) => c.path),
        [{ id: "new-only", paths: ["src/renamed.ts"] }],
        []
      )
        .filter((c) => !c.ruleIds.length)
        .map((c) => c.path)
    ).toEqual(["src/a.ts", "src/b.ts"])
    expect(() => parseCommittedChanges(raw.slice(0, -1))).toThrow("Incomplete")
    expect(() => parseCommittedChanges(raw.replace("src/a.ts", "../escape"))).toThrow("Malformed")
  })
  it("preserves native excerpt entry points and bounds bytes, paths, imports, tests and UTF-8", async () => {
    const f = fixture()
    expect(await readNativeExcerpt(f.source, "src/a.ts")).toEqual(await readCommittedExcerpt(f.source, "src/a.ts"))
    await expect(readCommittedExcerpt({ ...f.source, revision: "a".repeat(41) }, "src/a.ts")).rejects.toThrow(
      "exact revision"
    )
    await expect(readCommittedExcerpt(f.source, "link")).rejects.toThrow("regular file")
    await expect(readCommittedExcerpt(f.source, "bad")).rejects.toThrow("UTF-8")
    await expect(readCommittedExcerpt(f.source, "src//a.ts")).rejects.toThrow("scope")
    const clipped = await readCommittedExcerpt(f.source, "src/a.ts", { maxBytes: 3 })
    expect(clipped).toMatchObject({
      content: "imp",
      partialLastLine: true,
      nextLine: 1,
      continuation: "repeat-range-with-byte-offset"
    })
    const pack = await buildCommittedContextPack(f.source, ["src/a.ts"], { maxBytes: 1000, maxFiles: 3 })
    expect(pack.excerpts.map((e) => e.path).sort()).toEqual(["src/a.test.ts", "src/a.ts", "src/b.ts"])
    expect(pack.impacts.some((e) => e.confidence === "filename-heuristic")).toBe(true)
    expect(pack.impacts.some((e) => e.confidence === "literal-path")).toBe(true)
  })
  it("ignores replacement objects per process and preserves process environment", async () => {
    const f = fixture()
    writeFileSync(join(f.root, "src/a.ts"), "replacement content\n")
    const replacement = f.commit()
    f.git("replace", f.base, replacement)
    const old = process.env.GIT_NO_REPLACE_OBJECTS
    expect((await readCommittedExcerpt(f.source, "src/a.ts")).content).toContain('import "./b.js"')
    expect(process.env.GIT_NO_REPLACE_OBJECTS).toBe(old)
  })
  it("shares problem identity without presenting weighted preference as a measurement", () => {
    const identity = problemIdentity("The duplicate problem", "review the code", ["b", "a"])
    expect(identity).toBe(
      nativeDuplicateIdentity({
        allowedPaths: ["a", "b"],
        quality: { problem: "duplicate problem", userWorkflow: "review code" }
      } as never)
    )
    const row = { id: "one", identity, evidenceDigest: "old", resolved: true, reversed: false }
    expect(decideResolutionDuplicate(identity, "old", [row])).toMatchObject({ suppress: true })
    expect(decideResolutionDuplicate(identity, "new", [row])).toMatchObject({
      suppress: false,
      reason: "changed_evidence_or_reversed_resolution"
    })
    expect(decideResolutionDuplicate(identity, "old", [{ ...row, reversed: true }])).toMatchObject({ suppress: false })
    expect(
      decideResolutionDuplicate(
        "other",
        "old",
        Array.from({ length: 129 }, () => row)
      )
    ).toMatchObject({ compared: 128, truncated: true })
  })
  it("keeps mode decisions and independent-human validation fail closed", () => {
    expect(governanceModeAllows("observe", "implement")).toBe(false)
    expect(governanceModeAllows("implement-human-review", "release")).toBe(false)
    expect(governanceModeAllows("staging-canary", "release")).toBe(true)
    expect(() => requireIndependentHuman({ operatorId: "coder", rationale: "self approve" }, ["coder"])).toThrow(
      "Independent"
    )
  })
})

it("continues long UTF-8 lines at explicit byte offsets without omissions", async () => {
  const f = fixture(),
    text = "é".repeat(40000)
  writeFileSync(join(f.root, "src/a.ts"), text)
  const revision = f.commit(),
    source = { ...f.source, revision }
  const first = await readCommittedExcerpt(source, "src/a.ts", { maxBytes: 64000, lineCount: 1 })
  expect(first.nextByteOffset).toBe(64000)
  const second = await readCommittedExcerpt(source, "src/a.ts", {
    maxBytes: 64000,
    lineCount: 1,
    byteOffset: first.nextByteOffset!
  })
  expect(first.content + second.content).toBe(text)
  expect(second.truncated).toBe(false)
  await expect(readCommittedExcerpt(source, "src/a.ts", { byteOffset: 1 })).rejects.toThrow("UTF-8")
})
