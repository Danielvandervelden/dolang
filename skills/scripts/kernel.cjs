#!/usr/bin/env node
"use strict";

const {
  loadConfig,
  resolveCleanConsumer,
  resolveCoordination,
  resolveProjectContext,
  selectRole,
  validateCoordinatingHost,
} = require("./config.cjs");
const { runCleanConsumer } = require("./clean-consumer.cjs");
const { buildContextPack } = require("./context-pack.cjs");
const { classifyReviewFindings } = require("./review.cjs");
const { decideMode } = require("./router.cjs");
const {
  beginContractEvidence,
  consumeContractEvidence,
  recordContractEvidence,
} = require("./contract-evidence.cjs");
const { beginDirectReview } = require("./direct-review.cjs");
const {
  beginVerification,
  finishVerification,
  markVerificationNotApplicable,
  restartVerification,
  runVerificationCheck,
} = require("./verification.cjs");
const { startUatServer, stopUatServer } = require("./uat-server.cjs");
const { summarizePilot } = require("./pilot-summary.cjs");
const {
  authorizeHandoff,
  deliverTask,
  recordUat,
} = require("./completion.cjs");
const {
  abandonProject,
  completeProject,
  createProject,
  deriveProject,
  selectNextTask,
} = require("./project-state.cjs");
const {
  deriveProjectResume,
  deriveTaskResume,
  discover,
} = require("./resume.cjs");
const {
  blockForProvider,
  blockForPlanningDecision,
  blockTask,
  beginCorrection,
  abandonTask,
  cancelAttempt,
  claimAttempt,
  completeAttempt,
  consumeReview,
  createTask,
  finishCorrection,
  measureTaskArtifacts,
  promoteToManaged,
  raiseReviewLimit,
  readTask,
  recoverProvider,
  recordCorrectionFailure,
  recordReviewProviderResult,
  correctReviewFormat,
  replayReviewFormat,
  recordReviewAdjudication,
  resolvePlanningDecision,
  reopenManagedForCorrection,
  startManagedFeature,
  assertFeatureScopeInstalled,
  transitionTask,
} = require("./task-state.cjs");
const {
  captureRepairAnchor,
  captureReviewScope,
  captureWorkspaceBaseline,
  cleanupTaskWorktree,
  createTaskWorktree,
  readInitProjectConfig,
  inspectWorkspace,
  readReviewScope,
  recordBackendEvidence,
  recoverTaskWorktreeCreate,
  relocateTaskPaths,
  reopenArchivedTaskWorktree,
  requireManagedWorkspace,
  resolveProjectConfigRoot,
  resolveProjectConfigContext,
} = require("./workspace.cjs");

const { refreshBase } = require("./base-refresh.cjs");

const MANAGED_WORKSPACE_BOUNDARY_COMMANDS = new Set([
  "claim-attempt",
  "complete-attempt",
  "cancel-attempt",
  "record-uat",
  "handoff",
  "deliver",
  "abandon-task",
  "capture-review-scope",
  "capture-repair-anchor",
  "record-backend-evidence",
  "transition",
  "promote",
  "consume-review",
  "adjudicate-review",
  "record-review-result",
  "correct-review-format",
  "replay-review-format",
  "begin-correction",
  "record-correction-failure",
  "finish-correction",
  "raise-review-limit",
  "block",
  "block-provider",
  "recover-provider",
  "block-planning-decision",
  "resolve-planning-decision",
  "begin-contract-evidence",
  "record-contract-evidence",
  "consume-contract-evidence",
  "begin-direct-review",
  "begin-verification",
  "restart-verification",
  "run-verification-check",
  "mark-verification-not-applicable",
  "finish-verification",
  "start-uat-server",
  "stop-uat-server",
]);

function parseArguments(argv) {
  if (
    argv.length === 0 ||
    argv.includes("--help") ||
    argv.includes("-h") ||
    argv[0] === "help"
  ) {
    return { command: "help", options: {} };
  }
  const [command, ...rest] = argv;
  const options = {};
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (!flag || !flag.startsWith("--") || value === undefined) {
      throw new Error(
        `Expected --name value, received ${flag || "end of input"}`,
      );
    }
    options[flag.slice(2).replace(/-/g, "_")] = value;
  }
  return { command, options };
}

function parseJson(value, name, fallback) {
  if (value === undefined) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`${name} must be valid JSON`);
  }
}

function usage() {
  return [
    "do-lang vNext task kernel",
    "",
    "Usage:",
    "  kernel.cjs --help",
    "  kernel.cjs config [--cwd path] [--home path] [--overrides-json json]",
    "  kernel.cjs select --role planning|plan_review|replan|execution|code_review|repair|research --host claude|codex [--cwd path] [--home path]",
    "  kernel.cjs brief --request-json json|- [--cwd path]",
    "  kernel.cjs review-candidates --findings-json json|-",
    "  kernel.cjs route --facts-json json",
    "  kernel.cjs init --request-json json|- [--cwd path] [--home path]",
    "  kernel.cjs init --id task-id --title title --goal goal --host claude|codex --integration-root path --branch branch --base-ref ref [--mode direct|managed] [--facts-json json] [--cwd path] [--home path]",
    "  kernel.cjs inspect --id task-id [--cwd path]",
    "  kernel.cjs resume --id task-id [--cwd path]",
    "  kernel.cjs refresh-base --id task-id --request-json - [--cwd task-root]",
    "  kernel.cjs relocate-task-paths --request-json - [--cwd integration-root]",
    "  kernel.cjs claim-attempt --id task-id --request-json json|- [--cwd path]",
    "  kernel.cjs complete-attempt --id task-id --request-json json|- [--cwd path]",
    "  kernel.cjs cancel-attempt --id task-id --request-json json|- [--cwd path]",
    "  kernel.cjs record-uat --id task-id --request-json json|- [--cwd path]",
    "  kernel.cjs handoff --id task-id --request-json json|- [--cwd path]",
    "  kernel.cjs deliver --id task-id --request-json json|- [--cwd path]",
    "  kernel.cjs abandon-task --id task-id --request-json json|- [--cwd path]",
    "  kernel.cjs inspect-workspace --id task-id [--cwd path]",
    "  kernel.cjs capture-review-scope --id task-id [--cwd path]",
    "  kernel.cjs capture-repair-anchor --id task-id [--cwd path]",
    "  kernel.cjs record-backend-evidence --id task-id --request-json json|- [--cwd path]",
    "  kernel.cjs begin-contract-evidence --id task-id [--cwd path]",
    "  kernel.cjs record-contract-evidence --id task-id --request-json json|- [--cwd path]",
    "  kernel.cjs consume-contract-evidence --id task-id --request-json json|- [--cwd path]",
    "  kernel.cjs begin-direct-review --id task-id [--cwd path]",
    "  kernel.cjs begin-verification --id task-id --request-json json|- [--cwd path]",
    "  kernel.cjs restart-verification --id task-id --request-json json|- [--cwd path]",
    "  kernel.cjs run-verification-check --id task-id --request-json json|- [--cwd path]",
    "  kernel.cjs mark-verification-not-applicable --id task-id --request-json json|- [--cwd path]",
    "  kernel.cjs finish-verification --id task-id [--cwd path]",
    "  kernel.cjs start-uat-server --id task-id --request-json json|- [--cwd path]",
    "  kernel.cjs stop-uat-server --id task-id --request-json json|- [--cwd path]",
    "  kernel.cjs discover [--id item-id] [--kind task|project] [--cwd path]",
    "  kernel.cjs transition --id task-id --from status --to status [--cwd path]",
    "  kernel.cjs promote --id task-id [--cwd path]",
    "  kernel.cjs measure --id task-id [--cwd path]",
    "  kernel.cjs verify-clean-consumer --id task-id [--cwd path]",
    "  kernel.cjs pilot-summary [--cwd path]",
    "  kernel.cjs consume-review --id task-id --kind plan|code [--cwd path]",
    "  kernel.cjs adjudicate-review --id task-id --request-json json|- [--cwd path]",
    "  kernel.cjs record-review-result --id task-id --request-json json|- [--cwd path]",
    "  kernel.cjs correct-review-format --id task-id --request-json json|- [--cwd path]",
    "  kernel.cjs replay-review-format --id task-id --request-json json|- [--cwd path]",
    "  kernel.cjs begin-correction --id task-id --kind replan|repair [--cwd path]",
    "  kernel.cjs finish-correction --id task-id --kind replan|repair [--cwd path]",
    "  kernel.cjs raise-review-limit --id task-id --request-json json|- [--cwd path]",
    "  kernel.cjs record-correction-failure --id task-id --request-json json|- [--cwd path]",
    "  kernel.cjs reopen-managed --id task-id --request-json json|- [--cwd path]",
    "  kernel.cjs start-feature --id task-id --request-json json|- [--cwd bound-task-root]",
    "  kernel.cjs cleanup-worktree --id task-id --request-json json|- [--cwd path]",
    "  kernel.cjs recover-worktree-create --id task-id --integration-root path [--cwd path]",
    "  kernel.cjs block --id task-id --request-json json|- [--cwd path]",
    "  kernel.cjs block-provider --id task-id --request-json json|- [--cwd path]",
    "  kernel.cjs recover-provider --id task-id [--request-json json|-] [--cwd path]",
    "  kernel.cjs block-planning-decision --id task-id --request-json json|- [--cwd path]",
    "  kernel.cjs resolve-planning-decision --id task-id --request-json json|- [--cwd path]",
    "  kernel.cjs project-init --request-json json|- [--cwd path] [--home path]",
    "  kernel.cjs project-inspect --id project-id [--cwd path]",
    "  kernel.cjs project-next --id project-id [--cwd path]",
    "  kernel.cjs project-resume --id project-id [--cwd path]",
    "  kernel.cjs project-complete --id project-id [--cwd path]",
    "  kernel.cjs project-abandon --id project-id [--cwd path]",
    "",
    "init request JSON fields:",
    "  id, title, goal, coordinating_host (claude|codex), integration_root, branch, base_ref, facts, optional mode, and optional clean_consumer boolean",
    "  integration_root is the exact registered integration checkout; branch is the caller-selected local branch.",
    "  base_ref is required: an explicit local branch, tag, commit ID, or HEAD resolving to a commit. Omitted, blank, unavailable, and non-commit bases fail before creation; there is no default.",
    "  The coordinator selects the intended base from verified guidance and fetches first when latest remote state is required. A failed required fetch stops init; the kernel resolves locally without network work.",
    "  Task HEAD and workspace.baseline_head use the selected commit. Do not switch, pull, merge, or reset the integration checkout to prepare it.",
    "  New task targets are <integration_root>/.do/worktrees/<task-id>; existing siblings keep their recorded paths.",
    "  Creation ensures /.do/worktrees/ and /.do/tasks/ in the shared repository-local Git info/exclude.",
    "  If the selected base re-includes task state, init can succeed with a TASK_STATE_NOT_IGNORED diagnostic.",
    "  Relative configuration resolves against integration: internal paths map to task_root, external paths retain identity; absolute paths stay unchanged.",
    "  Init project_context/clean_consumer use committed config at that resolved base; policy stays live from integration. Command overrides win.",
    "  If base deletes tracked config, those fields fall back to global/built-ins. If neither commit tracks config, absent/ignored integration config still applies.",
    "  Creation leaves the integration checkout branch/status unchanged, installs no dependencies, and reports unrelated repository diagnostics.",
    "  Pass - to read JSON from stdin without shell-quoting user text.",
    "",
    "Discovery and resume:",
    "  Without --id, discover excludes foreign generations and unsupported task records. Other unreadable candidates remain visible.",
    "  Exact lookup reports LEGACY_TASK_REFUSED, LEGACY_PROJECT_REFUSED or UNSUPPORTED_TASK_STATE. These records still reserve their identities.",
    "  An unbound Managed task can be inspected but cannot proceed to work.",
    "",
    "project-init request JSON fields:",
    "  id, title, goal, phases, and optional dependencies",
    "  phases are ordered objects with id, outcome, and an ordered tasks array",
    "  dependencies maps task ids to arrays of earlier referenced task ids",
    "",
    "Routing facts:",
    "  clear, localized, low_risk, architecture, shared_contracts,",
    "  security, persistence, cross_project, contract_action (none|consume|change),",
    "  contract_source_id (required for consume/change and absent for none), and optional user_requested_mode",
    "",
    "Configuration:",
    "  config/select in a bound task worktree read its owning integration config live; ordinary commands use cwd-local config.",
    "  Bound-task reviewer selection uses saved provider/model/effort/host/deadline policy, ignoring later role overrides; provider enablement is still validated.",
    "  Author role selection remains live; existing task budget snapshots remain authoritative.",
    "  provider_deadline_ms is a safe integer from 1000 through 86400000; built-in 900000.",
    "  effort configures optional per-role reasoning independently from model identity.",
    "  clean_consumer is null or {workspace,command}; command is an argument array, never shell text.",
    "  review_limits.provider_retry is a separate default-three same-ordinal provider-failure ceiling.",
    "",
    "brief request JSON fields:",
    "  role, task_id, attempt_id, and attempt_fence; optional unresolved_blockers is a string array",
    "  optional test_evidence is a string and requires_backend_evidence is boolean",
    "  code_review requires a pending ordinal with a kernel scope (capture-review-scope or begin-direct-review).",
    "  Its 262144-byte UTF-8 prompt budget preserves the changed-file list and may replace large patch sections with read-only display references.",
    "  If patch elision is insufficient, configured project documents are replaced largest first by references to exact read-only copies in the task's reviews/ directory.",
    "  CODE_REVIEW_BRIEF_TOO_LARGE emits no prompt. Do not launch a reviewer. Reduce optional test_evidence and rebuild the same ordinal.",
    "  If required context still cannot fit, use cancel-attempt with confirmed_not_launched true for the exact unlaunched attempt.",
    "  Direct spends the optional review as provider_unavailable and continues verification. Managed keeps the pending ordinal and scope.",
    "  For Managed, obtain explicit approval before splitting the work. Never replace the pending scope.",
    "  Unsupported fields, including parent transcripts, are rejected.",
    "",
    "review-candidates accepts a JSON array of reviewer findings and identifies",
    "only structurally complete concrete-failure candidates. Reviewer severity",
    "labels never decide whether workflow state blocks.",
    "",
    "adjudicate-review request JSON fields:",
    "  kind (plan|code|direct_code), ordinal,",
    "  blockers (coordinator-verified strings), plus input_scope for plan only; code scope is kernel-derived",
    "  Provider outcome is read only from the persisted provider_result.",
    "",
    "record-review-result request JSON fields:",
    "  kind (plan|code|direct_code), ordinal, attempt_id, attempt_fence, and exactly one of:",
    "  response (exact provider response text), or failure {error_code,message}.",
    "  Optional transport text|claude|codex (default text); response is the complete raw transport, never a separately supplied extracted envelope.",
    "  Normalization accepts one strict envelope or complete JSON/unlabelled fence; nonempty findings always retain verdict findings.",
    "  Exact accepted and rejected raw text is saved before parsing. Invalid nonblank plan and Direct results retain a format-only recovery target.",
    "  Managed code review retains a format-only target only for recoverable originals. Otherwise retry a fresh review on the same ordinal and captured scope.",
    "  Invalid/empty/transport failure is recorded against the same logical ordinal and does not increment review or correction used.",
    "  The ordinal blocks after provider_retry failures until an explicit provider_retry limit increase.",
    "  correct-review-format takes only {kind,ordinal}; it claims one read-only attempt and corrects the saved response in an empty workspace.",
    "  It never receives source/plan/diff or runs a substantive review. Every failure consumes the same provider_retry allowance; success awaits adjudication.",
    "  replay-review-format takes only {kind,ordinal,attempt_id,attempt_fence} for an interrupted correction recording (kind: plan|code|direct_code).",
    "  It verifies the saved recording, original and correction artifacts and revalidates fidelity without calling a provider or claiming an attempt.",
    "  A failed correction is counted once; a valid correction awaits adjudication. Missing, changed or mismatched artifacts refuse replay.",
    "",
    "attempt request JSON fields:",
    "  claim-attempt: role, provider (claude|codex), access (read|write)",
    "  complete-attempt: attempt_id and attempt_fence",
    "  cancel-attempt: attempt_id, attempt_fence, reason, and confirmed_stopped true for write attempts",
    "  After CODE_REVIEW_BRIEF_TOO_LARGE or a Managed scope capture failure such as EMPTY_REVIEW_SCOPE, confirmed_not_launched true attests the exact pending read-only code reviewer never started.",
    "  It releases the active attempt without recording a provider result or failure, or spending a provider retry.",
    "  Managed keeps the pending ordinal, scope, and logical review count unchanged. Direct spends the optional review as",
    "  provider_unavailable and continues verification. Other cancellations are unchanged.",
    "  Review attempts complete through record-review-result. A timed-out writer",
    "  cannot be completed or cancelled until explicit recovery confirms it stopped.",
    "",
    "raise-review-limit request JSON fields:",
    "  budget (plan_review|replan|code_review|repair|provider_retry), a higher safe-integer limit,",
    "  and a non-empty user reason. It clears only the matching exhaustion blocker.",
    "",
    "record-correction-failure request JSON (exact variants, no extra fields):",
    '  {"source":"verification","feedback":"Verified acceptance defect","verification_epoch_id":"<current epoch UUID>","failed_check_ids":["<failed-check-id>"]}',
    '  {"source":"user","feedback":"Explicit user correction decision"}',
    '  {"source":"user","kind":"replan","feedback":"Explicit user plan-change decision"}',
    "  feedback must be nonempty, single-line and at most 250 characters; verification requires the exact current epoch and all failed check IDs (unique kebab-case IDs).",
    "  Coordinator attestation only: Managed/verifying for code correction, Managed/planned for kind replan; no active role/evidence attempt, pending adjudication/correction, provider or workflow blocker.",
    "  Retains immutable verification evidence and a code blocker without changing budgets or readiness. Then use begin-correction --kind repair.",
    "  For kind replan, first record the explicit user decision in task.md. Retains immutable decision evidence and a plan blocker, returns to scoped without spending or resetting budgets.",
    "  Then begin-correction --kind replan, invoke/complete that exact fresh writer, finish-correction, and consume/record/adjudicate a fresh plan review before returning to planned for execution approval. Never hand-edit plan.md.",
    "  Plan changes refuse every status except planned. Resume derives begin_correction_or_block, then resume_consumed_replan and invoke_review through the existing cycle.",
    "  Only persisted cycle_exhaustion allows an explicitly authorized matching raise-review-limit; never reset counters or edit state manually.",
    "",
    "reopen-managed request JSON fields:",
    "  start-feature is a separate operation for ready/handed-off Managed work, even at exhausted logical limits.",
    "start-feature request JSON fields (all required, no extra fields):",
    "  authorized: true; request: verbatim user request; classification: distinct_feature; outside_prior_acceptance: true.",
    "  distinction: coordinator explanation of added behavior outside the inspected prior acceptance (never a prior-scope repair).",
    "  prior_epoch: inspected epoch number; prior_revision: inspected state revision; prior_contract_sha256: SHA-256 of exact prior task.md bytes.",
    "  task_contract: complete Markdown with Goal, Acceptance criteria, Non-goals, Test intent; added_acceptance and preserved_acceptance: nonempty single-line string arrays.",
    "  Preserves exact prior documents/evidence and nondelivered status; resets logical use to zero and enters scoped planning in the same bound worktree.",
    "  Refuses repairs/missing attestation, stale binding, active roles/evidence, pending review/correction, retained blockers, failed UAT or outstanding cleanup.",
    "  No delivery authority is inherited. Pending scope installation blocks roles/transitions; retry the exact persisted request shown by resume to finish the same epoch. Intervening document edits refuse replacement.",
    "reopen-managed correction fields:",
    "  source (user|pull_request), feedback (one concise verified reason, up to 500 characters), optional kind (replan only).",
    "  Delivered Managed work archives its immutable delivery epoch and opens the next epoch with fresh snapshotted logical limits.",
    "  For a localized fix within the approved approach, omit kind to consume repair 1 and require code review 1.",
    '  For a delivered design or approach change use {"source":"user","kind":"replan","feedback":"Change the storage design"}.',
    "  This consumes replan 1. Resume at the returned task_root, replace plan.md through the fenced replan writer,",
    "  complete the attempt and finish-correction --kind replan. Require fresh plan review and explicit user approval",
    "  before execution, code review, verification, UAT, handoff and separately authorized delivery.",
    "  Handed-off or ready work remains in its current epoch and its existing logical limits stay authoritative.",
    "  Provider failures remain same-ordinal provider_retry accounting; prior reviews and receipts stay historical.",
    "  A cleaned delivered task is restored only from its exact manifest-bound archive, branch, path, and cleanup commit before epoch reopening.",
    "",
    "cleanup-worktree request JSON fields:",
    "  Optional destructive boolean (default false). Cleanup requires delivered or explicitly abandoned state and no live attempt/Git/UAT operation.",
    "  Safe cleanup removes ignored dependency, build and cache directories named",
    "  .docusaurus, .mypy_cache, .next, .nuxt, .pytest_cache, .ruff_cache, .svelte-kit, .turbo, .vite,",
    "  __pycache__, build, cdk.out, coverage, dist, node_modules and out.",
    "  This applies to whole directories at any depth. Only real directories qualify. Files and symlinks with the same names still block cleanup.",
    "  A directory that contains tracked files does not qualify.",
    "  Optional preserve_ignored array (default []): explicitly approved exact task-relative ignored, untracked regular files. No directories, globs, symlinks, traversal, lifecycle or Git metadata.",
    "  Selected bytes are preserved under the hashed archive's cleanup-evidence/<cleanup-revision>/files/<original-path>, with manifest.json and returned SHA-256/size entries. Unselected ignored user content refuses cleanup even with destructive:true.",
    "  Retry with the same selection and authority. A published archive fixes the bytes; changed source refuses removal. Managed reopen retains bundles as canonical task artifacts, without original-path writeback.",
    "  Without destructive:true it preserves dirty or unmerged work. It archives canonical task artifacts transactionally, keeps branch/task refs, and performs no delivery action.",
    "  Before publishing, cleanup ensures /.do/task-archives/ in the shared repository-local Git info/exclude, creating the regular exclude file when safe, and verifies Git ignores the archive path.",
    "  It refuses symlinked or non-regular exclude metadata and an archive target already tracked by Git.",
    "recover-worktree-create:",
    "  Revalidates the exact identity-fenced creation receipt and removes only its unchanged partial worktree/branch. It never treats the receipt as task state.",
    "",
    "block-provider request JSON fields:",
    "  role (planning|replan|execution|repair), provider (claude|codex), outcome (timed_out|launch_failed|failed), error_code, message, attempt_id, attempt_fence",
    "  error_code remains descriptive; outcome alone selects timeout safety behavior.",
    "  A timed_out write role keeps the active attempt termination-unconfirmed.",
    "recover-provider ordering and request JSON:",
    "  After explicit retry approval, recover-provider precedes claim-attempt, brief, and invocation of the failed role (all four required roles use write access).",
    "  Ordinary failed/launch_failed blockers use no request JSON. A timed_out writer first requires confirmation it stopped, then matching attempt_id/attempt_fence and confirmed_stopped true.",
    "  Recovery clears the current blocker and restores resume_status; recovered_blocker returns failure data, not provider success. Partial artifacts do not prove completion.",
    "  Resume the failed role from recovered_blocker with fresh context. Preserve consumed correction identity, blockers, anchor and budgets; do not begin-correction again.",
    "  Actual success completes the new exact attempt, finishes any correction, and still requires its following review. A failed retry uses block-provider with the new identity and actual typed failure.",
    "  Optional critique, code-review, and council failures must not use this command.",
    "",
    "planning decision request JSON fields:",
    "  block-planning-decision: attempt_id, attempt_fence, question, evidence_gap",
    "  resolve-planning-decision: matching question and exact answer already present in task.md",
    "  Generic transitions cannot clear a planning-decision blocker.",
    "",
    "block request JSON fields:",
    "  from (executing|verifying) and cause (one concrete missing decision, authority, or evidence)",
    "  The cause and from status remain durable; transition must restore that exact executing or verifying origin after resolution.",
    "",
    "record-uat request JSON fields:",
    "  outcome (passed|not_applicable|failed) and evidence (one concise line)",
    "  failed UAT returns the ready task to execution; no outcome is inferred.",
    "",
    "handoff request JSON fields:",
    "  authorized (must be true from the user's explicit decision) and summary",
    "  Handoff changes only this task from ready to handed_off after accepted UAT.",
    "  It performs no Git, worktree, tracker, project, cleanup, or delivery integration.",
    "",
    "relocate-task-paths after moving a checkout or home directory:",
    '  From the exact registered integration root, preview {"from":"/old","to":"/new"} (apply omitted or false).',
    "  Both prefixes must be normalized absolute paths. Inspect files, changes, unchanged paths, skipped and blockers.",
    "  Run git worktree repair yourself for broken registrations, then preview again. This command never repairs Git.",
    '  Echo the preview digests exactly as {"from":"/old","to":"/new","apply":{"before":"<sha256>","after":"<sha256>"}}.',
    "  Apply returns completed, the list of state file paths it rewrote. The list is empty on a replay that changes nothing.",
    "  A record that cannot be proven or safely mapped stays unchanged and is listed under skipped with its code,",
    "  reason and hint while the rest proceeds: records not bound under from (run again with their own from),",
    "  already current, pre-lifecycle, invalid or unsupported records, invalid archive manifests, busy tasks,",
    "  missing or mismatched live registrations, missing or moved refs, and branch tips or archive cleanup heads",
    "  that do not contain the recorded delivery, cleanup or baseline head. Outside registrations are reported only.",
    "  Bare true, a wrong integration root or Git directory, stale previews, lock contention and ambiguous copies refuse apply.",
    "  Typed paths inside the moved integration root change, and the deterministic <root>-<task-id> path only for sibling-layout tasks.",
    "  External paths, commands, delivery and contract receipts stay unchanged while completed cleanup locators move.",
    "  Relocation never rewrites external paths, and task state is never edited by hand, so keep external files and folders at their recorded paths.",
    "  An in-root file contract receipt keeps its old identity path, so mint a new receipt after relocation.",
    "  Each state file is replaced atomically. Live revisions advance once. After partial I/O failure preview again.",
    "",
    "refresh-base request JSON fields:",
    "  base_ref (an explicitly selected, locally available descendant commit or ref) and authorized: true (explicit local refresh only).",
    "  Only a bound, quiescent Managed task in verifying, ready, or handed_off is eligible, with HEAD at its current base and changes unstaged.",
    "  No fetch, integration checkout change, commit of task edits, push, or delivery occurs.",
    "  Default-text overlaps use Git's three-way merge. Explicit effective merge attributes on overlaps, conflicts, checkout collisions,",
    "  full upstream absorption, changed source visibility, and an unrenderable result.md stop before publication and leave the old task resumable.",
    "  Success invalidates prior verification, UAT, and handoff and requires a fresh code review and verification. Exhausted review",
    "  limits need a separate explicit override. For interrupted publication, resume returns the exact pinned commit to retry.",
    "  Recovery can restore missing pinned files. Partially written files that match neither pinned tree are preserved and reported by path.",
    "",
    "deliver request JSON fields:",
    "  authorized (must be true from a separate explicit user delivery decision),",
    "  applicable_actions (a unique subset of commit, push, pull_request), and optional target.",
    "  Empty applicable_actions is local-only: target must be absent and no Git/GitHub command runs.",
    "  Any non-empty set requires target {branch,commit,remote?,remote_branch?,pull_request_number?};",
    "  branch and commit must exactly match the bound local branch and full HEAD commit.",
    "  remote_branch is a literal non-empty short Git branch name, defaulting to branch only when absent.",
    "  Push and PR heads must match that selected remote destination and the bound HEAD commit.",
    "  remote is required for push and pull_request_number is required for pull_request.",
    "  Each action must be separately present in applicable_actions. The kernel only observes",
    "  matching bound-workspace Git/GitHub state; it never performs commit, push, or PR creation.",
    "",
    "abandon-task request JSON fields:",
    "  authorized (must be true from the user's explicit task decision) and reason.",
    "  It changes only this task's state/result and has no Git, tracker, project, or cleanup side effects.",
    "",
    "capture-review-scope snapshots the pending code ordinal from its state-owned baseline/repair anchor; callers cannot supply a diff.",
    "capture-repair-anchor snapshots the exact start of the current consumed repair before its provider attempt.",
    "record-backend-evidence request JSON fields:",
    "  attempt_id, attempt_fence, role, repository, and protocol.",
    "  Evidence must match the task's configured backend repository/protocol and exact active attempt.",
    "  The kernel fetches configured remote main, queries the complete current open-PR list, and records its own timestamps; caller claims are not accepted.",
    "contract evidence:",
    "  begin-contract-evidence accepts only the task id and mints a fenced read-only producer for contract-aware Direct.",
    "  record-contract-evidence accepts producer_attempt_id and producer_attempt_fence only; the kernel observes source identity, facts, and timestamps.",
    "  consume-contract-evidence accepts receipt_id and an all-or-none attempt_id/attempt_fence/role tuple; absence denotes Direct pre-edit use.",
    "  Every Managed git-fetch+gh-open-prs-v1 consumer refetches remote main and requeries every open-PR page; stale or fabricated receipts are refused.",
    "begin-direct-review spends at most one optional host-opposite Direct code-review opportunity while verifying.",
    "  Advisory or provider-unavailable outcomes may continue; one coordinator-verified blocker promotes to Managed without a Direct repair loop.",
    "verification request JSON fields:",
    "  begin-verification: checks [{id,command,protects,distinct_justification?}]. Commands are shell-free arrays and duplicate protection claims need justification.",
    "  restart-verification: reason (single-line user decision), superseded_correction_digests (every carried verification-related SHA-256, or [] if none), current_verification (null or {verification_epoch_id,failed_check_ids,pending_check_ids} with exact IDs), and corrected checks in the same format as begin-verification.",
    "  Direct verifying tasks resume at resolve_direct_verification_failure after any pending Direct review and all check outcomes, with at least one failure. For a defect, transition verifying -> executing, edit inline, then executing -> verifying and begin-verification. Direct has no repair loop.",
    "  For an unrelated Direct failure, restart only with explicit user approval of adequate replacement checks on the same source tree. Supply the live verification_epoch_id, all failed_check_ids, pending_check_ids: [] and superseded_correction_digests: []. Resolve pending Direct review, active attempts and provider/workflow blockers first.",
    "  A plain Direct begin-verification remains available and carries no restart decision. Never waive a defect or retry finish unchanged. Account for fresh outcomes and complete result.md before finish-verification.",
    "  Managed verifying tasks may restart a failed run after review, or recover a finished no-op repair with carried correction evidence and at most an unused code review reservation.",
    "  The current source must match the latest approved review and any live run. An unmet post-repair review also requires the exact repair anchor to match. Active attempts, unrelated obligations, review activity, and unproven source are refused.",
    "  A user decision may expressly withdraw its own earlier user correction recorded without a verification run. Corrections from verification retain their run evidence.",
    "  The explicit decision and superseded evidence are retained, counters and limits are unchanged, and fresh outcomes are required. Managed begin-verification cannot replace a failed epoch; a real defect requires repair and review.",
    "  run-verification-check: check_id. mark-verification-not-applicable: check_id and reason. finish-verification accepts only the task id.",
    "  Readiness requires a complete current revision-bound epoch; failed, missing, stale, drifted, or unaccounted checks are refused. No universal suite/build is injected.",
    "UAT server request JSON fields:",
    "  start-uat-server: shell-free command and explicit port. stop-uat-server: ownership_token.",
    "  Only a kernel-started process tree with verified birth, command, listener, port, and workspace is signalled. Occupied or unverified ports are refused, cleanup is explicit, and handoff stays blocked until owned cleanup is proved.",
    "verify-clean-consumer runs only a task-snapshotted requested command, without a shell, while the task is verifying.",
    "pilot-summary is read-only and reports canonical task modes, review use, known provider failures, artifact lines, UAT, and recorded elapsed time; unavailable history remains null.",
    "",
    "All commands also accept --help or -h without side effects.",
  ].join("\n");
}

function parseInitRequest(options) {
  if (options.request_json === undefined) return options;
  if (options.request_json === "-") {
    throw new Error("stdin requests must be read through the CLI entry point");
  }
  const input = options.request_json;
  const request = parseJson(input, "--request-json", null);
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    throw new Error("--request-json must contain a JSON object");
  }
  if (
    request.clean_consumer !== undefined &&
    typeof request.clean_consumer !== "boolean"
  ) {
    throw new Error("init clean_consumer must be boolean when provided");
  }
  const allowed = new Set([
    "id",
    "title",
    "goal",
    "coordinating_host",
    "integration_root",
    "branch",
    "base_ref",
    "facts",
    "mode",
    "clean_consumer",
  ]);
  const unsupported = Object.keys(request).filter((key) => !allowed.has(key));
  if (unsupported.length > 0) {
    throw new Error(
      `init request contains unsupported fields: ${unsupported.join(", ")}`,
    );
  }
  return {
    ...options,
    id: request.id,
    title: request.title,
    goal: request.goal,
    mode: request.mode,
    host: request.coordinating_host,
    integration_root: request.integration_root,
    branch: request.branch,
    base_ref: request.base_ref,
    clean_consumer: request.clean_consumer === true,
    facts_json: JSON.stringify(request.facts || {}),
  };
}

function parseDataArgument(value, name) {
  if (value === undefined) throw new Error(`${name} is required`);
  if (value === "-") {
    throw new Error("stdin requests must be read through the CLI entry point");
  }
  return parseJson(value, name, null);
}

async function readStream(stream) {
  stream.setEncoding("utf8");
  let input = "";
  for await (const chunk of stream) input += chunk;
  return input;
}

async function resolveStdinArguments(argv, stdin = process.stdin) {
  const resolved = [...argv];
  const stdinIndexes = [];
  for (let index = 0; index < resolved.length - 1; index += 1) {
    if (
      ["--request-json", "--findings-json"].includes(resolved[index]) &&
      resolved[index + 1] === "-"
    ) {
      stdinIndexes.push(index + 1);
    }
  }
  if (stdinIndexes.length === 0) return resolved;
  const input = await readStream(stdin);
  for (const index of stdinIndexes) resolved[index] = input;
  return resolved;
}

function run(argv = process.argv.slice(2)) {
  const parsed = parseArguments(argv);
  const { command } = parsed;
  let { options } = parsed;

  if (command === "help") return usage();

  const cwd = options.cwd || process.cwd();

  if (MANAGED_WORKSPACE_BOUNDARY_COMMANDS.has(command)) {
    assertFeatureScopeInstalled(readTask({ cwd, taskId: options.id }).state);
    requireManagedWorkspace({ cwd, taskId: options.id });
  }

  if (command === "config") {
    return loadConfig({
      cwd: resolveProjectConfigRoot(cwd),
      homeDir: options.home,
      overrides: parseJson(options.overrides_json, "--overrides-json", {}),
    });
  }

  if (command === "select") {
    const context = resolveProjectConfigContext(cwd);
    const resolved = loadConfig({
      cwd: context.root,
      homeDir: options.home,
      overrides: parseJson(options.overrides_json, "--overrides-json", {}),
    });
    const host = validateCoordinatingHost(options.host);
    const policy = ["plan_review", "code_review"].includes(options.role)
      ? context.coordination?.review_providers[options.role]
      : null;
    if (policy) {
      return selectRole(
        {
          ...resolved.config,
          models: { ...resolved.config.models, [options.role]: policy },
          effort: {
            ...resolved.config.effort,
            [options.role]: policy.effort ?? null,
          },
          provider_deadline_ms: policy.deadline_ms,
        },
        options.role,
        policy.host,
      );
    }
    return selectRole(resolved.config, options.role, host);
  }

  if (command === "brief") {
    return buildContextPack({
      cwd,
      request: parseDataArgument(options.request_json, "--request-json"),
    });
  }

  if (command === "review-candidates") {
    return classifyReviewFindings(
      parseDataArgument(options.findings_json, "--findings-json"),
    );
  }

  if (command === "route") {
    return decideMode(parseJson(options.facts_json, "--facts-json", null));
  }

  if (command === "init") {
    options = parseInitRequest(options);
    if (
      typeof options.integration_root !== "string" ||
      !options.integration_root.trim() ||
      typeof options.branch !== "string" ||
      !options.branch.trim()
    ) {
      throw new Error(
        "init requires exact integration_root and branch strings",
      );
    }
    const overrides = parseJson(options.overrides_json, "--overrides-json", {});
    const route = options.mode
      ? decideMode({
          ...parseJson(options.facts_json, "--facts-json", {}),
          user_requested_mode: options.mode,
        })
      : decideMode(parseJson(options.facts_json, "--facts-json", null));
    const created = createTaskWorktree({
      integrationRoot: options.integration_root,
      taskId: options.id,
      branch: options.branch,
      baseRef: options.base_ref,
      initialize(taskRoot, lifecycle, creation) {
        const resolved = loadConfig({
          cwd: lifecycle.integration_root,
          homeDir: options.home,
          overrides,
          initProjectConfig: readInitProjectConfig(
            lifecycle.integration_root,
            creation,
          ),
        });
        const coordination = resolveCoordination(resolved.config, options.host);
        const mapping = { integrationRoot: lifecycle.integration_root };
        const projectContext = resolveProjectContext(
          resolved.config,
          taskRoot,
          mapping,
        );
        if (
          route.routing.contract_source_id &&
          !projectContext.contract_sources.some(
            (source) => source.id === route.routing.contract_source_id,
          )
        ) {
          throw new Error(
            `Routing names unconfigured contract source ${route.routing.contract_source_id}`,
          );
        }
        const cleanConsumer = resolveCleanConsumer(
          resolved.config,
          taskRoot,
          options.clean_consumer === true,
          mapping,
        );
        const workspace = captureWorkspaceBaseline({
          cwd: taskRoot,
          taskId: options.id,
        });
        return createTask({
          cwd: taskRoot,
          taskId: options.id,
          title: options.title,
          goal: options.goal,
          mode: route.mode,
          routing: { ...route.routing, direct_path: route.direct_path },
          reviewLimits: resolved.config.review_limits,
          coordination,
          projectContext,
          verification: { clean_consumer: cleanConsumer },
          workspace,
          lifecycle,
        });
      },
    });
    return {
      ...created.task,
      route,
      lifecycle: created.lifecycle,
      integration_root: created.integration_root,
      task_root: created.task_root,
      branch_ref: created.branch_ref,
      diagnostics: created.diagnostics,
    };
  }

  if (command === "inspect") {
    return readTask({ cwd, taskId: options.id, allowPendingBaseRefresh: true });
  }

  if (command === "resume") {
    return deriveTaskResume({ cwd, taskId: options.id });
  }

  if (command === "relocate-task-paths") {
    return relocateTaskPaths({
      cwd,
      request: parseDataArgument(options.request_json, "--request-json"),
    });
  }

  if (command === "refresh-base") {
    return refreshBase({
      cwd,
      taskId: options.id,
      request: parseDataArgument(options.request_json, "--request-json"),
    });
  }

  if (
    ["claim-attempt", "complete-attempt", "cancel-attempt"].includes(command)
  ) {
    const request = parseDataArgument(options.request_json, "--request-json");
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      throw new Error("--request-json must contain a JSON object");
    }
    if (command === "claim-attempt") {
      const allowed = new Set(["role", "provider", "access"]);
      const unsupported = Object.keys(request).filter(
        (key) => !allowed.has(key),
      );
      if (unsupported.length > 0) {
        throw new Error(
          `--request-json contains unsupported fields: ${unsupported.join(
            ", ",
          )}`,
        );
      }
      inspectWorkspace({ cwd, taskId: options.id });
      return claimAttempt({
        cwd,
        taskId: options.id,
        role: request.role,
        provider: request.provider,
        access: request.access,
      });
    }
    const allowed = new Set([
      "attempt_id",
      "attempt_fence",
      ...(command === "cancel-attempt"
        ? ["reason", "confirmed_stopped", "confirmed_not_launched"]
        : []),
    ]);
    const unsupported = Object.keys(request).filter((key) => !allowed.has(key));
    if (unsupported.length > 0) {
      throw new Error(
        `--request-json contains unsupported fields: ${unsupported.join(", ")}`,
      );
    }
    const mutation = {
      cwd,
      taskId: options.id,
      attemptId: request.attempt_id,
      fence: request.attempt_fence,
      reason: request.reason,
      confirmedStopped: request.confirmed_stopped,
      confirmedNotLaunched: request.confirmed_not_launched,
    };
    inspectWorkspace({ cwd, taskId: options.id });
    return command === "complete-attempt"
      ? completeAttempt(mutation)
      : cancelAttempt(mutation);
  }

  if (command === "record-uat") {
    const request = parseDataArgument(options.request_json, "--request-json");
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      throw new Error("--request-json must contain a JSON object");
    }
    const allowed = new Set(["outcome", "evidence"]);
    const unsupported = Object.keys(request).filter((key) => !allowed.has(key));
    if (unsupported.length > 0) {
      throw new Error(
        `--request-json contains unsupported fields: ${unsupported.join(", ")}`,
      );
    }
    inspectWorkspace({ cwd, taskId: options.id });
    return recordUat({
      cwd,
      taskId: options.id,
      outcome: request.outcome,
      evidence: request.evidence,
    });
  }

  if (command === "handoff") {
    const request = parseDataArgument(options.request_json, "--request-json");
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      throw new Error("--request-json must contain a JSON object");
    }
    const allowed = new Set(["authorized", "summary"]);
    const unsupported = Object.keys(request).filter((key) => !allowed.has(key));
    if (unsupported.length > 0) {
      throw new Error(
        `--request-json contains unsupported fields: ${unsupported.join(", ")}`,
      );
    }
    inspectWorkspace({ cwd, taskId: options.id });
    return authorizeHandoff({
      cwd,
      taskId: options.id,
      authorized: request.authorized,
      summary: request.summary,
    });
  }

  if (command === "deliver") {
    const request = parseDataArgument(options.request_json, "--request-json");
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      throw new Error("--request-json must contain a JSON object");
    }
    const allowed = new Set(["authorized", "applicable_actions", "target"]);
    const unsupported = Object.keys(request).filter((key) => !allowed.has(key));
    if (unsupported.length > 0) {
      throw new Error(
        `--request-json contains unsupported fields: ${unsupported.join(", ")}`,
      );
    }
    return deliverTask({
      cwd,
      taskId: options.id,
      authorized: request.authorized,
      applicableActions: request.applicable_actions,
      target: request.target,
    });
  }

  if (command === "abandon-task") {
    const request = parseDataArgument(options.request_json, "--request-json");
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      throw new Error("--request-json must contain a JSON object");
    }
    const allowed = new Set(["authorized", "reason"]);
    const unsupported = Object.keys(request).filter((key) => !allowed.has(key));
    if (unsupported.length > 0) {
      throw new Error(
        `--request-json contains unsupported fields: ${unsupported.join(", ")}`,
      );
    }
    return abandonTask({
      cwd,
      taskId: options.id,
      authorized: request.authorized,
      reason: request.reason,
    });
  }

  if (command === "inspect-workspace") {
    return inspectWorkspace({ cwd, taskId: options.id });
  }

  if (command === "cleanup-worktree") {
    const request = parseDataArgument(options.request_json, "--request-json");
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      throw new Error("--request-json must contain a JSON object");
    }
    const unsupported = Object.keys(request).filter(
      (key) => !["destructive", "preserve_ignored"].includes(key),
    );
    if (
      unsupported.length > 0 ||
      (request.destructive !== undefined &&
        typeof request.destructive !== "boolean") ||
      (request.preserve_ignored !== undefined &&
        (!Array.isArray(request.preserve_ignored) ||
          request.preserve_ignored.some((value) => typeof value !== "string")))
    ) {
      throw new Error(
        "cleanup-worktree accepts only an optional destructive boolean and preserve_ignored string array",
      );
    }
    return cleanupTaskWorktree({
      cwd,
      taskId: options.id,
      destructive: request.destructive === true,
      preserveIgnored: request.preserve_ignored,
    });
  }

  if (command === "recover-worktree-create") {
    return recoverTaskWorktreeCreate({
      cwd,
      integrationRoot: options.integration_root,
      taskId: options.id,
    });
  }

  if (command === "capture-review-scope") {
    return captureReviewScope({ cwd, taskId: options.id });
  }

  if (command === "capture-repair-anchor") {
    return captureRepairAnchor({ cwd, taskId: options.id });
  }

  if (command === "record-backend-evidence") {
    const request = parseDataArgument(options.request_json, "--request-json");
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      throw new Error("--request-json must contain a JSON object");
    }
    const allowed = new Set([
      "attempt_id",
      "attempt_fence",
      "role",
      "repository",
      "protocol",
    ]);
    const unsupported = Object.keys(request).filter((key) => !allowed.has(key));
    if (unsupported.length > 0) {
      throw new Error(
        `--request-json contains unsupported fields: ${unsupported.join(", ")}`,
      );
    }
    return recordBackendEvidence({
      cwd,
      taskId: options.id,
      attemptId: request.attempt_id,
      fence: request.attempt_fence,
      role: request.role,
      repository: request.repository,
      protocol: request.protocol,
    });
  }

  if (command === "begin-contract-evidence") {
    return beginContractEvidence({ cwd, taskId: options.id });
  }

  if (command === "record-contract-evidence") {
    const request = parseDataArgument(options.request_json, "--request-json");
    const allowed = new Set(["producer_attempt_id", "producer_attempt_fence"]);
    if (
      !request ||
      typeof request !== "object" ||
      Array.isArray(request) ||
      Object.keys(request).some((key) => !allowed.has(key))
    ) {
      throw new Error(
        "record-contract-evidence accepts only producer_attempt_id and producer_attempt_fence",
      );
    }
    return recordContractEvidence({
      cwd,
      taskId: options.id,
      producerAttemptId: request.producer_attempt_id,
      producerAttemptFence: request.producer_attempt_fence,
    });
  }

  if (command === "consume-contract-evidence") {
    const request = parseDataArgument(options.request_json, "--request-json");
    const allowed = new Set([
      "receipt_id",
      "attempt_id",
      "attempt_fence",
      "role",
    ]);
    if (
      !request ||
      typeof request !== "object" ||
      Array.isArray(request) ||
      Object.keys(request).some((key) => !allowed.has(key))
    ) {
      throw new Error("consume-contract-evidence contains unsupported fields");
    }
    const managedFields = [
      request.attempt_id,
      request.attempt_fence,
      request.role,
    ];
    if (
      managedFields.some((value) => value !== undefined) &&
      managedFields.some((value) => value === undefined)
    ) {
      throw new Error("attempt_id, attempt_fence, and role are all-or-none");
    }
    return consumeContractEvidence({
      cwd,
      taskId: options.id,
      receiptId: request.receipt_id,
      attemptId: request.attempt_id,
      attemptFence: request.attempt_fence,
      role: request.role,
    });
  }

  if (command === "begin-direct-review") {
    return beginDirectReview({ cwd, taskId: options.id });
  }

  if (command === "begin-verification") {
    const request = parseDataArgument(options.request_json, "--request-json");
    if (
      !request ||
      typeof request !== "object" ||
      Array.isArray(request) ||
      Object.keys(request).some((key) => key !== "checks")
    ) {
      throw new Error("begin-verification accepts only checks");
    }
    return beginVerification({
      cwd,
      taskId: options.id,
      checks: request.checks,
    });
  }

  if (command === "restart-verification") {
    return restartVerification({
      cwd,
      taskId: options.id,
      request: parseDataArgument(options.request_json, "--request-json"),
    });
  }

  if (command === "run-verification-check") {
    const request = parseDataArgument(options.request_json, "--request-json");
    if (
      !request ||
      typeof request !== "object" ||
      Array.isArray(request) ||
      Object.keys(request).some((key) => key !== "check_id")
    ) {
      throw new Error("run-verification-check accepts only check_id");
    }
    return runVerificationCheck({
      cwd,
      taskId: options.id,
      checkId: request.check_id,
    });
  }

  if (command === "mark-verification-not-applicable") {
    const request = parseDataArgument(options.request_json, "--request-json");
    const allowed = new Set(["check_id", "reason"]);
    if (
      !request ||
      typeof request !== "object" ||
      Array.isArray(request) ||
      Object.keys(request).some((key) => !allowed.has(key))
    ) {
      throw new Error(
        "mark-verification-not-applicable accepts only check_id and reason",
      );
    }
    return markVerificationNotApplicable({
      cwd,
      taskId: options.id,
      checkId: request.check_id,
      reason: request.reason,
    });
  }

  if (command === "finish-verification") {
    return finishVerification({ cwd, taskId: options.id });
  }

  if (command === "start-uat-server") {
    const request = parseDataArgument(options.request_json, "--request-json");
    const allowed = new Set(["command", "port"]);
    if (
      !request ||
      typeof request !== "object" ||
      Array.isArray(request) ||
      Object.keys(request).some((key) => !allowed.has(key))
    ) {
      throw new Error("start-uat-server accepts only command and port");
    }
    return startUatServer({
      cwd,
      taskId: options.id,
      command: request.command,
      port: request.port,
    });
  }

  if (command === "stop-uat-server") {
    const request = parseDataArgument(options.request_json, "--request-json");
    if (
      !request ||
      typeof request !== "object" ||
      Array.isArray(request) ||
      Object.keys(request).some((key) => key !== "ownership_token")
    ) {
      throw new Error("stop-uat-server accepts only ownership_token");
    }
    return stopUatServer({
      cwd,
      taskId: options.id,
      ownershipToken: request.ownership_token,
    });
  }

  if (command === "discover") {
    return discover({ cwd, id: options.id, kind: options.kind });
  }

  if (command === "transition") {
    if (["executing", "verifying", "ready"].includes(options.to)) {
      inspectWorkspace({ cwd, taskId: options.id });
    }
    return transitionTask({
      cwd,
      taskId: options.id,
      expectedStatus: options.from,
      nextStatus: options.to,
      enforceVerificationGate: true,
    });
  }

  if (command === "promote") {
    return promoteToManaged({ cwd, taskId: options.id });
  }

  if (command === "measure") {
    return measureTaskArtifacts({ cwd, taskId: options.id });
  }

  if (command === "verify-clean-consumer") {
    return runCleanConsumer({ cwd, taskId: options.id });
  }

  if (command === "pilot-summary") {
    return summarizePilot({ cwd });
  }

  if (command === "consume-review") {
    inspectWorkspace({ cwd, taskId: options.id });
    return consumeReview({
      cwd,
      taskId: options.id,
      kind: options.kind,
    });
  }

  if (command === "adjudicate-review") {
    const request = parseDataArgument(options.request_json, "--request-json");
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      throw new Error("--request-json must contain a JSON object");
    }
    const allowed = new Set(["kind", "ordinal", "input_scope", "blockers"]);
    const unsupported = Object.keys(request).filter((key) => !allowed.has(key));
    if (unsupported.length > 0) {
      throw new Error(
        `--request-json contains unsupported fields: ${unsupported.join(", ")}`,
      );
    }
    if (request.kind === "code") {
      readReviewScope({ cwd, taskId: options.id, ordinal: request.ordinal });
    }
    return recordReviewAdjudication({
      cwd,
      taskId: options.id,
      kind: request.kind,
      ordinal: request.ordinal,
      inputScope: request.input_scope,
      blockers: request.blockers,
    });
  }

  if (command === "replay-review-format") {
    const request = parseDataArgument(options.request_json, "--request-json");
    const fields = ["kind", "ordinal", "attempt_id", "attempt_fence"];
    if (
      !request ||
      typeof request !== "object" ||
      Array.isArray(request) ||
      Object.keys(request).length !== fields.length ||
      Object.keys(request).some((key) => !fields.includes(key))
    ) {
      throw new Error(
        "replay-review-format requires only kind, ordinal, attempt_id and attempt_fence",
      );
    }
    inspectWorkspace({ cwd, taskId: options.id });
    return replayReviewFormat({
      cwd,
      taskId: options.id,
      kind: request.kind,
      ordinal: request.ordinal,
      attemptId: request.attempt_id,
      fence: request.attempt_fence,
    });
  }

  if (command === "correct-review-format") {
    const request = parseDataArgument(options.request_json, "--request-json");
    if (
      !request ||
      typeof request !== "object" ||
      Array.isArray(request) ||
      Object.keys(request).some((key) => !["kind", "ordinal"].includes(key))
    ) {
      throw new Error("correct-review-format requires only kind and ordinal");
    }
    inspectWorkspace({ cwd, taskId: options.id });
    return correctReviewFormat({
      cwd,
      taskId: options.id,
      kind: request.kind,
      ordinal: request.ordinal,
    });
  }

  if (command === "record-review-result") {
    const request = parseDataArgument(options.request_json, "--request-json");
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      throw new Error("--request-json must contain a JSON object");
    }
    const allowed = new Set([
      "kind",
      "ordinal",
      "attempt_id",
      "attempt_fence",
      "response",
      "transport",
      "failure",
    ]);
    const unsupported = Object.keys(request).filter((key) => !allowed.has(key));
    if (unsupported.length > 0) {
      throw new Error(
        `--request-json contains unsupported fields: ${unsupported.join(", ")}`,
      );
    }
    if ((request.response === undefined) === (request.failure === undefined)) {
      throw new Error(
        "record-review-result requires exactly one of response or failure",
      );
    }
    if (
      request.failure !== undefined &&
      (!request.failure ||
        typeof request.failure !== "object" ||
        Array.isArray(request.failure) ||
        Object.keys(request.failure).some(
          (key) => !["error_code", "message"].includes(key),
        ))
    ) {
      throw new Error("failure must contain only error_code and message");
    }
    inspectWorkspace({ cwd, taskId: options.id });
    return recordReviewProviderResult({
      cwd,
      taskId: options.id,
      kind: request.kind,
      ordinal: request.ordinal,
      attemptId: request.attempt_id,
      fence: request.attempt_fence,
      response: request.response,
      transport: request.transport,
      failure:
        request.failure === undefined
          ? undefined
          : {
              errorCode: request.failure.error_code,
              message: request.failure.message,
            },
    });
  }

  if (command === "record-correction-failure") {
    return recordCorrectionFailure({
      cwd,
      taskId: options.id,
      request: parseDataArgument(options.request_json, "--request-json"),
    });
  }

  if (command === "begin-correction") {
    return beginCorrection({
      cwd,
      taskId: options.id,
      kind: options.kind,
    });
  }

  if (command === "finish-correction") {
    return finishCorrection({
      cwd,
      taskId: options.id,
      kind: options.kind,
    });
  }

  if (command === "raise-review-limit") {
    const request = parseDataArgument(options.request_json, "--request-json");
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      throw new Error("--request-json must contain a JSON object");
    }
    const allowed = new Set(["budget", "limit", "reason"]);
    const unsupported = Object.keys(request).filter((key) => !allowed.has(key));
    if (unsupported.length > 0) {
      throw new Error(
        `--request-json contains unsupported fields: ${unsupported.join(", ")}`,
      );
    }
    return raiseReviewLimit({
      cwd,
      taskId: options.id,
      budget: request.budget,
      limit: request.limit,
      reason: request.reason,
    });
  }

  if (command === "start-feature") {
    return startManagedFeature({
      cwd,
      taskId: options.id,
      request: parseDataArgument(options.request_json, "--request-json"),
    });
  }

  if (command === "reopen-managed") {
    const request = parseDataArgument(options.request_json, "--request-json");
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      throw new Error("--request-json must contain a JSON object");
    }
    const allowed = new Set(["source", "feedback", "kind"]);
    const unsupported = Object.keys(request).filter((key) => !allowed.has(key));
    if (unsupported.length > 0) {
      throw new Error(
        `--request-json contains unsupported fields: ${unsupported.join(", ")}`,
      );
    }
    if (request.kind !== undefined && request.kind !== "replan") {
      throw new Error("reopen-managed kind must be replan or omitted");
    }
    const restored = reopenArchivedTaskWorktree({
      cwd,
      taskId: options.id,
      reopen(taskRoot) {
        requireManagedWorkspace({ cwd: taskRoot, taskId: options.id });
        return reopenManagedForCorrection({
          cwd: taskRoot,
          taskId: options.id,
          ...request,
        });
      },
    });
    if (restored.restored) {
      return {
        ...restored.reopened,
        task_root: restored.task_root,
        restored: true,
      };
    }
    requireManagedWorkspace({ cwd: restored.task_root, taskId: options.id });
    return {
      ...reopenManagedForCorrection({
        cwd: restored.task_root,
        taskId: options.id,
        ...request,
      }),
      task_root: restored.task_root,
      restored: false,
    };
  }

  if (command === "block") {
    const request = parseDataArgument(options.request_json, "--request-json");
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      throw new Error("--request-json must contain a JSON object");
    }
    const allowed = new Set(["from", "cause"]);
    const unsupported = Object.keys(request).filter((key) => !allowed.has(key));
    if (unsupported.length > 0) {
      throw new Error(
        `--request-json contains unsupported fields: ${unsupported.join(", ")}`,
      );
    }
    return blockTask({
      cwd,
      taskId: options.id,
      expectedStatus: request.from,
      cause: request.cause,
    });
  }

  if (command === "block-provider") {
    const request = parseDataArgument(options.request_json, "--request-json");
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      throw new Error("--request-json must contain a JSON object");
    }
    const allowed = new Set([
      "role",
      "provider",
      "outcome",
      "error_code",
      "message",
      "attempt_id",
      "attempt_fence",
    ]);
    const unsupported = Object.keys(request).filter((key) => !allowed.has(key));
    if (unsupported.length > 0) {
      throw new Error(
        `--request-json contains unsupported fields: ${unsupported.join(", ")}`,
      );
    }
    return blockForProvider({
      cwd,
      taskId: options.id,
      role: request.role,
      provider: request.provider,
      outcome: request.outcome,
      errorCode: request.error_code,
      message: request.message,
      attemptId: request.attempt_id,
      fence: request.attempt_fence,
    });
  }

  if (command === "recover-provider") {
    const request =
      options.request_json === undefined
        ? {}
        : parseDataArgument(options.request_json, "--request-json");
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      throw new Error("--request-json must contain a JSON object");
    }
    const allowed = new Set([
      "attempt_id",
      "attempt_fence",
      "confirmed_stopped",
    ]);
    const unsupported = Object.keys(request).filter((key) => !allowed.has(key));
    if (unsupported.length > 0) {
      throw new Error(
        `--request-json contains unsupported fields: ${unsupported.join(", ")}`,
      );
    }
    return recoverProvider({
      cwd,
      taskId: options.id,
      attemptId: request.attempt_id,
      fence: request.attempt_fence,
      confirmedStopped: request.confirmed_stopped,
    });
  }

  if (command === "block-planning-decision") {
    const request = parseDataArgument(options.request_json, "--request-json");
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      throw new Error("--request-json must contain a JSON object");
    }
    const allowed = new Set([
      "attempt_id",
      "attempt_fence",
      "question",
      "evidence_gap",
    ]);
    const unsupported = Object.keys(request).filter((key) => !allowed.has(key));
    if (unsupported.length > 0) {
      throw new Error(
        `--request-json contains unsupported fields: ${unsupported.join(", ")}`,
      );
    }
    return blockForPlanningDecision({
      cwd,
      taskId: options.id,
      attemptId: request.attempt_id,
      fence: request.attempt_fence,
      question: request.question,
      evidenceGap: request.evidence_gap,
    });
  }

  if (command === "resolve-planning-decision") {
    const request = parseDataArgument(options.request_json, "--request-json");
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      throw new Error("--request-json must contain a JSON object");
    }
    const allowed = new Set(["question", "answer"]);
    const unsupported = Object.keys(request).filter((key) => !allowed.has(key));
    if (unsupported.length > 0) {
      throw new Error(
        `--request-json contains unsupported fields: ${unsupported.join(", ")}`,
      );
    }
    return resolvePlanningDecision({
      cwd,
      taskId: options.id,
      question: request.question,
      answer: request.answer,
    });
  }

  if (command === "project-init") {
    loadConfig({
      cwd,
      homeDir: options.home,
      overrides: parseJson(options.overrides_json, "--overrides-json", {}),
    });
    return createProject({
      cwd,
      definition: parseDataArgument(options.request_json, "--request-json"),
    });
  }

  if (command === "project-inspect") {
    return deriveProject({ cwd, projectId: options.id });
  }

  if (command === "project-next") {
    return selectNextTask({ cwd, projectId: options.id });
  }

  if (command === "project-resume") {
    return deriveProjectResume({ cwd, projectId: options.id });
  }

  if (command === "project-complete") {
    return completeProject({ cwd, projectId: options.id });
  }

  if (command === "project-abandon") {
    return abandonProject({ cwd, projectId: options.id });
  }

  throw new Error(usage());
}

if (require.main === module) {
  resolveStdinArguments(process.argv.slice(2))
    .then((argv) => run(argv))
    .then((result) => {
      console.log(
        typeof result === "string" ? result : JSON.stringify(result, null, 2),
      );
    })
    .catch((error) => {
      console.error(
        JSON.stringify(
          {
            error: error.code || "VNEXT_ERROR",
            message: error.message,
            ...(error.details ? { details: error.details } : {}),
          },
          null,
          2,
        ),
      );
      process.exitCode = 1;
    });
}

module.exports = { parseArguments, resolveStdinArguments, run, usage };
