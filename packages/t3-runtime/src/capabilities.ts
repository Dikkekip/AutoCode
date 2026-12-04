import { createHash } from "node:crypto"
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs"
import { isAbsolute, join, relative, sep } from "node:path"
import {
  type CapabilityEvidence,
  type CapabilityRequirement,
  type CoderRouting,
  capabilityEligibility
} from "@autocode/governance-runtime"
import { authorizeT3Decision, prepareT3Mutation } from "./decisions.js"
import type { T3Journal, T3Lease } from "./journal.js"
import { digest } from "./personas.js"
export interface T3CapabilityEvidence extends CapabilityEvidence {
  providerInstanceId: string
}
export interface T3CapabilityBinding {
  agentId: string
  providerInstanceId: string
  model: string
  policyDigest: string
  datasetDigest: string
}
export type { T3HumanAdapter } from "./decisions.js"

import type { T3HumanAdapter } from "./decisions.js"
/** Protected local artifact read, separate from candidate source and worker text. */
export function readT3ProtectedArtifact(
  root: string,
  path: string,
  expectedDigest: string,
  maximumBytes = 1024 * 1024
): Buffer {
  if (!isAbsolute(root) || realpathSync(root) !== root || !isAbsolute(path))
    throw new Error("Canonical protected artifact root required")
  const rel = relative(root, path)
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    throw new Error("Artifact outside protected root")
  const rootStat = lstatSync(root)
  if (!rootStat.isDirectory() || rootStat.uid !== process.getuid?.() || (rootStat.mode & 0o077) !== 0)
    throw new Error("Private owned artifact root required")
  let current = root
  for (const component of rel.split(sep)) {
    current = join(current, component)
    if (lstatSync(current).isSymbolicLink()) throw new Error("Protected artifact links are not followed")
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || stat.size > maximumBytes)
      throw new Error("Bounded private regular artifact required")
    const bytes = Buffer.alloc(maximumBytes + 1)
    let length = 0
    while (length < bytes.length) {
      const n = readSync(fd, bytes, length, bytes.length - length, null)
      if (!n) break
      length += n
    }
    const raw = bytes.subarray(0, length)
    if (raw.length > maximumBytes || createHash("sha256").update(raw).digest("hex") !== expectedDigest)
      throw new Error("Protected artifact changed")
    return raw
  } finally {
    closeSync(fd)
  }
}
export function assertT3ProtectedRoot(root: string, repository: string): void {
  if (!isAbsolute(root) || realpathSync(root) !== root) throw new Error("Canonical protected root required")
  const stat = lstatSync(root)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw new Error("Private owned protected root required")
  const rel = relative(realpathSync(repository), root)
  if (!rel || (!rel.startsWith(`..${sep}`) && !isAbsolute(rel)))
    throw new Error("Protected artifacts must be outside candidate repository")
}
/** Local trusted-owner API. The adapter must authenticate independently of model-supplied JSON. */
export class T3CapabilityRegistry {
  constructor(
    readonly journal: T3Journal,
    readonly artifactRoot: string,
    readonly repository: string,
    readonly agentIds: readonly string[],
    private readonly clock = Date.now
  ) {
    assertT3ProtectedRoot(artifactRoot, repository)
  }
  approveCoderTiers(
    lease: T3Lease,
    policyDigest: string,
    routing: CoderRouting,
    allowedAgents: readonly string[],
    authorize: T3HumanAdapter
  ): void {
    routing = structuredClone(routing)
    allowedAgents = [...allowedAgents]
    prepareT3Mutation(this.journal, lease, (journal) => {
      const pools = [routing.simple, routing.routine, routing.veryComplex]
      const assigned = pools.flat()
      if (
        !/^[a-f0-9]{64}$/.test(policyDigest) ||
        pools.some((pool) => !pool.length) ||
        new Set(assigned).size !== assigned.length ||
        assigned.some((id) => !allowedAgents.includes(id)) ||
        allowedAgents.some((id) => !assigned.includes(id)) ||
        [...routing.simplePaths, ...routing.veryComplexPaths].some(
          (path) =>
            !path ||
            path.includes("\\") ||
            path.includes("\0") ||
            path.startsWith("/") ||
            path.split("/").some((p) => !p || p === "." || p === "..")
        )
      )
        throw new Error("Reviewed coder tiers must partition the authorized role pool with valid scope")
      const value = { policyDigest, routing, allowedAgents: [...allowedAgents].sort() },
        authority = authorizeT3Decision(
          journal,
          lease,
          {
            action: "capability.coder-tiers",
            policyDigest,
            subject: "implementation",
            payloadDigest: digest(value)
          },
          this.agentIds,
          this.clock,
          authorize
        )
      const row = journal.read(lease.projectId, "coder-tiers", "implementation")
      journal.write("coder-tiers", "implementation", value, row?.version ?? 0)
      journal.event("capability.coder-tiers-approved", "implementation", { authority, digest: digest(value) })
    })
  }
  coderTiers(projectId: string, policyDigest: string, allowedAgents: readonly string[]): CoderRouting {
    const value = this.journal.read<{ policyDigest: string; routing: CoderRouting; allowedAgents: string[] }>(
      projectId,
      "coder-tiers",
      "implementation"
    )?.value
    if (
      !value ||
      value.policyDigest !== policyDigest ||
      digest(value.allowedAgents) !== digest([...allowedAgents].sort())
    )
      throw new Error("Current independently reviewed coder tiers required")
    return value.routing
  }
  private substantiate(value: T3CapabilityEvidence): void {
    if (!value.providerInstanceId?.trim()) throw new Error("Exact measured provider required")
    const raw = readT3ProtectedArtifact(this.artifactRoot, value.artifact.path, value.artifact.sha256)
    const { artifact: _, ...expected } = value
    if (digest(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw))) !== digest(expected))
      throw new Error("Protected capability report does not substantiate measurements")
  }
  register(lease: T3Lease, value: T3CapabilityEvidence, authorize: T3HumanAdapter): string {
    value = structuredClone(value)
    return prepareT3Mutation(this.journal, lease, (journal) => {
      const id = digest(value)
      const authority = authorizeT3Decision(
        journal,
        lease,
        {
          action: "capability.register",
          policyDigest: value.policyDigest,
          subject: value.agentId,
          payloadDigest: id
        },
        this.agentIds,
        this.clock,
        authorize
      )
      this.substantiate(value)
      capabilityEligibility(
        value,
        {
          contextTokens: 1,
          structuredOutput: false,
          tools: [],
          cancellation: false,
          sessionResume: false,
          requireKnownCost: false
        },
        { agentId: value.agentId, model: value.model, policyDigest: value.policyDigest, allowControlled: true },
        this.clock()
      )
      if (!journal.read(lease.projectId, "capability-evidence", id)) {
        journal.write("capability-evidence", id, value, 0)
        journal.event("capability.reviewed", id, authority)
      }
      return id
    })
  }
  approve(
    lease: T3Lease,
    binding: T3CapabilityBinding,
    evidenceId: string,
    requirements: CapabilityRequirement,
    authorize: T3HumanAdapter
  ): void {
    binding = structuredClone(binding)
    requirements = structuredClone(requirements)
    prepareT3Mutation(this.journal, lease, (journal) => {
      const value = { binding, evidenceId, requirements }
      const authority = authorizeT3Decision(
        journal,
        lease,
        {
          action: "capability.requirements",
          policyDigest: binding.policyDigest,
          subject: binding.agentId,
          payloadDigest: digest(value)
        },
        this.agentIds,
        this.clock,
        authorize
      )
      this.eligible(journal, lease.projectId, binding, evidenceId, requirements)
      const row = journal.read(lease.projectId, "capability-requirements", binding.agentId)
      journal.write("capability-requirements", binding.agentId, value, row?.version ?? 0)
      journal.event("capability.requirements-approved", binding.agentId, authority)
    })
  }
  private eligible(
    journal: T3Journal,
    projectId: string,
    binding: T3CapabilityBinding,
    evidenceId: string,
    required: CapabilityRequirement
  ) {
    const evidence = journal.read<T3CapabilityEvidence>(projectId, "capability-evidence", evidenceId)?.value
    if (
      !evidence ||
      digest(evidence) !== evidenceId ||
      evidence.providerInstanceId !== binding.providerInstanceId ||
      evidence.datasetDigest !== binding.datasetDigest
    )
      throw new Error("Exact reviewed measured capability evidence missing")
    this.substantiate(evidence)
    const result = capabilityEligibility(evidence, required, binding, this.clock())
    if (!result.eligible) throw new Error(`Measured capability ineligible: ${result.reasons.join("; ")}`)
    return result
  }
  assert(projectId: string, binding: Omit<T3CapabilityBinding, "datasetDigest">) {
    const requirement = this.journal.read<{
      binding: T3CapabilityBinding
      evidenceId: string
      requirements: CapabilityRequirement
    }>(projectId, "capability-requirements", binding.agentId)?.value
    if (
      !requirement ||
      digest({ ...binding, datasetDigest: requirement.binding.datasetDigest }) !== digest(requirement.binding)
    )
      throw new Error("Reviewed capability route or policy changed")
    return this.eligible(this.journal, projectId, requirement.binding, requirement.evidenceId, requirement.requirements)
  }
}
