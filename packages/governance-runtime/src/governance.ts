export interface HumanDecision {
  operatorId: string
  rationale: string
}
export function requireIndependentHuman(authority: HumanDecision, agentIds: readonly string[]): void {
  if (!authority?.operatorId?.trim() || agentIds.includes(authority.operatorId) || !authority.rationale?.trim())
    throw new Error("Independent authenticated operator decision required")
}
export type GovernanceMode = "observe" | "propose" | "implement-human-review" | "staging-canary" | "application-release"
export type GovernanceAction =
  | "inspect"
  | "investigate"
  | "propose"
  | "implement"
  | "verify"
  | "review"
  | "release"
  | "deploy"
  | "rollback"
const ranks: Record<GovernanceMode, number> = {
  observe: 0,
  propose: 1,
  "implement-human-review": 2,
  "staging-canary": 3,
  "application-release": 4
}
const required: Record<GovernanceAction, number> = {
  inspect: 0,
  investigate: 1,
  propose: 1,
  implement: 2,
  verify: 2,
  review: 2,
  release: 3,
  deploy: 3,
  rollback: 3
}
export function governanceModeAllows(mode: GovernanceMode, action: GovernanceAction): boolean {
  return ranks[mode] >= required[action]
}
