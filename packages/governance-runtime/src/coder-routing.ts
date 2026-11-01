import { type NativeAutonomyPolicy, type NativeProposal, nativeCoderRoute } from "@openclaw/domain"
/** Public domain implementation reads only these fields; adapters retain their own storage/policy authority. */
export const coderTierDecision = nativeCoderRoute as (
  policy: Pick<NativeAutonomyPolicy, "coderAgentId" | "coderAgentIds" | "coderRouting">,
  proposal: Pick<NativeProposal, "allowedPaths" | "complexity"> & { quality?: { risk?: "low" | "medium" | "high" } },
  options?: { repairCount?: number; highRisk?: boolean }
) => ReturnType<typeof nativeCoderRoute>
export type CoderRouting = NonNullable<NativeAutonomyPolicy["coderRouting"]>
