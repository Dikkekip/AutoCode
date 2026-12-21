import { digest } from "./personas.js"
import { captureT3Source, hashT3SourceFile, sourcePath, type T3Source } from "./source.js"

// Versioned trusted selection rule. Worker assertions and inspected subsets cannot
// add/remove material. Missing paths and modes bind deletions and type changes.
const projectInputs = ["AGENTS.md", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.base.json"]
export interface T3MaterialEvidence {
  version: 1
  sourceDigest: string
  policyDigest: string
  scopes: string[]
  projectInputs: string[]
  files: Array<{ path: string; mode: string; sha256: string }>
  digest: string
}
export function deriveT3MaterialEvidence(
  source: T3Source,
  policyDigest: string,
  scope: readonly string[],
  assertions: Record<string, string> = {}
): T3MaterialEvidence {
  if (!Array.isArray(scope) || !scope.length || scope.length > 128)
    throw new Error("Bounded material evidence scopes required")
  if (
    !assertions ||
    typeof assertions !== "object" ||
    Array.isArray(assertions) ||
    Object.keys(assertions).length > 128 ||
    Object.values(assertions).some((hash) => typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash))
  )
    throw new Error("Bounded committed evidence assertions required")
  if (captureT3Source(source.repository, source.revision).digest !== source.digest)
    throw new Error("Material evidence captured inventory mismatch")
  const scopes = [...new Set(scope.map(sourcePath))].sort()
  const selected = source.files
    .filter(
      (f) =>
        (projectInputs.includes(f.path) && ["100644", "100755"].includes(f.mode)) ||
        scopes.some((s) => f.path === s || f.path.startsWith(`${s}/`))
    )
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  if (selected.length > 2048) throw new Error("Material evidence inventory exceeds bound")
  let total = 0
  const hashes = new Map<string, string>()
  const hash = (path: string) => {
    if (hashes.has(path)) return hashes.get(path)!
    const value = hashT3SourceFile(source, path)
    total += value.size
    if (total > 16 * 1024 * 1024) throw new Error("Material evidence aggregate exceeds bound")
    hashes.set(path, value.sha256)
    return value.sha256
  }
  const files = selected.map((f) => ({ path: f.path, mode: f.mode, sha256: hash(f.path) }))
  for (const [path, claimed] of Object.entries(assertions))
    if (hash(path) !== claimed) throw new Error("Worker evidence hash does not match committed bytes")
  const material = { version: 1 as const, scopes, projectInputs: [...projectInputs], files }
  // Revision, repository, inspection choices and assertion representation are provenance,
  // not material equality. No unverified external evidence is admitted by this API.
  return { ...material, sourceDigest: source.digest, policyDigest, digest: digest(material) }
}
