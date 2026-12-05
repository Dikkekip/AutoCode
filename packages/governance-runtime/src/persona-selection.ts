export interface PersonaSelectionInput {
  id: string
  weight: number
  dispatches: number
  observations: number
  accepted: number
}
/** Counts refer to independently observed review/admission outcomes, never model
 * efficacy or deployment. Exploration is a reviewed preference, not a measurement. */
export function evidencePersonaSelection(candidates: readonly PersonaSelectionInput[], explorationTrials = 2) {
  if (
    !candidates.length ||
    !Number.isSafeInteger(explorationTrials) ||
    explorationTrials < 0 ||
    explorationTrials > 100
  )
    throw new Error("Reviewed bounded persona exploration required")
  for (const c of candidates)
    if (
      !c.id ||
      !Number.isFinite(c.weight) ||
      c.weight <= 0 ||
      ![c.dispatches, c.observations, c.accepted].every((n) => Number.isSafeInteger(n) && n >= 0) ||
      c.accepted > c.observations
    )
      throw new Error("Invalid persona evidence")
  const exploration = candidates.some((c) => c.dispatches < explorationTrials)
  const ranked = candidates
    .map((c) => ({
      ...c,
      basis: "independent outcome counts and reviewed quota preferences",
      score: c.dispatches / (c.weight * (exploration ? 1 : 1 + (c.accepted + 1) / (c.observations + 2)))
    }))
    .sort(
      (a, b) =>
        (exploration ? Number(b.dispatches < explorationTrials) - Number(a.dispatches < explorationTrials) : 0) ||
        a.score - b.score ||
        a.id.localeCompare(b.id)
    )
  return { personaId: ranked[0]!.id, exploration, ranked }
}
