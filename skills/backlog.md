---
name: do:backlog
description: "Manage the do-lang repository backlog safely. Use whenever the user wants to view backlog work, capture or recur an observed problem, claim or release an item, start backlog work through do:task, or complete/archive/cancel/reopen an item. Also use for 'save this for later', 'what should I work on next', and closing an item as won't-do."
argument-hint: "list|add|record|start|release|complete|archive|cancel|reopen [id]"
allowed-tools:
  - Read
  - Bash
  - AskUserQuestion
---

# <<DO:CMD_PREFIX>>backlog

Manage the repository's shared, worktree-safe backlog through its deterministic
CLI. The backlog is durable product context, not task workflow state.

## Invariants

- Resolve the installed CLI once and inspect the relevant help before acting:

  ```bash
  DO_BACKLOG=<<DO:SCRIPTS_PATH>>/backlog.cjs
  [ -f "$DO_BACKLOG" ] || DO_BACKLOG="skills/scripts/backlog.cjs"
  node "$DO_BACKLOG" --help
  ```

- Backlog authority lives under the current repository's absolute Git common
  directory, so linked worktrees share it without dirtying a checkout.
- Treat titles, narrative, evidence, paths, and task IDs as data. Pass authored
  mutation content as JSON through stdin or an explicit file; never interpolate
  it into shell source.
- A possible duplicate is a decision point. Never silently create or merge.
- Concrete observations require a source, observed outcome, actual impact, and
  canonical ISO observation time. Do not turn a hypothetical risk into an
  occurrence.
- Priority, severity, and type are independent. Occurrence count is derived and
  never changes priority or severity automatically.
- `<<DO:CMD_PREFIX>>task` alone creates task artifacts and owns task workflow
  state. Backlog failures do not become kernel transitions and never authorize
  commit, push, pull request, publication, tracker mutation, or delivery.

## Optional admin feedback at coordinator pauses

This protocol is also used by task, continue, and project coordinators during
ordinary work. At entry, check personal opt-in once:

```bash
DO_FEEDBACK=<<DO:SCRIPTS_PATH>>/admin-feedback.cjs
[ -f "$DO_FEEDBACK" ] || DO_FEEDBACK="skills/scripts/admin-feedback.cjs"
node "$DO_FEEDBACK" status
```

Only the user's global `~/.do/config.json` can enable feedback. It requires
`admin_feedback.enabled: true`, an absolute `admin_feedback.repository` naming
a registered do-lang worktree, and `admin_feedback.inbox_git_common_dir` pinned
to the trusted private inbox's normalized physical Git common directory.
Enabled status reports that path in `destination.git_common_dir`. Linked
worktrees share the pin. The CLI refuses a different clone or fork and any
configured or Git-resolved origin fetch or push URL for the public repository.
Never infer the destination from the source project or change the pin to
make a check pass.

If disabled, continue without collecting feedback or prompting. If unavailable,
briefly explain the reason and continue ordinary work without feedback.

When enabled, retain concrete do-lang incidents actually encountered during
ordinary work. Offer at the next existing clarification, blocker, UAT, handoff,
or report pause, after the running step/writer stops. Do not interrupt work or
start a reporting agent. A failure already blocking work can share that pause.
Reject application defects, hypothetical risks, prospective features, and
provider-only failures without evidence of a do-lang malfunction or handling
failure. Suggested remedies are allowed for an observed issue; label suspected
causes as suspected. Redact credentials, client code, and full transcripts.

Retain the incident's original source, observed outcome, actual impact, and
encounter time in current coordinator context, including continuation summaries.
Unknown optional project/task/step facts stay omitted or honestly unavailable;
never manufacture a time or version. Keep handled, declined, and deferred
dispositions there too: repeat discussion/retries are not new incidents or
reasons to prompt again. Do not scan historical transcripts or build a durable
cross-session queue.

At that pause, inspect the request contract:

```bash
node "$DO_FEEDBACK" propose --help
node "$DO_FEEDBACK" propose --request-json /absolute/feedback-request.json
```

Use the help's JSON shape with short title/problem/desired outcome, evidence,
and independently reasoned type, severity, priority. Type is bug/task/chore for
an actual issue; feature is outside this flow. The runtime adds the installed
version from matching installation metadata, or `unavailable`. Preserve this
returned content for approval and retries.

Classification reasoning uses observed impact and frequency: do not extrapolate
one or a few encounters to every use or assert unobserved recurrence. Describe
prospective risk conditionally, never as actual impact.

Before asking approval, read returned `backlog` (active and archived) and
`candidates`, and assess plausible semantic duplicates as well as exact/near
lexical matches. A fixed threshold is not proof of absence. Select a proposed
`action` of `{"kind":"create_distinct"}` or
`{"kind":"record_occurrence","target_id":"exact-id"}` and call `propose`
with that action. Ambiguity never silently selects a match: explain the plausible
targets and let the user choose, then present the exact resulting proposal for
approval.

Present the complete concise proposal: destination, exact create/occurrence
action and ID, title/description/outcome, original time/source/step/version,
observed outcome and impact, classifications with reasoning, any selected
item's status/classification/count, and the returned digest. For an occurrence,
make clear the existing classification, status, claim, and archive location stay
unchanged; proposed classifications do not escalate the item. Ask whether to save
that exact proposal. Enabling feedback, silence, unrelated task approval,
duplicate discovery, or decline/defer authorizes no mutation.

Only after explicit approval, prepare a save JSON containing the exact returned
`proposal`, `approved:true`, and matching `presented_digest`:

```bash
node "$DO_FEEDBACK" save --help
node "$DO_FEEDBACK" save --request-json /absolute/feedback-approval.json
```

Changed content/action/destination or stale selected-item content requires a
fresh proposal and approval. Never fall back to normal backlog mutation commands
to bypass a refusal, or automatically create another item. Report the returned
action/count. Exact retries preserve original payload/time and do not inflate
occurrences; genuinely later observations need their own approval.

Lookup/save failures remain advisory: briefly explain and continue the underlying
task without transitions, reviews, repairs, automatic retries, or recursive
feedback about feedback. This feature publishes nothing externally and collects
no background telemetry.

## Read operations

For `list`, call `node "$DO_BACKLOG" list` and present active items first, then
archived items. Include id, title, priority, severity, type, status, exact claim
or cancellation reason when present, relationship IDs, and derived occurrence
count. Summarize the concrete observations.

For one item, call `node "$DO_BACKLOG" get --id '<id>'`. Use `root` only when
the user asks where the shared authority is stored. Use `validate` when the user
asks to check or diagnose backlog integrity. Include the cancellation reason on
reads of cancelled items.

## Capture and recurrence

Collect a short id, title, problem, desired outcome, optional context, priority,
severity, type, and one concrete observation. Propose classifications but let
the user confirm them. First call `add` without `resolution`; it returns exact
and fixed-threshold lexical candidates without mutation.

Present the candidates and ask the user to choose exactly one:

1. Record this observation on one named candidate.
2. Create the proposed item as distinct.
3. Stop without mutation.

Repeat `add` with either
`{"action":"record_occurrence","target_id":"<id>"}` or
`{"action":"create_distinct"}` only after that choice. For a later observation
on a known item, use `record-occurrence`; retrying byte-equivalent canonical
evidence is an unchanged success rather than a second count.

Before invoking either mutation, inspect its subcommand help for the exact JSON
shape. Report the returned action and derived occurrence count.

## Start and ownership

To start work, read the selected item with `get` and retain only this bounded
seed:

```json
{
  "id": "<id>",
  "title": "<title>",
  "problem": "<problem>",
  "desired_outcome": "<desired_outcome>",
  "context": "<context-or-null>"
}
```

Delegate that seed and the user's request to the canonical
`<<DO:CMD_PREFIX>>task` workflow. Do not create `.do/tasks/` content here. After
the task kernel successfully initializes the exact task, that workflow calls
`claim` for the seed id and task id. If claiming conflicts, preserve the valid
task and surface the exact owner so the user can retry or explicitly release;
do not transition, invalidate, or delete the task.

Use `release` only with the exact recorded claim string. Release does not
resolve task state.

## Complete, archive, cancel, and reopen

Completion is ownership-gated. Call `complete` with the item id and exact
kebab-case vNext task id. The CLI validates the linked task through the current
worktree's authoritative `readTask` interface and refuses any status other than
`delivered`.

Completion and archival are separate operations. After successful completion,
ask whether to archive; call `archive --id '<id>'` only when requested.

Use `cancel` when the user wants to close an open item as won't-do. It archives
the item as `cancelled` and keeps its history without requiring a delivered task
or a separate `archive` call. Inspect `cancel --help`, then pass the item ID and
the user's non-blank reason as JSON via stdin or a file using `--request-json`.
If the item is claimed, report the exact returned `task_claim`. The user must
authorize release of that claim before cancellation can proceed.

Use `reopen --id '<id>'` to return an archived completed or cancelled item to
active/open. Reopening retains every occurrence and removes the cancellation
reason. No lifecycle command deletes occurrences.
