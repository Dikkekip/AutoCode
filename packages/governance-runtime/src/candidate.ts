import { createHash } from "node:crypto"
import { nativeHighRiskPaths, nativePathAllowed } from "@openclaw/domain"

export const governanceDigest = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex")
export interface CommittedChange {
  path: string
  oldMode: string
  newMode: string
  oldObject: string
  newObject: string
  status: "A" | "D" | "M" | "T"
}
export function parseCommittedChanges(raw: string): CommittedChange[] {
  if (!raw?.endsWith("\0")) throw new Error("Incomplete committed raw diff")
  const fields = raw.slice(0, -1).split("\0")
  if (fields.length % 2) throw new Error("Malformed committed raw diff")
  const paths = new Set<string>()
  const changes: CommittedChange[] = []
  for (let i = 0; i < fields.length; i += 2) {
    const m =
      /^:(000000|100644|100755|120000|160000) (000000|100644|100755|120000|160000) ([a-f0-9]{40}|[a-f0-9]{64}) ([a-f0-9]{40}|[a-f0-9]{64}) ([ADMT])$/.exec(
        fields[i]!
      )
    const path = fields[i + 1]!
    if (
      !m ||
      !path ||
      path.startsWith("/") ||
      path.includes("\\") ||
      path.split("/").some((s) => !s || s === "." || s === "..") ||
      paths.has(path)
    )
      throw new Error("Malformed committed change")
    if (
      m[3]!.length !== m[4]!.length ||
      (m[1] === "000000") !== /^0+$/.test(m[3]!) ||
      (m[2] === "000000") !== /^0+$/.test(m[4]!) ||
      (m[5] === "A") !== (m[1] === "000000") ||
      (m[5] === "D") !== (m[2] === "000000")
    )
      throw new Error("Conflicting raw diff identity")
    paths.add(path)
    changes.push({
      path,
      oldMode: m[1]!,
      newMode: m[2]!,
      oldObject: m[3]!,
      newObject: m[4]!,
      status: m[5] as CommittedChange["status"]
    })
  }
  return changes
}
/** Host supplies bounded committed patches/blobs. No process, database or candidate code runs here. */
export function classifyCommittedChange(
  change: CommittedChange,
  patch: string,
  contents: string[],
  patterns: readonly string[] = nativeHighRiskPaths
): string[] {
  const { path, status, oldMode, newMode } = change
  const reasons = patterns
    .filter((rule) => nativePathAllowed(path, rule))
    .map((rule) => `${status} ${path}: protected path rule ${rule}`)
  if (
    oldMode !== newMode &&
    (status === "M" || status === "T" || [oldMode, newMode].some((m) => ["100755", "120000", "160000"].includes(m)))
  )
    reasons.push(`${status} ${path}: file permissions or type ${oldMode} -> ${newMode}`)
  if (/^[+-](?![+-]).*\b(export|module\.exports|exports\.|public\s|permissions\s*:)/m.test(patch))
    reasons.push(`${status} ${path}: public contract or permission declaration changed`)
  for (const content of contents) {
    if (/\bexport\s+(?:declare\s+)?(?:interface|type|class)\b|\bpublic\s+(?:interface|class|enum)\b/.test(content)) {
      reasons.push(`${status} ${path}: file declares a public type contract`)
      break
    }
    if (/^#!/.test(content)) {
      reasons.push(`${status} ${path}: executable script content`)
      break
    }
  }
  return reasons
}
export function proposalRiskReasons(declared: string | undefined, text: string): string[] {
  return [
    ...(declared === "high" ? ["Proposal declares high risk (cannot be downgraded by candidate hints)"] : []),
    ...(/authenticat|permission|sensitive.data|migration|public.contract|deploy/i.test(text)
      ? [
          "Design text indicates authentication, permissions, sensitive data, migration, public contract or deployment risk"
        ]
      : [])
  ]
}
export function pathCoverage(
  files: string[],
  rules: Array<{ id: string; paths?: string[] }>,
  exemptions: Array<{ id: string; paths: string[] }>
) {
  return [...new Set(files)].sort().map((path) => ({
    path,
    ruleIds: rules.filter((r) => !r.paths || r.paths.some((root) => nativePathAllowed(path, root))).map((r) => r.id),
    exemptionIds: exemptions.filter((e) => e.paths.includes(path)).map((e) => e.id)
  }))
}
