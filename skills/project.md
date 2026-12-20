---
name: do:project
description: "Coordinate a multi-task project as outcome phases over the vNext task kernel. Use for creating, inspecting, resuming, advancing, completing, or abandoning project work without a separate project execution pipeline."
argument-hint: "new|status|next|resume|complete|abandon [project-id]"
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

# <<DO:CMD_PREFIX>>project

Coordinate a project through the existing vNext task kernel. A project groups
ordered task IDs into outcome-oriented phases; every task's contract, plan,
reviews, execution state, verification, and handoff remain authoritative in
`.do/tasks/<task-id>/`.

At coordinator entry, read the optional admin-feedback protocol in
`<<DO:SCRIPTS_PATH>>/../backlog.md` (source fallback: `skills/backlog.md`) and
check its global opt-in. Retain evidenced do-lang incidents encountered during
ordinary work, then offer at the next existing pause after running steps/writers
stop. Follow duplicate lookup and exact-action approval; preserve declined/handled
dispositions in ongoing context. Feedback failures never change project/task
lifecycle or start extra review work.

## Boundaries

- Keep only `.do/projects/<id>/project.md` and `state.json`. `project.md` is the
  compact current truth, not an intake transcript, history, or review ledger.
- Do not create phase files, wave files, project-specific agents, or separate
  planning, approval, execution, review, repair, verification, or delivery
  loops.
- Route all actual task work through `<<DO:CMD_PREFIX>>task` and the same kernel
  used by standalone tasks. Never copy task orchestration into this workflow.
- Project progress is derived from current task state. Do not copy task status
  into project artifacts.
- Only a delivered dependency is satisfied. `ready` still needs UAT and task
  handoff, `handed_off` still needs explicit receipt-backed delivery, and an
  abandoned dependency cannot silently unblock later work.
- Completing or abandoning a project requires an explicit user request.
  Abandoning a project never changes any task as a side effect.
- Refuse missing, malformed, contradictory, or other-generation project/task
  state. Report the exact task and error rather than guessing progress.
- Respect repository instructions and existing changes. Project coordination
  does not authorize commits, pushes, pull requests, tracker changes, task
  abandonment, or delivery.
- New project tasks retain explicit Managed initialization. Existing referenced
  tasks retain their persisted mode. Contract evidence, verification epochs,
  optional Direct review, UAT-server ownership, and cleanup remain delegated to
  the shared task workflow.
- Anchor project artifacts and project commands to the selected integration
  checkout. Each new task still receives its own exact branch, explicit base ref, and deterministic
  nested `<integration-root>/.do/worktrees/<task-id>` worktree; retain the returned
  task root for task delegation. Existing sibling tasks keep their recorded roots.
  Relative context and clean-consumer paths resolve against integration first:
  internal paths map into the task checkout, external paths keep their identity,
  and absolute paths remain unchanged. Application tests, lint and watchers need
  their own `.do/worktrees/**` exclusions in addition to the kernel's Git ignore.

## Kernel

Resolve the installed kernel once and inspect its interface before dispatch:

```bash
DO_KERNEL=<<DO:SCRIPTS_PATH>>/kernel.cjs
[ -f "$DO_KERNEL" ] || DO_KERNEL="skills/scripts/kernel.cjs"
node "$DO_KERNEL" --help
```

All commands support side-effect-free `--help` and `-h`. Pass user-authored
definitions as JSON on stdin so shell metacharacters remain data.

## Usage

```text
<<DO:CMD_PREFIX>>project new <project-id>
<<DO:CMD_PREFIX>>project status <project-id>
<<DO:CMD_PREFIX>>project next <project-id>
<<DO:CMD_PREFIX>>project resume <project-id>
<<DO:CMD_PREFIX>>project complete <project-id>
<<DO:CMD_PREFIX>>project abandon <project-id>
```

Project and task IDs are lowercase kebab-case. If `resume` has no ID, use the
kernel's shared `discover --kind project` command. Exactly one validated active
project may be selected automatically; otherwise ask the user which returned
candidate they mean. Never infer absence from an invalid artifact.

## `new`

Capture only the current project truth:

- a short title and goal;
- ordered phases, each with an ID, one outcome, and ordered task IDs;
- explicit dependency edges between referenced tasks.

Every dependency must name an earlier task in project order. Reject duplicate
task IDs, unknown dependencies, empty phases, and ordering that cannot be
executed. Do not add speculative phases or implementation details merely to
make the project look comprehensive.

Each referenced task must exist as a vNext task. For a new task, initialize it
through the task kernel in Managed mode, then replace the generated placeholders
in its `task.md` with the concise task contract. Leave task planning to
`<<DO:CMD_PREFIX>>task` when that task is selected. This is task-kernel setup,
not a project-specific planning path:

Choose each task's base from verified repository guidance and user intent.
Fetch the selected remote branch first when latest remote state is required;
stop initialization if that fetch fails instead of using stale local state.
Pass its updated local ref or resolved commit. Do not guess `origin/main` or
switch, pull, merge, or reset the integration checkout. An intentional local
branch, tag, commit ID, or `HEAD` also works without a remote. The kernel resolves
locally once and never fetches. Omitted, blank, unavailable, or non-commit
`base_ref` values fail before creation; there is no implicit base.

```bash
DO_TASK_ID='<task-id>'
node "$DO_KERNEL" init --request-json - <<'DO_TASK_REQUEST'
{"id":"<task-id>","title":"<task-title>","goal":"<task-goal>","coordinating_host":"<claude|codex>","integration_root":"<exact-project-integration-root>","branch":"<exact-caller-selected-task-branch>","base_ref":"<explicit-selected-local-ref-or-commit>","mode":"managed","facts":{"user_requested_mode":"managed"}}
DO_TASK_REQUEST
```

Report each init result's `state.workspace.baseline_head`, the selected commit
used for both task HEAD and its immutable init baseline.
Do not install dependencies during task creation. Use each returned task root
for that task's later commands; keep `project-init`, project inspection, and
project resume anchored to the integration checkout.

Inspect an existing referenced task instead of reinitializing it. Stop if its
state is missing, invalid, or from another generation. Once every referenced
task is verifiable, create the project:

```bash
node "$DO_KERNEL" project-init --request-json - <<'DO_PROJECT_REQUEST'
{
  "id": "<project-id>",
  "title": "<title>",
  "goal": "<goal>",
  "phases": [
    {"id": "<phase-id>", "outcome": "<outcome>", "tasks": ["<task-id>"]}
  ],
  "dependencies": {"<task-id>": []}
}
DO_PROJECT_REQUEST
```

Report the two project artifacts, phase/task order, and the first task selected
by `project-next`. Do not start that task unless the user's request also asks to
advance or resume project work.

## `status`

Run the read-only derived-state inspection:

```bash
node "$DO_KERNEL" project-inspect --id '<project-id>'
```

Render the project status, each phase outcome, task IDs and current task
statuses, counts, and any validation failure. Do not mutate project or task
artifacts.

## `next`

Select the first non-terminal task in project order whose dependencies are all
delivered:

```bash
node "$DO_KERNEL" project-next --id '<project-id>'
```

If the result is `resume`, `handoff`, or `delivery`, delegate exactly that task to
`<<DO:CMD_PREFIX>>task "<task-id>"`. Load and follow the canonical installed
`task.md` workflow with that existing ID; do not execute, approve, review,
verify, or deliver it inline in the project coordinator.
Pass the resolver-returned task root to the task workflow; do not assume the
task artifacts live beside the project artifacts.

A `ready` task may still be awaiting its explicit UAT decision or the separate
local handoff authority. A `handed_off` task is delivery-pending until a separate
explicit decision produces a local-only or kernel-verified external receipt.
The shared task resume directive distinguishes those boundaries. The project
never records any decision and observes progress only at honest `delivered`.
Status/resume surfaces a selected task's pending verification checks or owned
server cleanup token and delegates that action unchanged; it does not duplicate
either state machine.

If selection reports an unsatisfied dependency, missing task state,
cross-generation state, or contradiction, stop and surface its typed evidence.
When a delivered prerequisite reopens, already-started dependants remain
readable with `progress_gated: true`; select the reopened prerequisite and do
not advance dependant work until it is delivered again.
An abandoned prerequisite requires an explicit user decision about the blocked
dependent task or a project-plan correction; never treat it as delivered.

When the result is `complete_project`, report that all referenced tasks are
terminal and ask whether the user wants to run project completion. Do not
complete automatically.

## `resume`

Cold resume uses only canonical files:

```bash
node "$DO_KERNEL" project-resume --id '<project-id>'
```

The result includes the next selection and that task's shared resume directive,
derived by the same module used for standalone tasks. Summarize the reconstructed
project status plus the task's current boundary/action. If the user asks to
continue work, delegate the selected ID to `<<DO:CMD_PREFIX>>task` and let its
**Existing task resume** section dispatch that directive. Do not invent a
project-specific action or replay completed task work. Report
`LEGACY_PROJECT_REFUSED` for foreign project state. If a referenced task
fails validation, report `INVALID_PROJECT_TASK_STATE` with its task ID and
cause. Never skip that task to select later work.

## `complete`

Completion is an explicit state transition:

```bash
node "$DO_KERNEL" project-complete --id '<project-id>'
```

The kernel refuses completion until every referenced task is `delivered` or
`abandoned`. In particular, `ready` is pending task-owned UAT or handoff and
`handed_off` is pending receipt-backed delivery. Both block project completion.
Report pending task IDs and statuses exactly. Do not
record UAT, deliver, or abandon them on the user's behalf.

## `abandon`

After confirming the user's explicit project-level decision, run:

```bash
node "$DO_KERNEL" project-abandon --id '<project-id>'
```

This changes only project `state.json`. Report that referenced tasks retain
their current state and require separate explicit decisions if they should also
be abandoned.

## Report

Return the project ID and status, current phase/task progress, next task and
action when applicable, validation or completion blockers, and whether task
control was delegated to `<<DO:CMD_PREFIX>>task`. State any mutations performed
and confirm that no delivery action occurred unless separately authorized.
