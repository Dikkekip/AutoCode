// The hosted gate is additional to the local verification, review and readiness receipts.
// The only remote targets are a reviewed LawyerRAG branch and a squash PR into main.
import { digest } from "../../packages/t3-runtime/dist/index.js"
import { localContext, localPolicy, validateBackend } from "./t3-local-ci.mjs"
import { validateReleaseAdapter } from "./t3-release.mjs"

export const REPO = "Dikkekip/LawyerRAG"
export const REPO_ID = 1127097459
export const CI_ID = 222993637
export const ORIGIN = "https://github.com/" + REPO + ".git"
export const CI_PATH = ".github/workflows/ci.yml"
export const PR_URL = "https://github.com/" + REPO + "/pull/"
const sha = /^[0-9a-f]{40}$/
const gates = ["Required CI", "Backend", "Secret Scan", "Repository Integrity", "Detect Changes"]

export function requireThat(condition, message) {
  if (!condition) throw new Error(message)
}

export function assertPolicy(config, policy) {
  const permit = config.continuous?.delivery
  requireThat(
    config.projectKey === "lawyerrag-continuous" &&
      config.coordinator.managedHandoff === true &&
      config.continuous?.nativeHandoff?.boardId === "lawyerrag" &&
      config.coordinator.publication === "pull-request" &&
      permit?.repository === REPO &&
      permit.repositoryId === REPO_ID &&
      permit.base === "main" &&
      permit.mode === "reviewed-pr-merge" &&
      ((permit.deploy === false && permit.release === false && policy?.autoRelease === false) ||
        (permit.deploy === true && permit.release === true && policy?.autoRelease === true)) &&
      permit.requiredCheck === (permit.localCi?.publish === true ? localContext : "Required CI") &&
      permit.requireRepositoryApprovals === true &&
      sha.test(permit.workflowsTree) &&
      policy?.mode === "ready_pr" &&
      policy.requireCi === true &&
      policy.autoMerge === true &&
      policy.mergeMethod === "squash" &&
      policy.allowParallelLanes === false &&
      policy.maxOpenPrsPerLane === 1 &&
      ["approved", "none"].includes(policy.requireReviewDecision),
    "Reviewed LawyerRAG PR and merge authority with aligned release and deployment policy is required"
  )
  if (permit.localCi !== undefined) localPolicy(config)
  if (permit.release) validateReleaseAdapter(permit.releaseAdapter)
}

// Require an exact, independently reviewed candidate and the recorded trusted command results.
// Never infer acceptance from a board column, a worker's text, or a superseded failure reason.
export function acceptedCandidate(ctx, item) {
  const { engine, config } = ctx
  const { candidate, verification, review, proposal, assignments } = item
  const head = candidate?.revision
  requireThat(
    item.phase === "ready" &&
      item.admitted &&
      !item.publication &&
      !item.mergedRevision &&
      proposal?.lane === "app-core" &&
      item.source.repository === config.repository &&
      sha.test(head) &&
      candidate.committed?.base === item.source.revision &&
      sha.test(item.source.revision) &&
      sha.test(candidate.committed.tree),
    "Ready, committed app-core candidate required"
  )
  engine.assertAccepted(item, head)
  const final = assignments.slice(-3)
  const roles = ["verification", "review", "release"]
  requireThat(
    final.length === 3 &&
      final.every(
        (a, i) => a.role === roles[i] && a.status === "completed" && a.resultApplied && a.revision === head && a.taskId
      ) &&
      final[1].taskId === review.taskId &&
      new Set([...final.map((a) => a.taskId), candidate.implementationTaskId]).size === 4 &&
      assignments.some(
        (a) =>
          a.role === "implementation" &&
          a.taskId === candidate.implementationTaskId &&
          a.status === "completed" &&
          a.resultApplied
      ) &&
      review.findings.length === 0 &&
      review.criteria.length > 0 &&
      review.criteria.every((c) => c.passed && c.evidence.trim()) &&
      digest(review.criteria.map((c) => c.criterion).sort()) === digest([...proposal.acceptance].sort()),
    "Separate completed implementation, QA, review and readiness decisions required"
  )
  const steps = verification.commands
  const receipt = engine.journal.read(config.projectKey, "verification-receipt", final[0].id)?.value
  const recorded = engine.journal.effect("verify:" + final[0].id)
  requireThat(
    verification.treeDigest === candidate.treeDigest &&
      verification.isolation === "exported-command" &&
      verification.policyDigest === digest(config.verifier) &&
      verification.receiptDigest === digest({ candidate, commands: steps }) &&
      receipt &&
      digest(receipt.evidence) === digest(verification) &&
      digest(receipt.candidate) === digest(candidate) &&
      recorded?.status === "confirmed" &&
      recorded.projectId === config.projectKey &&
      recorded.tool === "command_verification" &&
      digest(recorded.result.evidence) === digest(verification) &&
      steps.length === 3 &&
      steps.every(
        (s, i) =>
          s.name === ["backend-lint", "backend-focused", "backend-baseline"][i] &&
          s.exitCode === 0 &&
          !s.timedOut &&
          s.completionConfirmed === true &&
          s.stdoutTail.trimEnd().split(/\r?\n/).at(-1) ===
            "AUTOCODE_VERIFIED " + item.source.revision + " " + head + " " + s.name
      ),
    "Missing or mismatched exact-revision verification evidence"
  )
  const branch = "autocode/lawyerrag-" + head.slice(0, 12)
  return { workflow: item.id, head, branch, base: item.source.revision, receipt: verification.receiptDigest }
}

export function assertNoDeployment(repo, workflows, hooks) {
  requireThat(
    repo?.id === REPO_ID &&
      repo.full_name === REPO &&
      repo.default_branch === "main" &&
      repo.private === true &&
      repo.archived === false &&
      repo.allow_squash_merge === true &&
      repo.permissions?.push === true,
    "LawyerRAG repository identity or permissions changed"
  )
  const allowed = new Set([
    CI_PATH,
    ".github/workflows/rd04-linux-evidence.yml",
    ".github/workflows/pr-3777-linux-baselines.yml",
    "dynamic/copilot-pull-request-reviewer/copilot-pull-request-reviewer",
    "dynamic/copilot-swe-agent/copilot"
  ])
  requireThat(
    Array.isArray(workflows?.workflows) &&
      workflows.total_count === workflows.workflows.length &&
      workflows.workflows.some((w) => w.path === CI_PATH && w.id === CI_ID && w.state === "active") &&
      workflows.workflows.some(
        (w) => w.path === ".github/workflows/container-build.yml" && w.state === "disabled_manually"
      ) &&
      workflows.workflows.every(
        (w) => w.state === "disabled_manually" || (w.state === "active" && allowed.has(w.path))
      ),
    "Deployment or unreviewed workflow enabled, or expected CI unavailable"
  )
  requireThat(
    Array.isArray(hooks) &&
      hooks.length < 100 &&
      hooks.every(
        (h) =>
          h.active === false ||
          (h.active === true &&
            Array.isArray(h.events) &&
            h.events.every(
              (e) =>
                !["*", "push", "pull_request", "create", "workflow_run", "check_suite", "check_run", "status"].includes(
                  e
                )
            ))
      ),
    "Repository automation needs review before publication"
  )
}

export const query = `query($number:Int!) {
  repository(owner:"Dikkekip", name:"LawyerRAG"){
    databaseId
    ref(qualifiedName:"refs/heads/main"){target{oid} branchProtectionRule{requiresApprovingReviews requiredApprovingReviewCount requiresStatusChecks requiredStatusCheckContexts}}
    pullRequest(number:$number){
      number url state merged closed mergeCommit{oid} reviewDecision mergeable mergeStateStatus baseRefName headRefName headRefOid baseRefOid headRepository{databaseId}
      isDraft author{login} reviewRequests(first:1){totalCount}
      latestOpinionatedReviews(first:50){nodes{state author{login} commit{oid}} pageInfo{hasNextPage}}
      reviewThreads(first:100){
        nodes{id isResolved path line comments(first:5){pageInfo{hasNextPage} nodes{author{login} body}}}
        pageInfo{hasNextPage}
      }
      commits(last:1){nodes{commit{oid statusCheckRollup{state contexts(first:100){pageInfo{hasNextPage} nodes{
        __typename
        ... on CheckRun { name status conclusion checkSuite{app{databaseId} workflowRun{event databaseId workflow{databaseId}}}}
        ... on StatusContext{id context state description creator{login} commit{oid}}
      }}}}}}
    }
  }
}`

export function assertPullRequest(repository, target, number) {
  const p = repository?.pullRequest
  requireThat(
    repository?.databaseId === REPO_ID &&
      p?.headRepository?.databaseId === REPO_ID &&
      Number.isSafeInteger(number) &&
      number > 0 &&
      p.number === number &&
      p.url === PR_URL + number &&
      p.author?.login === "Dikkekip" &&
      p.baseRefName === "main" &&
      p.headRefName === target.branch &&
      p.headRefOid === target.head &&
      p.commits?.nodes?.length === 1 &&
      p.commits.nodes[0]?.commit?.oid === target.head &&
      sha.test(repository.ref?.target?.oid) &&
      sha.test(p.baseRefOid),
    "Pull request repository, author, branch, base or reviewed head changed"
  )
  return p
}

function complete(connection) {
  return connection?.pageInfo?.hasNextPage === false && Array.isArray(connection.nodes)
}

function reviewBot(login) {
  return (
    typeof login === "string" &&
    (["chatgpt-codex-connector", "copilot-pull-request-reviewer", "github-actions"].includes(login) ||
      login.endsWith("[bot]"))
  )
}

export function normalizeFeedback(value) {
  return String(value ?? "")
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
    .trim()
}

function discussion(p) {
  const threads = p.reviewThreads?.nodes
  const unresolved = (Array.isArray(threads) ? threads : []).filter((thread) => thread && thread.isResolved !== true)
  const autoRepairable =
    complete(p.reviewThreads) &&
    threads.every((thread) => typeof thread?.isResolved === "boolean") &&
    complete(p.latestOpinionatedReviews) &&
    p.latestOpinionatedReviews.nodes.every((review) => ["APPROVED", "DISMISSED"].includes(review?.state)) &&
    p.reviewRequests?.totalCount === 0 &&
    [null, "APPROVED"].includes(p.reviewDecision) &&
    unresolved.every(
      ({ comments }) =>
        complete(comments) &&
        comments.nodes.length > 0 &&
        comments.nodes.every((comment) => reviewBot(comment?.author?.login))
    )
  const unresolvedThreads = unresolved.map(({ id, path, line, comments }) => {
    const first = comments?.nodes?.[0]
    return { id, path, line, author: first?.author?.login, body: normalizeFeedback(first?.body).slice(0, 400) }
  })
  return { unresolvedThreads, botOnly: autoRepairable && unresolved.length > 0, autoRepairable }
}

function validJob(job) {
  if (job?.__typename === "CheckRun")
    return (
      typeof job.name === "string" &&
      typeof job.status === "string" &&
      job.status.trim().length > 0 &&
      (job.status !== "COMPLETED" || (typeof job.conclusion === "string" && job.conclusion.trim().length > 0))
    )
  return (
    job?.__typename === "StatusContext" &&
    typeof job.context === "string" &&
    ["SUCCESS", "FAILURE", "ERROR", "PENDING", "EXPECTED"].includes(job.state)
  )
}

// A custom commit status by itself is never evidence. Bind the observed GitHub
// object to the private verification record and the recorded status write.
export function localStatus(config, target, main, proof) {
  const { identity, results } = proof
  requireThat(
    identity.workflow === target.workflow &&
      identity.head === target.head &&
      identity.main === main &&
      identity.receipt === target.receipt &&
      sha.test(identity.tree) &&
      digest(identity.local) === digest(localPolicy(config)) &&
      proof.digest === digest({ identity, results }) &&
      ["lint", "focused", "baseline", "schema", "local"].every((name) => results[name]?.passed === true) &&
      ["secrets", "workflows", "openapi", "backend", "aggregate"].every((name) =>
        /^[0-9a-f]{64}$/.test(results.local.outputs?.[name])
      ),
    "Local CI is incomplete or belongs to a different revision"
  )
  validateBackend(results.local)
  return {
    context: localContext,
    state: "success",
    description: "Passed on main " + main.slice(0, 12) + " | verified result " + proof.digest
  }
}

export function mergeGate(repository, target, number, policy, local = undefined) {
  const p = assertPullRequest(repository, target, number)
  if (p.state === "MERGED" && p.closed === true && p.merged === true && sha.test(p.mergeCommit?.oid))
    return { action: "merged", sha: p.mergeCommit.oid }
  if (p.state === "CLOSED" && p.closed === true && p.merged === false) return { action: "closed-unmerged" }
  requireThat(
    p.state === "OPEN" && p.closed === false && p.merged === false && p.mergeCommit === null,
    "Inconsistent open pull request"
  )
  const block = (reason, ciStatus = "pending") => ({ action: "hold", reason, ciStatus })
  if (p.isDraft !== false || p.baseRefOid !== repository.ref.target.oid) return block("draft-or-base-moved")
  if (p.mergeable === "CONFLICTING" || p.mergeStateStatus === "DIRTY") return block("conflict")
  const rollup = p.commits.nodes[0].commit.statusCheckRollup
  if (!rollup || !complete(rollup.contexts)) return block("missing-or-incomplete-checks")
  const jobs = rollup.contexts.nodes
  if (!jobs.every(validJob)) return block("missing-or-incomplete-checks")
  if (["FAILURE", "ERROR"].includes(rollup.state)) {
    const failedChecks = new Set()
    for (const job of jobs) {
      if (job.__typename === "CheckRun") {
        if (job.status !== "COMPLETED") return block("pending-checks")
        if (!["SUCCESS", "SKIPPED", "NEUTRAL"].includes(job.conclusion) && job.name.trim())
          failedChecks.add(job.name.trim())
      } else {
        if (["PENDING", "EXPECTED"].includes(job.state)) return block("pending-checks")
        if (["FAILURE", "ERROR"].includes(job.state) && job.context.trim()) failedChecks.add(job.context.trim())
      }
    }
    return {
      ...block("failed-checks", "failed"),
      failedChecks: [...failedChecks],
      autoRepairable: discussion(p).autoRepairable
    }
  }
  if (rollup.state !== "SUCCESS") return block("pending-checks")
  if (
    jobs.some((j) =>
      j.__typename === "StatusContext"
        ? j.state !== "SUCCESS"
        : j.__typename !== "CheckRun" ||
          j.status !== "COMPLETED" ||
          !["SUCCESS", "SKIPPED", "NEUTRAL"].includes(j.conclusion)
    )
  )
    return block("unsuccessful-checks")
  const runIds = new Set()
  if (local !== undefined) {
    const matches = jobs.filter((j) => j.context === localContext || j.name === localContext)
    const status = matches[0]
    if (
      !local ||
      matches.length !== 1 ||
      status.__typename !== "StatusContext" ||
      status.creator?.login !== "Dikkekip" ||
      status.commit?.oid !== target.head ||
      status.state !== "SUCCESS" ||
      !local.id ||
      status.id !== local.id ||
      local.main !== p.baseRefOid ||
      local.head !== target.head ||
      status.description !== local.description ||
      !/^[a-f0-9]{64}$/.test(local.proof)
    )
      return block("missing-or-untrusted-local-ci")
  }
  for (const name of local === undefined ? gates : []) {
    const matches = jobs.filter((j) => j.name === name || j.context === name)
    const job = matches[0]
    const run = job?.checkSuite?.workflowRun
    if (
      matches.length !== 1 ||
      job.__typename !== "CheckRun" ||
      job.conclusion !== "SUCCESS" ||
      job.checkSuite?.app?.databaseId !== 15368 ||
      run?.workflow?.databaseId !== CI_ID ||
      run.event !== "pull_request" ||
      !Number.isSafeInteger(run.databaseId) ||
      run.databaseId <= 0
    )
      return block("missing-or-untrusted-" + name)
    runIds.add(run.databaseId)
  }
  if (local === undefined && runIds.size !== 1) return block("mixed-check-runs")
  const rule = repository.ref.branchProtectionRule
  if (
    rule !== null &&
    (typeof rule?.requiresApprovingReviews !== "boolean" ||
      typeof rule.requiresStatusChecks !== "boolean" ||
      (rule.requiresApprovingReviews &&
        (!Number.isSafeInteger(rule.requiredApprovingReviewCount) || rule.requiredApprovingReviewCount < 0)) ||
      (rule.requiresStatusChecks &&
        (!Array.isArray(rule.requiredStatusCheckContexts) ||
          !rule.requiredStatusCheckContexts.every((name) =>
            jobs.some(
              (j) => (j.name === name && j.conclusion === "SUCCESS") || (j.context === name && j.state === "SUCCESS")
            )
          ))))
  )
    return block("branch-protection")
  const { autoRepairable, botOnly, unresolvedThreads } = discussion(p)
  if (!autoRepairable || unresolvedThreads.length)
    return { ...block("review-or-discussion", "passed"), botOnly, unresolvedThreads }
  const approved = new Set(
    p.latestOpinionatedReviews.nodes
      .filter(
        (r) =>
          r.state === "APPROVED" &&
          r.author?.login &&
          r.author.login !== p.author.login &&
          r.commit?.oid === target.head
      )
      .map((r) => r.author.login)
  )
  const needApproval =
    rule?.requiresApprovingReviews || policy.requireReviewDecision === "approved" || p.reviewDecision === "APPROVED"
  if (
    needApproval &&
    (p.reviewDecision !== "APPROVED" ||
      !Number.isSafeInteger(rule?.requiredApprovingReviewCount ?? 0) ||
      approved.size < Math.max(1, rule?.requiredApprovingReviewCount ?? 0))
  )
    return block("approval-required", "passed")
  if (p.mergeable !== "MERGEABLE" || p.mergeStateStatus !== "CLEAN") return block("github-merge-restriction", "passed")
  const evidence = local ? { localProof: local.proof, statusId: local.id } : { runId: [...runIds][0] }
  return { action: "eligible", ...evidence, base: p.baseRefOid, approvals: approved.size }
}

export function assertCheckRun(run, target, gate) {
  requireThat(
    run?.id === gate.runId &&
      run.workflow_id === CI_ID &&
      run.path === CI_PATH &&
      run.event === "pull_request" &&
      run.status === "completed" &&
      run.conclusion === "success" &&
      run.repository?.id === REPO_ID &&
      run.head_repository?.id === REPO_ID &&
      run.head_sha === target.head &&
      run.head_branch === target.branch,
    "Required CI did not run successfully on this reviewed branch and SHA"
  )
}
