// Structured deployment health contracts; host time controls observation windows and deadlines.
import { readFileSync } from "node:fs"
import { isAbsolute } from "node:path"
import type { NativeAutonomyPolicy } from "@openclaw/domain"
import { nativeCoderAgentIds } from "@openclaw/domain"
import { nativeContentDigest } from "./provenance.js"

export {
  decodeDeploymentHealth as decodeNativeHealth,
  type HealthReceipt as NativeHealthReceipt
} from "@autocode/governance-runtime"
export function assertNativeDeploymentPolicy(policy: NativeAutonomyPolicy) {
  const p = policy.deployment
  if (
    !p?.targetId ||
    (!p.prepare && !/^[a-f0-9]{64}$/.test(p.artifactSha256 ?? "")) ||
    (!!p.prepare && !!p.artifactSha256) ||
    !/^[a-f0-9]{40,64}$/.test(p.previousKnownGood?.revision ?? "") ||
    !/^[a-f0-9]{64}$/.test(p.previousKnownGood?.artifactSha256 ?? "") ||
    !p.observationSeconds ||
    !p.reconciliationSeconds ||
    p.reconciliationSeconds < p.observationSeconds
  )
    throw new Error("Deployment requires target, artifact, known-good identity and bounded health observation policy")
  if (p.forwardOnly) {
    const plan = p.compatibilityPlan
    if (
      p.rollback ||
      !plan ||
      nativeCoderAgentIds(policy).includes(plan.reviewedBy) ||
      !isAbsolute(plan.artifact) ||
      nativeContentDigest(readFileSync(plan.artifact)) !== plan.sha256
    )
      throw new Error("Forward-only changes require independent compatibility evidence and prohibit generic rollback")
  }
  return p as typeof p & {
    targetId: string
    artifactSha256: string
    previousKnownGood: { revision: string; artifactSha256: string }
    observationSeconds: number
    reconciliationSeconds: number
  }
}
