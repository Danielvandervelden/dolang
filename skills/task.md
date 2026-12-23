---
name: do:task
description: "Run a do-lang task with proportionate Direct or Managed orchestration. Direct handles clear, localized, low-risk work inline; Managed uses fresh-context planning, execution, and bounded review/correction cycles for uncertainty or material risk."
argument-hint: '"description"|task-id'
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

# <<DO:CMD_PREFIX>>task

Route a coding request through the vNext kernel. Use the least process justified
by the work while preserving explicit approval, UAT, and delivery boundaries.

At coordinator entry, read the optional admin-feedback protocol in
`<<DO:SCRIPTS_PATH>>/../backlog.md` (source fallback: `skills/backlog.md`) and
check its global opt-in. When enabled, retain only evidenced do-lang incidents
encountered during this work and offer at the next existing pause after the
running step/writer stops. Follow its duplicate lookup and exact-action approval
before any feedback write; preserve declined/handled dispositions in ongoing
context. Feedback failures are advisory and never change task lifecycle.

## Invariants

- Refuse state from another workflow generation. Respect repository
  instructions and unrelated Git changes.
- Never commit, push, open a pull request, mutate tracker state, or perform
  delivery without separate explicit authority.
- `task.md` is the product contract. `plan.md` is the single current executable
  plan and never contains review history.
- New tasks snapshot five independent limits: logical `plan_review`, `replan`,
  `code_review`, and `repair` limits plus a same-ordinal `provider_retry`
  limit. Each built-in limit is three. Configuration may raise a limit, but
  cannot lower it below three.
- Built-in reviewer selection is host-opposite: Codex coordination selects
  Claude and Claude coordination selects Codex. The built-in reviewer model is
  `null` (unpinned); only explicit configuration may replace the provider or
  pin a model, and task initialization snapshots that policy.
- Built-in reasoning effort is also `null` and configured per role separately
  from model identity. Pass a non-null selected effort only through the
  provider runner's validated effort field.
- Three is a ceiling, not a quota. Stop a lane as soon as the coordinator
  verifies that no blocker remains. Advisory findings, nitpicks, speculative
  completeness, and coverage expansion never consume a correction.
- Reserve a review ordinal before provider invocation. A valid structured
  result consumes the logical ordinal only when the coordinator adjudicates it.
  Launch, transport, timeout, empty-output, and schema failures are recorded
  against that same ordinal and consume only its separate provider-retry
  allowance. Consume a correction before its provider starts.
- Claim one exact task-owned attempt before every Managed provider invocation.
  Role briefs require its ID and fence. Complete, cancel, block, or record a
  review result against that same identity; never start a replacement while an
  active attempt remains.
- A correction can start only when its own budget and one later scoped review
  remain. Persist exhaustion and the unresolved failure instead of advancing.
- Never use a generic Managed `verifying -> executing` transition for repair;
  `begin-correction --kind repair` is the only path that may consume and enter
  repair work.
- A generic workflow blocker records its exact pre-block status and may resume
  only that status; it cannot detour around planning, repair, review, or handoff
  gates.
- Reviewer severity is a proposal. The coordinator independently verifies
  concrete reachable failures before changing blocker state.
- Never assume repository or product facts. Verify contracts, types, designs,
  schemas, routes, and symbol presence or absence from authoritative sources.
  A failed search does not prove absence.
- Every new task starts from an explicitly selected registered integration
  checkout, caller-supplied branch, and explicit base ref. The kernel creates the deterministic
  nested `<integration-root>/.do/worktrees/<task-id>`, initializes and binds
  the task only there, and returns that task root. Use it for every later task
  command. The integration branch and Git-visible status must remain unchanged.
  Existing sibling tasks retain their recorded paths for resume, cleanup and
  restoration; never relocate them or recompute their task root.
- Worktree cleanup is a separate explicit terminal action. Preserve dirty or
  unmerged work unless the user separately authorizes destructive cleanup;
  cleanup never implies delivery, branch deletion, or tracker authority.
- An unbound Managed task fails closed at every work, review, correction,
  readiness, UAT, and handoff kernel boundary. Use read-only discovery and
  inspection to report the missing binding. Stop before attempting work.
- Keep exactly two modes. Routing also records `contract_action` as `none`,
  `consume`, or `change` and a configured `contract_source_id` for the latter
  two. Contract changes are Managed. Existing-contract consumption may be
  contract-aware Direct only when every ordinary Direct condition is proven.
- Verification is task-specific and revision-bound. Select the smallest
  distinct checks that protect changed behavior or runtime risk; never inject
  a universal suite, build, or coverage command. Only `finish-verification`
  may reach `ready`.
- Track a UAT server only when this kernel started it and proved its root birth,
  command, listener, port, process-tree ownership, and workspace. Explicitly
  stop it by ownership token; cleanup-required state blocks handoff.

## Proportional implementation and review

Apply this policy to Direct and Managed work, including resumed tasks. Reuse
verified existing solutions and choose the smallest sufficient implementation.
Extra abstractions, configuration, parsing rules, fallbacks or recovery must
serve authorized behavior or an applicable contract, not an optional example.

When adjudicating a finding, distinguish an observed failure, a reachable latent
contract violation and optional robustness. Reproducibility alone creates no
requirement; unknown likelihood is not proof of rarity. Check supported use,
applicable trust boundaries, ordinary failures/concurrency and the consequence.
Keep genuine correctness, security, data-loss, runtime and explicit
architectural/reuse violations actionable without requiring a production incident.
Record the concrete supported failure when blocking, not just reviewer severity.

Fix cost informs the remedy, never a silent waiver of acceptance. Safe refusal
or a documented limitation suffices only if it preserves the promised behavior.
Changing that promise uses the existing user-decision boundary; ordinary choices
and rejecting invented scope need no new approval. If corrections accumulate
exceptions or independent mechanisms, reconsider the design against the original
outcome within existing correction scope and budgets. Prefer a smaller sufficient
remedy; report unresolved requirements honestly. Do not add numerical triggers,
probability scores, review rounds or gates.

Test the main happy path and important realistic unhappy paths with small outcome
checks. Protect observed defects being fixed and changed runtime contracts: reuse
existing coverage that catches the failure; otherwise add a small distinct
regression check. Default to no extra test merely because a reviewer suggests a scenario:
an addition must protect concrete supported behavior with a meaningful consequence
that existing coverage misses. Otherwise keep it advisory. Avoid far-fetched
combinations, exhaustive matrices and repeated variants of the same risk. A
source-backed serious security/data-loss defect can warrant a synthetic regression
without an incident or formal blocker label. Assert prose/source structure, call
counts or internal seams only when that specific property is contractual. Never
grow a subsystem for an optional test; repair tests stay within carried blockers.

## Existing task resume

Resolve the installed runtime once and inspect every executable interface
without side effects:

```bash
DO_KERNEL=<<DO:SCRIPTS_PATH>>/kernel.cjs
[ -f "$DO_KERNEL" ] || DO_KERNEL="skills/scripts/kernel.cjs"
DO_PROVIDER_RUNNER=<<DO:SCRIPTS_PATH>>/provider-runner.cjs
[ -f "$DO_PROVIDER_RUNNER" ] || DO_PROVIDER_RUNNER="skills/scripts/provider-runner.cjs"
node "$DO_KERNEL" --help
node "$DO_PROVIDER_RUNNER" --help
DO_LOOKUP_ROOT='<exact-registered-worktree-in-the-repository>'
node "$DO_KERNEL" config --cwd "$DO_LOOKUP_ROOT"
```

Stop on invalid configuration. Provider credentials stay in provider-owned
authentication and never enter config, prompts, or artifacts.

If the argument names an existing `.do/tasks/<id>/state.json`, resume it:

```bash
DO_TASK_ID='<existing-task-id>'
DO_RESUME_RESULT="$(
  node "$DO_KERNEL" resume --id "$DO_TASK_ID" --cwd "$DO_LOOKUP_ROOT"
)"
DO_TASK_ROOT="$(
  printf '%s' "$DO_RESUME_RESULT" | node -e '
    const result = JSON.parse(require("fs").readFileSync(0, "utf8"));
    if (typeof result.task_root !== "string" || !result.task_root) process.exit(1);
    process.stdout.write(result.task_root);
  '
)" || { printf '%s\n' 'resume did not return a task_root' >&2; exit 1; }
do_task() { node "$DO_KERNEL" "$@" --cwd "$DO_TASK_ROOT"; }
printf '%s\n' "$DO_RESUME_RESULT"
```

The resume lookup is repository-wide: start it from any exact registered
worktree in the selected repository, then treat only its returned `task_root`
as task-command authority. This also routes archived terminal tasks through
their integration checkout for cleanup or exact Managed restoration.

Dispatch `directive.action` exactly from current state and canonical artifacts:

- `complete_contract`, `invoke_planner`, `finalize_planning`,
  `await_approval`, `execute_direct`, `resume_direct_execution`,
  `resume_execution`, `begin_verification`,
  `account_verification_checks`, `complete_result`, `finish_verification`,
  `await_uat`, `await_handoff`,
  `await_delivery_authority`, `delivered_local_only`, `delivered_external`,
  and `abandoned` retain their literal boundary
  meaning. Report any non-null `revision_request` as revision pending.
- `invoke_review` reserves and invokes the named `kind` and `ordinal` only if
  the state has not already reserved it.
- `invoke_consumed_review` invokes the already-reserved review whose persisted
  provider result is still `null`; it does not reserve another ordinal. If
  scope capture after repair returns `EMPTY_REVIEW_SCOPE`, stop before invoking
  or retrying the reviewer and follow **Verification failure recovery**.
- `adjudicate_review` reads the persisted structured provider result and current
  evidence, then records coordinator adjudication without rerunning a provider.
- `invoke_consumed_review` also retries the same reserved ordinal after a
  transport failure with no saved review content or an unrecoverable Managed
  code review. Claim a fresh read-only attempt and rebuild the brief. Reuse
  any captured scope. Never reserve again or recapture that scope. A retry
  preserves logical counts and carried blockers.
- `correct_review_format` runs `correct-review-format` with only the returned
  `kind` and `ordinal`. Do not claim an attempt or spawn a substantive reviewer:
  this operation claims its own exact read-only attempt and uses the saved
  original response. A pending format target takes precedence over full-review retries.
- `begin_correction_or_block` runs `begin-correction`. If the paired correction
  or following-review budget is unavailable, report the persisted exhaustion.
- `resume_consumed_replan` and `resume_consumed_repair` resume provider work for
  the already-consumed correction; never consume another correction.
- `await_limit_override` reports the exhausted budget, used/limit counts,
  unresolved failure, and safe boundary. Do not infer authority to raise it.
- `finish_base_refresh` retries only the pinned request returned by resume in
  the bound task root. Follow **Refresh a Managed task's base** below.
- `recover_provider` waits for an explicit retry decision, then follows
  **Required-provider retry** below: recover before claiming the new attempt
  and invoke the failed role from `recovered_blocker` with fresh context.
- `resume_active_attempt` reports the exact owner and refuses a replacement.
  Complete or cancel it only when platform/process evidence establishes that
  exact attempt's terminal state.
- `confirm_writer_stopped` requires the user to confirm that the timed-out
  writer is gone before exact provider recovery can clear its attempt.
- `await_planning_decision` repeats the stored exact question and evidence gap.
  Record the answer in `task.md`, then use only the dedicated matching
  resolution command.
- `await_resolution` asks only for the concrete persisted missing decision,
  evidence, or authority.
- `begin_verification`, `account_verification_checks`, and
  `finish_verification` operate on the current frozen epoch. Never reuse an
  invalidated or source-drifted outcome.
- Direct `resolve_direct_verification_failure` and Managed
  `record_verified_failure_or_obtain_user_decision` follow **Verification failure
  recovery** below. Determine whether a source correction is needed or the
  user can authorize a corrected check selection without one. The directive
  itself authorizes neither repair nor a budget increase.
- `complete_result` edits the returned `result.md` artifact to replace the
  initialization placeholder with the concise human-authored outcome, then
  resumes the same completed verification epoch. Do not rerun passed checks.
- `invoke_direct_review` / `adjudicate_direct_review` use the single optional
  Direct code-review opportunity. Advisory or unavailable review continues;
  one verified blocker promotes to Managed without a Direct repair loop.
- `stop_owned_uat_server` uses only the returned ownership token. Never infer a
  signal target from the current listener on a port.

Resume directives are derived rather than persisted as a separate next-action
field.

## Route and create

Route Managed whenever scope, risk, or a material fact is uncertain. Direct is
only for work proven clear, localized, low-risk, and without architecture,
shared-contract, security, persistence, or cross-project impact. An explicit
Managed request wins.

Classify contract use explicitly. Use `contract_action: "none"` with no source
ID for ordinary work, `consume` with the configured source ID for an unchanged
authoritative contract, and `change` with its source ID for contract changes.
`change` always routes Managed.

When `<<DO:CMD_PREFIX>>backlog` delegates a selected item, accept only a bounded
backlog seed obtained from the backlog CLI: `id`, `title`, `problem`,
`desired_outcome`, and nullable `context`. Re-read the item before initialization
with `node <<DO:SCRIPTS_PATH>>/backlog.cjs get --id '<id>'` and derive those five
fields from its structured result. Do not accept status, claim, classification,
relationships, occurrences, paths, or workflow state through the seed. Use the
seed title for the task title and combine its problem, desired outcome, and
optional context into the task goal/contract; normal routing and user decisions
remain authoritative.

Select the base from verified repository guidance and user intent. If latest
remote state is required, fetch the chosen remote branch first and pass its
updated local ref or resolved commit. Stop if that required fetch fails; do not
use stale local state. Do not guess `origin/main` or switch, pull, merge, or reset
the integration checkout. An intentionally selected local branch, tag, commit
ID, or `HEAD` may be used without a remote.

Initialize through JSON data so user text cannot become shell syntax:

```bash
DO_TASK_ID='<task-id>'
DO_INTEGRATION_ROOT='<exact-registered-integration-root>'
DO_TASK_BRANCH='<exact-caller-selected-branch>'
DO_INIT_RESULT="$(
  node "$DO_KERNEL" init --request-json - --cwd "$DO_INTEGRATION_ROOT" <<'DO_TASK_REQUEST'
{"id":"<task-id>","title":"<title>","goal":"<goal>","coordinating_host":"<claude|codex>","integration_root":"<exact-registered-integration-root>","branch":"<exact-caller-selected-branch>","base_ref":"<explicit-selected-local-ref-or-commit>","facts":<routing-facts-object>}
DO_TASK_REQUEST
)"
DO_TASK_ROOT="$(
  printf '%s' "$DO_INIT_RESULT" | node -e '
    const result = JSON.parse(require("fs").readFileSync(0, "utf8"));
    if (typeof result.task_root !== "string" || !result.task_root) process.exit(1);
    process.stdout.write(result.task_root);
  '
)" || { printf '%s\n' 'init did not return a task_root' >&2; exit 1; }
do_task() { node "$DO_KERNEL" "$@" --cwd "$DO_TASK_ROOT"; }
printf '%s\n' "$DO_INIT_RESULT"
```

Select the exact integration root, branch, and base before initialization; never infer
branch type or substitute `--cwd` as lifecycle authority. `base_ref` is required:
omitted, blank, unavailable, and non-commit bases fail before creation, with no
integration-HEAD or main fallback. The kernel resolves the base once locally,
performs no fetch, and uses that commit for task HEAD and its immutable init baseline.
Report `state.workspace.baseline_head` from the init result.
At init, the kernel reads only `project_context` and `clean_consumer` from
`.do/config.json` committed at that exact resolved base. Other project policy
(models, providers, effort, deadlines and review limits) stays live from the
integration root. Missing selected keys expose global/built-in values. If base
deletes config tracked by integration HEAD, both keys expose those lower layers;
if neither commit tracks config, integration's absent or ignored per-machine
file behavior is retained. Invalid committed config fails with the base commit
in its diagnostic, without fallback. Explicit command overrides still win.
Post-init `config`/`select` continue reading integration config live.
The kernel creates the worktree without installing dependencies or running
package hooks. Relative clean-consumer and
project/backend/contract paths resolve against integration first: paths inside
that checkout map into the returned task root, while external paths retain their
identity. Absolute paths stay unchanged. Missing required task-local context
fails initialization; never fall back to another checkout. It snapshots all five
limits, coordination, validated context, and the complete Git baseline there.
Initialization refuses dirty or unsafe integration state, collisions, material
task evidence, and ambiguous ownership before mutation. Report unrelated
inventory diagnostics even when they do not block this task.
The kernel verifies repository-local Git exclusion for `.do/worktrees/`.
Recursive tests, lint and watchers need their own `.do/worktrees/**` exclusions;
Git ignore rules do not configure those application tools.
Replace the new task placeholders with verified acceptance criteria,
non-goals, constraints, and meaningful test intent.

After successful initialization from a backlog seed, ask the backlog CLI to
claim that item for the exact initialized task ID through JSON stdin. This claim
is a separate backlog handshake, not a task transition. If it fails, keep the
valid task exactly as initialized, surface the claim owner/conflict, and offer a
retry or an explicitly authorized exact-claim release. Never transition,
invalidate, overwrite, or delete the task because the backlog claim failed.

For a publishable package, CLI, or library whose contract explicitly requires
the project's configured clean-consumer proof, add
`"clean_consumer": true` to that initialization object. The configured
workspace and command argument array are resolved and snapshotted. Never add
the flag to an ordinary application task or infer it merely from available
configuration.

Inspect a task’s recorded binding without changing the workspace.

```bash
node "$DO_KERNEL" inspect-workspace --id "$DO_TASK_ID" --cwd '<exact-existing-worktree-root>'
```

## Direct

Direct has no planner, planning review, council, or consumed Managed review
budget. It may spend one separate optional implementation-review opportunity.

1. For `contract_aware`, mint and consume kernel-owned evidence before source
   edits. Transition `scoped -> executing`, implement, and promote if risk grows.
2. Transition `executing -> verifying`. Optionally use the one Direct review
   with the [shared brief preflight](#code-review-brief-preflight) below.
   Freeze the smallest shell-free checks, execute or justify every selection,
   and write a concise `result.md`. If a check fails, follow **Verification
   failure recovery** before attempting readiness.
3. Run `measure` and `finish-verification`. Combined canonical artifacts above
   500 lines block readiness; 301–500 lines are reported.

```bash
do_task begin-contract-evidence --id "$DO_TASK_ID" # contract-aware only
# Record and consume the returned receipt before the execution transition.
do_task transition --id "$DO_TASK_ID" --from scoped --to executing
do_task promote --id "$DO_TASK_ID" # only when risk grows
do_task transition --id "$DO_TASK_ID" --from executing --to verifying
do_task begin-direct-review --id "$DO_TASK_ID" # optional, once
do_task begin-verification --id "$DO_TASK_ID" --request-json - <<'DO_CHECKS'
{"checks":[{"id":"<stable-id>","command":["<program>","<arg>"],"protects":"<distinct behavior or risk>"}]}
DO_CHECKS
do_task run-verification-check --id "$DO_TASK_ID" --request-json '{"check_id":"<stable-id>"}'
do_task measure --id "$DO_TASK_ID"
do_task finish-verification --id "$DO_TASK_ID"
```

`record-contract-evidence` takes only the returned producer ID/fence;
`consume-contract-evidence` takes its receipt ID and, for Managed consumers, the
exact all-or-none role attempt tuple. File sources are rehashed. Every Git/PR
consumer refetches remote main and repeats the complete paginated open-PR query.
Receipts are minted only while the task is contract-aware Direct. After
promotion, a fresh Managed role may reuse that receipt only after consumption
for its exact attempt. Stale or mismatched evidence is rejected and never
injected into the role brief; Managed roles then inspect the configured
authoritative source directly.

When UAT needs a server, call `start-uat-server` with a shell-free command array
and explicit port. After UAT call `stop-uat-server` with the returned ownership
token. Never stop a pre-existing, replaced, or unverified listener.

## Fresh Managed roles

Select the configured provider/model for every role and build a whitelisted
brief. Planning and replanning select `planning`; execution and repair select
`execution`; plan and code reviews select their corresponding review roles;
bounded research selects `research`. Preserve the selected provider's
`deadline_ms` and optional `effort` when using the foreground provider runner;
keep `model` and `effort` independent and omit either when null.

```bash
do_task select --role <planning|plan_review|execution|code_review|research> --host <claude|codex>
do_task claim-attempt --id "$DO_TASK_ID" --request-json - <<'DO_ATTEMPT'
{"role":"<planning|plan_review|replan|execution|code_review|repair|research>","provider":"<claude|codex>","access":"<read|write>"}
DO_ATTEMPT
do_task brief --request-json - <<'DO_CONTEXT_REQUEST'
{"role":"<role>","task_id":"<task-id>","attempt_id":"<active-attempt-id>","attempt_fence":<active-attempt-fence>}
DO_CONTEXT_REQUEST
```

For review roles include the exact reserved `ordinal`. Run `capture-review-scope`
once per Managed code review ordinal. The brief builder verifies its immutable
patch and changed-file artifacts. Direct uses the trees and file list frozen
by `begin-direct-review`. Neither accepts caller-authored diffs or file lists.
Briefs include repository instructions and only the validated project-context
allowlist. Parent transcripts and stale blocker lists are rejected.

### Code-review brief preflight

Require a successful `brief` exit before invoking a native or headless
reviewer. Check the exit status before passing stdout to the reviewer. Do not
pipe an unchecked brief command directly into a provider launch.

Managed and Direct `code_review` briefs have a shared 256 KiB UTF-8 budget.
Repository instructions, the task contract, Managed plan pattern evidence
and the complete changed-file list stay inline. To fit the budget, the kernel
first replaces large patch sections with a path, byte count, SHA-256 digest
and read-only display range. Only if that is insufficient does it replace
configured project documents, largest first, until the brief fits. Each
reference names the original document, its byte count and SHA-256 digest,
and an exact read-only copy in the task's `reviews/` directory.

Pass the successful brief as emitted. Reviewers can inspect the specified
display lines and named document copies with paged `Read` (`offset` and
`limit`) without a shell. These derived files never change or widen the
canonical review scope.

On `CODE_REVIEW_BRIEF_TOO_LARGE`, no prompt was produced. Do not invoke a
reviewer or record a provider result. Shorten or omit optional `test_evidence`
and rebuild with the same unlaunched attempt. If cancelling the attempt, use
this exact fenced request only when the coordinator confirms no reviewer started:

```bash
do_task cancel-attempt --id "$DO_TASK_ID" --request-json - <<'DO_BRIEF_CANCEL'
{"attempt_id":"<active-attempt-id>","attempt_fence":<active-attempt-fence>,"reason":"CODE_REVIEW_BRIEF_TOO_LARGE","confirmed_not_launched":true}
DO_BRIEF_CANCEL
```

For Direct, cancel only if you intend to skip the optional review. This spends
the opportunity as `provider_unavailable` without recording a provider result
or spending a retry. Report that code review did not run and continue normal
verification. Cancellation does not waive verification checks.

For Managed, cancellation leaves the scope, pending ordinal, logical review
count and retry count unchanged. Claim a fresh attempt at that ordinal to
rebuild after reducing optional evidence. If required context still cannot
fit, report it and obtain explicit authority to split the work, preserving
the original scope. Never recapture a pending ordinal or abandon it without
explicit authority.

After upgrading a task with a previously oversized captured patch, rebuild the
brief for the same ordinal using its existing scope. Use the exact active
attempt only if it never launched, or claim a fresh attempt if none is active.
If real pre-upgrade failures exhausted `provider_retry`, first obtain explicit
approval for a reasoned `raise-review-limit` for that budget alone. Preserve
recorded failures and the logical limit. No state migration or hand edit is
needed.

### Backend evidence and provider dispatch

When a role needs to make a material backend/API absence claim, set
`"requires_backend_evidence": true` in its brief request. Generated frontend
types prove presence, never absence. The configured protocol must be
`git-fetch+gh-open-prs-v1`. Ask the kernel to fetch the configured remote main
and query the complete current GitHub open-PR list for the active attempt:

```bash
do_task record-backend-evidence --id "$DO_TASK_ID" --request-json - <<'DO_BACKEND_EVIDENCE'
{"attempt_id":"<active-attempt-id>","attempt_fence":<active-attempt-fence>,"role":"<role>","repository":"<configured-backend-root>","protocol":"git-fetch+gh-open-prs-v1"}
DO_BACKEND_EVIDENCE
```

The kernel derives the remote-main ref and commit, paginates the authoritative
open-PR query, and records its own check timestamps and PR evidence. It rejects
caller-supplied commits, PR lists, and timestamps so a fresh timestamp cannot
launder a stale remote-tracking ref. A failed fetch or PR query fails closed.

Then build the same role's brief with the matching attempt identity and the
evidence gate enabled:

```bash
do_task brief --request-json - <<'DO_BACKEND_CONTEXT'
{"role":"<planning|plan_review|replan|execution|code_review|repair|research>","task_id":"<task-id>","attempt_id":"<active-attempt-id>","attempt_fence":<active-attempt-fence>,"requires_backend_evidence":true}
DO_BACKEND_CONTEXT
```

Missing, stale-attempt, foreign-repository, wrong-ref, or mismatched protocol
evidence blocks that brief and must be reported as an unresolved source.

When the selected provider is the current host, invoke its native role agent
with fresh context only:

<<DO:CODEX:- Use `spawn_agent` with `agent_type: "codex-ROLE_AGENT"`, the exact brief as `message`, and `fork_turns: "none"`. Pass a selected model only on this non-forking invocation.>>
<<DO:CLAUDE:- Invoke the Agent tool with `subagent_type: "do-ROLE_AGENT"`, the exact brief as its prompt, and the selected model when non-null.>>

When the provider differs, pipe the brief into a fresh non-persistent provider
process. Reviews use `read`; planning, replan, execution, and repair use
`write`. The runner returns only Codex's isolated final message rather than its
rendered stdout transcript. Pass a model only when configured.

For a Codex writer, add `--activity stderr` to either runner request form
to see a launch line and minute updates with elapsed and quiet times, the
last activity label, open tool count and idle state. A foreground shell may
buffer stderr until exit. To watch live, run the same invocation in the
background with stderr redirected to a private, readable file and follow
that file while the attempt runs. Keep stdout separate for the result.
Activity lines precede any final stderr error JSON. Treat the file as private
because the final error can contain provider diagnostics.

After 15 minutes of observed silence with no tool open, a Codex writer can
return `timed_out/PROVIDER_IDLE`. Sleep resets the silence window. Missing
or unreliable events leave only the original deadline, which also applies
while tools run. A heartbeat reports the runner's observations and does
not prove that the writer is making progress.

For review runner requests, explicitly set `review_kind: "plan"` or `"code"`
(also `"code"` for Direct). This selects the lane's native JSON Schema:
Claude uses `--output-format json --json-schema` and reads `structured_output`;
Codex uses `--output-schema` and its isolated final-message file. Ordinary JSON
transport alone is not schema enforcement. Unsupported flags fail visibly; do
not downgrade to text. Native reviewers keep the fresh-agent path and still
enter the same local recording/validation boundary.

Record the runner's exact untrimmed `raw_response` as `response` with its
`transport: "claude"|"codex"`. For native output record the exact text with
`transport: "text"` (the default). Never submit a separately extracted envelope
beside unrelated raw text. On extraction/validation errors, record
`details.raw_response` and `details.transport` when provided; use `failure`
only when the transport produced no review content. The kernel saves original
bytes before parsing and is authoritative about whether a result was accepted.

One unambiguous complete JSON/unlabelled fence or leading-prose envelope is
normalized locally. A valid nonempty list always becomes verdict `findings`,
including input labelled `approved` or `pass` with advisory notes; no finding is
removed or changed. Classify every stored finding and adjudicate it normally.
Approval wording and advisory severity cannot hide concrete blocker candidates.
An empty `findings` verdict is contradictory and never becomes approval.

After `record-review-result`, follow the returned state or run `resume`.
Never resubmit a recorded failure. Each failure spends one `provider_retry`
on the reserved ordinal. Respect exhaustion before retrying.

- An unrecoverable Managed code review (such as a finding missing `location`)
  has no `format_recovery` target. The failure's `raw_response_provenance`
  references the immutable original and its digest. Follow
  `invoke_consumed_review` for a fresh read-only review on the same ordinal
  and captured scope.
- A recoverable Managed code review (such as a complete review with a trailing
  comma) retains a target. Plan and Direct reviews keep a target for every
  invalid nonblank response. With a target and no valid `provider_result`,
  follow `correct_review_format` and run only this operation, even for native output.

```bash
do_task correct-review-format --id "$DO_TASK_ID" --request-json - <<'DO_REVIEW_FORMAT'
{"kind":"<plan|code|direct_code>","ordinal":<N>}
DO_REVIEW_FORMAT
```

The kernel reads the saved original itself and calls the persisted provider
once, from an empty temporary directory, with no source/plan/diff context and
no repository-inspection request. It retains the original and corrected output
separately. Only provable syntax/wrapper changes with identical finding count,
order, values and verdict meaning are accepted. Missing substance, competing
reviews, dropped findings and invented evidence remain failures. Do not rewrite
the result yourself, rerun the review, or infer success from schema validity.
Read the returned kernel state: a valid result proceeds directly to adjudication;
an unsuccessful correction retains the original target and increments the
same-ordinal provider failure count without consuming a logical review or correction.

Required planning/execution/correction provider failures use `block-provider`.
At Managed exhaustion, stop at `await_limit_override`. Only an explicit
reasoned increase of `budget: "provider_retry"` through `raise-review-limit`
allows another attempt. Run `resume` again on the same ordinal. A saved target
still requires format correction. Without one, follow `invoke_consumed_review`.
Optional Direct exhaustion spends its one opportunity as `provider_unavailable`.
A limit increase cannot reopen it.
An active attempt always resumes its exact owner; never launch a replacement.
The task's persisted reviewer provider/model policy does not change, and there
is no per-attempt reviewer-provider or model override command.

Before a successful planning, replanning, execution, or repair return, that
author performs exactly one bounded final pass inside the existing write
attempt. Planning re-reads the task contract and replaced current plan;
execution re-reads the task, current plan, final changes, meaningful checks,
unrelated edits, and declared deviations. The author corrects concrete in-scope
acceptance defects and reruns only affected checks. An unavailable material
fact or decision returns `BLOCKED`; a replan or repair never expands beyond its
carried blockers. This inline pass adds no role, invocation, request field,
state, artifact, marker, verdict, review ordinal, correction budget, retry, or
recursive round.

After successful planning, replanning, execution, or repair, complete the exact
attempt before the next state operation. Plan council starts only after that
write attempt completes and reads the replaced `plan.md`. Code council starts
only after the write attempt completes and the coordinator captures the
immutable review scope. Neither reviewer receives author final-pass notes:

```bash
do_task complete-attempt --id "$DO_TASK_ID" --request-json - <<'DO_ATTEMPT_COMPLETE'
{"attempt_id":"<active-attempt-id>","attempt_fence":<active-attempt-fence>}
DO_ATTEMPT_COMPLETE
```

Except for the unlaunched code-review preflight above, cancel only when
independent platform/process evidence proves the exact attempt has stopped.
Every write-attempt cancellation must include
`"confirmed_stopped": true`; generic cancellation still cannot clear a
termination-unconfirmed timed-out writer.

```bash
do_task cancel-attempt --id "$DO_TASK_ID" --request-json - <<'DO_ATTEMPT_CANCEL'
{"attempt_id":"<active-attempt-id>","attempt_fence":<active-attempt-fence>,"reason":"<verified terminal reason>","confirmed_stopped":true}
DO_ATTEMPT_CANCEL
```

Persist a required-provider failure using the exact provider role plus the
provider, constrained outcome, descriptive error code, attempt identity, and
one-line message, leaving the task blocked until an explicitly approved retry.
Use `replan` or `repair` for the matching consumed correction:

```bash
do_task block-provider --id "$DO_TASK_ID" --request-json - <<'DO_PROVIDER_BLOCKER'
{"provider":"<claude|codex>","role":"<planning|replan|execution|repair>","outcome":"<timed_out|launch_failed|failed>","error_code":"<one-line error code>","message":"<one-line failure message>","attempt_id":"<active-attempt-id>","attempt_fence":<active-attempt-fence>}
DO_PROVIDER_BLOCKER
```

Use `block --id` only for a different typed workflow blocker that the kernel
accepts; never translate an advisory review failure into a required-provider
blocker.

## Required-provider retry

For planning, replan, execution, or repair, first obtain an explicit retry
decision. Without it, retain the blocker. Recovery restores the blocker's
`resume_status` so the kernel can accept a new attempt; it authorizes retry,
not provider success. Save the returned `recovered_blocker` as failure data and
use its role with the restored state to continue the failed work. Neither
recovery nor a partially written plan or source artifact proves completion.

For ordinary `failed` or `launch_failed` outcomes, the failed attempt is already
cleared. Recover without request JSON **before** claiming or invoking a retry:

```bash
do_task recover-provider --id "$DO_TASK_ID"
```

For `timed_out`, including `PROVIDER_IDLE`, all four required roles are writers
and retain their exact attempt as `termination_unconfirmed`. Record the actual
code and one-line message with `block-provider`. Even if the launcher exits,
descendants may still be writing. Follow `confirm_writer_stopped` on resume.
After retry approval and the user's confirmation that this exact writer has
stopped, recover using its retained identity:

```bash
do_task recover-provider --id "$DO_TASK_ID" --request-json - <<'DO_PROVIDER_RECOVERY'
{"attempt_id":"<active-attempt-id>","attempt_fence":<active-attempt-fence>,"confirmed_stopped":true}
DO_PROVIDER_RECOVERY
```

Without that confirmation, retain ownership and do not claim a replacement.
After either recovery succeeds, use **Fresh Managed roles** to select the
provider, claim a fresh write attempt for `recovered_blocker.role`, build its
`brief` with the new ID/fence, and invoke that role. The command order is
`recover-provider` → `claim-attempt` → `brief` → provider invocation.

For replan or repair, resume the already-consumed correction with its existing
ordinal, carried blockers, and repair anchor where applicable. Do not call
`begin-correction` again or renew any review/correction allowance. After actual
success, complete the exact new attempt, finish the correction when applicable,
and follow the required plan/code review. If the retry fails, call
`block-provider` with the new attempt's identity and actual typed outcome,
error code, and message. Report that new failure; a new timeout again retains
the writer until exact stopped recovery.

## Managed plan cycle

Require a concise `## Project pattern evidence` section in new plans: affected
concerns, applicable configured guidance, inspected implementation and caller
paths, intended reuse, justified deviations, and explicit material evidence
gaps. The same library alone does not prove the established integration pattern
is followed. Present material architectural alternatives and tradeoffs at the
existing planning/approval boundary; record required user decisions in `task.md`
before implementation. Ordinary source-supported details remain with the author.

Plan and code reviewers inspect the cited sources and compare the current plan
or scoped diff. An unjustified violation of an applicable explicit architectural
or reuse constraint is an `acceptance` finding: require the rule, source
comparison, concrete nonconforming behavior, and smallest correction. Verify
applicability, authorized exceptions, and the outcome before blocking; no
hypothetical crash is required. Source examples alone do not create mandatory
rules. Style preferences and optional refactors remain advisory. Keep existing
finding fields, severity adjudication, stages, and budgets.

1. A fresh planner replaces `plan.md` with current truth, performs its single
   bounded final pass, returns, and has its exact attempt completed.
2. Reserve the required plan review before invoking its fresh reviewer:

```bash
do_task consume-review --id "$DO_TASK_ID" --kind plan
```

3. Claim the review attempt and persist its complete provider response before
   classification. A provider failure uses `failure` instead of `response`;
   invalid nonblank plan responses retain a format-only target. Follow the
   recorder's returned state and adjudicate only a valid result.

```bash
do_task record-review-result --id "$DO_TASK_ID" --request-json - <<'DO_REVIEW_RESULT'
{"kind":"plan","ordinal":<N>,"attempt_id":"<active-attempt-id>","attempt_fence":<active-attempt-fence>,"response":"<exact reviewer JSON>"}
DO_REVIEW_RESULT
```

4. Classify the stored findings, independently verify concrete candidates, then
   record the current scope and concise verified blockers. Provider outcome is
   derived from state and is not coordinator input:

```bash
node "$DO_KERNEL" review-candidates --findings-json - <<'DO_FINDINGS'
<findings-array-as-json>
DO_FINDINGS
do_task adjudicate-review --id "$DO_TASK_ID" --request-json - <<'DO_ADJUDICATION'
{"kind":"plan","ordinal":<N>,"input_scope":"current plan.md","blockers":["<verified blocker>"]}
DO_ADJUDICATION
```

5. If blockers remain, run `begin-correction --kind replan`. A successful
   consumed replan replaces `plan.md` in place, then `finish-correction` returns
   to a fresh scoped plan review. If no blocker remains, transition to
   `planned`, present the plan, and stop for explicit execution approval.

```bash
do_task begin-correction --id "$DO_TASK_ID" --kind replan
do_task finish-correction --id "$DO_TASK_ID" --kind replan
do_task transition --id "$DO_TASK_ID" --from scoped --to planned
```

### User plan change at execution approval

If the user requests a plan change while `planned` / `await_approval`, first
record the explicit decision in `task.md`, then submit it through the kernel:

```bash
do_task record-correction-failure --id "$DO_TASK_ID" --request-json - <<'DO_PLAN_CHANGE'
{"source":"user","kind":"replan","feedback":"<explicit user plan-change decision>"}
DO_PLAN_CHANGE
```

Feedback must be nonempty, single-line and at most 250 characters. This variant
requires Managed `planned`, no active role/evidence attempt, pending adjudication,
correction, provider blocker or workflow blocker. It refuses all other statuses
and Direct tasks. It retains immutable decision evidence and a carried plan
blocker, returning to `scoped` without spending or resetting any budget.

Run `begin-correction --kind replan`, invoke its fresh writer with the carried
decision, complete that exact attempt after its bounded final pass, then run
`finish-correction --kind replan`. Consume, record and adjudicate a fresh plan
review through the normal cycle above. Only after no plan blockers remain may
the task return to `planned`; present the revised plan and request explicit
execution approval again. Never hand-edit `plan.md` or abandon/re-init to bypass
review or reset budgets.

Cold resume derives `begin_correction_or_block` after recording,
`resume_consumed_replan` after consumption, then `invoke_review` after finishing
correction. Existing replan and plan-review limits apply. If beginning correction
persists exhaustion, only an explicitly authorized matching `raise-review-limit`
continues it; recording the decision itself requires no remaining allowance.

If planning or replanning cannot verify a material decision, do not invent it.
Persist the exact question and evidence gap against the active attempt:

```bash
do_task block-planning-decision --id "$DO_TASK_ID" --request-json - <<'DO_PLANNING_DECISION'
{"attempt_id":"<active-attempt-id>","attempt_fence":<active-attempt-fence>,"question":"<exact question>","evidence_gap":"<verified missing source or decision>"}
DO_PLANNING_DECISION
```

Cold resume repeats that question. After the user answers, write the exact
answer into `task.md`, then resolve only the matching blocker:

```bash
do_task resolve-planning-decision --id "$DO_TASK_ID" --request-json - <<'DO_PLANNING_RESOLUTION'
{"question":"<exact stored question>","answer":"<exact answer already in task.md>"}
DO_PLANNING_RESOLUTION
```

## Refresh a Managed task's base

When upstream has advanced, explicitly select a newer descendant commit or
fetched ref and get the user's approval for the local refresh. Fetch first if
the selection requires current remote state. The kernel never fetches or
changes the integration checkout. Use the exact bound task root and require a
quiescent Managed task in `verifying`, `ready`, or `handed_off`. Task HEAD must
still be at its active base, with source edits unstaged. If staged, unstage
without discarding edits before retrying. The active baseline must be the base
commit's tree, so the refresh does not relabel pre-existing uncommitted content
as task work. Already committed task work is not eligible.

```bash
do_task refresh-base --id "$DO_TASK_ID" --request-json - <<'DO_BASE_REFRESH'
{"base_ref":"<explicitly selected local ref or commit>","authorized":true}
DO_BASE_REFRESH
```

Default-text overlaps use Git's three-way merge. An explicit effective
`merge` attribute on an overlap (including `-merge`, union, or a custom
driver) is a refusal with paths. The kernel neither overrides the attribute
nor invokes its driver. Report conflicts, checkout collisions, or hidden
carried paths as returned, or report both pinned bases and the equal tree IDs
if upstream already absorbed the task. These refusals leave the old task
unchanged and resumable. Stop the refresh without resolving conflicts
automatically or prescribing a manual rebase. If `result.md` cannot be rendered,
the refresh also stops before publication. Correct the document before retrying.

On success report the old and new base commits and follow `resume`. Review the
cumulative delta on the new base at the next ordinary code-review ordinal
even if the carried edits are unchanged, then run fresh verification, UAT,
and handoff. If the code-review budget is exhausted, a successful refresh is
blocked until the user explicitly authorizes a reasoned `code_review` limit
increase through the existing limit gate. For interrupted publication, repeat
only the exact pinned request shown by `resume` after removing any identified
obstruction. Recovery can restore missing files in the live checkout from the
pinned source trees. Partially written files that match neither tree are
preserved and reported by path. If recovery refuses, report the blocker without
overwriting local edits. The refresh is not authority to commit task edits,
push, force-push, open a PR, or deliver.

## Managed execution and code cycle

After explicit approval, transition to `executing`, invoke a fresh executioner,
have it perform its single bounded final pass, and complete its exact attempt.
Only then transition to `verifying` and run focused checks. Consume a code
review and capture its initial scoped diff before invoking it. Record the
response using `kind: "code"` and follow the recovery rules above on failure.
Adjudicate only a valid provider result. The runtime writes `reviews/code-N.md`
only after adjudication.

The executor reads the plan's cited pattern sources before editing and returns
new material architectural alternatives to the coordinator before implementing
them. Fresh Managed code-review and repair briefs carry only the current plan's
pattern evidence excerpt, with its canonical path, alongside existing scope.
This context never reopens accepted code or broadens correction-only diffs and
carried blockers. Older plans without the section explicitly report unavailable
evidence and require applicable source/guidance inspection, not a schema
migration or heading-only rejection. Keep domain conventions in project guidance
and legitimate, source-supported deviations available.

If verified blockers remain, `begin-correction --kind repair` atomically
consumes repair only when another code review remains. Capture the repair anchor
before claiming its fresh repair attempt. After success, complete the exact
repair attempt, finish the correction, run focused checks, reserve the next code
review, capture its correction-only scope, and invoke it. Continue until approval
or persisted exhaustion.

```bash
do_task transition --id "$DO_TASK_ID" --from planned --to executing
do_task transition --id "$DO_TASK_ID" --from executing --to verifying
do_task consume-review --id "$DO_TASK_ID" --kind code
do_task capture-review-scope --id "$DO_TASK_ID"
do_task begin-correction --id "$DO_TASK_ID" --kind repair
do_task capture-repair-anchor --id "$DO_TASK_ID"
do_task finish-correction --id "$DO_TASK_ID" --kind repair
do_task consume-review --id "$DO_TASK_ID" --kind code
do_task capture-review-scope --id "$DO_TASK_ID"
do_task begin-verification --id "$DO_TASK_ID" --request-json - <<'DO_CHECKS'
{"checks":[{"id":"<stable-id>","command":["<program>","<arg>"],"protects":"<distinct behavior or risk>"}]}
DO_CHECKS
do_task run-verification-check --id "$DO_TASK_ID" --request-json '{"check_id":"<stable-id>"}'
# Or account a selected check that is deliberately inapplicable:
do_task mark-verification-not-applicable --id "$DO_TASK_ID" --request-json '{"check_id":"<stable-id>","reason":"<concise reason>"}'
do_task measure --id "$DO_TASK_ID"
do_task finish-verification --id "$DO_TASK_ID"
```

No transition to execution, readiness, UAT, or handoff can bypass pending
adjudication or a retained verified blocker.

When state records a non-null clean-consumer request, `begin-verification`
automatically folds its snapshotted command into the frozen selected checks.
Account it through `run-verification-check` like every other selected check.
The kernel executes the validated argument array in its explicit workspace
without a shell; a null intent adds no check. Do not replace the project's
ordinary focused checks with this optional proof.

## Verification failure recovery

In `verifying`, resolve pending reviews first. Once every check has an
outcome, a failed run resumes with `verification_epoch_id` and
`failed_check_ids`. Inspect the failure against acceptance before choosing
a recovery. Never retry `finish-verification` unchanged or edit `state.json`.

### Direct verification failure

For `resolve_direct_verification_failure`, choose the path that fits the evidence.

- For a defect in the change, transition `verifying -> executing`, fix it
  inline, transition `executing -> verifying` and run `begin-verification`
  with checks that cover the defect. Direct has no correction record or repair loop.
- For an unrelated failure, obtain explicit user approval for adequate
  replacement checks on the unchanged source tree. Use the
  `restart-verification` stdin example below with that single-line decision
  as `reason`. In `current_verification`, copy the exact live epoch UUID and
  all failed IDs from the directive and set `pending_check_ids: []`. Set
  `superseded_correction_digests: []`. Never replace a check to waive a defect.
  Only the restarted epoch carries this evidence. A later plain Direct
  `begin-verification` starts a fresh epoch without that decision.

In either case, account for every check again, complete `result.md` and
run `finish-verification` only after resolving all failures.

### Managed source correction

For `record_verified_failure_or_obtain_user_decision`, use this path for a
real defect or the Managed restart path below for a check selection change.

Record a coordinator-verified acceptance failure, or obtain an explicit user
decision requesting a source correction before recording the user variant.
Use one of these JSON requests through stdin in the bound task worktree. For
verification, copy the current epoch UUID and exact set of failed check IDs:

```bash
do_task record-correction-failure --id "$DO_TASK_ID" --request-json - <<'DO_VERIFICATION_FAILURE'
{"source":"verification","feedback":"<verified acceptance failure>","verification_epoch_id":"<current-epoch-uuid>","failed_check_ids":["<failed-check-id>"]}
DO_VERIFICATION_FAILURE
```

For an explicit user correction decision, including one without a failed check:

```bash
do_task record-correction-failure --id "$DO_TASK_ID" --request-json - <<'DO_USER_CORRECTION'
{"source":"user","feedback":"<explicit user correction decision>"}
DO_USER_CORRECTION
```

Feedback must be nonempty, single-line and at most 250 characters; no extra fields are accepted. The
operation refuses active role/evidence attempts, pending adjudication or
correction, provider/workflow blockers, Direct mode, and other statuses.
It retains immutable verification evidence under `reviews/` and adds a carried
blocker while preserving all counters, limits, overrides and current outcomes.
It neither consumes repair nor reaches readiness nor opens a revision epoch.

Then run `begin-correction --kind repair`. If exhausted, report the persisted
`cycle_exhaustion` and obtain an explicit reasoned increase of only its named
budget using **Exhaustion and explicit per-task increase** below. Retry repair;
a second exhausted budget needs its own matching authorized raise. Once repair
is consumed, follow the ordinary repair anchor, fresh repair attempt, following
code review and new verification. The retained evidence survives invalidation.
An exhausted `consume-review --kind code` is nonmutating: with an existing
blocker begin repair; otherwise first record a verified failure or user decision.
Spent reviews alone do not justify a correction or another review.

### Managed restart without a source change

Get one explicit single-line decision covering the correction records and the
live verification run, including any pending checks the user authorizes
leaving unrun. Confirm the revised selection still verifies acceptance and
does not waive a real source defect. Then use `restart-verification` on a
failed Managed run, even if some checks are pending. Do not start a repair just
to change the check selection or use plain `begin-verification` to replace a
failed Managed run.

Use the same command after a finished no-op repair when the next review is
still unmet and scope capture would return or has returned
`EMPTY_REVIEW_SCOPE`, provided every carried blocker is a verification-related
correction-failure record. For plain-text feedback from `reopen-managed` or
failed UAT, report the blocker and obtain a user decision about the underlying
correction. `restart-verification` cannot clear it. Do not retry the provider,
make a dummy edit, or record an approval. If an exact read-only reviewer
attempt was claimed before scope capture and the reviewer never started, use
the fenced `cancel-attempt` request from **Code-review brief preflight** with
reason `EMPTY_REVIEW_SCOPE` and `confirmed_not_launched: true` before restart.
The kernel requires the source to match the latest adjudicated approval and
any live run. When the post-repair review is unmet, it also
requires the latest repair anchor to match and refuses if the next review has
scope or provider evidence. It retires only an unused reservation, leaving
that ordinal available and the budgets unchanged. Once a real repair has
been approved, use ordinary failed-run recovery against the approved tree,
not the old anchor. That includes a delivered task reopened for correction,
which does not need a new plan review to restart verification.

Use `inspect` on the bound task. Copy every SHA-256 from the canonical
correction-failure references in `state.reviews.unresolved_code_blockers`, or use
`[]` when none are carried. If a carried item is a review finding or is not
about verification, do not supersede it. From `state.verification.current`, copy
the run's `id`, list the outcome IDs with status `failed`, and list every
selected check ID without an outcome as pending. Include empty lists where
appropriate. Set `current_verification` to `null` only when there is no live
run, as after a repair that invalidated verification without freezing it again.
An explicit user decision may withdraw its own earlier user correction recorded
without a run (`verification_epoch: null`). Correction records from verification
stay bound to their recorded run.
Do not reconstruct an invalidated run from point-in-time correction records.

```bash
do_task restart-verification --id "$DO_TASK_ID" --request-json - <<'DO_VERIFICATION_RESTART'
{"reason":"<explicit user decision on the failed and pending checks and carried corrections>","superseded_correction_digests":[],"current_verification":{"verification_epoch_id":"<current-epoch-uuid>","failed_check_ids":["<failed-check-id>"],"pending_check_ids":[]},"checks":[{"id":"<stable-id>","command":["<program>","<arg>"],"protects":"<distinct behavior or risk>"}]}
DO_VERIFICATION_RESTART
```

The kernel retains the decision, the live run if present, and references to
the superseded correction records. It freezes new checks without inheriting
outcomes or changing review or repair accounting. Account the fresh outcomes
and use `finish-verification` normally. If the source differs from the
required proof or acceptance requires a source edit, follow the source
correction path for the task's mode.

## Exhaustion and explicit per-task increase

Exhaustion is durable. Only an explicit user decision may raise the matching
stored limit. Record the higher safe integer and the user's non-empty reason:

```bash
do_task raise-review-limit --id "$DO_TASK_ID" --request-json - <<'DO_OVERRIDE'
{"budget":"<plan_review|replan|code_review|repair|provider_retry>","limit":<higher-integer>,"reason":"<explicit user reason>"}
DO_OVERRIDE
```

The override never resets logical `used`, clears retained blockers, changes
unrelated limits, or authorizes a correction. Raising `provider_retry` resumes
the same pending ordinal; it never raises a logical review or correction
ceiling. Rerun `resume` at the restored safe boundary.

## Reopen, UAT, handoff, delivery, and abandonment

Generic `ready -> executing` is invalid for Managed tasks. Use
`reopen-managed` with concrete user or pull-request correction feedback. A delivered
Managed correction opens the next revision epoch: the kernel archives the completed
epoch's counters, overrides, review identities, verification, and receipt,
then restores the four logical plan/replan/code/repair limits from the original
task snapshot. The coordinator chooses the route when reopening delivered work.

- For a localized fix within the approved approach, omit `kind`. Resume the
  already consumed repair 1 and require epoch-local code review 1.
- For a change to the approach or design, use this request in place of the
  default JSON below. Only delivered Managed work accepts this choice.

```json
{"source":"pull_request","kind":"replan","feedback":"Keep the original file and store changes separately."}
```

Use the actual source (`user` or `pull_request`) and concrete feedback. Record
material decisions in `task.md`. Rebind to the returned `task_root` and resume.

```bash
DO_REOPEN_RESULT="$(
  do_task reopen-managed --id "$DO_TASK_ID" --request-json - <<'DO_REOPEN'
{"source":"<user|pull_request>","feedback":"<verified reopen reason>"}
DO_REOPEN
)"
DO_TASK_ROOT="$(
  printf '%s' "$DO_REOPEN_RESULT" | node -e '
    const result = JSON.parse(require("fs").readFileSync(0, "utf8"));
    if (typeof result.task_root !== "string" || !result.task_root) process.exit(1);
    process.stdout.write(result.task_root);
  '
)" || { printf '%s\n' 'reopen-managed did not return a task_root' >&2; exit 1; }
do_task() { node "$DO_KERNEL" "$@" --cwd "$DO_TASK_ROOT"; }
printf '%s\n' "$DO_REOPEN_RESULT"
do_task resume --id "$DO_TASK_ID"
```

`kind: "replan"` consumes replan 1 immediately. Follow `resume_consumed_replan`
without another `begin-correction`. The fenced replan writer replaces the
superseded plan in place. If interrupted, resolve any active attempt first
and resume the same ordinal even if the plan is missing or incomplete.
Complete the exact successful attempt, then run `finish-correction --kind replan`.
Never infer completion from the file. Review the revised plan, resolve blockers
through the ordinary cycle, then follow `finalize_planning` and stop at
`await_approval` for explicit user approval. Claim execution before source edits
so code review 1 covers the whole revision. Continue through verification, UAT,
handoff and separately authorized delivery.

Handed-off and ready corrections remain in their current epoch and current
limits; advisory findings and other statuses cannot manufacture a reset.
Provider failures stay on the reserved ordinal under the separate
`provider_retry` limit. Failed Managed UAT uses the same bounded, same-epoch
repair operation. Direct failed UAT retains its existing inline return to
execution.

A delivered Managed task whose worktree was cleaned is restored only from its
manifest-validated archive at the same path, branch, and cleanup commit before
the new epoch opens. Alternate adoption, path selection, or branch selection is
not a recovery path. Preserved cleanup evidence moves with the archive into
the restored canonical task directory under `cleanup-evidence/`; read its
manifest there. Reopening does not write evidence back to original project paths.

### Distinct feature before delivery

When the user adds behavior outside the prior acceptance criteria of ready or
handed-off Managed work, use `start-feature` in that task's bound worktree. This
also works when code review is 3/3: it opens a scoped epoch with zero logical use
and the original limits, preserving the prior scope, review history and pending
delivery. Keep the same task ID, branch, worktree and cumulative baseline. Do not
deliver artificially or initialize a replacement task to obtain budgets.

Read the current contract and inspect/resume state first. Judge novelty against
the prior acceptance, regardless of whether the user calls it a feature. A bug
in promised behavior uses `reopen-managed` from ready or handed-off state and
retains its current budgets; retained defects cannot be relabelled to reset them.
The kernel refuses active roles/evidence, pending review/correction, retained
blockers, failed UAT and outstanding cleanup even with feature attestation.

Prepare a JSON file as data with every field below (no extra fields). Compute
`prior_contract_sha256` from the exact bytes of the inspected `task.md` using
Node's `crypto.createHash("sha256")`; take epoch/revision from `inspect`, never
guess them. `task_contract` is complete Markdown containing Goal, Acceptance
criteria, Non-goals and Test intent. Preserve the prior product requirements;
the kernel appends explicit added and preserved acceptance sections from the
two nonempty arrays. User authorization is permission for the feature scope,
not new commit, push, PR or delivery authority.

```json
{
  "authorized": true,
  "request": "<verbatim user feature request>",
  "classification": "distinct_feature",
  "outside_prior_acceptance": true,
  "distinction": "<concrete added behavior outside prior acceptance>",
  "prior_epoch": 1,
  "prior_revision": 42,
  "prior_contract_sha256": "<exact SHA-256 hex digest>",
  "task_contract": "<complete proposed current Markdown contract>",
  "added_acceptance": ["<new behavior>"],
  "preserved_acceptance": ["<prior requirement that remains intact>"]
}
```

```bash
do_task start-feature --id "$DO_TASK_ID" --request-json - < "$DO_FEATURE_REQUEST"
do_task resume --id "$DO_TASK_ID"
```

`do_task` remains bound to the existing `DO_TASK_ROOT`; verify the returned
`task_root` matches it. Do not edit the canonical documents before this operation.
The kernel accepts JSON text or stdin, not a filename as the `--request-json`
value. Set `DO_FEATURE_REQUEST` to the prepared file's path. If resume reports
`finish_feature_scope_installation`, set it to the exact durable `request_path`
and rerun the same command with `--request-json - < "$DO_FEATURE_REQUEST"`.
It completes the same epoch and refuses intervening
document edits; stop affected work and reconcile the reported conflict rather
than overwriting it. No role or transition may proceed while installation is
pending. Once installed, follow `invoke_planner` and the ordinary Managed plan
review, approval, execution, code review, verification, UAT, handoff and separately
authorized delivery boundaries. Prior approval and verification cannot satisfy
the new feature's gates.

### UAT and delivery

Record the user's UAT decision only after verification reaches `ready`.

```bash
do_task record-uat --id "$DO_TASK_ID" --request-json - <<'DO_UAT'
{"outcome":"<passed|not_applicable|failed>","evidence":"<user-reported evidence>"}
DO_UAT
```

Accepted UAT still requires separate explicit local handoff authority:

```bash
do_task handoff --id "$DO_TASK_ID" --request-json - <<'DO_HANDOFF'
{"authorized":true,"summary":"<local handoff summary>"}
DO_HANDOFF
```

Handoff changes only task state/result to nonterminal `handed_off`. It performs
no Git, tracker, project, cleanup, publication, or delivery integration.

Delivery requires a new, separately explicit user decision. For local-only
work, the exact empty action set records a valid receipt without running Git or
publication work:

```bash
do_task deliver --id "$DO_TASK_ID" --request-json - <<'DO_DELIVERY'
{"authorized":true,"applicable_actions":[]}
DO_DELIVERY
```

For external delivery, include only actions the user separately authorized and
already completed. The request target is an authorized identity, not evidence;
the kernel independently proves the bound branch/HEAD, live remote ref, and
open GitHub pull request as applicable:

```bash
do_task deliver --id "$DO_TASK_ID" --request-json - <<'DO_DELIVERY'
{"authorized":true,"applicable_actions":["commit","push","pull_request"],"target":{"branch":"<branch>","commit":"<full-commit>","remote":"origin","pull_request_number":<positive-integer>}}
DO_DELIVERY
```

Naming one action never authorizes another. `deliver` observes and records; it
never commits, pushes, or creates a pull request. Delivery requires a kernel
receipt. `transition ready delivered` remains invalid.

Task abandonment also requires a new explicit decision and reason:

```bash
do_task abandon-task --id "$DO_TASK_ID" --request-json - <<'DO_ABANDON'
{"authorized":true,"reason":"<concise user reason>"}
DO_ABANDON
```

It changes only this task's state/result. It performs no Git, tracker, project,
cleanup, worktree, or other external side effect.

After delivery or explicit abandonment, offer cleanup as its own decision. Safe
cleanup is the default and refuses dirty or unmerged work:

```bash
do_task cleanup-worktree --id "$DO_TASK_ID" --request-json - <<'DO_CLEANUP'
{"destructive":false}
DO_CLEANUP
```

Use `destructive:true` only after the user explicitly authorizes discarding the
reported dirty/unmerged evidence. Unselected ignored user content such as `.env`
remains a hard refusal even then; only the current lifecycle artifact and explicit
known regenerable dependency/build directories may be discarded.

When cleanup reports durable ignored project evidence, present the actual exact
file list and obtain explicit approval to preserve those files. Cleanup approval
alone does not authorize selecting files or capturing secrets. Pass only that
approved list as JSON data in `preserve_ignored`, for example:

```bash
do_task cleanup-worktree --id "$DO_TASK_ID" --request-json - <<'DO_PRESERVE_CLEANUP'
{"destructive":false,"preserve_ignored":[".do/skill-creator/context/acceptance.json"]}
DO_PRESERVE_CLEANUP
```

Selection accepts ignored, untracked regular files with real directory parents,
not directories, globs, symlinks, absolute/traversing paths or lifecycle/Git
metadata. Leave unapproved files unselected and report the refusal; destructive
authority does not bypass it. The result's `preserved_ignored.directory` contains
`manifest.json` with `entries` of original `path`, `sha256` and `size`, and copies
under `files/<original-path>`. Read those copies and compare SHA-256 and byte size
with the manifest when verifying access after removal. The complete archive
manifest also covers the bundle.

After interruption, retry the same selection and destructive authority. Until an
archive is published, a retry snapshots the current selected bytes. A published
archive fixes the snapshot: changed originals or an invalid archive refuse removal
and must be reported, without replacing the archive or manually changing state.
Completed retries validate the archive without needing the removed source files.
Managed reopen retains bundles as task artifacts rather than restoring their
original paths; later cleanup carries prior bundles and adds any newly approved
selection under a new cleanup revision.

Cleanup keeps the local branch and task-owned refs, publishes a manifest-validated archive in the
integration checkout, and removes only the exact registered task worktree.
Before publishing, it ensures `/.do/task-archives/` in the shared repository-local
Git `info/exclude`, creating the regular file when safe, and verifies that Git
ignores the archive path. Refuse cleanup when that metadata is symlinked or
non-regular, or when the archive target is already tracked by Git. A partial
creation failure returns the sole identity-fenced
`recover-worktree-create` request; execute that exact request only after
inspecting the receipt.

## Report

Return mode, status, outcome, changed files, checks, task directory, all five
limits (with logical `used/limit` pairs and provider retry use for a pending
ordinal), current ordinal or blocker, and any promotion or artifact
target miss. Report whether clean-consumer verification was requested and run.
State explicitly whether any separately authorized external action occurred.
