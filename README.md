# do-lang

do-lang helps Claude Code and Codex turn coding requests into checked changes.
Small, clear tasks run directly; work with uncertainty or material risk gets a
plan, fresh implementation context, and bounded independent review. Tasks keep
enough state to resume in a new conversation and use isolated Git worktrees.

**1.0.0** is the first public release of a privately developed tool.

## About this project

do-lang is my own way of working, shaped around my own workflow. You're very
welcome to use it, fork it or borrow ideas from it, but think of it mainly as
inspiration rather than a supported product. I'm happy to read issues and
suggestions, though I'll only pick up changes that also improve or fix
something in my own flow.

## Install

### Prerequisites

- Node.js **18 or newer**, npm, and Git.
- Claude Code or Codex as your coordinating assistant, with the provider CLIs
  required by your selected roles installed, on `PATH`, and authenticated.
  Defaults use Codex for planning/execution/research and the opposite provider
  for review, so normal Managed use needs both `codex` and `claude`.
- macOS is the primary validation platform. Other Unix environments are not
  equally validated. The installer does **not support Windows**: its safe
  no-clobber rename operation is unavailable there.

### 1. Install the package from npmjs

```bash
npm install -g do-lang
```

Package installation has no `postinstall` or other runtime deployment hook.
The next step explicitly installs the assistant commands and agents.

### 2. Install both assistant runtimes

```bash
do-lang-install
```

This noninteractive command installs both Claude Code and Codex under one
installer lock. Claude commands live under `~/.claude/commands/do/`
with managed agents under `~/.claude/agents/`. Codex workflows and scripts live
under `~/.codex/skills/do/`, with `$do-*` discovery wrappers under
`~/.codex/skills/` and registered agents under `~/.codex/agents/`.

Start with an empty managed installation or one whose owned files still match
the hashes in `~/.do/install-manifest.json`. Successful installation writes the
new ownership manifest last, including the installed package version.
Unrelated shared files are preserved; failed transactional changes roll back.

The installer refuses unknown, modified, unreadable, or symlinked managed
content. Inspect the reported path and cause and preserve unrecognized files.

## Start working

Enter these commands in the assistant conversation, not a terminal:

| Claude Code    | Codex          | Use it for                                      |
| -------------- | -------------- | ----------------------------------------------- |
| `/do`          | `$do`          | Route a request to the appropriate workflow.    |
| `/do:task`     | `$do-task`     | Start a coding task or resume an exact task ID. |
| `/do:continue` | `$do-continue` | Find and resume existing task or project work.  |
| `/do:project`  | `$do-project`  | Coordinate several ordered task outcomes.       |
| `/do:backlog`  | `$do-backlog`  | Capture, list, and start durable future work.   |

For example, in Claude Code:

```text
/do Fix the typo in the settings heading
/do:task Add account export; use Managed because this changes stored data
/do:continue settings-heading
/do:project new account-settings
/do:backlog list
```

The corresponding Codex examples are:

```text
$do Fix the typo in the settings heading
$do-task Add account export; use Managed because this changes stored data
$do-continue settings-heading
$do-project new account-settings
$do-backlog list
```

Use `task` for one change and `project` for multiple ordered outcomes. A project
groups tasks into phases and dependencies; each task uses the same workflow.
A dependent task can advance only after its dependency is delivered.

### Direct or Managed

The task workflow selects **Direct** when the request is clear, localized, and
low-risk, with no material architecture, shared-contract, security, persistence,
or cross-project impact. The coordinator implements inline and runs focused
checks. No planner or reviewer is required by default. Direct has one optional
code-review opportunity; a verified blocker or newly discovered risk promotes
the task to Managed. An unchanged configured-contract consumer may remain
Direct after the kernel validates its evidence; a contract change is Managed.

**Managed** handles uncertainty or material risk, and you can explicitly ask
for it. A fresh planner writes the current plan, a read-only reviewer checks it,
you approve execution, and a fresh executor implements it. A read-only code
reviewer checks the scoped change; the coordinator assesses findings and owns
verification and handoff. These are four installed Managed roles. Each receives
a self-contained brief with the current task, relevant instructions, and
verified context, without the parent conversation or old review dialogue.

Before returning, each Managed planner or executor makes one bounded final pass
over its own work and corrects concrete in-scope defects. Independent review
starts after that author attempt finishes. This pass adds no extra role or
review round; a repair stays confined to its carried blockers.

Plan review, replanning, code review, and repair each have an independent
default ceiling of **three**. Approval stops early. Only a concrete failure
verified by the coordinator blocks progress; style preferences and requests
for more coverage do not automatically trigger repairs. Provider failures have
a separate default-three allowance at the same review ordinal. They retry the
selected provider; there is no automatic fallback. Exhausted Managed reviewer
failures block, while exhausted optional Direct review is non-blocking.

Review calls request the provider's native JSON Schema. A single unambiguous
JSON envelope or Markdown JSON fence is accepted locally; approval with
advisory findings keeps every finding and goes through coordinator adjudication.
Rejected completed output is saved verbatim. For a Managed code review, the
kernel requests format correction only when it can recover the findings and
verdict unambiguously. Otherwise it retries a fresh review on the same ordinal
and captured scope under `provider_retry`. Plan and Direct reviews keep format
correction for rejected nonblank responses. Format correction runs in an empty
workspace and must preserve every finding and the verdict's meaning. Each
failed correction consumes the same bounded retry allowance, and cold resume
retains the original target.

If correction output was saved but task-state publication was interrupted, use
`kernel.cjs replay-review-format --id <task-id> --request-json <json>` with
`{kind, ordinal, attempt_id, attempt_fence}` from the still-active attempt
(`kind` is `plan`, `code`, or `direct_code`). Replay verifies the saved recording
and both response artifacts, then revalidates fidelity without a provider call
or new attempt. A rejected correction records its failure once; a valid one
proceeds to adjudication. Missing, changed, or mismatched artifacts fail closed.

### Worktrees and dependencies

For each new task, select the exact integration checkout, a new task branch, and
an explicit base ref.
For example, tell the assistant:

```text
Use /absolute/path/to/shop as the integration checkout, task ID settings-heading,
and branch fix/settings-heading. Base it on the latest origin/main; fetch that
remote branch first without switching my integration checkout.
```

Use `origin/main` only when verified repository guidance or user intent selects
it. The coordinator owns fetching when latest remote state is required and
stops if that fetch fails; the kernel performs no network work. Pass the updated
local ref or resolved commit through required init JSON `base_ref` (or
`--base-ref` for flag callers). An explicit local branch, tag, commit ID, or
`HEAD` also permits intentional non-main ancestry without a remote. Omitted,
blank, unavailable, and non-commit bases fail before creation; there is no
implicit main or integration-HEAD fallback. Do not switch, pull, merge, or reset
the integration checkout to prepare a task.

The kernel resolves the base once and creates
`/absolute/path/to/shop/.do/worktrees/settings-heading` from that commit,
returning it as `task_root`. The task HEAD and reported
`state.workspace.baseline_head` use that selected commit. It
leaves the integration checkout's branch and status unchanged. Open and work in
that returned task directory. Creation requires clean, safe integration state
and refuses occupied paths, unsafe parents, tracked container content or branch
collisions. It establishes and verifies `/.do/worktrees/` in repository-local
Git `info/exclude` without changing tracked ignore files or the index.

Existing sibling tasks stay at their recorded locations through resume, cleanup
and restoration. Always use the returned `task_root` instead of constructing a
path yourself.

After moving a checkout or your home folder, run `relocate-task-paths` from the
integration root. Preview the changes first, then apply them with both digests
from the preview. The command never repairs Git and leaves external paths
unchanged.

Creation does not install dependencies or run package hooks. Set up the returned
worktree using the project's own instructions. For an npm project with a lockfile
whose setup permits skipping lifecycle scripts, that might be:

```bash
cd /absolute/path/to/shop/.do/worktrees/settings-heading
npm ci --ignore-scripts
```

Some projects require additional build, code-generation, or environment setup;
use their documented commands before running tests or starting the app.

Git ignores do not configure recursive tests, lint or watchers. Exclude
`.do/worktrees/**` in those application tools to avoid scanning task checkouts.
Avoid double-force Git cleanup such as `git clean -ffdx` at integration: it can
remove ignored nested repositories. Use the explicit task cleanup operation.

### Resume, verify, and hand off

Start a new conversation from a registered worktree in the same repository and
use `/do:continue settings-heading` or `$do-continue settings-heading`. With no
ID, `continue` selects one unambiguous active item or asks you to choose. Lookup
covers all registered worktrees and completed task archives; subsequent task
commands use the returned task root. Resume follows saved state, including
pending approvals, review limits, and interrupted attempt ownership.

Checks are chosen for the actual change and tied to the source revision. A fix
invalidates readiness evidence. For user-visible work, run human UAT and report
the result; passing automated checks does not imply UAT acceptance. If the
kernel starts a UAT server, it records process ownership and must stop that
owned server before handoff. It does not stop arbitrary listeners by port.

Local handoff records readiness after accepted UAT (or an explicit
not-applicable outcome). It performs no commit, push, PR, publication, or
worktree cleanup. Delivery needs a separate explicit decision identifying each
applicable action. You may choose local-only delivery without Git actions.
The kernel records verified delivery evidence; it does not execute Git delivery
actions on your behalf.

For external delivery, `target.branch` and `target.commit` must exactly name the
bound local task branch and its full HEAD commit. Optional `target.remote_branch`
selects the remote destination as a literal short Git branch name, without a
`refs/heads/` prefix, refspec, or pattern. When absent, it defaults to
`target.branch`. Push verification checks that exact remote ref; pull-request
verification checks the selected head branch and the same commit, including
when verifying a PR without a push.

For example, after separately authorizing and completing a push from local
`fix/dependency` to remote `renovate/example` and updating its existing PR:

```json
{
  "authorized": true,
  "applicable_actions": ["commit", "push", "pull_request"],
  "target": {
    "branch": "fix/dependency",
    "commit": "<full-task-HEAD-commit>",
    "remote": "origin",
    "remote_branch": "renovate/example",
    "pull_request_number": 42
  }
}
```

The receipt keeps local branch identity separate from the verified push and PR
destination. `deliver` observes these actions and never performs them.

Cleanup is another explicit action after delivery or explicit abandonment. For
example: “Clean up the delivered settings-heading task worktree.” It archives
canonical task history under the integration checkout's `.do/task-archives/`,
removes only the exact owned worktree, and retains local branches and task refs.
Cleanup preserves dirty or unmerged work unless separately authorized. Safe
cleanup removes ignored dependency, build and cache directories named
`.docusaurus`, `.mypy_cache`, `.next`, `.nuxt`, `.pytest_cache`, `.ruff_cache`,
`.svelte-kit`, `.turbo`, `.vite`, `__pycache__`, `build`, `cdk.out`, `coverage`,
`dist`, `node_modules` and `out`. This applies to the whole directory at any
depth. Only real directories qualify. Files and symlinks with the same names
still block cleanup. A directory that contains tracked files does not qualify.

For durable project evidence, approve the exact ignored-file list separately.
The cleanup request accepts
`preserve_ignored: [".do/skill-creator/context/acceptance.json"]` for regular
ignored, untracked files. It excludes directories, globs, symlinks,
absolute/traversing paths and lifecycle/Git metadata. Other unselected ignored
user content, including `.env`, blocks cleanup even with destructive authority.

Selected bytes are copied before removal into the existing hashed archive under
`cleanup-evidence/<cleanup-revision>/files/<original-path>`. The result's
`preserved_ignored.directory` identifies the bundle; its `manifest.json` records
`entries` with original `path`, SHA-256 `sha256` and byte `size`. Read the copies
and compare their hashes and sizes with that manifest to verify preserved access.
Retry with the same selection and destructive authority. An unpublished attempt
may snapshot edited sources on retry; a published archive fixes the bytes and
refuses removal if originals change. Managed reopen moves the bundles into the
canonical task directory without recreating original project paths. Later cleanup
retains previous bundles and places new selections under the new revision.
Review the reported preservation reason before proceeding. Cleanup is never a
side effect of passing tests.

## Keep future work in the backlog

For example, in Claude Code:

```text
/do:backlog add Save export-timeout: today's export timed out and blocked the report
/do:backlog list
/do:backlog start export-timeout
```

In Codex, use `$do-backlog` with the same arguments. Capture includes the problem,
desired outcome, classification, and a concrete observation with its source,
impact, and time. The assistant shows possible duplicates and asks whether to
record another occurrence or create a distinct item. Starting delegates to the
task workflow, then claims the item for the created task.

Every linked worktree shares `<absolute-git-common-dir>/do-lang/backlog/v1/`.
The backlog survives task worktree cleanup and does not dirty a checkout.
Completion requires its claimed task to be delivered; archival and reopening
are explicit and retain observations. Use `cancel` with an open item's ID and a
reason to archive it as won't-do while keeping its history.

## Optional feedback about observed do-lang issues

Feedback is off by default. To opt in, choose a trusted private do-lang
worktree as your inbox. Run one of these commands **from that worktree**.

```bash
node ~/.claude/commands/do/scripts/backlog.cjs root
node ~/.codex/skills/do/scripts/backlog.cjs root
```

In your global `~/.do/config.json`, use the returned `authority.worktree_root`
for `repository` and copy `authority.git_common_dir` exactly into
`inbox_git_common_dir`. **If you already opted in, add this pin when upgrading.**
Feedback is unavailable without it. Replace both example paths below.

```json
{
  "admin_feedback": {
    "enabled": true,
    "repository": "/absolute/path/to/inbox",
    "inbox_git_common_dir": "/absolute/path/to/inbox/.git"
  }
}
```

Only that personal global field is used; project config and command overrides
cannot enable or retarget it. The target must be a registered worktree whose
root package metadata identifies do-lang. Linked worktrees share the same
physical Git common directory and backlog. The CLI refuses mismatched pins
and origin fetch or push URLs pointing to the public do-lang repository.
Check the [privacy limits](SECURITY.md) before enabling feedback. A proposal
exposes the entire active and archived inbox to the coordinator before you
approve a write. The project where you encounter an
issue supplies source context, never the destination. Working within do-lang
itself is supported. Remove the field or set `enabled:false` to disable it.

During ordinary task/project work, the coordinator can notice actual evidenced
do-lang bugs or errors and offer to record them at the next natural pause, after
the current step or writer stops. Application defects, unsupported blame for an
external provider failure, hypothetical risks, and prospective feature ideas do
not qualify. A suggested remedy may accompany an observed issue, with suspected
causes clearly labelled.

Before asking, it checks active and archived backlog items for exact and plausible
duplicates. The proposal shows the destination and exact creation/occurrence
action, short description and desired outcome, original encounter time and
source, workflow step, actual impact, and independent type/severity/priority
with reasoning. Installed version comes from matching installation metadata or
is honestly unavailable. An existing match includes its status and count.

Every write needs explicit approval of that exact content and action. Opt-in,
silence, unrelated task approval, or finding a duplicate does not authorize a
write. Changes require fresh approval. Recording on completed/archived work
adds only the observation; it does not reopen, move, or reclassify the item.
Exact retries do not increase its count. Declined, deferred, and handled
observations are remembered in the ongoing conversation to avoid repeat prompts;
there is no durable cross-session queue.

Feedback lookup/save failures are advisory and leave the underlying task intact.
They do not trigger reviews, repairs, automatic retries, or recursive feedback.
Evidence is minimized and redacted: no credentials, client code, or full
transcripts. There is no background telemetry or automatic external publication.

## Configure roles and project context

Configuration is manual. Create or edit `~/.do/config.json` for user-wide
preferences and `.do/config.json` for project overrides. Existing valid defaults
work without either file. Never put provider credentials in these files.

At init, only `project_context` and `clean_consumer` use `.do/config.json`
committed at the exact resolved base commit. Other project policy, including
models, providers, effort, deadlines and review limits, still comes from the
integration checkout. Missing selected keys expose global/built-in values. If
the base deletes config tracked by integration HEAD, both keys expose those
lower layers. If neither commit tracks config, the integration file (including
an ignored per-machine file) remains the source. Invalid committed config fails
with its commit in the diagnostic; only absence permits fallback. Explicit
command overrides still win. Internal relative paths map into the task checkout
as before. This init rule does not change later live `config`/`select` reads.

Within a bound task worktree, `config` and `select` read the owning integration
checkout's project configuration live, including later model and effort changes.
That file takes precedence over any task-local config file. Ordinary commands
outside a bound task worktree use their local project configuration. Bound-task
`select` uses the saved provider, model, effort, host and deadline for
`plan_review` and `code_review`, even after configuration or command overrides
change. Current configuration and provider enablement are still validated.
Planning and execution selections remain live, and task budget snapshots stay
unchanged.

A small global configuration can keep model selection automatic while asking
for higher execution effort:

```json
{
  "schema": 1,
  "models": {
    "execution": { "provider": "codex", "model": null }
  },
  "effort": { "execution": "high" }
}
```

Built-in planning, execution, and research use Codex. Reviews use `opposite`:
Claude reviews a Codex-coordinated task, and Codex reviews a Claude-coordinated
task. Both providers are enabled by default. Model names and efforts default to
`null`, which leaves those choices to the provider. An explicit model string
pins a role's model; supported effort values are `low`, `medium`, `high`,
`xhigh`, and `max`, independently of the model. Only Claude and Codex are
supported provider runners; no minimum provider CLI version is asserted here.

To use Codex for review too, explicitly add these role overrides to the global
or project configuration **before creating a task**:

```json
{
  "models": {
    "plan_review": { "provider": "codex", "model": null },
    "code_review": { "provider": "codex", "model": null }
  }
}
```

This is an explicit policy choice, not failure fallback. Existing tasks retain
their snapshotted reviewer policy. Disabling a provider without remapping roles
that select it is invalid, including reviewer selection during Direct task
initialization. If using only Claude, also remap planning, execution, and
research to Claude.

A project configuration can allowlist its own context documents:

```json
{
  "schema": 1,
  "project_context": {
    "database_index": null,
    "project_document": "docs/project.md",
    "documents": ["docs/architecture.md"],
    "backend_verification": null,
    "contract_sources": []
  }
}
```

Replace the example document paths with existing readable, non-empty regular
files in your repository. Relative paths resolve against integration first:
paths inside that checkout map into the task checkout, while external paths
(including `../` siblings) retain their identity. Absolute paths stay unchanged.
This also applies to backend/contract sources and the clean-consumer workspace.
Required task-local files must exist there; no other checkout is used as a
fallback. Existing tasks keep their persisted context paths. No database or companion backend is
inferred. Configured contract consumers need current kernel-validated evidence;
generated frontend types alone cannot prove that a backend capability is absent.

Precedence is built-ins → global → project → explicit command overrides.
`models`, `effort`, `providers`, and `review_limits` merge by child key; other
top-level values, including `project_context`, replace the lower-priority value.
Review/correction limits and the separate provider retry limit default to three
and must be safe integers of at least three. Tasks snapshot their policy; cold
resume does not reset it. Provider calls default to a 15-minute deadline.

Advanced package/library projects may configure a `clean_consumer` workspace
and shell-free command array. A task must explicitly request that check at
initialization; ordinary application tasks do not inherit it automatically.

## Troubleshooting and executable help

| Symptom                                    | What to check                                                                                                                                                                                                                           |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Package install fails                      | Check that npm can reach `https://registry.npmjs.org/` and that the global npm prefix is writable.                                                                                                                                      |
| Feedback unavailable after upgrading       | Check the private worktree and copy its physical Git common directory into `admin_feedback.inbox_git_common_dir`.                                                                                                                       |
| Installer refuses a path                   | Check the reported path, file readability, symlinks, and ownership hashes. Preserve unknown files and historical tasks.                                                                                                                 |
| Provider missing, disabled, or rejected    | Check the selected provider's CLI, authentication, model/effort support, and merged configuration. Explicitly remap roles before new tasks if needed; Managed review does not switch providers automatically.                           |
| Task worktree cannot be created or cleaned | Check the integration root, branch, nested target/parents, local Git exclusion, Git operation, and dirty/unmerged or ignored content reported. Existing sibling tasks keep their recorded paths. Do not delete another task's worktree. |
| Interrupted writer still owns the task     | Resume the exact task and identify its active attempt. Do not start a second writer. A timeout alone does not prove termination; recovery needs confirmation that the exact writer has stopped.                                         |
| Backlog writer lock remains                | Retry after the live owner finishes. Automatic stale-lock recovery requires a positively dead same-host owner and the stale interval; ambiguous locks need investigation.                                                               |

Installed runtime help is side-effect-free, including subcommand `--help` and
`-h`. From any project, use the paths for your assistant:

```bash
do-lang-install --help
node ~/.claude/commands/do/scripts/kernel.cjs --help
node ~/.claude/commands/do/scripts/kernel.cjs config
node ~/.claude/commands/do/scripts/backlog.cjs --help
node ~/.codex/skills/do/scripts/kernel.cjs --help
node ~/.codex/skills/do/scripts/kernel.cjs config
node ~/.codex/skills/do/scripts/backlog.cjs --help
```

`kernel.cjs --help` describes task, configuration, verification, project,
recovery, and cleanup interfaces. `provider-runner.cjs --help` in the same
installed scripts directory describes provider arguments.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) for issue discussions, branch setup
and fixture privacy. Report vulnerabilities [privately](SECURITY.md).

From a source checkout, install development dependencies and verify the build.

```bash
npm ci --ignore-scripts
npm test
npm run build:check
git diff --check
```

The full suite includes the package boundary, real tarball consumer and
installer checks. Run those checks separately with the following command.

```bash
node --test \
  skills/scripts/__tests__/package-boundary.test.cjs \
  skills/scripts/__tests__/package-installation.test.cjs \
  skills/scripts/__tests__/installer.test.cjs
```

These proofs use disposable consumers, homes, and caches. They check the
exact 125-file package, inert dependency installation, fresh installs,
manifest-based upgrades, refusal preservation, and rollback.
The package contains the MIT license, five skills, four agents, runtime and installer code,
and the reviewed vendored runtime dependencies. Tests, evals, and `.do`
state are excluded. Format changed
Markdown/JSON with Prettier and inspect only the scoped diff.
