import { redactLogText } from "@openclaw/domain"
export interface HealthReceipt {
  benefitObservation?: unknown
  targetId: string
  deployedSha: string
  artifactSha256: string
  healthy: boolean
  workflowPassed: boolean
  observedAt: number
  rolloutState: "settled" | "in_progress"
}
export function decodeDeploymentHealth(
  raw: string,
  expected: { targetId: string; revision: string; artifactSha256: string },
  now: number
): HealthReceipt | null {
  try {
    const r = JSON.parse(raw)
    if (
      r.targetId !== expected.targetId ||
      r.deployedSha !== expected.revision ||
      r.artifactSha256 !== expected.artifactSha256 ||
      !["settled", "in_progress"].includes(r.rolloutState) ||
      typeof r.healthy !== "boolean" ||
      typeof r.workflowPassed !== "boolean" ||
      !Number.isFinite(r.observedAt) ||
      r.observedAt > now ||
      now - r.observedAt > 60_000
    )
      return null
    return {
      targetId: r.targetId,
      deployedSha: r.deployedSha,
      artifactSha256: r.artifactSha256,
      healthy: r.healthy,
      workflowPassed: r.workflowPassed,
      observedAt: r.observedAt,
      rolloutState: r.rolloutState,
      ...(r.benefitObservation
        ? {
            benefitObservation: {
              metric: r.benefitObservation.metric,
              unit: r.benefitObservation.unit,
              value: r.benefitObservation.value,
              evidence:
                typeof r.benefitObservation.evidence === "string" ? redactLogText(r.benefitObservation.evidence) : ""
            }
          }
        : {})
    }
  } catch {
    return null
  }
}
