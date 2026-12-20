---
name: do
description: "Route do-lang work to its canonical task, continue, project, or backlog workflow. Use for coding tasks, resuming interrupted work, coordinating a multi-task project, or managing durable future work through the Direct/Managed vNext kernel."
allowed-tools:
  - Read
---

# <<DO:CMD_ROOT>>

Route the request to one of do-lang's four operational workflows. This skill is
only a dispatcher; it does not plan, implement, review, resume, or manage
project state itself.

Routing is mandatory. Never execute a request inline from this root skill.
`Direct` and `Managed` describe modes selected inside the `task` workflow; they
are not alternatives to routing new work through `<<DO:CMD_PREFIX>>task`.

## Routes

- All new coding work, including obvious Direct work, goes to
  `<<DO:CMD_PREFIX>>task`. That workflow asks the
  kernel to choose Direct only when the work is proven clear, localized, and
  low-risk; uncertainty or material architecture, shared-contract, security,
  persistence, or cross-project impact selects Managed. Consuming a verified
  unchanged configured contract may remain contract-aware Direct; changing the
  contract always selects Managed.
- Existing or interrupted work goes to `<<DO:CMD_PREFIX>>continue`. Use this
  when the user asks to resume, continue, recover, or pick up prior work and
  has not already named an exact task or project workflow.
  A distinct feature added to ready or handed-off Managed work also follows
  `continue` into the task workflow's `start-feature` operation, preserving the
  task/worktree with fresh scoped budgets. A prior-acceptance defect uses
  `reopen-managed` and retains its limits, even if called a feature. Do not
  create a replacement task or manufacture delivery to obtain review budgets.
- Multi-task initiatives go to `<<DO:CMD_PREFIX>>project`. Use this for creating,
  inspecting, resuming, advancing, completing, or abandoning an ordered set of
  outcome phases. Each project task still runs through the task kernel.
- Backlog capture, listing, recurrence, ownership, lifecycle, or reopening
  goes to `<<DO:CMD_PREFIX>>backlog`. Backlog state is
  repository-shared data outside task state; starting an item delegates back to
  the canonical task workflow.

When a request could be either a single task or a project, ask whether it needs
multiple ordered task outcomes. Otherwise default new work to
`<<DO:CMD_PREFIX>>task`; its fail-safe router promotes uncertain work to
Managed.

## Examples

- "Fix the typo in the settings heading" ->
  `<<DO:CMD_PREFIX>>task "fix the typo in the settings heading"`
- "Change the shared authentication contract" ->
  `<<DO:CMD_PREFIX>>task "change the shared authentication contract"`
- "Pick up where we stopped yesterday" -> `<<DO:CMD_PREFIX>>continue`
- "Plan and deliver this migration as several phases" ->
  `<<DO:CMD_PREFIX>>project new <project-id>`
- "Save this observed flaky timeout for later" -> `<<DO:CMD_PREFIX>>backlog add`

Load and follow the selected installed workflow. Preserve the user's request
verbatim as data and do not add authority for commits, pushes, pull requests,
tracker changes, installation, publication, or delivery.
