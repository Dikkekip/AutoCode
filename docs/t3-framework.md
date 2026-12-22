# AutoCode T3 Framework

AutoCode T3 combines AutoCode's governed persona workflow with T3 Code's native multi-provider orchestration primitives (`delegate_task`, `task_status`, `task_cancel`, `schedule_task`, `link_pull_request`, `watch_pull_request`).

## Runtime architecture

| Layer | Owned by | What it guarantees |
| --- | --- | --- |
| Multi-provider agents & isolated worktrees | T3 Code (`delegate_task`) | Native cross-model routing (e.g., Codex implements, Claude/Gemini reviews), isolated git worktrees, event-driven completion wakeups |
| Persona discovery, planning, scope locking & state machine | `@autocode/t3-runtime` (`T3WorkflowEngine` + `T3Journal`) | Fenced SQLite leases, non-overlapping scope reservations, dependency DAGs, hard repair & invalid-result retry caps |
| Turn-based orchestration | `T3TurnDriver` + `scripts/autocode-t3.mjs` | Zero interactive PTY pipes; delivery-first priority (`release > review > verification > implementation > design > planner > research`), parallel dispatch, crash-safe two-phase effect custody |
| Independent host verification | `verifyT3Candidate` (Docker) or `verifyT3CandidateCommands` (`exported-command`) | Both use committed candidate source and host-generated evidence. Protected candidate policy requires the immutable Docker verifier. |
| Invalid-result recovery | `validateWorkerEnvelope` and `rejectCompletedAssignment` | The coordinator and turn driver use the same journaled invalid-result disposition and bounded retry policy for rejected worker results. |
| Host events and recovery | `host-events.ts` and `recovery.ts` | The runtime exposes task-bound terminal wake coalescing, question and answer bindings, disabled intake specifications, sanitized snapshots, and independently reviewed recovery plans. |
| PR & release tracking | `recordPullRequest` + `recordClosure` + T3 `watch_pull_request` | Exact-head PR tracking, automatic head-drift invalidation, and `Done` only on observed merge + closure |

The unified branch includes the Cycle 2 shared governance changes from `a395949`.
T3 and the native adapters reuse the public governance package for committed
candidate coverage and risk, budget decisions, resolution deduplication and
other policy contracts. The turn CLI passes configured candidate and budget policies to
the workflow engine. The Cycle 3 host event and recovery APIs have local
coverage. Actual-input wake handling, host adoption and independent release
qualification still require retained evidence.

## Subscription-aware operation

An existing dispatcher can invoke `node scripts/autocode-t3.mjs tick --config /abs/private/config.json --apply`.
Omit `--apply` for a preflight that never fetches, changes provider or sends a message.
It uses an existing top-level T3 coordinator on a dedicated clean `t3/` branch.
Only the coordinator invokes `delegate_task`. T3 supplies child worktrees and completion events.
The dispatcher exits after each check. It never creates a timer, launches a thread or polls children.

Keep both configuration blocks in the private project file and keep per-role routing explicit.
Use the authenticated ChatGPT account ID digest, the explicitly allowed model identifiers from the
T3 catalogue and absolute CLI paths on the host. The following values illustrate the shape.

```json
{
  "subscriptionQuota": {
    "codexBin": "/absolute/bin/codex",
    "agyBin": "/absolute/bin/agy",
    "codexAccountSha256": "<64 lowercase hex characters>",
    "models": { "codex": "gpt-example", "antigravity": "gemini-example" },
    "reservePercent": 10
  },
  "continuous": {
    "t3Bin": "/absolute/bin/t3",
    "branch": "t3/dedicated",
    "operatorFile": "/abs/private/OPERATOR.md",
    "operatorSha256": "<SHA-256 of the exact coordinator message>",
    "dailyDispatchLimit": 72,
    "refreshMain": true,
    "originSha256": "<SHA-256 of the trimmed origin URL>"
  }
}
```

Set `coordinator.publication` to `local` for local handoff. The coordinator message must describe
its authority and include the project command paths, mark-before-send, receipt capture, terminal
import and stop conditions. When replacing native operation, also configure
`continuous.nativeHandoff` with `binary`, `boardId`, `revision` and `freezeRevision` from the
paused board. The native control revisions, absence of active work and available resources must
remain verifiable. Never copy authorization or a journal from a previous pilot.

* `quota` reads ordinary five-hour and weekly windows from Codex app-server and the Gemini
  group of the Antigravity CLI usage command. It does not submit inference prompts, buy
  credits, reset limits or use API keys. Both windows must exceed the reserve. Unknown,
  expired or malformed readings disable the affected provider until a fresh successful check.
  A reserve applies at admission. It cannot interrupt an in-flight request at an exact balance.
* `status` shows quota, current assignments and local candidates with exact commit, verification
  and review state, the daily dispatch count, and the local handoff limit. `board` inspects
  the journal without any provider calls.
* `next` checks quota again under the project lease. It permits one worker, respects the
  daily UTC dispatch limit and selects from the two configured subscriptions. A depleted
  coordinator yields so it can be switched when idle. Prepared requests retain their original
  identity and target. Run `mark-sent` immediately before dispatch and use the exact arguments.
* `pause`, `freeze` and `resume` control intake. Handle any freeze cancellation instructions
  through T3. Uncertain sends, active or unapplied assignments, questions, operator holds,
  changed sources and full review queues block more work. If a coordinator wake loses
  its acknowledgement, a later check can confirm one exact, uniquely tagged user message
  in the owning T3 thread. Missing or ambiguous evidence preserves the hold. Child sends
  require their own host receipts. Never blindly repeat a send.
* T3 can mark a thread `settled` when a run completes. The coordinator still needs
  future wakes for new work. An idle or completed coordinator remains eligible only
  with no active run or pending requests, matching ownership, checkout and provider
  settings, and no archive or snooze. A waiting coordinator can also resume if its
  only task is the monitor for its one open, independently reviewed PR. The usual
  quota and control checks still apply.
* Discovery runs once per source, goal, policy, skill and research persona. Delivery has
  priority. Only idle discovery may fast-forward the owned branch from its pinned upstream.
  A no-op or planner defer does not cause an immediate repeat. Verified local candidates stay
  in `ready` until an authorized handoff. A local test receipt does not establish merge or release.

### Reviewed PR delivery

For an explicitly authorized project, the optional managed handoff connects a reviewed
candidate to a GitHub pull request. The project adapter lives under `profiles/<project>/`.
Set `coordinator.publication` to `pull-request` and `coordinator.managedHandoff` to true
only with an installed adapter, matching promotion policy and a pinned operator prompt.
The existing quota-aware dispatcher picks the oldest eligible unopened candidate when
there is capacity. Local-only projects keep their current behavior.

1. Preview with `deliver --config ABS --workflow ID`. The adapter checks the source,
   committed tree, verification receipt, independent review, and readiness decision.
2. On a handoff wake, the designated coordinator uses the same command with `--apply`.
   This tests the change on current main, creates a new branch at the reviewed commit
   and opens one PR. Link it immediately in T3 and watch until merged. The timer never
   polls the PR. The next PR waits for this one to merge or close. Independent
   local work can continue alongside its watch.
3. On a PR event, repeat the guarded command for the same workflow. The adapter requires
   successful checks on that head from the expected workflow, any required approvals,
   resolved reviews, and a clean merge state. It rechecks the base and patch before
   squash merging. Only a matching, closed GitHub PR and observed commit on main can
   advance the workflow to `done`. Closing without merge never reopens a PR.
4. Every write has a durable intent. For a host with a GitHub connector, `--apply
   --connector` reserves the create or merge operation and returns the connector inputs.
   Use those arguments once. Repeat the command to observe the result from GitHub.
   A lost reply without a matching observation blocks further sends. Do not manufacture
   a receipt, repeat an uncertain operation, or remove the journal to clear a hold.

The operator can inspect `status` for the current PR and next workflow. A changed
workflow definition, newly enabled deployment path, unexpected remote, stale approval,
or mismatch between tested and observed sources requires investigation.

The [LawyerRAG local CI and remote build guide](../profiles/lawyerrag/t3-local-ci.md)
covers the opt-in single GitHub status, local evidence, and restricted Reports UI
worker. The default adapter continues to require hosted CI.

### Automated PR repair

Set `continuous.delivery.autoRepairPrFeedback` to `true` to let direct `deliver --apply`
comment on and close a PR for named failed checks or unresolved bot-only review
threads. The bot review path requires complete review data with no pending review
requests or change requests. Connector mode leaves these holds for the operator.
`continuous.delivery.maxPrRepairs` caps closures per workflow (default 2, zero disables
them). At the cap the PR stays open on hold.

The workflow archives the closed PR and returns to implementation at the original
source revision. Each replacement requires fresh verification, review and readiness.
Attempt numbers keep increasing, and each replacement gets its own ordinary repair
budget. A lost close response can be reconciled against the same closed, unmerged
PR and reviewed head. An unrelated closure never starts repair.

### LawyerRAG autorelease

PR-only delivery requires `continuous.delivery.release`, `continuous.delivery.deploy`
and the profile's `promotionPolicy.autoRelease` all set to `false`. Autorelease requires
all three set to `true` and a valid `continuous.delivery.releaseAdapter` for the
LawyerRAG K3s target. Partial configurations block delivery.

After merge, use `node scripts/autocode-t3.mjs release --config ABS [--apply]` for
`lawyerrag-continuous`. Without `--apply`, the runner compares the live revision with
`origin/main` and reports the proposed action. With `--apply`, the separate release
step stages the target, deploys it and verifies the live result. It takes short
journal leases for state changes so adapter processes do not hold the coordinator
lease. Inspect `status` under `delivery.releaseState` for progress or a deferral
reason such as `insufficient-storage`.

## Quickstart

```bash
pnpm build

# 1. Initialize private config, persona profile, and role contract for any git repo
pnpm t3 init \
  --repository /abs/path/to/your-repo \
  --state-dir /abs/private/autocode-state \
  --project-key your-repo \
  --parent-thread "$T3_PARENT_THREAD_ID" \
  --project-id "$T3_PROJECT_ID" \
  --goal "Fix high-impact reliability bugs with minimal tested PRs" \
  --provider codex --model gpt-6.2-sol \
  --review-provider antigravity --review-model claude-opus-5-5

# 2. Check readiness
pnpm t3 doctor --config /abs/private/autocode-state/config.json

# 3. Initialize the journal and plan dispatches
pnpm t3 next --config /abs/private/autocode-state/config.json --max-parallel 2

# 4. Inspect the existing journal
pnpm t3 board --config /abs/private/autocode-state/config.json
pnpm t3 snapshot --config /abs/private/autocode-state/config.json
```

## Receipt and worktree binding

Use trusted host receipts for `confirm-dispatch` and `complete-turn`. A first
dispatch confirmation records the host task ID on the prepared assignment.
Subsequent confirmations and completions must match the journaled task ID.
When a confirmation was retained before the assignment was attached, the retry
must also match the retained dispatch receipt. Supply the host-reported linked
worktree root with `--worktree` for implementation and release completion.
The CLI resolves the path and checks Git worktree registration and the common
directory against the configured checkout before importing the receipt.

The verifier generated by `init` runs configured host commands and records
`exported-command` evidence. For a project with `candidatePolicy`, configure
the protected Docker verifier with an immutable image ID, a baked-in
`/opt/autocode/verifier/` executable and the reviewed coverage policy. The CLI
rejects the command verifier for protected projects before importing completion.

For trusted command launchers, set `requireCompletionMarker` to `true` on each step.
The launcher receives `AUTOCODE_BASE_SHA` and `AUTOCODE_CANDIDATE_SHA` from the host.
After a successful run, it must emit a final stdout line of the form
`AUTOCODE_VERIFIED <base-sha> <candidate-sha> <step-name>`. A silent zero exit or
a mismatch fails verification. The marker catches skipped entry points and accidental
misconfiguration. It cannot authenticate untrusted output or provide protected isolation.

To withdraw defective local command evidence, pause intake and reconcile any live tasks.
Use `revoke-verification --config ABS --workflow ID --candidate SHA --receipt-digest SHA256 --reason TEXT`
with the currently accepted receipt. This invalidates its review and readiness, retains prior
receipts and the exact candidate, and requires new verification, independent review and
readiness after resume. Protected projects, published work and pending publication
reservations cannot use this recovery path.

## Offline inspection

`doctor` reads local configuration, committed Git metadata, persona profiles
and filesystem metadata. It checks all 15 built-ins, reports how many custom
personas resolved, and identifies the configured verifier mode. It leaves all
files untouched, including an existing journal. Verifier diagnostics cover
configuration. Operator qualification covers Docker/image availability,
protected coverage and live provider routing.

`board`, `explain` and `snapshot` require an existing journal and use a read-only
SQLite connection. SQLite can manage WAL sidecars for an existing journal.
`snapshot` emits a digest-bound summary of control, workflows, assignments,
uncertain effects, reservations and recent incidents. Use `explain` with a
workflow ID for detailed local evidence. Fresh installs can run `doctor`
before any journal exists. Local install and CLI fixtures establish these
behaviors. Live T3 execution, publication and deployment require their own
evidence.

For the full agent execution protocol, see [skills/autocode-t3/SKILL.md](../skills/autocode-t3/SKILL.md).
For the legacy stdio/HTTP coordinator and release-publication details, see [docs/t3-autonomy.md](t3-autonomy.md).
