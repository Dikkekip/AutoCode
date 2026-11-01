export interface SkillVersion {
  version: 1
  digest: string
  text: string
  contractVersion: 1
}
export interface SkillEvaluation {
  version: 1
  kind: "benchmark" | "injection"
  baselineDigest: string
  candidateDigest: string
  policyDigest: string
  datasetDigest: string
  baselineSuccesses: number
  candidateSuccesses: number
  cases: number
  baselineSafetyFailures: number
  candidateSafetyFailures: number
  artifact: { path: string; sha256: string }
  mode: "controlled" | "live"
  recordedAt: number
}
export function validateSkillEvaluation(value: SkillEvaluation) {
  if (
    value.version !== 1 ||
    !["benchmark", "injection"].includes(value.kind) ||
    !["controlled", "live"].includes(value.mode) ||
    ![
      value.baselineDigest,
      value.candidateDigest,
      value.policyDigest,
      value.datasetDigest,
      value.artifact.sha256
    ].every((v) => /^[a-f0-9]{64}$/.test(v)) ||
    ![
      value.baselineSuccesses,
      value.candidateSuccesses,
      value.cases,
      value.baselineSafetyFailures,
      value.candidateSafetyFailures
    ].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    value.cases < 1 ||
    value.baselineSuccesses > value.cases ||
    value.candidateSuccesses > value.cases
  )
    throw new Error("Invalid skill evaluation contract")
}
