# AutoCode T3 Framework

AutoCode T3 combines AutoCode's governed persona workflow with T3 Code's native multi-provider orchestration primitives (`delegate_task`, `task_status`, `task_cancel`, `schedule_task`, `link_pull_request`, `watch_pull_request`).

## Why this architecture works

| Layer | Owned by | What it guarantees |
| --- | --- | --- |
| Multi-provider agents & isolated worktrees | T3 Code (`delegate_task`) | Native cross-model routing (e.g., Codex implements, Claude/Gemini reviews), isolated git worktrees, event-driven completion wakeups |
| Persona discovery, planning, scope locking & state machine | `@autocode/t3-runtime` (`T3WorkflowEngine` + `T3Journal`) | Fenced SQLite leases, non-overlapping scope reservations, dependency DAGs, hard repair & invalid-result retry caps |
| Turn-based orchestration | `T3TurnDriver` + `scripts/autocode-t3.mjs` | Zero interactive PTY pipes; delivery-first priority (`release > review > verification > implementation > design > planner > research`), parallel dispatch, crash-safe two-phase effect custody |
| Independent host verification | `verifyT3Candidate` (Docker) or `verifyT3CandidateCommands` (`exported-command`) | Exact committed SHA verification over clean exported source or detached worktrees — never trusting worker test claims |
| Invalid-result recovery | `validateWorkerEnvelope` + `rejectCompletedAssignment` | Resilient fenced-JSON extraction + auditable `invalid` disposition with bounded retries so malformed model outputs never wedge a workflow |
| PR & release tracking | `recordPullRequest` + `recordClosure` + T3 `watch_pull_request` | Exact-head PR tracking, automatic head-drift invalidation, and `Done` only on observed merge + closure |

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

# 3. View the Kanban board
pnpm t3 board --config /abs/private/autocode-state/config.json

# 4. Plan dispatches (delivery-first, supports parallel work)
pnpm t3 next --config /abs/private/autocode-state/config.json --max-parallel 2
```

For the full agent execution protocol, see [skills/autocode-t3/SKILL.md](../skills/autocode-t3/SKILL.md).
For the legacy stdio/HTTP coordinator and release-publication details, see [docs/t3-autonomy.md](t3-autonomy.md).
