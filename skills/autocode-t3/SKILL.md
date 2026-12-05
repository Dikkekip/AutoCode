---
name: autocode-t3
description: Operate the AutoCode autonomous coding framework natively inside T3 Code using turn-based delegation, host verification, independent cross-model review, and event-driven PR watches.
---

# AutoCode T3 Autonomous Coding Loop

AutoCode runs a governed persona workflow natively on T3 Code:

```text
Planning -> To Research -> Researching -> Planning
Planning -> To Do -> Doing -> To Review -> PR approved -> Done
```

Never poll running delegates, never trust worker test claims without host verification, and never publish/merge without explicit authorization.

## 1. First-Time Project Setup

1. Call `orchestrator_capabilities` once in this thread to confirm available providers/models (e.g., `codex`, `antigravity`, `opencode`) and get `parentThreadId`.
2. Initialize a private state directory outside the target repository:

```bash
pnpm t3 init \
  --repository /abs/path/to/target-repo \
  --state-dir /abs/private/autocode-state \
  --project-key my-project \
  --parent-thread "$PARENT_THREAD_ID" \
  --project-id "$PROJECT_ID" \
  --goal "Concrete engineering goal" \
  --provider codex --model gpt-6.2-sol \
  --review-provider antigravity --review-model claude-opus-5-5
```

3. Validate readiness:

```bash
pnpm t3 doctor --config /abs/private/autocode-state/config.json
```

## 2. Optional: Direct Task / Issue Intake

To enqueue a concrete task (from a user prompt or T3 `read_issue`) without waiting for research:

```bash
pnpm t3 propose --config /abs/private/autocode-state/config.json \
  --title "Fix retry backoff bug" \
  --problem "Exponential backoff overflows when attempts > 30 in src/retry.ts" \
  --scope "src/retry.ts,tests/retry.test.ts" \
  --acceptance "Backoff caps at maxDelayMs,Unit test covers attempt=40" \
  --risk low --auto-admit
```

## 3. Dispatch Turn (`next` -> `delegate_task` -> `confirm-dispatch`)

1. Run `next` (optionally with `--max-parallel 2` for parallel research or non-overlapping work):

```bash
pnpm t3 next --config /abs/private/autocode-state/config.json --max-parallel 2
```

2. For each item in `dispatches`:
   - Optionally call `pnpm t3 mark-sent --config ... --effect <effectId>` before sending for strict crash custody.
   - Call T3's `delegate_task` with the exact `arguments` object returned by `next`.
   - Record the returned receipt immediately:

```bash
pnpm t3 confirm-dispatch --config /abs/private/autocode-state/config.json \
  --workflow <workflowId> --assignment <assignmentId> --receipt-json '<DELEGATE_RECEIPT_JSON>'
```

3. **End your turn** once active delegates are in flight. T3 will wake you automatically when each child finishes. Never sleep or poll `task_status`.

## 4. Completion Wakeup (`task_status` -> `complete-turn`)

When T3 wakes you with a completed child task:

1. Call `task_status` once for that `taskId`.
2. For `implementation` or `release` roles, also call `t3_thread_read` on the implementation `childThreadId` to read the host-managed `worktreePath`.
3. Run `complete-turn`:

```bash
pnpm t3 complete-turn --config /abs/private/autocode-state/config.json \
  --workflow <workflowId> --assignment <assignmentId> --wake <wakeEventId> \
  --receipt-json '<TASK_STATUS_JSON>' \
  [--worktree /abs/path/to/child/worktree]
```

- If the worker returned malformed JSON, wrong digests, or failed domain validation, `complete-turn` preserves the raw output as immutable evidence and marks the assignment `invalid` for automatic bounded retry (`maxInvalidRetries`).
- If `role === "verification"`, `complete-turn` automatically runs the configured host verifier (`command` or `docker`) on the exact committed candidate SHA and feeds failing logs into the repair coder if it fails.
- Immediately run `pnpm t3 next` to dispatch the next stage (e.g., `implementation -> verification -> review -> release`)!

## 5. PR Linkage, Watch & Closure (`PR approved -> Done`)

When `board` reports a workflow in `readyForPullRequest`:

1. Push the verified candidate commit branch and create the PR (when authorized).
2. Call T3's `link_pull_request` and `watch_pull_request` for that PR URL.
3. Record the PR in AutoCode:

```bash
pnpm t3 pr --config /abs/private/autocode-state/config.json \
  --workflow <workflowId> --url <PR_URL> --number <N> --branch <BRANCH> --head <SHA>
```

4. Once actual merge and closure are observed, transition the workflow to `Done`:

```bash
pnpm t3 close --config /abs/private/autocode-state/config.json \
  --workflow <workflowId> --candidate <CANDIDATE_SHA> --merged <MERGED_SHA> --evidence "PR #N merged"
```

## 6. Operator Controls & Recovery

- Inspect state: `pnpm t3 board --config ...` or `pnpm t3 explain --config ... --workflow <id>`
- Pause / resume / freeze: `pnpm t3 pause|resume|freeze --config ... --reason "..."`
- Reconcile an uncertain effect: `pnpm t3 reconcile --config ... --effect <id> --outcome confirmed|reconciled-absent ...`
- Generate a disabled recurring T3 schedule spec: `pnpm t3 schedule-spec --config ...`
