# AutoCode T3 feature matrix

This is the source-backed working acceptance inventory for the four-release goal.
Pending/partial entries are work, not parity or approval claims. Original sources:
[40-capability map](native-implementation-status.md), [T3 runtime](t3-autonomy.md),
existing shared packages and the 2026-10-31 installed T3 capability audit. The
release ledger binds later evidence to exact candidates. Native test success alone
does not establish T3 host integration.

T3 paths below are under `packages/t3-runtime/src/`; native reference paths under
`packages/core-runtime/src/`. Test names refer to `tests/*.test.ts`.

| ID | Original implementation / boundary | T3 reuse, replacement or work | Acceptance | Current evidence and cycle |
| --- | --- | --- | --- | --- |
| 01 | `native/control.ts`, runtime/plugin freeze; native pause/freeze/release tests Drain stops new effects; freeze requests cancellation. Accepted remote work can remain uncertain. | workflow.ts setControl; coordinator.ts freeze/cancelAssignment | t3-coordinator freeze + t3-workflow restart | LIVE frozen run; cancel fixture; cycle3 |
| 02 | `os-adapters/shell.ts`, native verification isolation and protected mounts Real Linux bubblewrap boundary required; unsupported hosts fail closed. | artifacts.ts + os-adapters Docker sandbox replacement | t3-artifacts; immutable harness negative controls | LIVE journal isolation; broader coverage pending |
| 03 | `native/broker.ts`, plugin factory caller resolution, doctor role permissions Trusted local plugin context; caller-supplied identity is not authentication. Remote tool-only bridge is unsupported. | transport.ts capabilities + coordinator assertBinding; replaces Gateway broker | t3-foundations capability admission; t3-coordinator wrong checkout | LIVE inherited T3 caller; prompt-only research limitation |
| 04 | Verification coverage plans over committed added/deleted/renamed paths Every path requires a reviewed rule or explicit exemption. | authorization.ts protectedCoverage; artifacts.ts raw no-renames diff; shared candidate.ts | governance-runtime + t3-workflow candidate-bound negative controls | IMPLEMENTED local cycle2; protected policy adoption and independent qualification pending |
| 05 | Actual-diff risk and digest-bound design approval; native risk tests Material candidate, scope, design or policy changes invalidate approval. | Shared candidate.ts actual-diff risk; authorization.ts envelope; workflow.ts exact candidate design/repair invalidation | governance-runtime raw rename/mode/type tests; t3-workflow stale design/candidate tests | IMPLEMENTED local cycle2; actual-input/runtime QA pending |
| 06 | Protected verification authority, acceptance bindings and artifacts Candidate test success cannot replace protected acceptance authority. | artifacts.ts verifyT3Candidate | t3-artifacts; immutable candidate exports/cleanup | LIVE protected journal; contract harness qualification pending |
| 07 | Renewable SQLite leases and fencing tokens; two-connection/process tests Single-host SQLite; no distributed exactly-once claim. | journal.ts acquire/renew/fence | t3-foundations cross-process concurrency/fencing | LIVE independent connections; single-host only |
| 08 | `native/required-ci.ts`, exact head/app/context/freshness checks Unsupported ruleset-only requirements fail closed; no admin bypass. | publication.ts + owner t3-port-release.mjs reuse public native required-ci policy | t3-publication executable/public-entrypoint fixtures; native required-ci acceptance | IMPLEMENTED fixture cycle1; exact-candidate hosted CI pending; never admin bypass |
| 09 | Domain native lifecycle and immutable attempts Legacy records remain recovery input, not current release authority. | workflow.ts assignments/candidate/repairFrom | t3-workflow role lifecycle | LIVE roles and retained old candidates |
| 10 | Store CAS transactions containing state, audit and external intent Unknown outcomes require observation; failed responses do not prove rejection. | journal.ts fenced transaction; workflow prepareAssignment composes budget + assignment + dispatch effect | t3-budget rollback/cross-project/fence tests; t3-coordinator lost reply | IMPLEMENTED local composition cycle2; live adopter evidence pending |
| 11 | `native/recovery.ts`, reviewed digest-bound recovery plans Recovery requires pause and an independent operator; retry creates a fresh attempt. | recovery.ts builds and applies independently reviewed digest-bound plans; dedicated publication custody remains | t3-recovery stale and independent-review controls | LOCAL Cycle 3 API; reviewed recovery-plan CLI and live operator qualification pending |
| 12 | Short board decision lease, rotating per-workflow leases and bounded slots Workboard remains the queue; verification/release concurrency is bounded. | journal project lease + workflow admission/reservations | t3-workflow dependencies/scope/capacity | LIVE maxAdmitted1; board replaced by journal |
| 13 | Shared process runner cancellation, deadlines, idle/output limits and descendant cleanup Remote session abort acceptance is not proof of termination. | os-adapters runner + T3 task_cancel descendants | t3-artifacts cleanup; t3-coordinator cancel pending | LIVE verifier limits; remote cancel remains observation-dependent |
| 14 | **Deferred:** automatic bounded rebase/reverification was not added to this checkpoint Existing release gate blocks a stale base; operator recovery and fresh verification/review remain required. | Pre-existing deferred automatic rebase remains deferred | stale-head rejection; fresh implementation/review alternative | INTENTIONAL original deferral, no automatic parity claim |
| 15 | Terminal lifecycle, scoped reservations and operator recovery Uncertain release effects retain their scope until resolved. | workflow.ts published phase; publication.ts assertT3Published + retained original sender custody | t3-publication observed/disabled-unsent/custody controls; t3-workflow closure | IMPLEMENTED local cycle2; owner must retain custody and record publication; no retroactive migration |
| 16 | `os-adapters/execution-owner.ts`, native/legacy entry guards and cutover Trusted ownership database is outside candidate repositories; cooperative service boundary. | Dedicated T3 project binding + private journal lease; cooperative ownership | t3-coordinator binding + frozen snapshot receipt | LIVE sole owner; no production cutover |
| 17 | Versioned Gateway validators and doctor checks Reviewed OpenClaw 2026.9.1 contract; no installed live SDK/Gateway certification in this workspace. | OpenClaw Gateway validators replaced by advertised T3 contracts | transport.ts; mcp-http/stdio tests | HOST REPLACEMENT; no installed T3 binary/DB modification |
| 18 | `native/provenance.ts`, protected attempt/code/policy/toolchain/artifact receipts Legacy or mismatched receipts do not authorize release. | source.ts + artifacts.ts + prompt/persona/result digests | t3-workflow tampering; t3-artifacts exact source | LIVE original bindings; current review pending |
| 19 | Schema migration, decoders, indexes, pagination, online backup and conservative retention Automatic artifact deletion remains disabled without a complete ownership/reference catalog. | Journal identity/schema checks, SQLite backup and sanitized recovery.ts snapshot exposed by autocode-t3 snapshot | t3-foundations foreign DB; t3-recovery snapshot; t3-install absent-journal CLI | LOCAL Cycles 3–4 inspection; retention remains disabled |
| 20 | Native stage tracing with stable workflow/attempt identities Trace failure cannot replay an external operation. | workflow.ts semantic admission/attempt/repair/verification/review/publication/closure events and assignment identity | t3-outcomes + t3-workflow; journal preserves exact IDs | LOCAL event projection cycle2; OpenTelemetry export adapter remains partial; no replay authority |
| 21 | Immutable admission cohorts and verified/retained outcome reporting Missing usage stays unknown; activity counts are not success. | outcomes.ts journal adapter; evaluation/src/t3-outcomes.ts immutable first-admission cohorts | t3-outcomes dedup/conflict/as-of/denominator tests | IMPLEMENTED local cycle2: published/closed separate; deployment/retention unknown; measured/partial/unknown usage and cost from budget events; live report pending |
| 22 | CLI explanation and recovery inspection Explanations include policy/evidence/freshness and bounded next actions. | Turn CLI board/explain/snapshot and offline doctor; coordinator context/excerpt/outcomes/budget/inbox | t3-launch CLI smoke; t3-install zero-write preflight and trust tests; t3-recovery projection | LOCAL Cycle 4 CLI; reviewed recovery-plan command and complete operator evidence still pending |
| 23 | `ui-components/native-evidence.tsx`, validated dashboard snapshot/RPC Embeddable read-only view; live OpenClaw UI mounting and assistive-technology QA remain host integration work. | Existing ui-components/native-evidence.tsx reusable; T3 status data adapter needed | native-evidence validation; T3 snapshot acceptance needed | PENDING disposition cycle2/4; no OpenClaw UI mounting required |
| 24 | Local notification incident outbox, dedupe, quiet hours and acknowledgement Delivery transport is not configured; no operator messages are sent by these tests. | operator.ts local incidents/outbox/acknowledgement; shared notifications.ts quiet policy | t3-governed-evidence quiet/dedupe/ack/reopen; native notification regression | LOCAL API cycle2; CLI inspect only; host reconciliation/delivery adapter pending and external sends disabled |
| 25 | Target claims, exact artifact identity, timed health observation and known-good rollback Real deployment/provider service validation requires a disposable target. | Shared deployment.ts health decoder; promotion.ts exact canary/target/known-good contract | native deployment/promotion tests; t3-governed-evidence controlled contract tests | LOCAL reusable contracts cycle2; real application deploy/rollback disabled; disposable runtime target unqualified |
| 26 | Versioned native benchmark using real Git/SQLite and controlled execution boundaries Controlled fixture, not measured model efficacy or a completed live deployment. | Existing T3 demo + live persona workflow; benchmark comparison outstanding | examples/t3-demo.mjs; retained actual T3 receipts | PARTIAL cycle4 actual final E2E; fixture not model-efficacy claim |
| 27 | Adversarial repository content, cross-role broker and protected-check tests These fixtures do not establish hostile multi-tenant isolation. | Hashed private role briefs + protected source export + independent roles | t3-launch; t3-artifacts; role isolation tests | LIVE prompt-only boundary disclosed; no hostile same-UID guarantee |
| 28 | Seeded pause/lost-response replay, separate-process leases and crash recovery tests Reconciliation preserves uncertainty instead of asserting exactly-once delivery. | Journal uncertain effects; host-events.ts coalesces task-bound terminal runs; coordinator and turn driver share invalid-result disposition | t3-foundations; t3-coordinator lost responses; t3-host-events; t3-turn-driver | Historical completed wakes; Cycle 3 coalescing fixtures; actual-input qualification pending |
| 29 | CI Node matrix, explicit Node test family and compiled native smoke Linux kernel isolation and supported runtime lanes must pass in CI. | Existing Node CI and compiled runtime smoke retained | pnpm ci:agent; scripts/runtime-smoke.mjs | HOST full CI passed7f365310; new candidate must rerun |
| 30 | Pinned actions, least-privilege CI, frozen lockfile, license/audit checks and exact-source witness Release requires a clean exact revision and successful verification; outages fail visibly. | Existing licenses/audit/clean CI + separate fenced port adapter | agent-ci.mjs; t3-port-release.mjs; t3-publication fixtures | IMPLEMENTED source cycle1; clean candidate CI and actual prerelease custody pending |
| 31 | Native memory bridge with protected provenance, retention, human promotion and invalidation Derived lessons cannot grant authority; absent retained evidence yields no promoted lesson. | memory.ts private bounded proposal/inspection/independent promotion/invalidation; actual retained source only | t3-governed-evidence prerelease/privacy/self-approval/invalidation/tamper controls | LOCAL API cycle2; pinned signed completion/verification/review/deployment/retention receipt importer; no actual lessons promoted |
| 32 | Existing evidence-based selector plus reviewed exploration capacity Scores express reviewed preferences; they are not fabricated performance measurements. | workflow.ts independent outcome counts, shared persona-selection.ts bounded exploration and reviewed quota weights | t3-workflow weights; t3-outcomes explicit unknown cost/deployment | LOCAL cycle2: selector integrated after eligibility and independence filters; runtime observation pending; no fabricated efficacy |
| 33 | Bounded problem/workflow/scope/evidence and resolution-aware dedupe New evidence/reversals can reopen; exact operator overrides expire. | Shared dedupe.ts bounded resolution-aware problem identity; workflow.ts evidence/reversal checks and expiring independent override | governance-runtime + native-resolution-dedupe; workflow tests | LOCAL cycle2; suppression audit retention and actual-input duplicate wait runtime acceptance pending cycle3 |
| 34 | Revision-bound ranged reads and bounded context packs Literal static links and filename heuristics are labelled; no complete semantic impact guarantee. | Shared context.ts exact commit, per-process NO_REPLACE, bounded regular UTF-8 excerpts and import/test heuristics; coordinator/CLI adapters | governance-runtime replace refs/UTF-8/continuation; native context regressions | IMPLEMENTED local cycle2; real role use/host acceptance pending |
| 35 | Protected measured capability requirements and reviewed native coder tiers Unknown capabilities/fallbacks fail closed. Optional simple/routine/very complex pools preserve role authority and never downshift because of worker load. | Shared capabilities.ts; capabilities.ts protected provider/model/agent/dataset/policy evidence; reviewed governed dispatch gate | t3-governed-evidence provider/dataset/stale/controlled/tamper controls; native capabilities regression | PARTIAL cycle2: reviewed host adoption required; optional coder tiers use public domain routing and human-reviewed role partitions; runtime adoption pending; no load fallback |
| 36 | Atomic project/day/workflow/attempt reservations and actual/unknown settlement Missing usage is held conservatively; no fabricated provider cost or cooldown bypass. | Shared budget.ts pure decisions; budget.ts four atomic windows; prepareAssignment dispatch reservation; partial/unknown settlement | t3-budget fenced rollback/overrun/partial/idempotent/restart tests; native budget regression | LOCAL cycle2; opt-in reviewed policy; exact protected terminal assignment usage importer implemented; runtime import pending; unknown units held |
| 37 | Immutable skill snapshots and independently reviewed evaluation/promotion/rollback Controlled comparisons cannot certify live skill efficacy. | Shared skills.ts/skill-bundle.ts; skills.ts snapshots, protected benchmark+injection evaluations, human promotion/approved rollback; reviewed governed dispatch gate | t3-governed-evidence exact baseline/candidate/policy/datasets and rollback; native skill tests | LOCAL cycle2; host bootstrap/adoption pending; controlled results do not measure live efficacy |
| 38 | Existing module/profile extraction and boundary checks retained Legacy runtime remains available under explicit ownership; no wholesale rewrite. | Public governance-runtime storage-neutral decisions; native compatibility adapters; T3 public workspace dependencies | Native/T3 regressions and workspace resolution CI | ADDITIVE cycle2; native backend preserved; no deep native imports or worker relay expansion |
| 39 | Private source export policy, portable doctor diagnostics and clean repository handoff Source export exclusion alone does not sanitize old Git history; cleanup is coordinated separately. | artifacts source export; private config and offline doctor; CLI receipt and registered worktree checks | t3-artifacts unsafe export; t3-launch profile/config; t3-install doctor and CLI boundary tests | LOCAL Cycle 4 inspection and trust binding; distributable exact-release installation pending |
| 40 | Enforced observe/propose/human-review/staging/application modes and scoped canary evidence Supplied defaults remain paused/observe; production requires live retained evidence and operator sign-off. | Shared governance.ts; promotion.ts independent scoped canary gate; required reviewed dispatch policy and scoped coordinator mode gate | t3-governed-evidence mode/policy/self-approval/canary/deploy-disabled; native mode regressions | PARTIAL cycle2: host adoption required; direct low-level APIs require trusted host; application execution disabled; port publication separate |

## Additional persona, host and integration requirements

| Requirement | Source and current implementation | Acceptance / runtime evidence | Remaining work |
| --- | --- | --- | --- |
| All 15 built-ins, custom IDs/inheritance | domain/src/personas.ts; project-profiles; t3-runtime/personas.ts and onboarding.ts | t3-foundations persona tests; t3-install built-in and inherited profile validation | Supported installation and host profile qualification pending |
| Missions, ideation, reading, lanes, success signals/escalation, quotas | project-profiles schema.ts; personas.ts render prompt; workflow selectPersona | Full retained role briefs and digests; t3-foundations | Matrix audit all fields, no flattened personas |
| Research proposal/no-op/provenance | coordinator researchTick; workflow completeResearch | Real security proposal + planner admission; duplicate/no-op tests | Each release gets fresh research, not repeated old work |
| Managed implementation isolation | coordinator host worktree collection; artifacts | Two real T3-managed implementation worktrees retained | New cycles use managed worktrees only |
| Event-driven completion/questions | coordinator onCompletionWake, native pending-request tools, and host-events.ts coalescing and bound questions/answers | Nine historical completed child threads; t3-host-events controlled duplicate and binding checks | Authenticated host adapter and actual-input qualification pending |
| Native goals | coordinator goalCommand; harness goal tools | Historical input reported a blocked goal/no resume setter. Superseding user-forwarded root observation: goal active, automatic continuation active (createdAt1793477358; updatedAt1793490294). This does not establish this coordinator thread's current goal state. | Preserve historical evidence and counters. Cycle3 must qualify completion-wake coalescing and once-only terminal import against actual-input digest3390a3f7101c463b7c3ca72b1949c642f5f80ebfcb80f82150f930734d281f8e; no polling, resets or invented goal state. |
| Schedules/webhooks/intake | saveDisabledSchedule and host-events.ts disabled interval/fixed-time specs and webhook signature metadata | t3-host-events disabled intake fixtures | Host webhook adapter, delivered signature and stale/deduplicated intake qualification pending; optional Telegram transport inactive |
| PR linkage/watches | Native link_pull_request/watch_pull_request | Not yet exercised for this port | Immediate link every pushed/created PR; event-driven wakes |
| Port publication | release-witness audited stable defaults unsuitable | Cycle1 baseline v0.2.0-t3.1 retained; stable baseline v0.1.0.7; fresh remote evidence is owner responsibility | Owner adapter and assets/checksums implemented; t3-publication fixtures; actual reviewed export/qualification/custody and fresh collisions required before every publication |
| Four real cycles + feedback | Research→planner→managed implementation→protected verify→independent review→trusted publication | Original run is qualification history, not one of four cycles | Four distinct substantive SHAs/tags/URLs; no simulated releases |
| Reusable shared integrations | memory-runtime, telemetry, evaluation, project-profiles, ui-components, os-adapters | Existing library tests retained | T3 bridges/dispositions above; optional external connectors require configured host, not default activation |
| Reusable host-specific integrations | T3 replaces OpenClaw gateway/plugin/broker/session transport | Advertised authenticated tools with parent/project binding | Keep original backend available; no provider installation/quota reset |
| Install/operator/recovery | scripts/autocode-t3.mjs; onboarding.ts; recovery.ts; t3-framework.md | Historical private frozen snapshot; t3-install local doctor, read-only inspection and trust fixtures | Distributable port package and final operator acceptance pending |

Research must refine every pending row and discover further usable behavior. A
platform exclusion needs a specific unsupported mechanism and practical alternative.
Production deployment, retirement, default-branch integration and recurring
production activation remain outside authority. A GitHub release is publication;
`Done` still requires actual merge and closure evidence.


## Cycle 1 publication implementation candidate

The admitted publication slice adds `publication.ts`, the separate trusted-owner
`t3-port-release.mjs` adapter, shared workflow reservations, the public core-runtime
required-CI export, and distinct hosted job names. Source/fixture evidence is in
`tests/t3-publication.test.ts` and the publication section of
`tests/t3-workflow.test.ts`; the operator contract is in `t3-autonomy.md`.

| Existing rows | Added source and fixture evidence | Remaining authority / evidence |
| --- | --- | --- |
| 08, 29, 30 | Public required-CI entrypoint; repository-bound executable; exact SHA/app/freshness/duplicates; dedicated delivery-branch CI trigger | Exact-candidate hosted CI and clean committed ci:agent still required per release |
| 10, 12, 15, 28 | Immutable plan/effects; uncertain before send; shared admission union; cancellation/closure/invalidation guards; restart and delayed-sender fixtures | Actual owner execution, external observations, uncertainty recovery remain owner custody |
| 18, 27 | Signed owner custody plus retained assignments/completions/protected receipts and complete independent criteria | Real CI execution attestation, changed-publication harness qualification, protected acceptance, independent review and release readiness |
| 30, 39; Port publication | Separate port prerelease adapter; explicit source allowlist; bounded archive parser including hidden second streams; manifest/checksums and downloaded assets | Reviewed actual export inventory and independently qualified archive check; no release has been demonstrated by these fixtures |

All 40 rows and additional requirements above remain the acceptance inventory.
This addendum supplies implementation/fixture evidence only. Existing pending and
partial parity work, frozen-run failures and the original automatic-rebase deferral
remain unwaived. An owner must retain real qualified verification, exact-candidate
independent review, release readiness and remote observations before counting a
release. No publication, merge, deployment, recurring activation or Done is claimed.

The retained prior candidate `e56121496f993cfe5d5ac76e74e2c0824976b10c`
failed full CI at the string-only workspace export guard; its failed receipt is
preserved. This fresh fifteen-path implementation adds finite explicit root/subpath
export validation, root-consumer checks, real ESM/require boundary fixtures and
runtime/declaration/symlink negative controls in
`scripts/assert-workspace-resolution.test.mjs`. A new clean committed-SHA full
`ci:agent` is required; prior public-entrypoint tests never waived that failed gate.

For rows 10, 12, 15, 28 and Port publication, the original runner now binds an
invocation key to plan/effect/payload/argv/owner/fence before sending and retains
signed normal-exit custody before observation, including nonzero exit. Actual
subprocess fixture controls distinguish timeout, signal, surviving descendants and
missing custody at tag, release and every asset. No remote observation alone
releases these uncertain reservations. Recovery verifies the original key.

For rows 18, 30, 39 and Port publication, approved exact title/body enter the
immutable plan; actual remote name/body must match during confirmation, asset
sends and fresh settlement. Fixtures cover absent/empty/altered/newline/Unicode
metadata and exact positive controls. The expected cycle is full commit, approved
title, exact UTF-8 notes SHA-256 and filename-to-SHA-256 assets. It is an expected
record, not authoritative remote proof. Protected qualification of the complete
adapter/archive checker, exact-candidate review of all twelve criteria and release
readiness remain required. The entire matrix and four distinct real cycles remain
pending where marked above.

## Cycle 2 governance implementation limits

This inventory is source and controlled-fixture evidence, not completed parity,
qualification, release or a host receipt. Rows11,19,20,22,23,24,26,31,32,35,36,37,
39,40 and additional host integrations remain partial where identified. The owner
must review and adopt candidate coverage, multi-unit budget, measured capability,
governed skill and governance mode policies. Their protected artifacts and
independently authenticated human adapters are outside worker result JSON. Local
APIs do not establish installed host adoption. No cycle1 records are migrated,
usage reset/refunded, or port publication mapped into native deployment success.

The retained actual-input duplicate-wait record has expected digest
`3390a3f7101c463b7c3ca72b1949c642f5f80ebfcb80f82150f930734d281f8e`.
This implementation does not edit or reset that record. Its authorized bytes were read and its digest verified during implementation; the
record is operator-reported, not independently reconstructed host logs. Synthetic
tests cannot establish an actual-input fix or runtime qualification. Cycle3 must
retain that input, coalesce real completion wakes, and resolve genuine host
dependencies. The blocked-goal report is historical; the superseding user-forwarded root observation above reports active goal and automatic continuation. This does not establish the current coordinator thread state or authorize unpausing old work. Cycle1 Done remains
false until real merge/closure evidence; publication only releases capacity.

New tests: governance-runtime, t3-budget, t3-outcomes, t3-governed-evidence, plus
extended t3-workflow and t3-publication. The clean committed candidate must pass
pnpm ci:agent; its receipt lives in Git worktree metadata at
`agent-ci/<candidate-sha>.json`. Prior failed receipts are not waived. Independent
protected qualification, actual-input/runtime QA, exact-candidate review and
readiness remain owner gates after implementation.

Cycle2 repair controls are covered by `t3-governance-repair`, extended
`t3-governed-evidence`, `t3-coordinator` and `t3-outcomes` tests: replay/expiry/state
conflicts fail before commit; dispatch requires explicit reviewed governed or
compatibility policy; large planning snapshots preserve all rows; current scope,
artifact and canary observation windows are rechecked. These remain local source
and controlled tests, pending independent protected qualification and runtime QA.

### Successor corrections for rows21,33,36 and additional research provenance

The separately authorized successor incorporates the entire rejected5ad 64-path
unpublished port against accepted9b. The predecessor remains rejected and exhausted
(counter3/max2); neither its CI nor QA18/QA20 accepts this replacement source.

| Rows | Corrected source contract | Controlled acceptance and remaining gates |
| --- | --- | --- |
| 21,36 | `evaluation/src/t3-outcomes.ts` separates immutable cohort selection from full selected-workflow usage history through asOf, including pre-admission holds/measurements | `t3-coordinator` normal research→planner→admission lifecycle, protected measurements before/after admission, unknown research/planner pressure despite measured implementation, cumulative replay and cutoff changes; `t3-outcomes` foreign/missing/conflicting history. Fresh protected qualification/execution pending. |
| 33; research provenance | `t3-runtime/src/material-evidence.ts`, `source.ts`, `workflow.ts` derive versioned scoped committed-byte identity independently of assertions and inspection subsets; planner independently rederives historical evidence outside the writer lock and revalidates state under the fence | `t3-coordinator` bound research/planner completion import rejects forged hashes and suppresses omitted/empty/correct/reordered/subset duplicates across coordinator restart; `t3-workflow` genuine material changes, unrelated commits, historical derivation, rollback, independent writer/stale preflight, expiring overrides and reversal. Fresh exact-candidate design/coverage and all17 independent review pending. |

All40 rows and additional requirements retain their dispositions and cycle
allocations above. F1–F8/D1/D2 controls and native/publication regressions remain
required. Source/fixture checks are not live adoption, protected acceptance, release
readiness, deployment/retention or four-cycle completion. Cycle3 must still qualify
actual-input wake coalescing/once-only imports/questions/recovery; cycle4 must
complete portable installation/operator/UI and final actual E2E. Historical goal
observations do not establish current coordinator authority. No goal edits, quota
resets, deadline extensions or automatic-rebase waiver are part of this change.


## Unified Cycle 2–4 implementation

The branch incorporates Cycle 2 shared governance at `a395949` and the
turn-based driver. Both orchestration paths use the journal's invalid-result
disposition and bounded retry policy. Cycle 3 adds local task-bound completion
coalescing, request bindings, and digest-bound recovery planning and inspection.
Cycle 4 adds the turn CLI snapshot, offline doctor, receipt task-ID checks,
registered worktree checks and a fail-fast protected verifier gate. These are
source and controlled-fixture results. Live host integration, supported release
installation, protected end-to-end qualification and publication remain separate
acceptance work.
