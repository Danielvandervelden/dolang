#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { resolveAdminFeedbackConfig } = require("./config.cjs");
const { runGitRaw } = require("./workspace.cjs");
const { addItem, recordOccurrence } = require("./backlog.cjs");
const {
  BacklogError,
  ITEM_SCHEMA,
  PRIORITIES,
  SEVERITIES,
  TYPES,
  assertItemId,
  findDuplicates,
  itemById,
  makeObservation,
  publicItem,
  renderItem,
  resolveBacklogRoot,
  sha256,
  stableJson,
  withLockedStore,
} = require("./backlog-store.cjs");

const PACKAGE_URL = "git+https://github.com/Danielvandervelden/dolang.git";
const COMMANDS = ["status", "propose", "save"];
const HELP = `Usage: admin-feedback.cjs <status|propose|save> [--request-json <file|->]

Advisory do-lang issue feedback. Only global ~/.do/config.json may enable it:
{"admin_feedback":{"enabled":true,"repository":"/private/inbox","inbox_git_common_dir":"/private/inbox/.git"}}
Project settings, cwd, and command overrides cannot enable or retarget feedback.
The target must be a registered worktree with do-lang package/repository metadata.
Pin the normalized absolute authority.git_common_dir from backlog.cjs root in
the trusted private inbox. Public upstream origin or push URLs are refused.

status   Read opt-in and destination including destination.git_common_dir.
         No request and no writes.
propose  Read active/archive duplicates and prepare content; never save an item.
save     Save only an explicitly approved, unchanged proposal and digest.

propose JSON fields:
  id, title, problem, desired_outcome,
  type (bug|task|chore; actual issues only, never prospective features),
  severity (critical|high|medium|low|none), priority (critical|high|medium|low),
  reasoning: {"type":"why","severity":"why","priority":"why"},
  occurrence: {"source":{"project":"optional","task":"optional",
    "session":"optional","url":"optional","detail":"optional"},
    "observed_outcome":"actual evidence","actual_impact":"actual impact",
    "observed_at":"original ISO encounter time"},
  optional workflow_step (otherwise unavailable), optional context,
  optional action: {"kind":"create_distinct"} or
    {"kind":"record_occurrence","target_id":"exact-id"}.
Without action, returns backlog/candidates for semantic duplicate assessment.
With action, also returns proposal and digest. Inspect every plausible duplicate
including archived items before asking approval; lexical matching is not proof
of absence. Present the whole proposal content, destination, action, selected
item/status/count, and classifications with their reasoning.

save JSON: {"proposal":<exact returned proposal>,"approved":true,
            "presented_digest":"<digest shown with that proposal>"}.
Supply approved:true only after explicit user approval of this exact content
and action. Changed content/action/destination requires a fresh proposal and
approval. Enablement, silence, unrelated approvals and decline are not authority.
An occurrence never reopens, moves, reclassifies, or reprioritizes an item.
Retain the original proposal for an idempotent retry; do not rewrite incident
evidence/times. Keep declined/handled incidents in current conversation context.

--request-json <file|->  Authored JSON as data from a file or stdin; required for
                        propose/save only. No target or home override CLI flags.
-h, --help              Top-level and every subcommand help; no side effects.

Version comes only from install-manifest metadata tied to this installed script,
otherwise unavailable. Redact credentials, client code and full transcripts.
Failures return status:unavailable, mutated:false and are advisory: continue the
underlying task without lifecycle changes, automatic retry or recursive reports.
`;

function fail(code, message) {
  throw new BacklogError(code, message);
}
function exact(value, required, optional = []) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    required.some((key) => !Object.hasOwn(value, key)) ||
    Object.keys(value).some((key) => ![...required, ...optional].includes(key))
  )
    fail("INVALID_FEEDBACK", "Feedback has missing or unsupported fields");
}
function textValue(value, label) {
  if (typeof value !== "string" || !value.trim())
    fail("INVALID_FEEDBACK", `${label} requires concrete non-empty text`);
  return value.replace(/\r\n/g, "\n").trim();
}
function digest(value) {
  return sha256(stableJson(value));
}

function githubRepository(value) {
  const remote = value
    .trim()
    .replace(/^(?:[^/@:]+@)?(?:ssh\.)?github\.com:\/?/i, "ssh://github.com/");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(remote)) return null;
  const url = new URL(remote);
  if (!/^(?:ssh\.)?github\.com$/i.test(url.hostname)) return null;
  return decodeURIComponent(url.pathname)
    .toLowerCase()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
}

function checkOrigin(cwd) {
  const upstream = githubRepository(PACKAGE_URL);
  function check(urls) {
    if (urls.some((url) => githubRepository(url) === upstream))
      fail("INVALID_DESTINATION", "Feedback origin points to public do-lang");
  }
  // Inspect literal entries as well as Git's insteadOf and pushInsteadOf results.
  for (const key of ["remote.origin.url", "remote.origin.pushurl"]) {
    const result = runGitRaw(cwd, ["config", "--null", "--get-all", key], {
      allowFailure: true,
    });
    if (result.status === 1 && !result.stderr) continue;
    if (result.status !== 0)
      fail("INVALID_DESTINATION", "Cannot verify feedback origin");
    check(result.stdout.split("\0"));
  }
  const remotes = runGitRaw(cwd, ["remote"]).stdout.split("\n");
  if (!remotes.includes("origin")) return;
  for (const flags of [[], ["--push"]]) {
    const args = ["remote", "get-url", ...flags, "--all", "origin"];
    check(runGitRaw(cwd, args).stdout.split("\n"));
  }
}

/** Prove the explicitly configured worktree and physical shared authority. */
function destination(options) {
  const config = resolveAdminFeedbackConfig(options);
  if (config.status !== "enabled") return config;
  const authority = resolveBacklogRoot(config.repository);
  if (authority.git_common_dir !== config.inbox_git_common_dir)
    fail(
      "INVALID_DESTINATION",
      "Destination does not match admin_feedback.inbox_git_common_dir",
    );
  if (path.resolve(config.repository) !== authority.worktree_root)
    fail(
      "INVALID_DESTINATION",
      "Feedback repository must name the worktree root",
    );
  const packagePath = path.join(authority.worktree_root, "package.json");
  const stat = fs.lstatSync(packagePath);
  if (!stat.isFile() || stat.isSymbolicLink())
    fail(
      "INVALID_DESTINATION",
      "Destination package metadata must be a regular file",
    );
  const metadata = JSON.parse(fs.readFileSync(packagePath, "utf8"));
  if (
    metadata.name !== "do-lang" ||
    metadata.repository?.type !== "git" ||
    metadata.repository?.url !== PACKAGE_URL
  )
    fail(
      "INVALID_DESTINATION",
      "Destination is not the configured do-lang repository",
    );
  checkOrigin(authority.worktree_root);
  const common = fs.statSync(authority.git_common_dir);
  return {
    status: "enabled",
    destination: {
      configured_path: config.repository,
      ...authority,
      git_common_identity: { dev: String(common.dev), ino: String(common.ino) },
    },
  };
}

/** Report a version only when manifest ownership matches this running script. */
function installedVersion(options = {}) {
  try {
    const home = fs.realpathSync(options.homeDir || os.homedir());
    const script = fs.realpathSync(__filename);
    const relative = path.relative(home, script).split(path.sep).join("/");
    if (
      ![
        ".claude/commands/do/scripts/admin-feedback.cjs",
        ".codex/skills/do/scripts/admin-feedback.cjs",
      ].includes(relative)
    )
      return "unavailable";
    const manifestPath = path.join(home, ".do/install-manifest.json");
    const stat = fs.lstatSync(manifestPath);
    if (!stat.isFile() || stat.isSymbolicLink()) return "unavailable";
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    if (
      manifest.schema !== "do.install-manifest.v1" ||
      manifest.generation !== "vnext" ||
      typeof manifest.package_version !== "string" ||
      !manifest.package_version.trim() ||
      !Array.isArray(manifest.installed_files)
    )
      return "unavailable";
    const entries = manifest.installed_files.filter(
      (entry) => entry.path === relative,
    );
    return entries.length === 1 &&
      entries[0].sha256 === sha256(fs.readFileSync(script))
      ? manifest.package_version
      : "unavailable";
  } catch {
    return "unavailable";
  }
}

function validateAction(action) {
  exact(action, ["kind"], ["target_id"]);
  if (action.kind === "create_distinct" && !Object.hasOwn(action, "target_id"))
    return;
  if (action.kind === "record_occurrence") {
    assertItemId(action.target_id);
    return;
  }
  fail(
    "INVALID_FEEDBACK",
    "Choose creation as distinct or one exact occurrence target",
  );
}

function validateContent(content) {
  exact(content, [
    "id",
    "title",
    "problem",
    "desired_outcome",
    "type",
    "severity",
    "priority",
    "context",
    "occurrence",
  ]);
  assertItemId(content.id);
  if (
    !TYPES.has(content.type) ||
    content.type === "feature" ||
    !SEVERITIES.has(content.severity) ||
    !PRIORITIES.has(content.priority)
  )
    fail("INVALID_FEEDBACK", "Invalid issues-only classification");
  const occurrence = makeObservation(content.occurrence);
  renderItem({
    ...content,
    schema: ITEM_SCHEMA,
    status: "open",
    task_claim: null,
    created_at: occurrence.observed_at,
    updated_at: occurrence.observed_at,
    relationships: { blocked_by: [], blocks: [], related: [] },
    occurrences: [occurrence],
  });
  return occurrence;
}

function prepareContent(request, options) {
  exact(
    request,
    [
      "id",
      "title",
      "problem",
      "desired_outcome",
      "type",
      "severity",
      "priority",
      "reasoning",
      "occurrence",
    ],
    ["workflow_step", "context", "action"],
  );
  exact(request.reasoning, ["type", "severity", "priority"]);
  const reasoning = ["type", "severity", "priority"]
    .map(
      (axis) =>
        `${axis}: ${textValue(request.reasoning[axis], `${axis} reasoning`)}`,
    )
    .join("; ");
  const original = makeObservation(request.occurrence);
  const version = installedVersion(options);
  const step =
    request.workflow_step === undefined
      ? "unavailable"
      : textValue(request.workflow_step, "workflow_step");
  const content = {
    id: request.id,
    title: textValue(request.title, "title"),
    problem: textValue(request.problem, "problem"),
    desired_outcome: textValue(request.desired_outcome, "desired_outcome"),
    type: request.type,
    severity: request.severity,
    priority: request.priority,
    context: [
      request.context && textValue(request.context, "context"),
      `Classification reasoning — ${reasoning}`,
    ]
      .filter(Boolean)
      .join("\n\n"),
    occurrence: {
      source: {
        ...original.source,
        detail: [
          original.source.detail,
          `Workflow step: ${step}; installed do-lang version: ${version}`,
        ]
          .filter(Boolean)
          .join("; "),
      },
      observed_outcome: original.observed_outcome,
      actual_impact: original.actual_impact,
      observed_at: original.observed_at,
    },
  };
  validateContent(content);
  return content;
}

function propose(options, request, resolved) {
  const content = prepareContent(request, options);
  if (request.action) validateAction(request.action);
  return withLockedStore(
    { ...options, cwd: resolved.destination.worktree_root },
    ({ store }) => {
      const backlog = store.items.map(publicItem);
      const matches = findDuplicates(store, content);
      const candidates = Object.fromEntries(
        Object.entries(matches).map(([kind, entries]) => [
          kind,
          entries.map((entry) => ({
            ...entry,
            item: publicItem(itemById(store, entry.id)),
          })),
        ]),
      );
      let proposal = null;
      if (request.action) {
        const target =
          request.action.kind === "record_occurrence"
            ? publicItem(itemById(store, request.action.target_id))
            : null;
        if (!target && store.items.some((item) => item.id === content.id))
          fail(
            "ITEM_EXISTS",
            "Creation ID already exists; choose an exact action",
          );
        proposal = {
          schema: "do.admin-feedback-proposal.v1",
          destination: resolved.destination,
          content,
          action: request.action,
          target,
        };
      }
      return {
        status: "proposed",
        mutated: false,
        backlog,
        candidates,
        proposal,
        digest: proposal ? digest(proposal) : null,
      };
    },
  );
}

function unchanged(item, action) {
  return { mutated: false, action, item: publicItem(item) };
}

function save(options, request, resolved) {
  exact(request, ["proposal", "approved", "presented_digest"]);
  if (request.approved !== true)
    fail(
      "APPROVAL_REQUIRED",
      "Explicit approval of this exact proposal is required",
    );
  const proposal = request.proposal;
  exact(proposal, ["schema", "destination", "content", "action", "target"]);
  if (
    proposal.schema !== "do.admin-feedback-proposal.v1" ||
    digest(proposal) !== request.presented_digest
  )
    fail(
      "PROPOSAL_CHANGED",
      "Presented proposal digest does not match; ask for fresh approval",
    );
  if (digest(resolved.destination) !== digest(proposal.destination))
    fail(
      "DESTINATION_CHANGED",
      "Configured feedback destination changed; ask for fresh approval",
    );
  validateAction(proposal.action);
  const occurrence = validateContent(proposal.content);
  const create = proposal.action.kind === "create_distinct";
  if (
    (create && proposal.target !== null) ||
    (!create && proposal.target?.id !== proposal.action.target_id)
  )
    fail("INVALID_FEEDBACK", "Proposal target does not match its action");
  const precondition = ({ authority, store }) => {
    const current = destination(options);
    if (
      current.status !== "enabled" ||
      digest(current.destination) !== digest(proposal.destination) ||
      authority.root !== proposal.destination.root
    )
      fail(
        "DESTINATION_CHANGED",
        "Feedback destination changed before the locked save",
      );
    const id = create ? proposal.content.id : proposal.action.target_id;
    const item = store.items.find((entry) => entry.id === id);
    if (create) {
      if (!item) return;
      const fields = [
        "id",
        "title",
        "problem",
        "desired_outcome",
        "type",
        "severity",
        "priority",
        "context",
      ];
      if (
        fields.every(
          (key) => stableJson(item[key]) === stableJson(proposal.content[key]),
        ) &&
        item.status === "open" &&
        item.location === "active" &&
        item.task_claim === null &&
        item.created_at === item.updated_at &&
        digest(item.relationships) ===
          digest({ blocked_by: [], blocks: [], related: [] }) &&
        item.occurrences.length === 1 &&
        item.occurrences.some((entry) => entry.identity === occurrence.identity)
      )
        return unchanged(item, "creation_unchanged");
      fail("ITEM_EXISTS", "Creation ID now belongs to different content");
    }
    if (!item) fail("TARGET_CHANGED", "Selected item is no longer available");
    const currentItem = publicItem(item);
    // A retry may differ only by this save's observation and updated timestamp.
    const prior = proposal.target;
    const expected = {
      ...prior,
      occurrences: [...prior.occurrences, occurrence],
      occurrence_count: prior.occurrence_count + 1,
      updated_at: currentItem.updated_at,
    };
    if (digest(currentItem) === digest(prior)) return;
    if (
      !prior.occurrences.some(
        (entry) => entry.identity === occurrence.identity,
      ) &&
      digest(currentItem) === digest(expected)
    )
      return unchanged(item, "occurrence_unchanged");
    fail(
      "TARGET_CHANGED",
      "Selected item changed; prepare and approve a fresh proposal",
    );
  };
  const mutationOptions = {
    ...options,
    cwd: resolved.destination.worktree_root,
    precondition,
  };
  const result = create
    ? addItem(mutationOptions, {
        ...proposal.content,
        resolution: { action: "create_distinct" },
      })
    : recordOccurrence(mutationOptions, {
        id: proposal.action.target_id,
        occurrence: proposal.content.occurrence,
      });
  return { status: "saved", ...result };
}

/** Advisory entry point: never accesses or transitions source task state. */
function execute(options, request = null) {
  try {
    const resolved = destination(options);
    if (resolved.status !== "enabled" || options.command === "status")
      return { mutated: false, ...resolved };
    if (options.command === "propose")
      return propose(options, request, resolved);
    if (options.command === "save") return save(options, request, resolved);
    fail("USAGE", "Unknown feedback command");
  } catch (error) {
    return {
      status: "unavailable",
      mutated: false,
      error: error.code || "FEEDBACK_UNAVAILABLE",
      reason:
        error instanceof BacklogError
          ? error.message
          : "Feedback configuration, target or request is unavailable",
    };
  }
}

function main(argv = process.argv.slice(2), io = process) {
  if (!argv.length || argv.some((arg) => ["--help", "-h"].includes(arg))) {
    io.stdout.write(HELP);
    return 0;
  }
  const command = argv[0];
  if (
    !COMMANDS.includes(command) ||
    (command === "status"
      ? argv.length !== 1
      : argv.length !== 3 || argv[1] !== "--request-json")
  ) {
    io.stderr.write(HELP);
    return 2;
  }
  let result;
  try {
    const request =
      command === "status"
        ? null
        : JSON.parse(
            fs.readFileSync(
              argv[2] === "-" ? (io.stdin?.fd ?? 0) : path.resolve(argv[2]),
              "utf8",
            ),
          );
    result = execute({ command }, request);
  } catch {
    result = {
      status: "unavailable",
      mutated: false,
      error: "INVALID_REQUEST",
      reason: "Cannot read feedback JSON request",
    };
  }
  io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return 0;
}

if (require.main === module) process.exitCode = main();
module.exports = { COMMANDS, HELP, execute, installedVersion, main };
