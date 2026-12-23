---
name: do:continue
description: "Discover and resume vNext task or project work from canonical state. Use when the user says continue, resume, pick up where we left off, keep going, or asks what active do-lang work remains."
argument-hint: "[task|project] [id]"
allowed-tools:
  - Read
  - Write
  - Edit
  - Bash
  - Glob
  - Grep
  - AskUserQuestion
<<DO:CLAUDE:  - Agent>>
---

# <<DO:CMD_PREFIX>>continue

Discover and resume vNext work from canonical artifacts. This is a thin entry
point over `<<DO:CMD_PREFIX>>task` and `<<DO:CMD_PREFIX>>project`; it does not
define another task lifecycle.

At coordinator entry, read the optional admin-feedback protocol in
`<<DO:SCRIPTS_PATH>>/../backlog.md` (source fallback: `skills/backlog.md`) and
check its global opt-in. Retain original ongoing-context incident evidence and
declined/handled dispositions; do not reconstruct incidents from historical
transcripts. Offer qualifying observed do-lang issues only at an existing pause
after any running step/writer stops, with duplicate lookup and exact-action
approval. Feedback failures do not change resume or task state.

## Boundaries

- Inventory canonical task state across every registered repository worktree
  and completed lifecycle archive while keeping project state anchored to the
  requested integration checkout. Use only canonical artifacts.
- Report the exact artifact and cause for missing, malformed, contradictory,
  unsupported, or other-generation state. Never repair records on resume.
- An explicit ID wins over unrelated active work. Without one, automatically
  select only one unambiguous active item. Ask the user to choose when multiple
  candidates remain.
- Resume the current boundary. Never refund or renew an adjudicated ordinal or
  consumed correction after a crash, reopen, or cold resume. A review provider
  failure retries the same reserved logical ordinal under its separate
  `provider_retry` ceiling. Never infer approval or a limit increase from a
  previous chat.
- One active fenced attempt owns a Managed task. Report its exact provider,
  role, ID, fence, and status; never start a replacement. Complete or cancel it
  only when independent platform/process evidence establishes that exact
  attempt's terminal state.
- Report the four logical `used/limit` pairs plus `provider_retry` limit and the
  pending ordinal's failure count. `await_limit_override` requires a new
  explicit higher matching limit and non-empty user reason; it does not
  authorize the next correction or clear the retained blocker.
- Revalidate the active Git baseline and worktree binding returned by resume.
  The init and superseded baselines remain historical evidence. For
  `finish_base_refresh`, follow the task skill to retry the exact pinned
  publication before ordinary work proceeds. An unbound Managed task can be
  inspected but cannot proceed to work. A `ready` task
  still requires an explicit UAT outcome and separate local handoff authority.
  `handed_off` still requires a separately explicit delivery decision and a
  kernel receipt; none can be inferred from prior checks or conversation.
- Treat the resolver-returned task root as authoritative for every dispatched
  task command. A terminal pre-lifecycle record may name the integration root
  historically; a current lifecycle binding remains live until completed
  cleanup transfers authority to its exact archive.
- Respect repository instructions and existing changes. Resume does not grant
  commit, push, pull-request, tracker, delivery, abandonment, or other external
  mutation authority.
- Report normalized routing, current contract receipt consumptions, the current
  verification epoch/invalidation reason, the Direct-review opportunity, and
  UAT-server ownership. Pending check outcomes and cleanup tokens are durable
  executable state, not conversational history.

## Discover

Resolve the installed kernel and inspect its side-effect-free interface:

```bash
DO_KERNEL=<<DO:SCRIPTS_PATH>>/kernel.cjs
[ -f "$DO_KERNEL" ] || DO_KERNEL="skills/scripts/kernel.cjs"
node "$DO_KERNEL" --help
```

When the user supplies an ID and kind, pass both. When only an ID is supplied,
let the kernel check both canonical namespaces. With no ID, inspect all active
vNext items:

```bash
node "$DO_KERNEL" discover --id '<item-id>' --kind <task|project>
node "$DO_KERNEL" discover --id '<item-id>'
node "$DO_KERNEL" discover
```

Interpret `selection` exactly. Implicit discovery excludes foreign generations
and unsupported task records. Exact ID lookup still reports their errors.
Other unreadable candidates remain visible with their artifact and error.

- `selected`: continue with the returned item.
- `ambiguous`: show each candidate's kind, ID, status, and artifact, then ask
  which one to resume. Rerun discovery with that explicit kind and ID.
- `none`: report that no active canonical task or project exists.

## Dispatch

For a selected task, load the canonical installed `task.md` skill and follow its
**Existing task resume** section with the selected ID and returned shared resume
directive and task root. Do not initialize another task directory.
Inherit its **Proportional implementation and review** policy for Direct and
Managed work, finding adjudication and test selection; resume adds no new gate.

For a selected project, load the canonical installed `project.md` skill and
follow its `resume` section. The returned project selection embeds the selected
task's same shared resume directive. Delegate actual work to
`<<DO:CMD_PREFIX>>task "<task-id>"`; do not implement a task in this coordinator.

Every role invocation performed after dispatch still uses the task skill's
fresh-context provider contract. An ordinary `recover_provider` directive
requires an explicit user retry decision, then `recover-provider` without
request JSON before a fresh `claim-attempt`, `brief`, and invocation. Follow the
task skill's **Required-provider retry** section. Use `recovered_blocker.role`
and the restored state to invoke the failed planning, replan, execution, or
repair work; recovery and partial artifacts do not prove provider success.
Preserve the consumed correction's ordinal, blockers, repair anchor and budgets;
do not call `begin-correction` again. Actual success completes the exact new
attempt and correction where applicable, then requires the existing review.
A failed retry uses `block-provider` with the new attempt's identity and actual
typed failure. A timed-out writer cannot be retried until its exact retained
attempt is confirmed stopped and recovered with matching `attempt_id`,
`attempt_fence`, and `confirmed_stopped: true`.

`resume_active_attempt` never means "spawn another agent." Continue observing
the same live attempt when the current platform still exposes it, or report the
ownership boundary. `confirm_writer_stopped` requires explicit user
confirmation before exact recovery of a timed-out write attempt; a timeout
alone is not proof of termination. `await_planning_decision` repeats the exact
stored question and evidence gap. After the answer is written to `task.md`, use
only the matching dedicated resolution operation; generic transition cannot
clear it.

A distinct feature requested from ready or handed-off Managed work uses the
task workflow's `start-feature` operation in the same bound task/worktree, even
when code review is 3/3. Inspect prior acceptance before classifying: a defect in
promised behavior still uses `reopen-managed` and retains current budgets.
Never manufacture delivery, initialize a replacement task, or relabel retained
blockers to reset budgets. Follow the complete JSON request contract in
`<<DO:CMD_PREFIX>>task` and `kernel.cjs start-feature --help`: explicit user
authorization, novelty attestation, exact prior epoch/revision/contract digest,
and complete new contract with added and preserved acceptance are required.
Read and prepare the request before changing canonical documents. Set
`DO_FEATURE_REQUEST` to the prepared JSON file's path and pass its contents on
stdin; `--request-json` accepts JSON text or `-`, not a file path:

```bash
do_task start-feature --id "$DO_TASK_ID" --request-json - < "$DO_FEATURE_REQUEST"
do_task resume --id "$DO_TASK_ID"
```

After opening,
the previous epoch's nondelivered scope/evidence remain immutable history.
`finish_feature_scope_installation` requires retrying `start-feature` with the
exact durable `request_path` shown by resume: set `DO_FEATURE_REQUEST` to that
path and rerun the command above with stdin redirection. Conflicting edits require
reconciliation, never overwrite. Only after installation may `invoke_planner`
start fresh normal planning, approval, verification, UAT and delivery boundaries.
Prior handoff and delivery authority do not apply to the feature.

At `planned` / `await_approval`, a user plan-change decision follows the task
skill's approval-gate path: first record the explicit decision in `task.md`,
then submit it through the kernel:

```bash
do_task record-correction-failure --id "$DO_TASK_ID" --request-json - <<'DO_PLAN_CHANGE'
{"source":"user","kind":"replan","feedback":"<explicit user plan-change decision>"}
DO_PLAN_CHANGE
```

This requires Managed `planned`, no active role/evidence attempt, pending
adjudication, correction, provider blocker or workflow blocker, and nonempty
single-line feedback of at most 250 characters. Direct tasks and every other
status refuse it. The immutable decision becomes a carried plan blocker in
`scoped`, with budgets unchanged. Follow `begin_correction_or_block` to consume
`begin-correction --kind replan`, then `resume_consumed_replan` to invoke the
fresh writer. Complete that exact attempt before `finish-correction --kind
replan`; `invoke_review` then consumes a fresh plan review. Record and adjudicate
it before returning to `planned` and asking for execution approval again. Never
hand-edit `plan.md` or abandon/re-init to reset budgets. Existing exhaustion
persists through `begin-correction` and resumes only with the explicitly
authorized matching `raise-review-limit`.

Generic ordinal directives are crash-safe: `invoke_review` consumes only an
unused named ordinal; `invoke_consumed_review` runs an already-reserved ordinal
while its provider result is still null, including same-ordinal provider
retries only when no saved format-recovery target exists; and `adjudicate_review` uses the persisted structured result without
reinvocation. If repair scope capture returns `EMPTY_REVIEW_SCOPE`, stop
before invoking or retrying a provider. If all carried blockers are
verification-related correction-failure records, follow **Verification failure
recovery** in the task skill, including fenced cancellation of any claimed but
unlaunched review attempt, before using `restart-verification`. If a carried
blocker is plain-text feedback from `reopen-managed` or failed UAT, report it
and obtain a user decision about the underlying correction. The kernel cannot
clear that blocker with `restart-verification`. Never invent a diff or an
approval. A stored provider failure never advances logical review or clears
carried blockers. `resume_consumed_replan` or
`resume_consumed_repair` continues the already-spent correction.

Follow the recorded state after `record-review-result` or cold resume. Never
resubmit a recorded failure. An unrecoverable Managed code review (such as a
finding missing `location`) spends one `provider_retry` without creating a
`format_recovery` target. The failure's `raw_response_provenance` retains the
original artifact reference and digest. Follow `invoke_consumed_review` for
a fresh read-only attempt and brief on the same ordinal and captured scope.
Never reserve again or recapture that scope.

A recoverable Managed code review (such as a complete review with a trailing
comma) retains a target. Plan and Direct reviews keep a target for every
invalid nonblank response. With a target and no valid provider result,
`correct_review_format` is the only retry. Follow
the task skill's `correct-review-format` operation with only its `kind` and
`ordinal`; the kernel claims the read-only attempt and reads the original.
Do not respawn a substantive reviewer, rebuild its source/diff brief, manually
rewrite findings, or treat native-agent output differently. The operation uses
one schema-bearing call with only original response, diagnostic and contract,
then verifies lossless fidelity. Read the returned state: valid stored results
go to adjudication; failures retain the original target and consume only the
same `provider_retry` allowance. `findings` with an empty list cannot be changed
to approval. Advisory-only approval is normalized without losing findings.
At Managed exhaustion, stop at `await_limit_override`. After an explicit
reasoned `provider_retry` increase, run `resume` again on the same ordinal.
With a target, correct the same original. Without one, follow
`invoke_consumed_review`. Direct exhaustion is
the spent `provider_unavailable` opportunity and cannot be reopened by a limit
increase. An active attempt keeps its exact owner and prevents replacement.
If a delivered task was cleaned, `reopen-managed` first validates and restores
the exact archived branch/path/commit and then opens the next epoch; never adopt
an alternate worktree.

Concrete user or pull-request feedback on delivered work opens the next
revision epoch. The coordinator chooses the route at `reopen-managed`.
Omit `kind` for a localized fix within the approved approach to consume
repair 1 and require code review 1.
Only for a change to the delivered approach or design, use the task skill's
reopen command with a request like this one.

```json
{"source":"pull_request","kind":"replan","feedback":"Keep the original file and store changes separately."}
```

Resume from the returned `task_root`. With `kind: "replan"`, replan 1 is
already consumed. Resolve any active attempt first. At
`resume_consumed_replan`, use the same ordinal
even after an interrupted plan replacement. The fenced writer replaces or
rebuilds the superseded plan. Complete that exact successful attempt and run
`finish-correction --kind replan` before fresh plan review. Resolve blockers,
follow `finalize_planning` and obtain explicit user approval at `await_approval`
before execution. Require code review 1, verification, UAT, handoff and
separately authorized delivery. Never switch an active repair to this route.

Both delivered routes restore the four logical limits from the task snapshot.
The completed epoch's counters, review identities, verification, and receipt
remain immutable history. Ready or handed-off corrections and failed UAT stay
in their current epoch and current limits. Provider failures
stay separate as same-ordinal `provider_retry` accounting, and a prior receipt
cannot authorize the revised result.

`begin_verification` freezes current source and checks;
`account_verification_checks` runs or explicitly excludes each one; and
`finish_verification` is the only readiness path. Repair, reopen, failed UAT,
promotion, or a base refresh invalidates outcomes. If resume returns
`stop_owned_uat_server`, stop only that verified root/tree with its token before
handoff. A missing or replaced listener does not clear a live owned root.

For Direct `verifying` work, `resolve_direct_verification_failure` means every
check has an outcome and at least one failed. Pending Direct review comes first.
For a real defect, transition `verifying -> executing`, fix it inline, then
transition `executing -> verifying` and run `begin-verification`. For an
unrelated failure on unchanged source, obtain explicit user approval for
adequate replacement checks. Use the task skill's `restart-verification`
stdin example with the single-line decision, exact live `verification_epoch_id`,
all `failed_check_ids`, `pending_check_ids: []` and
`superseded_correction_digests: []`.
Never waive a defect, start Direct repair or retry finish unchanged. Account
for fresh outcomes and complete `result.md` before `finish-verification`.

For Managed `verifying` work, `record_verified_failure_or_obtain_user_decision`
means the current epoch has all outcomes and at least one failure. Follow the
task skill's **Verification failure recovery**: verify the concrete acceptance
failure or obtain an explicit user decision. When the decision is only to
correct check selection on unchanged approved source, use
`restart-verification`, binding every carried correction digest and any live
run's exact failed and pending IDs. This can also be used before all checks
are accounted. It preserves the prior evidence and budgets and requires
fresh outcomes. If a source correction is needed, use
`record-correction-failure` with the matching source JSON through stdin. The
verification variant binds the current epoch UUID and exact failed check IDs;
the user variant requires explicit single-line feedback. Recording preserves
budgets and immutable failed-verification evidence, without consuming repair.
Then `begin-correction --kind repair` either consumes the bounded correction or
persists exhaustion. Only an explicitly authorized reasoned raise of that named
budget permits another try; both repair and code-review limits may need separate
raises. Never retry `finish-verification` unchanged, reset counters, edit state
manually, or treat this directive as repair/limit-increase authority. Active
attempts, pending reviews and retained blockers keep their existing precedence.

## Report

Report the selected kind, ID, status, current boundary and action, any typed
blocker or ambiguity, the four logical review/correction `used/limit` pairs,
the current revision epoch plus closed-epoch count, the provider-retry
limit/current pending failure count, and the workflow receiving control. State
mutations and whether delivery or external
mutation authority was used must be explicit. Distinguish ready/UAT pending,
UAT accepted/handoff pending, handed-off/delivery pending, locally delivered,
externally delivered, revision pending, and abandoned.
