import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { T3BudgetLedger, T3Journal } from "@autocode/t3-runtime"
import { afterEach, describe, expect, it } from "vitest"

const cleanup: Array<() => void> = []
afterEach(() => {
  for (const action of cleanup.splice(0).reverse()) action()
})
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "t3-budget-"))
  cleanup.push(() => rmSync(dir, { force: true, recursive: true }))
  let now = Date.now()
  const journal = new T3Journal(join(dir, "journal"), () => now)
  cleanup.push(() => journal.close())
  const lease = journal.acquire("project", 1000)!
  const limits = { tokens: 100, timeMs: 100, currency: 10, actions: 10 }
  const policy = {
    version: 1 as const,
    limits: { project: limits, day: limits, workflow: limits, attempt: limits },
    safetyReserve: { tokens: 10 },
    unknownUsage: "hold" as const
  }
  const ledger = new T3BudgetLedger(journal, policy, () => now)
  const input = {
    id: "one",
    workflowId: "workflow",
    attempt: 1,
    purpose: "implementation",
    amount: { tokens: 60, timeMs: 20, currency: 2, actions: 1 }
  }
  const reserve = (value = input) => journal.transaction(lease, () => ledger.reserveInTransaction("project", value))
  return {
    dir,
    journal,
    lease,
    ledger,
    policy,
    input,
    reserve,
    advance: () => {
      now += 1001
    },
    clock: () => now
  }
}
describe("T3 atomic reviewed multidimensional budget ledger", () => {
  it("rolls back windows, audit, effect and reservation on failure; rejects nested or cross-project composition", () => {
    const f = fixture()
    expect(() =>
      f.journal.transaction(f.lease, () => {
        f.ledger.reserveInTransaction("project", f.input)
        f.journal.reserveEffectInTransaction("effect", "delegate_task", { clientRequestId: "one" })
        throw new Error("injected failure")
      })
    ).toThrow("injected failure")
    expect(f.journal.list("project", "budget-window")).toHaveLength(0)
    expect(f.journal.effect("effect")).toBeNull()
    expect(() => f.ledger.reserveInTransaction("project", f.input)).toThrow("transaction")
    expect(() => f.journal.transaction(f.lease, () => f.ledger.reserveInTransaction("other", f.input))).toThrow(
      "project mismatch"
    )
  })
  it("holds unknown units, settles them once, and records an overrun without discarding debt", () => {
    const f = fixture()
    f.reserve()
    f.ledger.settle(f.lease, "one", { tokens: 110 })
    expect(f.ledger.explain("project").windows[0]!.value).toMatchObject({
      reserved: { tokens: 0, timeMs: 20, currency: 2 },
      consumed: { tokens: 110 }
    })
    expect(f.ledger.explain("project").reservations[0]!.value.state).toBe("unknown")
    f.ledger.settle(f.lease, "one", { tokens: 110 })
    expect(f.ledger.explain("project").windows[0]!.value.consumed.tokens).toBe(110)
    f.ledger.settle(f.lease, "one", { tokens: 110, timeMs: 21, currency: 2, actions: 1 })
    expect(f.ledger.explain("project").reservations[0]!.value.state).toBe("settled")
    expect(() => f.ledger.settle(f.lease, "one", { tokens: 1 })).toThrow("cannot change")
    expect(() => f.reserve({ ...f.input, id: "two" })).toThrow("budget exhausted")
    expect(
      f.journal.db.prepare("SELECT count(*) AS n FROM events WHERE kind='budget.overrun'").get()!.n
    ).toBeGreaterThan(0)
  })
  it("preserves exact idempotency and caps across restart and competing journal connections", () => {
    const f = fixture()
    const first = f.reserve()
    expect(f.reserve()).toEqual(first)
    expect(() => f.reserve({ ...f.input, purpose: "changed" })).toThrow("identity reused")
    const other = new T3Journal(f.journal.path, f.clock)
    cleanup.push(() => other.close())
    const nextLedger = new T3BudgetLedger(other, f.policy, f.clock)
    expect(other.acquire("project")).toBeNull()
    f.advance()
    const lease = other.acquire("project", 1000)!
    expect(() => f.reserve({ ...f.input, id: "stale" })).toThrow("ownership")
    expect(() =>
      other.transaction(lease, () => nextLedger.reserveInTransaction("project", { ...f.input, id: "two" }))
    ).toThrow("budget exhausted")
    expect(nextLedger.explain("project").reservations).toHaveLength(1)
  })
})
