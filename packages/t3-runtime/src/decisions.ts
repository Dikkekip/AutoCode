import { randomUUID } from "node:crypto"
import { type HumanDecision, requireIndependentHuman } from "@autocode/governance-runtime"
import type { T3Journal, T3Lease } from "./journal.js"
import { digest } from "./personas.js"

export interface T3DecisionBinding {
  version: 1
  projectId: string
  action: string
  subject: string
  workflowId: string | null
  sourceDigest: string
  policyDigest: string
  payloadDigest: string
  stateDigest: string
  replayId: string
  issuedAt: number
  expiresAt: number
}
export interface T3HumanDecision extends HumanDecision {
  binding: T3DecisionBinding
}
/** Injected by an authenticated host, never deserialized from worker output. */
export type T3HumanAdapter = (binding: Readonly<T3DecisionBinding>) => unknown

const preflights = new WeakMap<T3Journal, { stateDigest: string; checks: Array<() => void> }>()
/** Optimistic unit of work. External authentication and protected reads run without a
 * SQLite write lock. Only staged record/audit writes are applied under the fence,
 * after exact read-set (including absent records and list phantoms) revalidation.
 * The view deliberately exposes no DB, transaction, effect or ownership APIs. */
export function prepareT3Mutation<T>(journal: T3Journal, lease: T3Lease, action: (view: T3Journal) => T): T {
  journal.assertOutsideTransaction()
  journal.assertOwner(lease)
  const reads = new Map<string, { project: string; kind: string; id?: string; hash: string }>()
  const staged = new Map<string, { kind: string; id: string; version: number; value: unknown }>()
  const operations: Array<() => void> = []
  const key = (kind: string, id: string) => JSON.stringify([kind, id])
  const observe = (project: string, kind: string, id?: string) => {
    if (project !== lease.projectId) throw new Error("Cross-project governance read")
    const value = id === undefined ? journal.list(project, kind) : journal.read(project, kind, id)
    const k = JSON.stringify([project, kind, id ?? null]),
      hash = digest(value)
    if (reads.has(k) && reads.get(k)!.hash !== hash) throw new Error("Governance changed during preflight")
    reads.set(k, { project, kind, ...(id === undefined ? {} : { id }), hash })
    return value
  }
  const context = { stateDigest: "", checks: [] as Array<() => void> }
  // Snapshot identity is also bound into each host challenge.
  context.stateDigest = digest(
    journal.db
      .prepare("SELECT kind,id,version,data FROM records WHERE project=? ORDER BY kind,id")
      .all(lease.projectId)
      .map((row) => ({ ...row }))
  )
  const view = new Proxy({} as T3Journal, {
    get(_target, property) {
      if (property === "read")
        return (project: string, kind: string, id: string) => {
          const base = observe(project, kind, id)
          const s = staged.get(key(kind, id))
          return structuredClone(s ? { version: s.version, value: s.value } : base)
        }
      if (property === "list")
        return (project: string, kind: string) => {
          const rows = observe(project, kind) as Array<{ id: string; version: number; value: unknown }>
          const result = new Map(rows.map((r) => [r.id, r]))
          for (const s of staged.values())
            if (s.kind === kind) result.set(s.id, { id: s.id, version: s.version, value: s.value })
          return structuredClone([...result.values()].sort((a, b) => a.id.localeCompare(b.id)))
        }
      if (property === "write")
        return (kind: string, id: string, value: unknown, expected: number) => {
          const base = observe(lease.projectId, kind, id) as { version: number } | null
          const version = staged.get(key(kind, id))?.version ?? base?.version ?? 0
          if (version !== expected) throw new Error("Governance version conflict")
          const frozen = structuredClone(value)
          staged.set(key(kind, id), { kind, id, value: frozen, version: version + 1 })
          operations.push(() => {
            journal.write(kind, id, frozen, expected)
          })
          return version + 1
        }
      if (property === "event")
        return (kind: string, subject: string, data: unknown) => {
          const frozen = structuredClone(data)
          operations.push(() => journal.event(kind, subject, frozen))
        }
      if (property === "assertTransaction")
        return (project: string) => {
          if (project !== lease.projectId) throw new Error("Cross-project governance mutation")
        }
      throw new Error(`Unsupported governance preflight operation: ${String(property)}`)
    }
  })
  preflights.set(view, context)
  try {
    const result = action(view)
    if (result && typeof (result as { then?: unknown }).then === "function")
      throw new Error("Synchronous preflight required")
    return journal.transaction(lease, () => {
      const current = digest(
        journal.db
          .prepare("SELECT kind,id,version,data FROM records WHERE project=? ORDER BY kind,id")
          .all(lease.projectId)
          .map((row) => ({ ...row }))
      )
      if (current !== context.stateDigest) throw new Error("Governance changed during preflight")
      for (const r of reads.values()) {
        const value = r.id === undefined ? journal.list(r.project, r.kind) : journal.read(r.project, r.kind, r.id)
        if (digest(value) !== r.hash) throw new Error("Governance changed during preflight")
      }
      for (const check of context.checks) check()
      for (const operation of operations) operation()
      return result
    })
  } finally {
    preflights.delete(view)
  }
}

export function authorizeT3Decision(
  journal: T3Journal,
  lease: T3Lease,
  input: {
    action: string
    subject: string
    payloadDigest: string
    workflowId?: string
    policyDigest?: string
    expiresAt?: number
  },
  agents: readonly string[],
  clock: () => number,
  authenticate: T3HumanAdapter
): T3HumanDecision {
  const preflight = preflights.get(journal)
  if (!preflight) throw new Error("Host authentication must precede fenced mutation")
  const workflow = input.workflowId
    ? journal.read<{ source: { digest: string }; policyDigest: string }>(lease.projectId, "workflow", input.workflowId)
        ?.value
    : null
  if (input.workflowId && !workflow) throw new Error("Current decision workflow missing")
  const workflows = journal.list<{ source?: { digest: string }; policyDigest?: string }>(lease.projectId, "workflow")
  const binding: T3DecisionBinding = {
    version: 1,
    projectId: lease.projectId,
    action: input.action,
    subject: input.subject,
    workflowId: input.workflowId ?? null,
    sourceDigest: workflow?.source?.digest ?? digest(workflows.map((w) => [w.id, w.value.source?.digest ?? null])),
    policyDigest:
      input.policyDigest ??
      workflow?.policyDigest ??
      digest(workflows.map((w) => [w.id, w.value.policyDigest ?? null])),
    payloadDigest: input.payloadDigest,
    stateDigest: preflight.stateDigest,
    replayId: randomUUID(),
    issuedAt: clock(),
    expiresAt: Math.min(clock() + 60000, input.expiresAt ?? Infinity)
  }
  const returned = structuredClone(authenticate(Object.freeze(structuredClone(binding)))) as T3HumanDecision
  requireIndependentHuman(returned, agents)
  const check = () => {
    if (
      !returned?.binding ||
      digest(returned.binding) !== digest(binding) ||
      !Number.isFinite(clock()) ||
      clock() < binding.issuedAt ||
      clock() >= binding.expiresAt
    )
      throw new Error("Exact fresh replay-bound authenticated host decision required")
  }
  check()
  preflight.checks.push(check)
  if (journal.read(lease.projectId, "human-decision", binding.replayId)) throw new Error("Human decision replay")
  journal.write("human-decision", binding.replayId, returned, 0)
  return returned
}

export interface T3DispatchPolicy {
  version: 1
  policyDigest: string
  mode: "governed" | "compatibility"
  rationale: string
}
export function approveT3DispatchPolicy(
  journal: T3Journal,
  lease: T3Lease,
  policy: T3DispatchPolicy,
  agents: readonly string[],
  authenticate: T3HumanAdapter,
  clock = Date.now
): void {
  const value = structuredClone(policy)
  prepareT3Mutation(journal, lease, (view) => {
    if (
      value.version !== 1 ||
      !/^[a-f0-9]{64}$/.test(value.policyDigest) ||
      !["governed", "compatibility"].includes(value.mode) ||
      !value.rationale?.trim()
    )
      throw new Error("Explicit reviewed dispatch policy required")
    const authority = authorizeT3Decision(
      view,
      lease,
      { action: "dispatch.policy", subject: "project", policyDigest: value.policyDigest, payloadDigest: digest(value) },
      agents,
      clock,
      authenticate
    )
    const row = view.read(lease.projectId, "dispatch-policy", "project")
    view.write("dispatch-policy", "project", { policy: value, authority }, row?.version ?? 0)
  })
}
export function reviewedT3DispatchPolicy(
  journal: T3Journal,
  projectId: string,
  policyDigest: string
): T3DispatchPolicy {
  const row = journal.read<{ policy: T3DispatchPolicy; authority: T3HumanDecision }>(
    projectId,
    "dispatch-policy",
    "project"
  )?.value
  const decision = row && journal.read(projectId, "human-decision", row.authority.binding.replayId)?.value
  if (
    !row ||
    row.policy.version !== 1 ||
    row.policy.policyDigest !== policyDigest ||
    !["governed", "compatibility"].includes(row.policy.mode) ||
    !decision ||
    digest(decision) !== digest(row.authority) ||
    row.authority.binding.action !== "dispatch.policy" ||
    row.authority.binding.projectId !== projectId ||
    row.authority.binding.policyDigest !== policyDigest ||
    row.authority.binding.payloadDigest !== digest(row.policy)
  )
    throw new Error("Current trusted reviewed dispatch policy required")
  return row.policy
}
