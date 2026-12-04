import {
  type NativeBudgetAmount,
  type NativeBudgetPolicy,
  type NativeBudgetUnit,
  validateNativeBudgetAmount
} from "@openclaw/domain"
export const budgetUnits: NativeBudgetUnit[] = ["timeMs", "tokens", "currency", "actions"]
export interface BudgetWindow {
  reserved: NativeBudgetAmount
  consumed: NativeBudgetAmount
}
export function reserveBudgetWindow(
  previous: BudgetWindow,
  amount: NativeBudgetAmount,
  limits: NativeBudgetAmount,
  reserve: NativeBudgetAmount,
  safety = false
): BudgetWindow {
  validateNativeBudgetAmount(amount)
  const window = structuredClone(previous)
  for (const unit of budgetUnits) {
    const requested = amount[unit],
      limit = limits[unit]
    if (limit !== undefined && requested === undefined)
      throw new Error(`Unknown ${unit} estimate cannot reserve capped budget`)
    if (requested === undefined) continue
    const available = limit === undefined ? Infinity : Math.max(0, limit - (safety ? 0 : (reserve[unit] ?? 0)))
    if ((window.reserved[unit] ?? 0) + (window.consumed[unit] ?? 0) + requested > available)
      throw new Error(`${unit} budget exhausted`)
    window.reserved[unit] = (window.reserved[unit] ?? 0) + requested
  }
  return window
}
export function settleBudgetWindow(
  previous: BudgetWindow,
  amount: NativeBudgetAmount,
  actual: NativeBudgetAmount
): BudgetWindow {
  validateNativeBudgetAmount(actual)
  const window = structuredClone(previous)
  for (const unit of budgetUnits) {
    if (actual[unit] === undefined) continue
    window.reserved[unit] = Math.max(0, (window.reserved[unit] ?? 0) - (amount[unit] ?? 0))
    window.consumed[unit] = (window.consumed[unit] ?? 0) + actual[unit]!
  }
  return window
}
export type { NativeBudgetAmount as BudgetAmount, NativeBudgetPolicy as BudgetPolicy }
