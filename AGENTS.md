# do-lang contributor guide

Use this guide when assisting contributors to do-lang. Read
[CONTRIBUTING.md](CONTRIBUTING.md) for setup and the issue discussion process,
and [SECURITY.md](SECURITY.md) for private reporting and data handling.
The package name and version live in `package.json`.

Never put client or employer names, ticket keys, personal paths, real task
records or secrets in commits, fixtures, tests, issues or PR text. Create
synthetic examples from scratch and keep local `.do/` state out of Git.

## Purpose

do-lang should turn a request into a proportionate, verifiable change without
creating its own project-management burden. Keep the task kernel small and
share it across both assistant runtimes.

## Development boundary

- Create topic branches from the latest `main` and never develop directly on
  `main`.
- Leave review and delivery decisions to the contributor. Do not commit, push,
  open a PR, publish, release, or change tracker state without explicit approval.
- Use the installed do-lang release (`/do:task` or `$do-task`) for task work.
  Run source tests in the checkout. Changes reach a live runtime only through
  a release or an authorized yalc pilot.
- Do not edit generated installations under `~/.claude/` or `~/.codex/`.
- Do not install this checkout into either live runtime during normal
  development. Use disposable homes for installer verification. Keep live
  `~/.claude`, `~/.codex`, and `~/.do` state untouched. A deliberate yalc pilot
  requires user authorization and an idle runtime before replacement.
- Install dependencies with `npm ci --ignore-scripts` when necessary.
- Preserve unrelated user changes and never use destructive Git commands.

Preserve one canonical generation and the existing stored formats, including
schema IDs, generation values and namespaces. Do not reintroduce retired
orchestration stages, tmux transport or flight-recorder state.

## Product principles

1. Use the least process justified by the task and the smallest sufficient
   solution. Prefer verified reuse; extra abstractions, configuration, parsing,
   fallback or recovery must serve authorized behavior or an applicable contract.
2. Keep two modes only:
   - **Direct** for clear, localized, low-risk work. Execute inline with focused
     verification and no planner or reviewer agents.
   - **Managed** for uncertainty or material architecture, shared-contract,
     security, persistence, or cross-project impact.
3. Promote Direct to Managed when discovery increases risk. Never demote an
   active Managed task to Direct.
4. Fresh context is a correctness boundary. Managed planner, implementer, and
   reviewer agents receive a self-contained context pack, not the parent
   transcript. For Codex, explicitly spawn with `fork_turns: "none"`. For
   Claude, provide a self-contained native subagent prompt without transcript
   history.
5. Reviews are bounded opportunities, not loops. Reviewer severity labels are
   proposals; the coordinator independently decides whether a finding is a real
   blocker. Plan review, replan, code review, and repair have independent
   default-three ceilings persisted at task creation. Approval stops early;
   exhaustion with a verified blocker blocks forward progress.
6. Block only for a concrete wrong product outcome, security or data-loss risk,
   or an actually unexecutable result. Missing speculative edge cases,
   optional polish, preferred wording, and coverage expansion are not blockers.
   Distinguish observed failures, reachable latent violations and optional
   robustness: reproducibility alone creates no requirement, and unknown likelihood
   is not proof of rarity. Assess supported use, trust boundaries, ordinary
   failures/concurrency and consequences; genuine violations need no incident.
   Cost informs the remedy, never waiver of acceptance. Refusal or limitations
   must preserve promises; changed promises use the existing user-decision
   boundary. When corrections accumulate exceptions or independent mechanisms,
   reconsider the original outcome within existing scope and budgets, without
   numerical triggers or new gates; report unresolved requirements honestly.
7. Every Managed planning, replanning, execution, or repair author performs
   exactly one bounded final pass inside its existing write attempt before a
   successful return. It corrects concrete acceptance defects or blocks on an
   unavailable material fact; repair remains confined to carried blockers. The
   pass adds no role, invocation, state, artifact, review ordinal, correction
   loop, or concurrent writer, and council starts only after the exact attempt
   completes.
8. `$do-project` is a thin coordinator over the same task kernel. Do not create
   separate project, phase, and wave orchestration systems.

## Evidence boundary: never assume repository facts

Never invent or infer a repository, product, design, or integration fact that
has not been verified from an authoritative source. This includes backend/API
contracts, request and response shapes, generated types, database schemas,
designs, routes, configuration, and whether a class, function, enum, component,
or prior implementation exists.

- Inspect the actual source, generated contract, design artifact, or linked
  project documentation before relying on a fact.
- A failed search proves only that the search did not find something. It does
  not prove that the thing does not exist. Check the authoritative location and
  relevant repository or report that it could not be verified.
- Do not substitute convention, memory, likely behavior, or a plausible shape
  for evidence.
- Clearly distinguish verified facts from unresolved questions in `task.md`,
  `plan.md`, reviews, and results.
- If a material fact cannot be verified, stop that affected work and tell the
  user exactly what is unknown, where you looked, and what source or decision is
  needed. Never silently fill the gap.
- When an ordinary implementation detail can be read directly from the local
  code, inspect it and proceed; do not turn discoverable facts into user
  questions.
- Managed plans include `## Project pattern evidence`: applicable guidance,
  implementation and caller paths, intended reuse, justified deviations, and
  material evidence gaps. Read those sources; sharing a library alone does not
  establish use of its project integration pattern. Surface material
  architectural alternatives to the user before implementation.
- Reviewers compare plans and scoped changes with that evidence. A verified,
  unjustified violation of an applicable explicit architectural/reuse constraint
  is an acceptance-contract finding, without requiring a hypothetical crash.
  Cite the rule, source comparison, nonconforming behavior, and smallest fix.
  The coordinator verifies applicability and authorized exceptions. Examples
  alone are not mandatory rules; style and optional refactors stay advisory.
  Keep domain conventions in project guidance and preserve justified deviations.
  Evidence never widens correction-only review or repair scope; older plans
  without the section require source inspection, not a heading-only blocker.

## Canonical task artifacts

Every task has exactly this durable shape:

```text
.do/tasks/<task-id>/
  task.md
  plan.md
  state.json
  reviews/
  result.md
```

- `task.md` is the product contract: goal, acceptance criteria, non-goals,
  constraints, test intent, and material user decisions.
- `plan.md` is the one current executable plan. It reflects what should happen
  now—not prior rounds, reviewer dialogue, rejected approaches, or a changelog.
- `state.json` contains compact machine-owned workflow state.
- `reviews/` holds bounded review outcomes and is not loaded by default.
- `result.md` records the outcome and useful verification evidence, not a tool
  transcript.

Keep `task.md`, `plan.md`, and `result.md` around 250–300 combined lines. More
than 500 combined lines is a hard gate: compact or split the task.

## Configuration

- Global user configuration lives in `~/.do/config.json`.
- Project configuration lives in `.do/config.json`.
- Optional observed-issue admin feedback reads `admin_feedback` only from the
  global user file. Require a pinned physical Git common directory and reject
  public upstream origin fetch and push URLs. Preserve per-proposal approval
  and keep advisory failures independent of task configuration and lifecycle.
- Configuration does not select a workflow generation. The installed package
  owns that boundary; task-state schemas prevent cross-generation resume.
- Merge precedence is built-ins, global config, project config, then explicit
  command overrides.
- At init, only `project_context` and `clean_consumer` use `.do/config.json`
  committed at the already-resolved base commit. Other project policy stays
  sourced from integration. Missing selected keys expose global/built-in values;
  deleting config tracked by integration HEAD does the same for both keys.
  When neither commit tracks config, the integration file (absent or ignored
  per-machine) remains authoritative. Invalid committed config fails with its
  commit in the diagnostic, without fallback. Explicit overrides still win;
  path mapping and post-init live integration `config`/`select` are unchanged.
- `models`, `providers`, and `review_limits` deep-merge by child key. Every
  explicit review limit is a safe integer of at least three. The four logical
  review/correction limits and separate same-ordinal `provider_retry` limit are
  snapshotted for Direct and Managed tasks; later config changes do not alter
  an active epoch. Concrete delivered-task feedback opens a new auditable epoch
  with the original four logical limits from the task snapshot.
  A localized fix consumes repair 1. For a change of approach, the coordinator
  may specify `kind: "replan"` at delivered Managed reopen only. This consumes
  replan 1 and requires fresh plan review and explicit approval before execution.
  The first execution claim preserves the visible source tree for code review 1
  across retries, including uncommitted local delivery and full reverts.
  An explicitly authorized distinct feature from ready or handed-off Managed
  work may open a scoped epoch with fresh logical budgets, preserving prior
  nondelivered scope and evidence. Corrections retain current budgets; blockers
  cannot be relabelled as features. Scope installation must finish before roles
  or transitions can proceed. Provider retries remain task-level policy, and prior epoch use, review
  evidence, and receipts remain immutable.
- `effort` deep-merges by role independently from `models`. Built-ins keep both
  values null; explicit effort is limited to the common installed Claude/Codex
  levels and is passed through provider-specific CLI arguments.
- `clean_consumer` is null by default. A package, CLI, or library task runs its
  configured explicit-workspace command array only when initialization
  requested the check; ordinary application tasks never inherit it implicitly.
- New tasks require an explicit `claude|codex` coordinating host and snapshot
  its review policy. Built-in review selection is host-opposite and model-null;
  only explicit configuration may override the concrete provider or model.
- New tasks require an explicit registered integration root, caller-named
  branch, and base ref resolving locally to a commit; omitted or invalid bases
  fail before creation, with no default. The coordinator selects the base from
  verified guidance/user intent and fetches first when latest remote state is
  required; a failed required fetch stops init. The kernel never fetches or
  switches, pulls, merges, or resets the integration checkout. The selected
  commit becomes task HEAD and the immutable init source baseline.
  The kernel creates the deterministic nested
  `<integration-root>/.do/worktrees/<task-id>`, initializes and binds the task
  only there, and leaves the integration checkout branch/status unchanged.
  Creation installs no dependencies and runs no package hooks. Kernel-generated
  baselines, review scopes, and repair anchors use private temporary indexes and
  task-owned refs.
  Existing sibling tasks retain their recorded paths for discovery, cleanup and
  restoration. Relative configuration resolves against integration first:
  internal paths map into the task checkout, external paths retain identity,
  and absolute paths remain unchanged. Creation and nested restoration validate
  real parents and ensure `/.do/worktrees/` and `/.do/tasks/` in the shared
  Git `info/exclude`. Git must ignore the worktree container in integration.
  If the task checkout still exposes its state file, creation or restoration
  succeeds with a diagnostic naming that file. Unsafe exclude metadata and
  Git command failures still block the operation. Cleanup separately requires
  Git to ignore `/.do/task-archives/`. Recursive application tools require
  their own `.do/worktrees/**` exclusion.
- A quiescent, pre-commit Managed task can explicitly refresh onto a local
  descendant of its active base. The init baseline, superseded baseline refs,
  and old/new source evidence remain immutable. The new base becomes the
  active baseline, without resetting review or correction budgets. Conflict
  and preflight refusals leave the live task unchanged. A pending publication
  is recoverable only on the exact workspace and pinned commit. A completed
  refresh requires a new scoped review, verification, UAT, and handoff before
  delivery, which must prove the whole approved and verified commit tree
  after excluding the current task's artifacts.
- Repository task lookup inventories every registered worktree plus completed
  task archive. Terminal pre-lifecycle workspace records are history; a current
  lifecycle binding remains live until exact completed cleanup transfers
  authority. Unrelated invalid history stays reportable but blocks creation only
  when a known identity field exactly matches the requested ID, integration
  root, deterministic target, or branch.
- After a move, only explicit `relocate-task-paths` may rebind recorded paths.
  Repair Git registrations separately. Preview first, then echo both digests.
  Rewrite only typed locators inside the moved integration root or its
  deterministic sibling task path, preserving external paths, delivery and
  contract receipts and historical observations. Live revisions advance once.
  Completed archives retain their revision and manifest. A record that cannot
  be proven or safely mapped is skipped unchanged with its code, reason and
  hint while the rest proceeds; a recorded head need only be contained in the
  branch tip. Only a malformed request, wrong root or Git directory, stale
  digest, lock contention or ambiguous copy blocks the batch. An in-root file
  contract receipt keeps its old path, so mint a new one after relocation.
  Relocation, cleanup publication and restoration share the archive parent
  lock.
- Cleanup is an explicit terminal action. It archives a complete manifest,
  removes only the exact bound registration, keeps local branches/task refs, and
  refuses dirty or unmerged work without separately explicit destructive
  authority. Ignored user content is never silently discarded; only the current
  lifecycle artifact and explicit regenerable dependency/build directories are
  exempt. Explicitly approved exact ignored files may be selected with
  `preserve_ignored` and copied into the existing hashed archive before removal;
  unselected ignored content still refuses cleanup, including with destructive
  authority. Published evidence fixes the retry snapshot. Managed reopen retains
  its bundles as canonical task artifacts without original-path writeback.
  Before publishing, cleanup ensures `/.do/task-archives/` in the shared
  repository-local Git `info/exclude`, creating the regular file when safe, and
  verifies that Git ignores the archive path. It refuses symlinked or non-regular
  exclude metadata and an archive target already tracked by Git. Delivered
  Managed reopen restores only the receipt-bound path, branch, and cleanup commit
  before opening the next revision epoch.
- Project context comes only from a validated explicit allowlist. Never infer a
  database or companion backend repository. Backend absence claims require
  configured remote-main/open-PR evidence for the exact active role attempt.
  The trusted kernel performs that fetch and open-PR query and owns the evidence
  timestamps; generated frontend types prove presence, not absence.
- Provider credentials never belong in do-lang config or task artifacts. Use
  each provider's own authenticated runtime.
- Only Codex writes use event-based idle detection. Count 15 minutes of
  observed silence with reliable events and no open tool. Sleep resets
  silence and the provider deadline stays independent. Keep activity
  diagnostics free of payloads. An idle stop retains the exact timed-out
  writer until confirmed stopped.
- Routing persists `contract_action` (`none`, `consume`, or `change`) and the
  configured source ID. Contract changes are Managed; clear localized
  unchanged-contract consumers may be contract-aware Direct only after a
  kernel-owned receipt is consumed before source edits. Every later consumer
  revalidates identity; Git/PR consumers repeat the remote-main fetch and full
  paginated open-PR discovery.
- Verification freezes Git-visible source and task-specific shell-free checks.
  Every outcome is passed, failed, or deliberately not applicable;
  source-writable transitions invalidate it, and only `finish-verification`
  reaches ready. Direct has one optional separate code review; a verified
  blocker promotes to Managed without a Direct correction loop.
- After pending Direct review, a fully accounted failed run resumes at
  `resolve_direct_verification_failure`. For a defect, transition
  `verifying -> executing`, fix it inline, then `executing -> verifying`
  and `begin-verification`. For an unrelated failure, `restart-verification`
  records explicit user approval of adequate replacement checks against the
  exact failed run on unchanged source. It requires fresh outcomes. Plain
  Direct `begin-verification` remains available and carries no restart decision.
- A failed Managed verification run is replaced without repair only through
  an explicit, audited no-source-change decision on the latest approved
  tree. A finished no-op repair with an unmet review also requires the same
  tree at its repair anchor and can retire only an unused reservation.
  Both paths preserve budgets and prior evidence. Real source changes still
  require code review.
- An exact read-only Managed reviewer attempt claimed before scope capture can
  be cancelled without a provider failure only if the reviewer never launched.
- For a newly rejected Managed code review, reserve format correction only
  when the original substance is losslessly recoverable. Otherwise retain
  raw provenance and retry a fresh review under `provider_retry` on the same
  ordinal and captured scope. Plan and Direct reviews keep format targets
  for invalid nonblank responses.
- Code-review brief limits apply only to the prompt. Elide patch sections
  first, then configured project documents largest first as needed. Keep
  repository instructions, the task, plan pattern evidence and the complete
  changed-file list inline. Derived displays and document copies never
  define review scope. A preflight overflow before reviewer launch spends
  no review or provider retry.
- UAT-server ownership requires a kernel-started root/tree with verified birth,
  command, listener, port, and workspace. Cleanup uses only its token;
  unresolved ownership blocks handoff and no target is derived from a port.
- External delivery preserves the exact bound local branch and HEAD identity.
  An explicitly selected remote destination may differ from that local branch;
  push and PR evidence must match the selected destination and bound HEAD.
  Omitting the destination retains same-name branch verification.
  Managed delivery proves the latest approved content or absence of paths
  changed in any approved round, including undelivered rounds closed by
  `start-feature`. After a base refresh, whole-tree proof still applies.
  An empty current delta requires a verified nonempty earlier approved delta
  since the latest refresh and a HEAD distinct from the active base commit.

## Runtime code

- Runtime scripts are CommonJS `.cjs` files directly under `skills/scripts/`.
- Prefer small modules with one clear responsibility and explicit inputs and
  outputs.
- Fail closed on legacy task state, invalid state, unsafe transitions, or
  missing required configuration.
- Keep `pilot-summary` read-only and deterministic. Aggregate only valid
  canonical state/artifacts and render unavailable history as null with a
  reason instead of estimating it.
- Keep backlog authority outside checkout trees at
  `<absolute-git-common-dir>/do-lang/backlog/v1/`. Read only strict per-item
  Markdown. Never couple backlog failures to task-state transitions or infer
  lifecycle ownership.
- Backlog writer-lock recovery requires strict same-host owner metadata, a
  passed stale window, and positive dead-process evidence. Claim recovery and
  release by lock identity, clean only recognized interrupted staging residue
  while holding the replacement lock, and fail closed on ambiguous state.
- Use atomic writes for machine-owned state.
- Preserve current writer keys, values, and artifact paths. Live and archived
  readers refuse unsupported records without filling defaults. Exclude them
  and foreign generations from implicit resume, retaining exact lookup and
  ownership collision checks.

### Command-line interface contract

Every executable script must support side-effect-free `--help` and `-h` flags.
The help text must document all commands, required inputs, accepted values, and
material behavior needed for safe agent invocation. Subcommand help such as
`script.cjs init --help` must also work. Import-only library modules do not need
a fake CLI.

Treat user-authored text as data. Prefer JSON on stdin or a file over shell
interpolation so apostrophes, backticks, and substitutions cannot execute.

## Templates and platform support

- Author shared skill templates under `skills/`; do not create separate Claude
  and Codex source copies.
- Use the existing `<<DO:...>>` template markers only where platform behavior
  actually differs.
- Scripts under `skills/scripts/` are copied as-is and are not templates.
- When a template changes, expand and inspect both Claude and Codex output in
  the focused template tests. Do not commit generated installation fixtures.
- Skills use their canonical names (`task.md`, `project.md`, and so on), without
  generation prefixes. Package replacement and task-state validation prevent
  mixed-generation execution.

### Skill authoring gate

Use the platform's `skill-creator` workflow whenever creating or materially
changing any skill. This is required even when the Markdown looks simple:
it gives skills a consistent shape and tests realistic invocation behavior.

- Start with 2–3 representative eval prompts covering materially different
  paths. Do not manufacture an exhaustive prompt matrix.
- Run one evaluation iteration by default, compare with the appropriate
  baseline, and generate the standard human-review viewer.
- Iterate again only when the evaluation exposes a meaningful failure or the
  user asks for further refinement. Skill creation must not become an unbounded
  review loop.
- If `skill-creator` is unavailable, stop and report that missing development
  dependency instead of silently inventing a substitute process.

## Testing philosophy

Tests protect meaningful behavior, regressions, and runtime contracts. There is
no coverage target.

- Cover the primary happy path and the most important realistic failure path.
- Add tests for security boundaries, destructive operations, state transitions,
  generation isolation, fresh-context isolation, and provider contracts where
  failure would matter.
- Do not test every permutation, rendered field, prose sentence, internal
  implementation detail, or TypeScript-only declaration.
- Prefer a small behavioral test over many structural assertions.
- Default to no reviewer-proposed extra test unless concrete supported behavior
  has a meaningful consequence existing coverage misses. Avoid far-fetched
  combinations and repeated variants of the same risk. Source-backed serious
  security/data-loss defects may warrant synthetic regression tests without an
  incident or formal blocker label. Prose/source structure, call counts and
  internal seams need a contractual reason. Never grow a subsystem for an
  optional example; repair tests stay within carried blockers.
- Do not clean up unrelated tests during feature work.
- Run focused tests while iterating. Run the complete suite at meaningful slice
  boundaries and before handoff, cleanup completion, or release.

### Phase review

- At the end of each bounded implementation phase, run one independent
  cross-provider council review. When Codex coordinates, Claude reviews; when
  Claude coordinates, Codex reviews. The coordinator's own verification and
  adjudication supplies the other point of view.
- Give the reviewer the current contract, changed implementation, and focused
  verification—not the parent conversation or prior opinion rounds.
- Use the council provider's current/default model. Do not pin model names in agent
  templates, workflow policy, or built-in configuration. A user may explicitly
  pin a model in `~/.do/config.json`, project configuration, or a one-off
  override when reproducibility requires it.
- Keep reasoning effort separate from model identity. Prefer a high effort
  setting when the provider supports it, without coupling that policy to a
  versioned model name.
- Treat council output as advisory. Independently verify each finding and fix
  only concrete correctness, security/data-loss, or executable-contract
  failures. Style, extra coverage, and completeness preferences do not reopen
  the phase.
- After a real fix, use deterministic checks for the affected behavior. Do not
  create a fresh council loop unless the fix materially changes the phase's
  architecture or scope.

Useful commands:

```bash
node --check skills/scripts/kernel.cjs
node --test skills/scripts/__tests__/*.test.cjs
npm test
```

Never run a formatter or generator across unrelated files merely for cosmetic
uniformity.

### Local package pilots

- Use yalc to replace the package as a whole; never create a per-project opt-in
  or a side-by-side command namespace.
- The package version is in `package.json`. The package has no production
  dependency install or lifecycle deployment.
  Its lock-versioned runtime dependency closure is reviewed package content in
  `vendor/runtime-dependencies/`; the explicit installer alone maps it into
  each runtime's `scripts/node_modules/` tree.
- Releases use the npm `latest` distribution tag and a regular GitHub release.
  Publication and delivery require explicit authorization.
- Keep the exact dry-run packlist and real tarball-consumer proof in the focused
  package tests. Keep each npm consumer, cache, and home under a disposable root.
- Keep `yalc publish`/`yalc push`, consumer selection, and runtime installation
  as distinct steps. Publish with `--no-scripts --no-dev-mod` so preparing the
  package cannot deploy it accidentally and yalc does not strip the source-only
  `gray-matter` declaration that the explicit installer validates.
- `npm install` and `yalc add` do not deploy runtimes because the package has no
  `postinstall`. Run `do-lang-install` as a separate noninteractive step.
  Its installer lock protects replacement of both runtimes.
- The installer accepts only an empty install or a hash-valid manifest at
  `~/.do/install-manifest.json`. It refuses unknown, modified, unreadable, or
  symlinked managed content, swaps exclusive roots transactionally, changes only
  proven shared paths, publishes the new manifest last, and rolls back every
  applied rename on failure.
- Installer safety assumes an uncompromised Node process, OS user isolation,
  and cooperative lock users. Do not manufacture blockers by monkey-patching
  filesystem operations or injecting content into token-private staging paths;
  those are hostile same-user/process-compromise scenarios, not supported
  concurrency. Ordinary changes to managed live paths remain in scope and must
  fail closed.
- Verify that the managed Claude and Codex runtime trees contain only the
  expected installed artifacts and that unrelated shared files survive.
- Runtime replacement leaves repository-local task history untouched.
- Pilot in dedicated clones or projects, and restore the intended published
  package after `yalc remove` before returning to normal work.

## Documentation and handoff

- When a durable decision or invariant changes, update this file; keep
  implementation details in code rather than duplicating them here.
- A task is ready only when its acceptance criteria are met, focused checks pass,
  canonical artifacts contain current truth, and no real blocker remains.
- Report changed files, verification, promotions or target misses, and any
  remaining risk. State explicitly that no commit or delivery action occurred.
