"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");
const { SUPPORTED_BACKEND_PROTOCOL } = require("./config.cjs");

const {
  TASK_WORKTREE_ARCHIVE_MANIFEST_SCHEMA,
  TASK_WORKTREE_CLEANUP_SCHEMA,
  TASK_WORKTREE_LIFECYCLE_SCHEMA,
  VNextTaskStateError,
  acquireTaskStateLock,
  assertFeatureScopeInstalled,
  baseRefreshRef,
  executionAnchorRef,
  needsBaseRefreshReview,
  persistTaskState,
  readTask,
  repairArtifactIdentity,
  revisionArtifactIdentity,
  validateRefreshInvalidation,
  validateState,
  validateStoredState,
  writeLockedTaskState,
} = require("./task-state.cjs");

const BASELINE_SCHEMA = "do.workspace-baseline.vnext.v1";
const BACKEND_FETCH_TIMEOUT_MS = 30_000;
const BACKEND_OPEN_PRS_TIMEOUT_MS = 30_000;
const DELIVERY_REMOTE_TIMEOUT_MS = 30_000;
const DELIVERY_PULL_REQUEST_TIMEOUT_MS = 30_000;
const TASK_ARCHIVES_DIRECTORY = "task-archives";
const TASK_ARCHIVES_EXCLUDE_PATTERN = "/.do/task-archives/";
const CREATE_RECOVERY_SCHEMA = "do.worktree-create-recovery.vnext.v1";
const TERMINAL_TASK_STATUSES = new Set(["delivered", "abandoned"]);
const TASK_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DISPOSABLE_IGNORED_DIRECTORIES = new Set([
  ".docusaurus",
  ".mypy_cache",
  ".next",
  ".nuxt",
  ".pytest_cache",
  ".ruff_cache",
  ".svelte-kit",
  ".turbo",
  ".vite",
  "__pycache__",
  "build",
  "cdk.out",
  "coverage",
  "dist",
  "node_modules",
  "out",
]);
const GIT_OPERATION_MARKERS = Object.freeze([
  ["MERGE_HEAD", "merge"],
  ["rebase-merge", "rebase"],
  ["rebase-apply", "rebase"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"],
  ["BISECT_START", "bisect"],
]);

class VNextWorkspaceError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "VNextWorkspaceError";
    this.code = code;
    this.details = details;
  }
}

function gitOutputTail(output, filePath) {
  const limit = 512;
  if (!filePath) return (output || "").slice(-limit).toString().trim();
  const fd = fs.openSync(filePath, "r");
  try {
    const { size } = fs.fstatSync(fd);
    const tail = Buffer.alloc(Math.min(size, limit));
    let offset = 0;
    while (offset < tail.length) {
      const count = fs.readSync(
        fd,
        tail,
        offset,
        tail.length - offset,
        size - tail.length + offset,
      );
      if (!count) break;
      offset += count;
    }
    return tail.toString("utf8", 0, offset).trim();
  } finally {
    fs.closeSync(fd);
  }
}

function gitFailure(cwd, args, result, stdoutPath, stderrPath) {
  // Leave room for JSON escaping and the repeated path in the CLI response.
  const location = cwd.slice(-192);
  return new VNextWorkspaceError(
    "WORKSPACE_GIT_FAILED",
    `Git could not verify ${location}`,
    {
      path: location,
      operation: args.join(" ").slice(0, 256),
      cause:
        gitOutputTail(result.stderr, stderrPath) ||
        gitOutputTail(result.stdout, stdoutPath) ||
        "git failed",
      status: result.status,
      error_code: result.error?.code,
      signal: result.signal,
    },
  );
}

function runGitRaw(cwd, args, options = {}) {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: options.encoding === undefined ? "utf8" : options.encoding,
    env: { ...(options.replaceEnv ? {} : process.env), ...(options.env || {}) },
    input: options.input,
    maxBuffer: options.maxBuffer || 64 * 1024 * 1024,
  });
  if ((result.error || result.status !== 0) && !options.allowFailure) {
    throw gitFailure(cwd, args, result);
  }
  return result;
}

function runGit(cwd, args, options = {}) {
  return runGitRaw(cwd, args, options).stdout;
}

function canonicalExistingDirectory(value, code = "WORKSPACE_PATH_MISSING") {
  const resolved = path.resolve(value || "");
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (error) {
    if (error && error.code === "ENOENT") {
      throw new VNextWorkspaceError(
        code,
        `Workspace path does not exist: ${resolved}`,
        {
          path: resolved,
        },
      );
    }
    throw error;
  }
  if (!stat.isDirectory()) {
    throw new VNextWorkspaceError(
      "WORKSPACE_NOT_DIRECTORY",
      `Workspace path is not a directory: ${resolved}`,
      { path: resolved },
    );
  }
  return fs.realpathSync(resolved);
}

function absoluteGitPath(workspacePath, args) {
  const output = runGit(workspacePath, args).trim();
  const resolved = path.isAbsolute(output)
    ? output
    : path.resolve(workspacePath, output);
  return fs.realpathSync(resolved);
}

function repositoryIdentity(workspacePath) {
  return absoluteGitPath(workspacePath, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
}

function worktreeGitDirectory(workspacePath) {
  return absoluteGitPath(workspacePath, [
    "rev-parse",
    "--path-format=absolute",
    "--git-dir",
  ]);
}

function worktreeRoot(workspacePath) {
  const output = runGit(workspacePath, ["rev-parse", "--show-toplevel"]).trim();
  return canonicalExistingDirectory(output);
}

function parseWorktreePaths(output) {
  return output
    .split("\0")
    .filter((field) => field.startsWith("worktree "))
    .map((field) => field.slice("worktree ".length));
}

function parseWorktreeRegistrations(output) {
  const fields = String(output).split("\0");
  const records = [];
  let current = null;
  for (const field of fields) {
    if (field.startsWith("worktree ")) {
      if (current) records.push(current);
      current = {
        path: field.slice("worktree ".length),
        head: null,
        branch_ref: null,
        bare: false,
        detached: false,
        prunable: false,
      };
      continue;
    }
    if (!current || field === "") continue;
    if (field.startsWith("HEAD ")) current.head = field.slice(5);
    else if (field.startsWith("branch ")) current.branch_ref = field.slice(7);
    else if (field === "bare") current.bare = true;
    else if (field === "detached") current.detached = true;
    else if (field.startsWith("prunable")) current.prunable = true;
  }
  if (current) records.push(current);
  return records;
}

function taskArchivePath(integrationRoot, taskId) {
  return path.join(integrationRoot, ".do", TASK_ARCHIVES_DIRECTORY, taskId);
}

function createRecoveryPath(repository, taskId) {
  return path.join(
    repository,
    "do-lang",
    "worktree-create",
    "v1",
    `${taskId}.json`,
  );
}

function readJsonArtifact(filePath) {
  try {
    return {
      value: JSON.parse(fs.readFileSync(filePath, "utf8")),
      error: null,
    };
  } catch (error) {
    return { value: null, error };
  }
}

function readArchivedTask(directory, taskId) {
  const statePath = path.join(directory, "state.json");
  const parsed = readJsonArtifact(statePath);
  if (parsed.error) {
    throw new VNextTaskStateError(
      parsed.error.code === "ENOENT" ? "TASK_NOT_FOUND" : "INVALID_TASK_STATE",
      `Archived task state is unreadable for ${taskId}`,
    );
  }
  return {
    directory,
    state: validateStoredState(parsed.value, taskId),
    archived: true,
  };
}

function scanTaskContainer(root, container, location, inspectEntry) {
  if (!fs.existsSync(container)) return [];
  return fs
    .readdirSync(container, { withFileTypes: true })
    .filter(
      (entry) =>
        !entry.name.startsWith(".") &&
        (entry.isDirectory() || (inspectEntry && entry.isSymbolicLink())),
    )
    .map((entry) => {
      const id = entry.name;
      const directory = path.join(container, id);
      const statePath = path.join(directory, "state.json");
      if (inspectEntry)
        return inspectEntry({ id, root, directory, statePath, location });
      const parsed = readJsonArtifact(statePath);
      try {
        const task =
          location === "archive"
            ? readArchivedTask(directory, id)
            : readTask({
                cwd: root,
                taskId: id,
                allowPendingBaseRefresh: true,
              });
        return {
          id,
          root,
          directory,
          state_path: statePath,
          location,
          parsed_state: parsed.value,
          task,
          status: "readable",
          authority_path:
            location === "archive" ? task.state.cleanup.archive_path : null,
        };
      } catch (error) {
        return {
          id,
          root,
          directory,
          state_path: statePath,
          location,
          parsed_state: parsed.value,
          task: null,
          status: "invalid",
          error: {
            code: error.code || "TASK_EVIDENCE_UNAVAILABLE",
            message: error.message,
          },
        };
      }
    });
}

function resolveProjectConfigContext(cwd) {
  const localRoot = path.resolve(cwd);
  const physicalRoot = canonicalListedPath(localRoot);
  const claims = scanTaskContainer(
    localRoot,
    path.join(localRoot, ".do", "tasks"),
    "live",
  ).filter((artifact) =>
    identityClaimsFromInvalidState(artifact.parsed_state).some(
      ({ field, value }) => {
        if (
          !["lifecycle.task_root", "workspace.path"].includes(field) ||
          !path.isAbsolute(value)
        )
          return false;
        if (path.resolve(value) === physicalRoot) return true;
        try {
          return canonicalListedPath(value) === physicalRoot;
        } catch {
          // An inaccessible path elsewhere cannot claim this checkout.
          return false;
        }
      },
    ),
  );
  const owners = [];
  for (const artifact of claims) {
    // Re-read matching evidence so invalid ownership cannot become a local fallback.
    const { state } = readTask({ cwd: localRoot, taskId: artifact.id });
    if (state.lifecycle && state.cleanup?.status !== "completed") {
      owners.push(state);
    }
  }
  if (owners.length > 1) {
    throw new VNextWorkspaceError(
      "WORKSPACE_AMBIGUOUS",
      "Multiple lifecycle tasks claim the project configuration workspace",
      { path: physicalRoot, task_ids: owners.map((state) => state.task_id) },
    );
  }
  if (owners.length === 0) return { root: localRoot, coordination: null };
  const owner = owners[0];
  verifyBoundWorkspace(physicalRoot, owner.workspace);
  return {
    root: resolveRegisteredWorkspace(
      physicalRoot,
      owner.lifecycle.integration_root,
    ).path,
    coordination: owner.coordination,
  };
}

function resolveProjectConfigRoot(cwd) {
  return resolveProjectConfigContext(cwd).root;
}

function inventoryRepositoryTasks(options = {}) {
  const selected = canonicalExistingDirectory(options.cwd || process.cwd());
  let repository;
  try {
    repository = repositoryIdentity(selected);
  } catch (error) {
    if (error.code !== "WORKSPACE_GIT_FAILED") throw error;
    const artifacts = scanTaskContainer(
      selected,
      path.join(selected, ".do", "tasks"),
      "live",
    );
    return {
      repository: null,
      selected_root: selected,
      registrations: [],
      artifacts,
      diagnostics: artifacts
        .filter((artifact) => artifact.status === "invalid")
        .map((artifact) => ({
          kind: "task",
          id: artifact.id,
          path: artifact.state_path,
          ...artifact.error,
        })),
      compatibility_non_git: true,
    };
  }
  const registrations = parseWorktreeRegistrations(
    runGit(selected, ["worktree", "list", "--porcelain", "-z"]),
  ).map((record) => {
    const listedPath = canonicalListedPath(record.path);
    let identity = null;
    let error = null;
    try {
      identity = resolveWorkspaceIdentity(selected, listedPath);
    } catch (cause) {
      error = {
        code: cause.code || "WORKTREE_REGISTRATION_INVALID",
        message: cause.message,
      };
    }
    return { ...record, path: listedPath, identity, error };
  });
  const artifacts = [];
  for (const registration of registrations) {
    if (!fs.existsSync(registration.path)) continue;
    artifacts.push(
      ...scanTaskContainer(
        registration.path,
        path.join(registration.path, ".do", "tasks"),
        "live",
      ),
      ...scanTaskContainer(
        registration.path,
        path.join(registration.path, ".do", TASK_ARCHIVES_DIRECTORY),
        "archive",
      ),
    );
  }
  const physicalArtifacts = Array.from(
    new Map(
      artifacts.map((artifact) => [artifact.directory, artifact]),
    ).values(),
  );
  const authoritativeArchives = new Set(
    physicalArtifacts
      .filter(
        (artifact) =>
          artifact.location === "archive" &&
          artifact.status === "readable" &&
          artifact.directory === artifact.authority_path,
      )
      .map((artifact) => artifact.directory),
  );
  const uniqueArtifacts = physicalArtifacts.flatMap((artifact) => {
    if (
      artifact.location !== "archive" ||
      artifact.status !== "readable" ||
      artifact.directory === artifact.authority_path
    ) {
      return [artifact];
    }
    if (authoritativeArchives.has(artifact.authority_path)) return [];
    return [
      {
        ...artifact,
        task: null,
        status: "invalid",
        error: {
          code: "TASK_ARCHIVE_NON_AUTHORITATIVE",
          message: `Task archive replica has no readable authority at ${artifact.authority_path}. After a move, preview relocate-task-paths from the integration root.`,
        },
      },
    ];
  });
  const byId = new Map();
  for (const artifact of uniqueArtifacts) {
    const entries = byId.get(artifact.id) || [];
    entries.push(artifact);
    byId.set(artifact.id, entries);
  }
  const diagnostics = [
    ...registrations
      .filter((registration) => registration.error)
      .map((registration) => ({
        kind: "registration",
        path: registration.path,
        ...registration.error,
      })),
    ...uniqueArtifacts
      .filter((artifact) => artifact.status === "invalid")
      .map((artifact) => ({
        kind: "task",
        id: artifact.id,
        path: artifact.state_path,
        ...artifact.error,
      })),
    ...Array.from(byId.entries())
      .filter(([, entries]) => entries.length > 1)
      .map(([id, entries]) => ({
        kind: "duplicate",
        id,
        code: "TASK_ID_AMBIGUOUS",
        message: `Task ${id} exists in more than one repository location`,
        paths: entries.map((entry) => entry.directory).sort(),
      })),
  ];
  return {
    repository,
    selected_root: selected,
    registrations,
    artifacts: uniqueArtifacts,
    diagnostics,
  };
}

function resolveRepositoryTask(options) {
  const inventory =
    options.inventory || inventoryRepositoryTasks({ cwd: options.cwd });
  const matches = inventory.artifacts.filter(
    (artifact) => artifact.id === options.taskId,
  );
  if (matches.length === 0) {
    throw new VNextWorkspaceError(
      "TASK_NOT_FOUND",
      `No repository task state found for ${options.taskId}`,
      { task_id: options.taskId, diagnostics: inventory.diagnostics },
    );
  }
  if (matches.length !== 1 || matches[0].status !== "readable") {
    const singleInvalid = matches.length === 1 ? matches[0].error : null;
    throw new VNextWorkspaceError(
      singleInvalid?.code || "TASK_ID_AMBIGUOUS",
      singleInvalid?.message ||
        `Repository task ${options.taskId} is invalid or ambiguous`,
      {
        task_id: options.taskId,
        artifacts: matches.map((entry) => entry.state_path),
        diagnostics: inventory.diagnostics,
      },
    );
  }
  const artifact = matches[0];
  const requestedRoot = path.resolve(options.cwd || process.cwd());
  const preserveRequestedAlias =
    artifact.location === "live" &&
    fs.existsSync(requestedRoot) &&
    fs.realpathSync(requestedRoot) === artifact.root;
  const root = preserveRequestedAlias ? requestedRoot : artifact.root;
  const task = preserveRequestedAlias
    ? {
        ...artifact.task,
        directory: path.join(root, ".do", "tasks", options.taskId),
      }
    : artifact.task;
  return {
    ...task,
    root,
    location: artifact.location,
    inventory,
  };
}

const RELOCATION_READ = {
  env: {
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
  },
};

function withinRoot(root, value) {
  const relative = path.relative(root, value);
  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function relocationError(message, details) {
  throw new VNextWorkspaceError("TASK_RELOCATION_UNPROVEN", message, details);
}

const RELOCATION_REPAIR_HINT =
  "Run git worktree repair for the moved worktree, then preview again.";
const RELOCATION_HINTS = {
  TASK_RELOCATION_REGISTRATION: RELOCATION_REPAIR_HINT,
  TASK_RELOCATION_BUSY:
    "Finish or resolve the pending operation, then preview again.",
  TASK_RELOCATION_CURRENT: "No relocation is needed for this record.",
  TASK_RELOCATION_NOT_BOUND:
    "Preview again with the from prefix this record is bound to.",
  TASK_RELOCATION_PRE_LIFECYCLE:
    "Relocation rewrites only lifecycle-created task worktrees and archives.",
};

// A record that cannot be proven or safely mapped stays unchanged and is
// reported with its code, reason and hint while the rest of the batch proceeds.
function relocationSkip(subject, error) {
  const { hint, ...details } = error.details || {};
  return {
    ...details,
    ...subject,
    code: error.code || "INVALID_TASK_STATE",
    reason: error.message,
    hint:
      hint ||
      RELOCATION_HINTS[error.code] ||
      "Resolve the reason, then preview again.",
  };
}

function relocationCurrent() {
  return new VNextWorkspaceError(
    "TASK_RELOCATION_CURRENT",
    "The record is already bound to the current integration root",
  );
}

// Map the deterministic sibling layout `<parent>/<name>-<id>` alongside the
// nested layout under the integration root.
function siblingTaskRoot(base, id) {
  return path.join(path.dirname(base), `${path.basename(base)}-${id}`);
}

function siblingTaskId(base, checkout) {
  const prefix = `${path.basename(base)}-`;
  const name = path.basename(checkout);
  const id = name.slice(prefix.length);
  return path.dirname(checkout) === path.dirname(base) &&
    name.startsWith(prefix) &&
    TASK_ID_PATTERN.test(id)
    ? id
    : null;
}

// Accept a recorded head that the branch tip still contains, as cleanup does.
function relocationDescends(root, ancestor, tip) {
  if (ancestor === tip) return true;
  if (![ancestor, tip].every((value) => /^[0-9a-f]{40,64}$/.test(value)))
    return false;
  return (
    runGitRaw(root, ["merge-base", "--is-ancestor", ancestor, tip], {
      ...RELOCATION_READ,
      allowFailure: true,
    }).status === 0
  );
}

// Enumerate operational locators separately from immutable observations. A
// record already moved in a partial apply must never have a prefix mapped twice.
function projectTaskPaths(record, former, root) {
  const { state, location, replica } = record;
  const next = structuredClone(state);
  const changes = [];
  const unchanged = [];
  const original = state.lifecycle?.integration_root === former;
  const prefixes = [[former, root]];
  // Only a sibling-layout task owns its deterministic sibling path; a nested
  // task's external path that happens to match it stays unchanged.
  const sibling = siblingTaskRoot(former, state.task_id);
  if (state.lifecycle?.task_root === sibling)
    prefixes.push([sibling, siblingTaskRoot(root, state.task_id)]);
  function slot(object, key, field, reason) {
    const value = object?.[key];
    if (typeof value !== "string" || !path.isAbsolute(value)) return;
    const prefix = prefixes.find(([old]) => withinRoot(old, value));
    if (replica) reason = "archive replica";
    else if (!reason && !prefix) reason = "outside former integration root";
    else if (!reason && (!original || former === root))
      reason = "binding already current or unrelated";
    if (reason) {
      unchanged.push({ field, value, reason });
      return;
    }
    const mapped = path.join(prefix[1], path.relative(prefix[0], value));
    changes.push({ field, old: value, new: mapped });
    object[key] = mapped;
  }
  function fields(object, prefix, keys, reason) {
    for (const key of keys) slot(object, key, `${prefix}.${key}`, reason);
  }
  const workspaceKeys = ["path", "repository", "git_dir"];
  const lifecycleKeys = [
    "integration_root",
    "task_root",
    "repository",
    "git_dir",
  ];
  const observation = "historical evidence";
  fields(next.workspace, "workspace", workspaceKeys);
  fields(next.lifecycle, "lifecycle", lifecycleKeys);
  fields(
    next.cleanup,
    "cleanup",
    [...lifecycleKeys, "archive_path"],
    next.cleanup?.status === "pending" ? "pending cleanup" : undefined,
  );
  fields(next.uat_server, "uat_server", ["workspace"], observation);
  fields(
    next.backend_evidence,
    "backend_evidence",
    ["repository"],
    observation,
  );
  for (const kind of ["receipts", "consumptions"]) {
    next.contract_evidence[kind].forEach((item, index) =>
      fields(
        item.identity,
        `contract_evidence.${kind}[${index}].identity`,
        ["path", "repository"],
        observation,
      ),
    );
  }
  const context = next.project_context;
  fields(context, "project_context", ["database_index", "project_document"]);
  context.documents.forEach((_, index) =>
    slot(context.documents, index, `project_context.documents[${index}]`),
  );
  fields(context.backend_verification, "project_context.backend_verification", [
    "repository",
  ]);
  context.contract_sources?.forEach((source, index) =>
    fields(source, `project_context.contract_sources[${index}]`, [
      source.protocol === "file-sha256-v1" ? "path" : "repository",
    ]),
  );

  function scope(value, prefix) {
    fields(value, prefix, ["patch_path", "changed_files_path"]);
  }
  function checks(values, prefix, reason) {
    values.forEach((check, index) =>
      fields(check, `${prefix}[${index}]`, ["workspace"], reason),
    );
  }
  function run(value, prefix, reason) {
    if (!value) return;
    checks(value.checks, `${prefix}.checks`, reason);
    for (const [key, outcome] of Object.entries(value.outcomes))
      fields(outcome, `${prefix}.outcomes[${key}]`, ["workspace"], observation);
  }
  function epoch(value, prefix, reason) {
    const { reviews, delivery, verification } = value;
    scope(
      reviews.pending_adjudication?.scope,
      `${prefix}reviews.pending_adjudication.scope`,
    );
    scope(
      reviews.latest_approved_scope,
      `${prefix}reviews.latest_approved_scope`,
    );
    fields(
      verification.clean_consumer,
      `${prefix}verification.clean_consumer`,
      ["workspace"],
      reason,
    );
    checks(verification.candidates, `${prefix}verification.candidates`, reason);
    run(
      verification.current,
      `${prefix}verification.current`,
      verification.current?.status === "active" ? reason : observation,
    );
    fields(
      delivery.receipt?.evidence,
      `${prefix}delivery.receipt.evidence`,
      ["workspace", "repository"],
      observation,
    );
    delivery.previous_receipts.forEach(({ receipt }, index) =>
      fields(
        receipt.evidence,
        `${prefix}delivery.previous_receipts[${index}].receipt.evidence`,
        ["workspace", "repository"],
        observation,
      ),
    );
  }
  epoch(next, "");
  next.revision_epochs.history.forEach((entry, index) =>
    epoch(entry, `revision_epochs.history[${index}].`, observation),
  );
  for (const key of ["old_workspace", "new_workspace"])
    fields(
      next.pending_base_refresh?.[key],
      `pending_base_refresh.${key}`,
      workspaceKeys,
      "pending base refresh",
    );
  next.base_refreshes?.forEach((refresh, index) => {
    validateRefreshInvalidation(next, refresh);
    const prefix = `base_refreshes[${index}]`;
    for (const key of ["old_workspace", "new_workspace"])
      fields(refresh[key], `${prefix}.${key}`, workspaceKeys);
    scope(
      refresh.invalidated.approved_scope,
      `${prefix}.invalidated.approved_scope`,
    );
    run(
      refresh.invalidated.verification,
      `${prefix}.invalidated.verification`,
      observation,
    );
  });
  if (changes.length && location === "live") {
    next.revision++;
    changes.push({
      field: "revision",
      old: state.revision,
      new: next.revision,
    });
  }
  return { next, changes, unchanged };
}

// Read the retained commit identities and trees in one Git invocation, including
// branches for archives whose former checkout no longer exists.
function relocationRefs(root) {
  const output = runGit(
    root,
    [
      "for-each-ref",
      "--format=%(refname)%00%(objectname)%00%(objecttype)%00%(tree)%00%(parent)",
      "refs/heads",
      "refs/do/tasks",
    ],
    RELOCATION_READ,
  );
  const refs = new Map();
  for (const line of output.split("\n")) {
    if (!line) continue;
    const [name, commit, type, tree, parent] = line.split("\0");
    refs.set(name, { commit, type, tree, parent });
  }
  return refs;
}

function verifyRelocationRefs(state, lookup) {
  const { task_id: id, workspace, revision_epochs: epochs } = state;
  const refreshes = state.base_refreshes || [];
  function snapshot(ref, expected, commit, tree) {
    const actual = lookup(expected);
    if (
      ref !== expected ||
      (actual && (actual.commit !== commit || actual.tree !== tree))
    )
      relocationError("A task snapshot ref, commit or tree does not match", {
        ref,
        expected,
      });
    return actual;
  }
  function baseline(binding, expected) {
    return snapshot(
      binding.baseline_ref,
      expected,
      binding.baseline_snapshot_commit,
      binding.baseline_tree,
    );
  }
  const initial = refreshes[0]?.old_workspace || workspace;
  const first = baseline(initial, `refs/do/tasks/${id}/baseline`);
  if (first && first.parent !== initial.baseline_head)
    relocationError(
      "The initial snapshot does not match its recorded baseline head",
    );
  function anchor(value, epoch) {
    if (!value) return;
    const { ref } = repairArtifactIdentity(
      id,
      epoch.number,
      epoch.artifact_namespace,
      value.ordinal,
    );
    snapshot(value.ref, ref, value.snapshot_commit, value.tree);
  }
  function scope(value, epoch, binding, pendingAnchor) {
    if (!value) return;
    const identity = revisionArtifactIdentity(
      id,
      epoch.number,
      epoch.artifact_namespace,
      "code",
      value.ordinal,
    );
    const reviews = path.join(workspace.path, taskPathspec(id), "reviews");
    if (
      value.patch_path !== path.join(reviews, identity.patch) ||
      value.changed_files_path !== path.join(reviews, identity.changedFiles) ||
      value.excluded_task_path !== taskPathspec(id)
    )
      relocationError("Review locators do not match the bound task and epoch", {
        ref: value.final_ref,
      });
    snapshot(
      value.final_ref,
      identity.reviewRef,
      value.final_snapshot_commit,
      value.final_tree,
    );
    let base = binding.baseline_ref;
    if (value.base_kind === "execution") {
      base = epoch.execution_anchor.ref;
    } else if (value.base_kind === "repair") {
      const ordinal = Number(path.basename(value.base_ref));
      base = repairArtifactIdentity(
        id,
        epoch.number,
        epoch.artifact_namespace,
        ordinal,
      ).ref;
    }
    const retained = lookup(base);
    if (
      value.base_ref !== base ||
      (retained && retained.tree !== value.base_tree) ||
      (value.base_kind === "repair" &&
        pendingAnchor !== undefined &&
        pendingAnchor?.ref !== base)
    )
      relocationError("The review base no longer matches its task snapshot", {
        ref: base,
      });
  }
  let binding = initial;
  for (const epoch of [...epochs.history, epochs.current]) {
    const reviews = epoch.reviews || state.reviews;
    const execution = epoch.execution_anchor;
    if (execution) {
      snapshot(
        execution.ref,
        executionAnchorRef(id, epoch.number),
        execution.snapshot_commit,
        execution.tree,
      );
    }
    for (const refresh of refreshes.filter(
      (item) => item.epoch === epoch.number,
    )) {
      anchor(refresh.invalidated.repair_anchor, epoch);
      scope(refresh.invalidated.approved_scope, epoch, binding);
      for (const [key, name] of [
        ["old_source", "old-source"],
        ["result", "result"],
      ]) {
        const saved = refresh[key];
        snapshot(
          saved.ref,
          baseRefreshRef(id, refresh.id, name),
          saved.commit,
          saved.tree,
        );
      }
      binding = refresh.new_workspace;
      baseline(binding, baseRefreshRef(id, refresh.id, "baseline"));
    }
    anchor(reviews.correction?.anchor, epoch);
    anchor(reviews.latest_repair_anchor, epoch);
    scope(
      reviews.pending_adjudication?.scope,
      epoch,
      binding,
      reviews.latest_repair_anchor,
    );
    scope(reviews.latest_approved_scope, epoch, binding);
  }
}

function frozenRelocationTree(binding, id) {
  // Neither preview nor a refused apply may add drifted source blobs to the
  // repository, so use a private index and object directory.
  const objects = fs.mkdtempSync(
    path.join(os.tmpdir(), "do-relocate-objects-"),
  );
  try {
    return snapshotVisibleTree(binding.path, id, {
      env: {
        ...RELOCATION_READ.env,
        GIT_OBJECT_DIRECTORY: objects,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(
          path.join(binding.repository, "objects"),
        ),
      },
    });
  } finally {
    fs.rmSync(objects, { recursive: true, force: true });
  }
}

function verifyRelocationRecord(record, context) {
  const { next: state, id, location, directory } = record;
  const { root, integration, registrations, refs } = context;
  const { workspace, lifecycle, cleanup, delivery } = state;
  assertFeatureScopeInstalled(state);
  if (
    state.attempts.active ||
    state.evidence_attempts.active ||
    state.pending_base_refresh ||
    cleanup?.status === "pending" ||
    state.uat_server.cleanup_required
  )
    throw new VNextWorkspaceError(
      "TASK_RELOCATION_BUSY",
      "Resolve active attempts, pending cleanup or base refresh and UAT ownership before relocation",
    );
  validateStoredState(state, id);
  if (
    !workspace ||
    workspace.repository !== integration.repository ||
    (lifecycle && lifecycle.integration_root !== root)
  )
    relocationError(
      "The projected workspace does not belong to this integration root and Git common directory",
    );
  // Keep checking every retained target even if another ref is absent.
  const missing = new Set();
  function lookup(ref) {
    const target = refs.get(ref);
    if (!target && location === "archive") missing.add(ref);
    else if (target?.type !== "commit")
      relocationError("A required task ref is missing or not a commit", {
        ref,
        hint: "Restore the ref at its recorded target, then preview again.",
      });
    return target;
  }
  const branch = lookup(workspace.branch_ref);
  const descends = (head, tip) => relocationDescends(root, head, tip);
  const diverged = {
    branch: workspace.branch_ref,
    hint: "Restore the task branch to a descendant of the recorded head, then preview again.",
  };
  const external =
    delivery.receipt?.kind === "verified_external"
      ? delivery.receipt.evidence
      : null;
  if (
    external &&
    (external.branch_ref !== workspace.branch_ref ||
      !descends(external.head_commit, branch?.commit ?? cleanup?.cleanup_head))
  )
    relocationError(
      "The task branch does not contain the external delivery head",
      diverged,
    );
  // Delivery closes an epoch, so it also supersedes a refresh in that epoch.
  const previous = delivery.previous_receipts
    .slice()
    .reverse()
    .find(
      ({ receipt }) =>
        receipt.kind === "verified_external" &&
        receipt.epoch >= (state.base_refreshes?.at(-1)?.epoch || 0),
    );
  const head =
    external?.head_commit ||
    previous?.receipt.evidence.head_commit ||
    workspace.baseline_head;
  if (location === "archive") {
    if (state.verification.current?.status === "active")
      throw new VNextWorkspaceError(
        "VERIFICATION_SOURCE_DRIFT",
        "An archived active verification run has no live workspace to validate",
      );
    if (
      cleanup?.status !== "completed" ||
      cleanup.archive_path !== directory ||
      path.dirname(workspace.git_dir) !==
        path.join(integration.repository, "worktrees")
    )
      relocationError("Archive authority or Git directory mismatch");
    if (!descends(head, cleanup.cleanup_head))
      relocationError("The cleanup head does not contain the recorded head", {
        ...diverged,
        expected: head,
        actual: cleanup.cleanup_head,
      });
    if (branch && !descends(cleanup.cleanup_head, branch.commit))
      relocationError(
        "The retained branch does not contain the cleanup head",
        diverged,
      );
  } else {
    if (cleanup || workspace.path !== record.root)
      relocationError(
        "Live task state must be in its exact projected workspace",
        { expected: workspace.path },
      );
    const registration = registrations.filter(
      (item) => item.path === record.root,
    );
    if (
      registration.length !== 1 ||
      registration[0].prunable ||
      registration[0].branch_ref !== workspace.branch_ref ||
      registration[0].head !== branch.commit
    )
      throw new VNextWorkspaceError(
        "TASK_RELOCATION_REGISTRATION",
        "Missing or mismatched task registration at the relocated workspace",
        { workspace: record.root, branch: workspace.branch_ref },
      );
    if (!descends(head, branch.commit))
      relocationError(
        "The live branch tip does not contain the recorded head",
        {
          ...diverged,
          expected: head,
          actual: branch.commit,
        },
      );
  }
  verifyRelocationRefs(state, lookup);
  if (missing.size)
    relocationError(
      "Archive is missing a retained branch or private task ref",
      {
        missing_refs: [...missing],
        hint: "Restore the missing refs at their recorded targets, then preview again.",
      },
    );
  if (location === "archive") return;
  let binding;
  try {
    binding = verifyBoundWorkspace(root, workspace, RELOCATION_READ);
  } catch (error) {
    throw new VNextWorkspaceError(error.code, error.message, {
      ...error.details,
      hint: RELOCATION_REPAIR_HINT,
    });
  }
  if (binding.current_head !== branch.commit)
    relocationError("Task HEAD changed while checking the workspace");
  const run = state.verification.current;
  if (run && (run.status === "active" || state.status === "verifying")) {
    for (const check of run.checks) {
      if (
        check.workspace &&
        !Object.hasOwn(run.outcomes, check.id) &&
        withinRoot(root, check.workspace) &&
        !realDirectory(check.workspace)
      )
        relocationError("A frozen check workspace is missing", {
          check: check.id,
          workspace: check.workspace,
        });
    }
    const drift = () =>
      new VNextWorkspaceError(
        "VERIFICATION_SOURCE_DRIFT",
        "The relocated workspace cannot reproduce the frozen verification source",
        { hint: "Restore the frozen verification source, then preview again." },
      );
    // Neither check writes the task index or repository objects.
    if (
      statusDigest(binding.path, id, run.source_tree, RELOCATION_READ) !==
      run.source_digest
    )
      throw drift();
    verifyBaseRefreshReviewTree(binding, state, run.source_tree);
    // Reproduce verification's complete source check in preview and apply
    // alike, so a drift skip enters both digests and a replay stays a no-op.
    if (frozenRelocationTree(binding, id) !== run.source_tree) throw drift();
  }
}

function realDirectory(directory) {
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory() || fs.realpathSync(directory) !== directory)
    relocationError("Expected a physical directory without symbolic links", {
      directory,
    });
  return true;
}

function relocationPreview(root, request) {
  const { from, to } = request;
  const former = path.join(from, path.relative(to, root));
  const integration = resolveWorkspaceIdentity(root, root, RELOCATION_READ);
  const registrations = parseWorktreeRegistrations(
    runGit(root, ["worktree", "list", "--porcelain", "-z"], RELOCATION_READ),
  ).sort((a, b) => compareCodeUnits(a.path, b.path));
  const refs = relocationRefs(root);
  const context = { root, integration, registrations, refs };
  const blockers = [];
  const records = [];
  const outside = [];
  const skippedPaths = [];
  const checkouts = new Set([root]);
  function inspect(subject, operation) {
    try {
      operation();
    } catch (error) {
      skippedPaths.push(relocationSkip(subject, error));
    }
  }
  for (const registration of registrations) {
    const checkout = registration.path;
    const inside = withinRoot(root, checkout);
    if (!inside) outside.push(registration);
    if (registration.bare) continue;
    // A stale sibling registration still names the former sibling path.
    const moved = former === root ? null : siblingTaskId(former, checkout);
    const candidates = [checkout];
    if (moved) candidates.push(siblingTaskRoot(root, moved));
    for (const candidate of candidates)
      inspect({ path: candidate }, () => {
        const listed = candidate === checkout;
        if (realDirectory(candidate) && !(listed && registration.prunable))
          checkouts.add(candidate);
        else if (listed && inside)
          throw new VNextWorkspaceError(
            "TASK_RELOCATION_REGISTRATION",
            "Missing or stale registration inside the integration root",
            { branch: registration.branch_ref },
          );
        // A live sibling task left at, or registered only under, the former
        // sibling path is reported instead of disappearing from the batch.
        else if (
          !listed &&
          (!realDirectory(checkout) ||
            realDirectory(path.join(checkout, ".do", "tasks", moved)))
        )
          throw new VNextWorkspaceError(
            "TASK_RELOCATION_REGISTRATION",
            "No task checkout is registered at the relocated sibling path",
            {
              id: moved,
              branch: registration.branch_ref,
              hint: "Make the task worktree present at the reported path first: move it there if it is still at its old location, otherwise restore it there. Then run git worktree repair for that path and preview again.",
            },
          );
      });
  }
  const nested = path.join(root, ".do", "worktrees");
  inspect({ path: nested }, () => {
    assertTaskWorktreeParents(root);
    if (!realDirectory(nested)) return;
    for (const entry of fs.readdirSync(nested, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const checkout = path.join(nested, entry.name);
      inspect({ path: checkout }, () => {
        if (realDirectory(checkout)) checkouts.add(checkout);
      });
    }
  });

  function skipRecord(record, error) {
    const { id, statePath, location } = record;
    record.skipped = relocationSkip({ id, path: statePath, location }, error);
    for (const { field, old } of record.changes)
      record.unchanged.push({ field, value: old, reason: error.message });
    record.changes = [];
    record.next = record.state;
  }
  function readRecord(entry) {
    const { id, directory, statePath, location } = entry;
    const record = {
      ...entry,
      replica: location === "archive" && entry.root !== root,
      before: null,
      changes: [],
      unchanged: [],
    };
    records.push(record);
    try {
      if (
        !TASK_ID_PATTERN.test(id) ||
        !realDirectory(directory) ||
        !fs.lstatSync(statePath, { throwIfNoEntry: false })?.isFile()
      )
        relocationError(
          "Expected a task ID and regular state.json under real parents",
        );
      const bytes = fs.readFileSync(statePath);
      record.before = sha256(bytes);
      const text = bytes.toString("utf8");
      if (!Buffer.from(text).equals(bytes))
        relocationError("Task state must be valid UTF-8");
      const state = validateStoredState(JSON.parse(text), id);
      record.state = state;
      Object.assign(record, projectTaskPaths(record, former, root));
      if (!record.replica) {
        if (!state.lifecycle)
          throw new VNextWorkspaceError(
            "TASK_RELOCATION_PRE_LIFECYCLE",
            "Pre-lifecycle task records are not relocated",
          );
        if (!record.changes.length)
          throw state.lifecycle.integration_root === root
            ? relocationCurrent()
            : new VNextWorkspaceError(
                "TASK_RELOCATION_NOT_BOUND",
                "The record is not bound under the former integration root",
                { integration_root: state.lifecycle.integration_root },
              );
      }
      if (location === "archive")
        validateCompletedArchive(directory, null, {
          directory,
          state,
          archived: true,
        });
      if (!record.replica) verifyRelocationRecord(record, context);
    } catch (error) {
      skipRecord(record, error);
    }
  }
  for (const checkout of [...checkouts].sort()) {
    const parent = path.join(checkout, ".do");
    inspect({ path: parent }, () => {
      if (!realDirectory(parent)) return;
      for (const location of ["live", "archive"]) {
        if (
          location === "live" &&
          !withinRoot(root, checkout) &&
          !siblingTaskId(root, checkout)
        )
          continue;
        const container = path.join(
          parent,
          location === "live" ? "tasks" : TASK_ARCHIVES_DIRECTORY,
        );
        inspect({ path: container }, () => {
          if (realDirectory(container))
            scanTaskContainer(checkout, container, location, readRecord);
        });
      }
    });
  }

  records.sort((a, b) => compareCodeUnits(a.statePath, b.statePath));
  const owners = new Map();
  for (const record of records) {
    if (record.replica) continue;
    if (owners.has(record.id))
      blockers.push({
        code: "TASK_ID_AMBIGUOUS",
        id: record.id,
        path: record.statePath,
        message: "Multiple task state files claim the same task",
        other: owners.get(record.id).statePath,
      });
    owners.set(record.id, record);
  }
  for (const record of records) {
    if (!record.replica) continue;
    const owner = owners.get(record.id);
    // An invalid or unsupported copy can never be proven suppressible.
    if (!record.state && owner) {
      blockers.push({
        code: "TASK_ID_AMBIGUOUS",
        id: record.id,
        replica: record.directory,
        message:
          "Resolve the invalid or unsupported archive copy separately, then preview again.",
      });
      continue;
    }
    const authority = record.state?.cleanup?.archive_path;
    if (
      !authority ||
      (!owner && !withinRoot(former, authority) && !withinRoot(root, authority))
    )
      continue;
    const expected = taskArchivePath(root, record.id);
    if (
      owner?.location !== "archive" ||
      owner.next?.cleanup?.archive_path !== expected ||
      authority !== expected
    )
      blockers.push({
        code: "TASK_ID_AMBIGUOUS",
        id: record.id,
        replica: record.directory,
        recorded_authority: authority,
        expected_authority: expected,
        message:
          "Keep one archive for this task at expected_authority. If the task has no live state and nothing is there yet, move this copy there. Otherwise this copy is extra: move it out of its checkout if it is untracked, or remove it in a separate commit in that checkout. Then preview again.",
      });
  }
  // An older repair base can retain its ref and tree without a commit field.
  // Bind the observed private targets too, even for an equal-tree ref change.
  const targets = [...refs].filter(
    ([name]) =>
      name.startsWith("refs/do/tasks/") && owners.has(name.split("/")[3]),
  );
  // The projected digest models a changed record as already current, so a
  // replayed apply after success matches it without changing anything.
  function digest(projected) {
    const files = records.map((record) => {
      const { id, statePath, location, changes, next, before } = record;
      const moved = projected && changes.length;
      return [
        statePath,
        moved
          ? relocationSkip(
              { id, path: statePath, location },
              relocationCurrent(),
            )
          : record.skipped || null,
        moved ? sha256(`${JSON.stringify(next, null, 2)}\n`) : before,
      ];
    });
    return sha256(
      JSON.stringify({
        from,
        to,
        integration,
        registrations,
        targets,
        skipped: skippedPaths,
        files,
      }),
    );
  }
  const digests = blockers.length
    ? null
    : { before: digest(false), after: digest(true) };
  const report = {
    from,
    to,
    integration_root: root,
    former_root: former,
    outside_registrations: outside,
    skipped: [
      ...skippedPaths,
      ...records.flatMap((record) => record.skipped || []),
    ],
    files: records.map(({ id, location, statePath, changes, unchanged }) => ({
      id,
      location,
      path: statePath,
      changes,
      unchanged,
    })),
    blockers,
    apply: digests,
  };
  return { report, records };
}

function checkRelocationPreview(preview, apply) {
  const { report, records } = preview;
  if (report.blockers.length)
    throw new VNextWorkspaceError(
      "TASK_RELOCATION_BLOCKED",
      "Resolve relocation blockers and preview again",
      { blockers: report.blockers },
    );
  const changed = records.filter((record) => record.changes.length);
  const current = report.apply;
  if (
    current.after !== apply.after ||
    (current.before !== apply.before && changed.length)
  )
    throw new VNextWorkspaceError(
      "TASK_RELOCATION_STALE",
      "The repository or state changed since the preview. Preview again.",
    );
  return changed;
}

function relocateTaskPaths({ cwd, request }) {
  const { from, to, apply = false } = request || {};
  if (
    ![from, to].every(
      (value) =>
        typeof value === "string" &&
        !value.includes("\0") &&
        path.isAbsolute(value) &&
        path.resolve(value) === value,
    ) ||
    Object.keys(request).some(
      (key) => !["from", "to", "apply"].includes(key),
    ) ||
    (apply !== false &&
      (!apply ||
        Object.keys(apply).length !== 2 ||
        ![apply.before, apply.after].every(
          (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value),
        )))
  )
    throw new VNextWorkspaceError(
      "INVALID_TASK_RELOCATION",
      "Provide normalized absolute from and to prefixes and omit apply, use false or echo both preview digests",
    );
  const root = canonicalExistingDirectory(cwd);
  if (!withinRoot(to, root))
    relocationError("The integration checkout must be under to", { root, to });
  const preview = relocationPreview(root, request);
  if (!apply) return preview.report;
  const completed = [];
  if (!checkRelocationPreview(preview, apply).length)
    return { ...preview.report, completed };

  const archiveParent = path.join(root, ".do", TASK_ARCHIVES_DIRECTORY);
  const locks = [];
  try {
    if (realDirectory(archiveParent))
      locks.push(acquireTaskStateLock(archiveParent));
    else if (
      preview.records.some(
        (entry) => entry.location === "archive" && !entry.replica,
      )
    )
      relocationError("The archive parent disappeared before locking");
    // Skipped and unchanged records are never written, so only lock changes.
    for (const record of preview.records) {
      if (record.location !== "live" || !record.changes.length) continue;
      if (!realDirectory(record.directory))
        relocationError("The live task disappeared before locking", {
          directory: record.directory,
        });
      locks.push(acquireTaskStateLock(record.directory));
    }
    const current = relocationPreview(root, request);
    const changed = checkRelocationPreview(current, apply);
    try {
      for (const record of changed) {
        if (record.location === "live")
          writeLockedTaskState(record, record.next);
        else writeJsonReplace(record.statePath, record.next, archiveParent);
        completed.push(record.statePath);
      }
      for (const record of current.records) {
        if (record.location === "archive" && !record.skipped)
          validateCompletedArchive(record.directory, record.next);
      }
    } catch (error) {
      throw new VNextWorkspaceError(
        "TASK_RELOCATION_INCOMPLETE",
        "State replacement or archive validation failed. Preview again before continuing.",
        { completed, cause: error.message },
      );
    }
    return { ...current.report, completed };
  } finally {
    for (const lock of locks.reverse()) lock.release();
  }
}

function identityClaimsFromInvalidState(state) {
  if (!state || typeof state !== "object" || Array.isArray(state)) return [];
  const claims = [];
  const add = (field, value) => {
    if (typeof value === "string") claims.push({ field, value });
  };
  add("task_id", state.task_id);
  for (const [name, value] of [
    ["workspace", state.workspace],
    ["lifecycle", state.lifecycle],
    ["cleanup", state.cleanup],
  ]) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    for (const field of [
      "task_id",
      "path",
      "task_root",
      "integration_root",
      "former_path",
      "archive_path",
      "repository",
      "git_dir",
      "branch_ref",
    ]) {
      add(`${name}.${field}`, value[field]);
    }
  }
  return claims;
}

function taskOwnsRegistration(artifact, registration) {
  if (artifact.status !== "readable" || artifact.location !== "live") {
    return false;
  }
  const state = artifact.task.state;
  const observed = registration.identity;
  if (!observed) return false;
  if (state.lifecycle) {
    return (
      state.cleanup?.status !== "completed" &&
      state.lifecycle.task_root === observed.path &&
      state.lifecycle.repository === observed.repository &&
      state.lifecycle.git_dir === observed.git_dir &&
      state.lifecycle.branch_ref === observed.branch_ref
    );
  }
  if (TERMINAL_TASK_STATUSES.has(state.status) || !state.workspace)
    return false;
  return (
    state.workspace.path === observed.path &&
    state.workspace.repository === observed.repository &&
    state.workspace.git_dir === observed.git_dir &&
    state.workspace.branch_ref === observed.branch_ref
  );
}

function lifecycleOwnsRegisteredWorkspace(inventory, lifecycle) {
  if (!lifecycle) return false;
  const observed = inventory.registrations.find(
    (candidate) => candidate.path === lifecycle.task_root,
  )?.identity;
  return (
    observed &&
    lifecycle.task_root === observed.path &&
    lifecycle.repository === observed.repository &&
    lifecycle.git_dir === observed.git_dir &&
    lifecycle.branch_ref === observed.branch_ref
  );
}

function materialCreationEvidence(inventory, request) {
  const materialValues = new Set([
    request.taskId,
    request.integrationRoot,
    request.targetPath,
    request.branchRef,
  ]);
  const blockers = [];
  for (const artifact of inventory.artifacts) {
    if (artifact.id === request.taskId) {
      blockers.push({
        kind: "task_id",
        artifact: artifact.state_path,
        code: artifact.error?.code || "TASK_EXISTS",
      });
      continue;
    }
    if (artifact.status === "invalid") {
      const claims = identityClaimsFromInvalidState(
        artifact.parsed_state,
      ).filter((claim) => materialValues.has(claim.value));
      if (claims.length > 0) {
        blockers.push({
          kind: "invalid_identity",
          artifact: artifact.state_path,
          code: artifact.error.code,
          claims,
        });
      }
      continue;
    }
    if (artifact.location === "archive") continue;
    const state = artifact.task.state;
    if (
      state.lifecycle &&
      state.cleanup?.status !== "completed" &&
      lifecycleOwnsRegisteredWorkspace(inventory, state.lifecycle)
    ) {
      if (
        [request.integrationRoot, request.targetPath].includes(
          state.lifecycle.task_root,
        )
      ) {
        blockers.push({
          kind: "live_workspace_owner",
          artifact: artifact.state_path,
          task_id: state.task_id,
          path: state.lifecycle.task_root,
        });
      } else if (state.lifecycle.branch_ref === request.branchRef) {
        blockers.push({
          kind: "live_branch_owner",
          artifact: artifact.state_path,
          task_id: state.task_id,
          branch_ref: state.lifecycle.branch_ref,
        });
      }
      continue;
    }
    const registration = inventory.registrations.find(
      (candidate) => candidate.path === artifact.root,
    );
    if (registration && taskOwnsRegistration(artifact, registration)) {
      const owned = state.lifecycle?.task_root || state.workspace?.path;
      const branch = state.lifecycle?.branch_ref || state.workspace?.branch_ref;
      if (owned === request.integrationRoot || owned === request.targetPath) {
        blockers.push({
          kind: "live_workspace_owner",
          artifact: artifact.state_path,
          task_id: state.task_id,
          path: owned,
        });
      } else if (branch === request.branchRef) {
        blockers.push({
          kind: "live_branch_owner",
          artifact: artifact.state_path,
          task_id: state.task_id,
          branch_ref: branch,
        });
      }
    }
    const workspace = state.workspace;
    if (
      !state.lifecycle &&
      !TERMINAL_TASK_STATUSES.has(state.status) &&
      workspace &&
      [request.integrationRoot, request.targetPath].includes(workspace.path)
    ) {
      const observed = inventory.registrations.find(
        (candidate) => candidate.path === workspace.path,
      )?.identity;
      if (
        observed &&
        workspace.repository === observed.repository &&
        workspace.git_dir === observed.git_dir &&
        workspace.branch_ref === observed.branch_ref
      ) {
        blockers.push({
          kind: "live_workspace_owner",
          artifact: artifact.state_path,
          task_id: state.task_id,
          path: workspace.path,
        });
      } else if (observed) {
        blockers.push({
          kind: "workspace_identity_contradiction",
          artifact: artifact.state_path,
          task_id: state.task_id,
          path: workspace.path,
        });
      }
    }
  }
  return blockers;
}

function nthSpaceIndex(buffer, count) {
  let found = 0;
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] !== 0x20) continue;
    found += 1;
    if (found === count) return index;
  }
  return -1;
}

function parsePorcelainV2Records(status) {
  const fields = [];
  let start = 0;
  for (let index = 0; index < status.length; index += 1) {
    if (status[index] !== 0) continue;
    fields.push(status.subarray(start, index));
    start = index + 1;
  }
  const records = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    if (field.length === 0) continue;
    const kind = String.fromCharCode(field[0]);
    const spaces = kind === "1" ? 8 : kind === "2" ? 9 : kind === "u" ? 10 : 1;
    const separator = nthSpaceIndex(field, spaces);
    const file =
      separator === -1 ? Buffer.alloc(0) : field.subarray(separator + 1);
    const rawFields = [field];
    if (kind === "2" && fields[index + 1]) rawFields.push(fields[(index += 1)]);
    records.push({
      kind,
      path: file.toString("utf8"),
      paths: [
        file.toString("utf8"),
        ...rawFields.slice(1).map((value) => value.toString("utf8")),
      ],
      raw: Buffer.concat(
        rawFields.flatMap((value) => [value, Buffer.from([0])]),
      ),
    });
  }
  return records;
}

function exactDirectoryFiles(root) {
  const values = [];
  function visit(directory, prefix) {
    for (const entry of fs
      .readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => compareCodeUnits(left.name, right.name))) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const fullPath = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw new VNextWorkspaceError(
          "ARCHIVE_MANIFEST_INVALID",
          "Task archives cannot contain symbolic links",
          { path: fullPath },
        );
      }
      if (entry.isDirectory()) visit(fullPath, relative);
      else if (entry.isFile()) values.push({ relative, fullPath });
      else {
        throw new VNextWorkspaceError(
          "ARCHIVE_MANIFEST_INVALID",
          "Task archives may contain only directories and regular files",
          { path: fullPath },
        );
      }
    }
  }
  visit(root, "");
  return values;
}

function compareCodeUnits(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function fileDigest(fullPath, observeChunk) {
  const fd = fs.openSync(fullPath, "r");
  try {
    const hash = crypto.createHash("sha256");
    const buffer = Buffer.alloc(64 * 1024);
    let size = 0;
    let count;
    while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      const chunk = buffer.subarray(0, count);
      hash.update(chunk);
      observeChunk?.(chunk);
      size += count;
    }
    return {
      sha256: hash.digest("hex"),
      size,
    };
  } finally {
    fs.closeSync(fd);
  }
}

function archiveEntries(directory) {
  return exactDirectoryFiles(directory)
    .filter((entry) => entry.relative !== "state.json")
    .map((entry) => ({ path: entry.relative, ...fileDigest(entry.fullPath) }))
    .sort((left, right) => compareCodeUnits(left.path, right.path));
}

function validateCompletedArchive(directory, expectedState = null, parsedTask) {
  const taskId = path.basename(directory);
  const task = parsedTask || readArchivedTask(directory, taskId);
  const state = task.state;
  if (
    state.cleanup?.status !== "completed" ||
    (expectedState &&
      (state.task_id !== expectedState.task_id ||
        state.cleanup.revision !== expectedState.cleanup.revision ||
        [
          "integration_root",
          "task_root",
          "repository",
          "git_dir",
          "branch_ref",
          "cleanup_head",
          "archive_path",
          "destructive",
        ].some((key) => state.cleanup[key] !== expectedState.cleanup[key]) ||
        JSON.stringify(state.cleanup.preserve_ignored || []) !==
          JSON.stringify(expectedState.cleanup.preserve_ignored || [])))
  ) {
    throw new VNextWorkspaceError(
      "ARCHIVE_MANIFEST_INVALID",
      "Task archive does not contain the expected completed cleanup receipt",
      { archive: directory },
    );
  }
  const entries = archiveEntries(directory);
  if (
    JSON.stringify(entries) !== JSON.stringify(state.cleanup.manifest.entries)
  ) {
    throw new VNextWorkspaceError(
      "ARCHIVE_MANIFEST_INVALID",
      "Task archive content no longer matches its complete manifest",
      { archive: directory },
    );
  }
  const preserved = state.cleanup.preserved_ignored || [];
  if (preserved.length > 0) {
    const bundle = cleanupEvidencePath(directory, state.cleanup.revision);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(bundle, "manifest.json"), "utf8"),
    );
    const files = exactDirectoryFiles(path.join(bundle, "files"))
      .map((entry) => ({ path: entry.relative, ...fileDigest(entry.fullPath) }))
      .sort((left, right) => compareCodeUnits(left.path, right.path));
    if (
      JSON.stringify(manifest) !== JSON.stringify({ entries: preserved }) ||
      JSON.stringify(files) !== JSON.stringify(preserved)
    ) {
      throw new VNextWorkspaceError(
        "ARCHIVE_MANIFEST_INVALID",
        "Preserved cleanup evidence does not match its receipt",
        { archive: directory },
      );
    }
  }
  return task;
}

function isCoordinationPath(root, relative, options = {}) {
  const parts = relative.split("/");
  if (parts[0] !== ".do") return false;
  if (parts[1] === "projects" && parts.length >= 4) {
    const projectId = parts[2];
    const projectDirectory = path.join(root, ".do", "projects", projectId);
    try {
      const readProject =
        options.readProject || require("./project-state.cjs").readProject;
      readProject({ cwd: root, projectId });
      const entries = fs.readdirSync(projectDirectory).sort();
      return (
        entries.length === 2 &&
        entries[0] === "project.md" &&
        entries[1] === "state.json" &&
        ["project.md", "state.json"].includes(parts.slice(3).join("/"))
      );
    } catch {
      return false;
    }
  }
  if (parts[1] === TASK_ARCHIVES_DIRECTORY && parts.length >= 4) {
    try {
      validateCompletedArchive(
        path.join(root, ".do", TASK_ARCHIVES_DIRECTORY, parts[2]),
      );
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

function coordinationStatus(root, options = {}) {
  const status = runGit(
    root,
    ["status", "--porcelain=v2", "-z", "--untracked-files=all", "--", "."],
    { encoding: null },
  );
  const kept = parsePorcelainV2Records(status).filter(
    (record) =>
      !record.paths.every((filePath) =>
        isCoordinationPath(root, filePath, options),
      ),
  );
  return Buffer.concat(kept.map((record) => record.raw));
}

function normalizeTaskBranch(branch, integrationRoot) {
  if (typeof branch !== "string" || !branch.trim() || /[\r\n\0]/.test(branch)) {
    throw new VNextWorkspaceError(
      "INVALID_TASK_BRANCH",
      "Task branch must be one non-empty Git branch name",
    );
  }
  const short = branch.startsWith("refs/heads/")
    ? branch.slice("refs/heads/".length)
    : branch;
  const result = runGitRaw(
    integrationRoot,
    ["check-ref-format", "--branch", short],
    {
      allowFailure: true,
    },
  );
  if (result.status !== 0 || !short || short === "-") {
    throw new VNextWorkspaceError(
      "INVALID_TASK_BRANCH",
      "Task branch is not a valid local branch identity",
      { branch },
    );
  }
  return { short, ref: `refs/heads/${short}` };
}

function writeJsonExclusive(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {
    flag: "wx",
    mode: 0o600,
  });
  fs.renameSync(temporary, filePath);
}

function removeOwnedTaskWorktree(identity, expectedHead) {
  const registrations = parseWorktreeRegistrations(
    runGit(identity.integration_root, [
      "worktree",
      "list",
      "--porcelain",
      "-z",
    ]),
  ).filter(
    (registration) =>
      canonicalListedPath(registration.path) === identity.task_root,
  );
  if (
    registrations.length !== 1 ||
    registrations[0].branch_ref !== identity.branch_ref ||
    registrations[0].head !== expectedHead ||
    repositoryIdentity(identity.task_root) !== identity.repository
  ) {
    return false;
  }
  runGit(identity.integration_root, [
    "worktree",
    "remove",
    "--force",
    identity.task_root,
  ]);
  if (
    exactRefTarget(identity.integration_root, identity.branch_ref) ===
    expectedHead
  ) {
    runGit(identity.integration_root, [
      "branch",
      "-D",
      identity.branch_ref.slice(11),
    ]);
  }
  return true;
}

function recoverTaskWorktreeCreate(options) {
  const integration = resolveWorkspaceIdentity(
    options.integrationRoot || options.cwd,
    options.integrationRoot || options.cwd,
  );
  const receiptPath = createRecoveryPath(
    integration.repository,
    options.taskId,
  );
  const parsed = readJsonArtifact(receiptPath);
  const receipt = parsed.value;
  if (
    parsed.error ||
    !receipt ||
    receipt.schema !== CREATE_RECOVERY_SCHEMA ||
    receipt.task_id !== options.taskId ||
    receipt.integration_root !== integration.path ||
    receipt.repository !== integration.repository
  ) {
    throw new VNextWorkspaceError(
      "CREATE_RECOVERY_INVALID",
      "Creation recovery receipt is missing or does not match this repository task",
      { receipt: receiptPath },
    );
  }
  if (!removeOwnedTaskWorktree(receipt, receipt.head)) {
    throw new VNextWorkspaceError(
      "CREATE_RECOVERY_UNPROVEN",
      "Recovery refused because the recorded branch or worktree identity changed",
      { receipt: receiptPath },
    );
  }
  deletePrivateRefIfExact(
    integration.path,
    `refs/do/tasks/${options.taskId}/baseline`,
    receipt.baseline_snapshot_commit,
  );
  fs.unlinkSync(receiptPath);
  return {
    recovered: true,
    task_id: options.taskId,
    integration_root: integration.path,
  };
}

function readInitProjectConfig(integrationRoot, { baseHead, integrationHead }) {
  const configPath = ".do/config.json";
  const trackedAt = (commit) =>
    runGit(integrationRoot, ["ls-tree", "-z", commit, "--", configPath])
      .length > 0;
  const source = `${baseHead}:${configPath}`;
  if (trackedAt(baseHead)) {
    return {
      source,
      raw: runGit(integrationRoot, ["show", source]),
    };
  }
  return { source, raw: null, integrationTracked: trackedAt(integrationHead) };
}

function createTaskWorktree(options) {
  if (
    typeof options.taskId !== "string" ||
    !TASK_ID_PATTERN.test(options.taskId)
  ) {
    throw new VNextWorkspaceError(
      "INVALID_TASK_ID",
      "Task id must be lowercase kebab-case",
      { task_id: options.taskId || null },
    );
  }
  if (typeof options.initialize !== "function") {
    throw new VNextWorkspaceError(
      "TASK_INITIALIZER_REQUIRED",
      "Task worktree creation requires one in-process initializer",
    );
  }
  const integration = resolveWorkspaceIdentity(
    options.integrationRoot,
    options.integrationRoot,
  );
  if (typeof options.baseRef !== "string" || !options.baseRef.trim()) {
    throw new VNextWorkspaceError(
      "TASK_BASE_REQUIRED",
      "Task creation requires an explicit nonempty base ref; there is no default",
    );
  }
  const baseHead = resolveLocalCommit(integration.path, options.baseRef);
  if (!baseHead) {
    throw new VNextWorkspaceError(
      "TASK_BASE_INVALID",
      "Task base ref must resolve to an available local Git commit; fetch required remote state before init",
      { base_ref: options.baseRef },
    );
  }
  const branch = normalizeTaskBranch(options.branch, integration.path);
  const target = path.join(
    integration.path,
    ".do",
    "worktrees",
    options.taskId,
  );
  assertTaskWorktreeParents(integration.path);
  const archive = taskArchivePath(integration.path, options.taskId);
  const recovery = createRecoveryPath(integration.repository, options.taskId);
  const baselineRef = `refs/do/tasks/${options.taskId}/baseline`;
  const inventory = inventoryRepositoryTasks({ cwd: integration.path });
  const blockers = materialCreationEvidence(inventory, {
    taskId: options.taskId,
    integrationRoot: integration.path,
    targetPath: target,
    branchRef: branch.ref,
  });
  const targetStat = fs.lstatSync(target, { throwIfNoEntry: false });
  const collisions = [
    ...(blockers.length > 0 ? [{ kind: "task_evidence", blockers }] : []),
    ...(targetStat ? [{ kind: "target_path", path: target }] : []),
    ...(inventory.registrations.some(
      (registration) => registration.path === target,
    )
      ? [{ kind: "worktree_registration", path: target }]
      : []),
    ...(exactRefTarget(integration.path, branch.ref)
      ? [{ kind: "branch", branch_ref: branch.ref }]
      : []),
    ...(fs.existsSync(archive) ? [{ kind: "archive", path: archive }] : []),
    ...(fs.existsSync(recovery) ? [{ kind: "recovery", path: recovery }] : []),
    ...(exactRefTarget(integration.path, baselineRef)
      ? [{ kind: "private_ref", ref: baselineRef }]
      : []),
  ];
  if (collisions.length > 0) {
    throw new VNextWorkspaceError(
      "TASK_WORKTREE_COLLISION",
      "Task worktree creation found existing material identity or Git state",
      { collisions, diagnostics: inventory.diagnostics },
    );
  }
  const beforeStatus = coordinationStatus(integration.path, options);
  if (beforeStatus.length > 0) {
    throw new VNextWorkspaceError(
      "INTEGRATION_WORKTREE_DIRTY",
      "Task creation requires a clean integration checkout outside validated coordination artifacts",
      {
        integration_root: integration.path,
        status: beforeStatus.toString("utf8"),
      },
    );
  }
  prepareNestedTaskWorktree(integration.path, integration.repository, target);
  const expected = {
    integration_root: integration.path,
    task_root: target,
    repository: integration.repository,
    branch_ref: branch.ref,
    head: baseHead,
  };
  let created = false;
  let taskIdentity = null;
  try {
    runGit(integration.path, [
      "worktree",
      "add",
      "-b",
      branch.short,
      target,
      baseHead,
    ]);
    created = true;
    taskIdentity = resolveWorkspaceIdentity(integration.path, target);
    if (
      taskIdentity.repository !== integration.repository ||
      taskIdentity.branch_ref !== branch.ref ||
      taskIdentity.head !== baseHead
    ) {
      throw new VNextWorkspaceError(
        "TASK_WORKTREE_IDENTITY_MISMATCH",
        "Created worktree does not match the requested repository, branch, and base commit",
      );
    }
    const diagnostics = taskStateDiagnostics(taskIdentity.path, options.taskId);
    const lifecycle = {
      schema: TASK_WORKTREE_LIFECYCLE_SCHEMA,
      integration_root: integration.path,
      task_root: taskIdentity.path,
      repository: taskIdentity.repository,
      git_dir: taskIdentity.git_dir,
      branch_ref: taskIdentity.branch_ref,
      created_at: (options.now || (() => new Date().toISOString()))(),
    };
    const initialized = options.initialize(taskIdentity.path, lifecycle, {
      baseHead,
      integrationHead: integration.head,
    });
    const afterIntegration = resolveWorkspaceIdentity(
      integration.path,
      integration.path,
    );
    const afterStatus = coordinationStatus(integration.path, options);
    if (
      afterIntegration.branch_ref !== integration.branch_ref ||
      afterIntegration.head !== integration.head ||
      !afterStatus.equals(beforeStatus)
    ) {
      throw new VNextWorkspaceError(
        "INTEGRATION_WORKTREE_CHANGED",
        "Integration checkout branch, HEAD, or Git-visible status changed during task creation",
      );
    }
    return {
      task: initialized,
      lifecycle,
      integration_root: integration.path,
      task_root: taskIdentity.path,
      branch_ref: taskIdentity.branch_ref,
      diagnostics: [...inventory.diagnostics, ...diagnostics],
    };
  } catch (error) {
    let rolledBack = false;
    try {
      if (created) rolledBack = removeOwnedTaskWorktree(expected, baseHead);
      else if (
        !fs.existsSync(target) &&
        exactRefTarget(integration.path, branch.ref) === baseHead
      ) {
        runGit(integration.path, ["branch", "-D", branch.short]);
        rolledBack = true;
      }
      if (rolledBack) {
        const baseline = exactRefTarget(integration.path, baselineRef);
        if (baseline)
          deletePrivateRefIfExact(integration.path, baselineRef, baseline);
      }
    } catch {
      rolledBack = false;
    }
    if (!rolledBack) {
      const receipt = {
        schema: CREATE_RECOVERY_SCHEMA,
        task_id: options.taskId,
        ...expected,
        git_dir: taskIdentity?.git_dir || null,
        baseline_snapshot_commit: exactRefTarget(integration.path, baselineRef),
        failed_at: new Date().toISOString(),
      };
      if (!fs.existsSync(recovery)) writeJsonExclusive(recovery, receipt);
      error.details = {
        ...(error.details || {}),
        recovery: {
          command: "recover-worktree-create",
          request: {
            task_id: options.taskId,
            integration_root: integration.path,
          },
          receipt: recovery,
        },
      };
    }
    throw error;
  }
}

function writeJsonReplace(
  filePath,
  value,
  stagingDirectory = path.dirname(filePath),
) {
  const temporary = path.join(
    stagingDirectory,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomUUID()}.tmp`,
  );
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, filePath);
  } catch (error) {
    fs.unlinkSync(temporary);
    throw error;
  }
}

function ensureExcludePattern(repository, pattern, codePrefix) {
  const infoDirectory = path.join(repository, "info");
  const infoStat = fs.lstatSync(infoDirectory, { throwIfNoEntry: false });
  if (infoStat && (!infoStat.isDirectory() || infoStat.isSymbolicLink())) {
    throw new VNextWorkspaceError(
      `${codePrefix}_EXCLUDE_INVALID`,
      "Git's repository-local info directory must be a real directory",
      { path: infoDirectory },
    );
  }
  if (!infoStat) fs.mkdirSync(infoDirectory);

  const excludePath = path.join(infoDirectory, "exclude");
  const excludeStat = fs.lstatSync(excludePath, { throwIfNoEntry: false });
  if (excludeStat && (!excludeStat.isFile() || excludeStat.isSymbolicLink())) {
    throw new VNextWorkspaceError(
      `${codePrefix}_EXCLUDE_INVALID`,
      "Git's repository-local exclude metadata must be a real file",
      { path: excludePath },
    );
  }
  const content = excludeStat ? fs.readFileSync(excludePath, "utf8") : "";
  if (!content.split(/\r?\n/).includes(pattern)) {
    const prefix = content.length > 0 && !content.endsWith("\n") ? "\n" : "";
    fs.appendFileSync(excludePath, `${prefix}${pattern}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  }

  return excludePath;
}

function ensureRepositoryPathExcluded(
  integrationRoot,
  repository,
  pattern,
  probe,
  codePrefix,
) {
  const excludePath = ensureExcludePattern(repository, pattern, codePrefix);
  const ignored = runGitRaw(
    integrationRoot,
    ["check-ignore", "--no-index", "--quiet", "--", probe],
    { allowFailure: true },
  );
  if (ignored.status !== 0) {
    throw new VNextWorkspaceError(
      `${codePrefix}_EXCLUDE_FAILED`,
      "Could not prove that the repository-local path is Git-ignored",
      { path: excludePath, probe },
    );
  }
}

function taskStateDiagnostics(taskRoot, taskId) {
  const relative = `${taskPathspec(taskId)}/state.json`;
  const args = ["check-ignore", "--no-index", "--quiet", "--", relative];
  const result = runGitRaw(taskRoot, args, { allowFailure: true });
  if (result.error || result.signal || ![0, 1].includes(result.status)) {
    throw gitFailure(taskRoot, args, result);
  }
  if (result.status === 0) return [];
  return [
    {
      kind: "task",
      id: taskId,
      code: "TASK_STATE_NOT_IGNORED",
      path: path.join(taskRoot, relative),
      message: `Git still shows ${relative} in this worktree despite the repository-local exclusion.`,
    },
  ];
}

function ensureTaskArchivesExcluded(integrationRoot, repository) {
  ensureRepositoryPathExcluded(
    integrationRoot,
    repository,
    TASK_ARCHIVES_EXCLUDE_PATTERN,
    `.do/${TASK_ARCHIVES_DIRECTORY}/.do-ignore-probe`,
    "TASK_ARCHIVE",
  );
}

function assertTaskWorktreeParents(integrationRoot) {
  for (const relative of [".do", ".do/worktrees"]) {
    const directory = path.join(integrationRoot, relative);
    const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) {
      throw new VNextWorkspaceError(
        "TASK_WORKTREE_PARENT_INVALID",
        "Task worktree parents must be real non-symlinked directories",
        { path: directory },
      );
    }
  }
}

function prepareNestedTaskWorktree(integrationRoot, repository, target) {
  assertTaskWorktreeParents(integrationRoot);
  const tracked = runGit(
    integrationRoot,
    ["ls-files", "-z", "--", ".do/worktrees"],
    { encoding: null },
  );
  if (tracked.length > 0) {
    throw new VNextWorkspaceError(
      "TASK_WORKTREE_CONTAINER_TRACKED",
      "Task worktree container content must not be tracked by Git",
    );
  }
  ensureRepositoryPathExcluded(
    integrationRoot,
    repository,
    "/.do/worktrees/",
    `${path.relative(integrationRoot, target).split(path.sep).join("/")}/`,
    "TASK_WORKTREE",
  );
  ensureExcludePattern(repository, "/.do/tasks/", "TASK_WORKTREE");
  for (const relative of [".do", ".do/worktrees"]) {
    const directory = path.join(integrationRoot, relative);
    if (!fs.existsSync(directory)) fs.mkdirSync(directory);
  }
}

function assertTaskArchiveUntracked(integrationRoot, taskId) {
  const relative = `.do/${TASK_ARCHIVES_DIRECTORY}/${taskId}`;
  const tracked = runGit(integrationRoot, ["ls-files", "-z", "--", relative], {
    encoding: null,
  });
  if (tracked.length > 0) {
    throw new VNextWorkspaceError(
      "TASK_ARCHIVE_TRACKED",
      "Task cleanup refuses to publish an archive path already tracked by Git",
      { path: relative },
    );
  }
}

function nonTaskStatus(taskRoot, taskId) {
  return runGit(
    taskRoot,
    [
      "status",
      "--porcelain=v2",
      "-z",
      "--untracked-files=all",
      "--",
      ".",
      `:(exclude)${taskPathspec(taskId)}`,
    ],
    { encoding: null },
  );
}

function hasDisposableIgnoredDirectory(taskRoot, relative, untrackedDirectories) {
  let current = "";
  for (const part of relative.split("/")) {
    current = path.posix.join(current, part);
    if (!DISPOSABLE_IGNORED_DIRECTORIES.has(part)) continue;
    if (!untrackedDirectories.has(current)) {
      try {
        if (!fs.lstatSync(path.join(taskRoot, current)).isDirectory())
          return false;
      } catch {
        return false;
      }
      const tracked = runGit(
        taskRoot,
        ["--literal-pathspecs", "ls-files", "-z", "--", current],
        { encoding: null },
      );
      untrackedDirectories.set(current, tracked.length === 0);
    }
    if (untrackedDirectories.get(current)) return true;
  }
  return false;
}

function normalizePreserveIgnored(value = []) {
  if (
    !Array.isArray(value) ||
    value.some(
      (relative) =>
        typeof relative !== "string" ||
        !relative ||
        relative.includes("\0") ||
        path.isAbsolute(relative) ||
        path.win32.isAbsolute(relative) ||
        relative
          .split("/")
          .some(
            (part) =>
              !part ||
              part === "." ||
              part === ".." ||
              part.toLowerCase() === ".git",
          ) ||
        /^\.do\/(tasks|task-archives|worktrees)(\/|$)/.test(relative),
    )
  ) {
    throw new VNextWorkspaceError(
      "TASK_WORKTREE_INVALID_PRESERVATION",
      "preserve_ignored must select exact task-relative files outside lifecycle and Git metadata",
    );
  }
  return [...new Set(value)].sort(compareCodeUnits);
}

function snapshotIgnoredEvidence(taskRoot, selection) {
  for (const relative of selection) {
    const parts = relative.split("/");
    let current = taskRoot;
    for (const [index, part] of parts.entries()) {
      current = path.join(current, part);
      const stat = fs.lstatSync(current, { throwIfNoEntry: false });
      if (
        !stat ||
        stat.isSymbolicLink() ||
        (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory())
      ) {
        throw new VNextWorkspaceError(
          "TASK_WORKTREE_INVALID_PRESERVATION",
          "Selected evidence must be regular files with real directory parents",
          { path: relative },
        );
      }
    }
  }
  if (selection.length === 0) return [];
  const ignored = runGit(
    taskRoot,
    [
      "--literal-pathspecs",
      "ls-files",
      "--others",
      "--ignored",
      "--exclude-standard",
      "-z",
      "--",
      ...selection,
    ],
    { encoding: null },
  )
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .sort(compareCodeUnits);
  if (JSON.stringify(ignored) !== JSON.stringify(selection)) {
    throw new VNextWorkspaceError(
      "TASK_WORKTREE_INVALID_PRESERVATION",
      "Selected evidence must be ignored and untracked files",
      { paths: selection },
    );
  }
  return selection.map((relative) => ({
    path: relative,
    ...fileDigest(path.join(taskRoot, relative)),
  }));
}

function cleanupEvidencePath(directory, revision) {
  return path.join(directory, "cleanup-evidence", String(revision));
}

function cleanupEvidenceResult(directory, cleanup) {
  const entries = cleanup.preserved_ignored || [];
  return entries.length === 0
    ? null
    : {
        directory: cleanupEvidencePath(directory, cleanup.revision),
        entries,
      };
}

function ignoredNonDisposablePaths(taskRoot, taskId, selection = []) {
  const lifecyclePath = taskPathspec(taskId);
  const collapsed = runGit(
    taskRoot,
    [
      "ls-files",
      "--others",
      "--ignored",
      "--exclude-standard",
      "--directory",
      "-z",
      "--",
      ".",
    ],
    { encoding: null },
  )
    .toString("utf8")
    .split("\0")
    .filter(Boolean);
  const ignored = collapsed.flatMap((relative) => {
    const normalized = relative.replace(/\/$/, "");
    if (
      ![lifecyclePath, ...selection].some((selected) =>
        `${selected}/`.startsWith(`${normalized}/`),
      )
    )
      return [normalized];
    return runGit(
      taskRoot,
      [
        "--literal-pathspecs",
        "ls-files",
        "--others",
        "--ignored",
        "--exclude-standard",
        "-z",
        "--",
        relative,
      ],
      { encoding: null },
    )
      .toString("utf8")
      .split("\0")
      .filter(Boolean);
  });
  const untrackedDirectories = new Map();
  return ignored
    .filter((relative) => {
      const normalized = relative.replace(/\/$/, "");
      if (
        selection.includes(normalized) ||
        normalized === lifecyclePath ||
        normalized.startsWith(`${lifecyclePath}/`)
      )
        return false;
      return !hasDisposableIgnoredDirectory(
        taskRoot,
        normalized,
        untrackedDirectories,
      );
    })
    .sort(compareCodeUnits);
}

function deliveredHeadIsRecoverable(state, head) {
  return (
    state.delivery?.status === "recorded" &&
    state.delivery.receipt?.kind === "verified_external" &&
    state.delivery.receipt.evidence?.head_commit === head
  );
}

function exactLifecycleRegistration(integrationRoot, lifecycle, expectedHead) {
  const registrations = parseWorktreeRegistrations(
    runGit(integrationRoot, ["worktree", "list", "--porcelain", "-z"]),
  ).filter(
    (registration) =>
      canonicalListedPath(registration.path) === lifecycle.task_root,
  );
  if (registrations.length !== 1) return false;
  const registration = registrations[0];
  if (
    registration.branch_ref !== lifecycle.branch_ref ||
    registration.head !== expectedHead
  ) {
    return false;
  }
  try {
    return (
      repositoryIdentity(lifecycle.task_root) === lifecycle.repository &&
      worktreeGitDirectory(lifecycle.task_root) === lifecycle.git_dir
    );
  } catch {
    return false;
  }
}

function removeLifecycleWorktree(integrationRoot, lifecycle, expectedHead) {
  if (!exactLifecycleRegistration(integrationRoot, lifecycle, expectedHead)) {
    throw new VNextWorkspaceError(
      "TASK_WORKTREE_IDENTITY_CHANGED",
      "Cleanup refused because the exact task worktree registration changed",
      { task_root: lifecycle.task_root },
    );
  }
  runGit(integrationRoot, [
    "worktree",
    "remove",
    "--force",
    lifecycle.task_root,
  ]);
}

function cleanupTaskWorktree(options) {
  const selection = normalizePreserveIgnored(options.preserveIgnored);
  const lookupCwd = options.cwd || options.integrationRoot;
  const cleanupInventory = inventoryRepositoryTasks({ cwd: lookupCwd });
  const cleanupMatches = cleanupInventory.artifacts.filter(
    (artifact) => artifact.id === options.taskId,
  );
  let located;
  if (cleanupMatches.length === 2) {
    const live = cleanupMatches.find(
      (artifact) =>
        artifact.location === "live" &&
        artifact.status === "readable" &&
        artifact.task.state.cleanup?.status === "pending",
    );
    const archive = cleanupMatches.find(
      (artifact) =>
        artifact.location === "archive" &&
        artifact.status === "readable" &&
        artifact.task.state.cleanup?.status === "completed",
    );
    if (
      live &&
      archive &&
      live.task.state.cleanup.revision ===
        archive.task.state.cleanup.revision &&
      live.task.state.cleanup.archive_path === archive.directory
    ) {
      located = {
        ...live.task,
        root: live.root,
        location: live.location,
        inventory: cleanupInventory,
      };
    }
  }
  located ||= resolveRepositoryTask({ cwd: lookupCwd, taskId: options.taskId });
  if (located.location === "archive") {
    validateCompletedArchive(located.directory);
    if (
      options.preserveIgnored !== undefined &&
      JSON.stringify(selection) !==
        JSON.stringify(located.state.cleanup.preserve_ignored || [])
    ) {
      throw new VNextWorkspaceError(
        "TASK_WORKTREE_CLEANUP_CONFLICT",
        "Completed cleanup cannot preserve a different selection",
      );
    }
    return {
      cleaned: true,
      unchanged: true,
      task_id: options.taskId,
      archive: located.directory,
      preserved_ignored: cleanupEvidenceResult(
        located.directory,
        located.state.cleanup,
      ),
      state: located.state,
    };
  }
  const task = located;
  const state = task.state;
  const lifecycle = state.lifecycle;
  if (!lifecycle) {
    throw new VNextWorkspaceError(
      "TASK_WORKTREE_LIFECYCLE_REQUIRED",
      "Cleanup is available only for a lifecycle-created task worktree",
    );
  }
  const integration = resolveWorkspaceIdentity(
    lifecycle.integration_root,
    lifecycle.integration_root,
  );
  if (
    integration.repository !== lifecycle.repository ||
    !TERMINAL_TASK_STATUSES.has(state.status) ||
    state.attempts.active ||
    state.evidence_attempts?.active ||
    state.uat_server?.cleanup_required
  ) {
    throw new VNextWorkspaceError(
      "TASK_WORKTREE_CLEANUP_NOT_AVAILABLE",
      "Cleanup requires exact lifecycle ownership, terminal state, and no live operation",
      { status: state.status },
    );
  }
  const head = headCommit(lifecycle.task_root);
  if (!exactLifecycleRegistration(integration.path, lifecycle, head)) {
    throw new VNextWorkspaceError(
      "TASK_WORKTREE_IDENTITY_CHANGED",
      "Cleanup refused because the task worktree identity changed",
    );
  }
  assertSafeGitState(lifecycle.task_root);
  const nestedWorktrees = cleanupInventory.registrations.filter(
    (registration) => {
      const relative = path.relative(lifecycle.task_root, registration.path);
      return (
        relative &&
        relative !== ".." &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative)
      );
    },
  );
  if (nestedWorktrees.length > 0) {
    throw new VNextWorkspaceError(
      "TASK_WORKTREE_NESTED_WORKTREES",
      "Cleanup refuses to discard nested registered worktrees, including with destructive authority",
      { paths: nestedWorktrees.map((registration) => registration.path) },
    );
  }
  const dirty = nonTaskStatus(lifecycle.task_root, options.taskId);
  const snapshot = snapshotIgnoredEvidence(lifecycle.task_root, selection);
  const ignoredNonDisposable = ignoredNonDisposablePaths(
    lifecycle.task_root,
    options.taskId,
    selection,
  );
  if (ignoredNonDisposable.length > 0) {
    throw new VNextWorkspaceError(
      "TASK_WORKTREE_IGNORED_CONTENT",
      "Cleanup refuses ignored content that is not a known regenerable lifecycle, dependency, or build artifact",
      { paths: ignoredNonDisposable },
    );
  }
  const merged =
    runGitRaw(
      integration.path,
      ["merge-base", "--is-ancestor", head, integration.head],
      { allowFailure: true },
    ).status === 0;
  const receiptProven = deliveredHeadIsRecoverable(state, head);
  if (
    options.destructive !== true &&
    (dirty.length > 0 || (!merged && !receiptProven))
  ) {
    throw new VNextWorkspaceError(
      "TASK_WORKTREE_PRESERVATION_REQUIRED",
      "Cleanup refuses dirty or unmerged work without explicit destructive authority",
      {
        dirty: dirty.length > 0,
        merged,
        receipt_proven: receiptProven,
      },
    );
  }
  ensureTaskArchivesExcluded(integration.path, integration.repository);
  assertTaskArchiveUntracked(integration.path, options.taskId);
  const archive = taskArchivePath(integration.path, options.taskId);
  const startedAt = (options.now || (() => new Date().toISOString()))();
  let pendingState = state;
  if (state.cleanup === null) {
    pendingState = persistTaskState(task, {
      ...state,
      cleanup: {
        schema: TASK_WORKTREE_CLEANUP_SCHEMA,
        status: "pending",
        revision: state.revision + 1,
        destructive: options.destructive === true,
        preserve_ignored: selection,
        integration_root: integration.path,
        task_root: lifecycle.task_root,
        repository: lifecycle.repository,
        git_dir: lifecycle.git_dir,
        branch_ref: lifecycle.branch_ref,
        cleanup_head: head,
        archive_path: archive,
        manifest: null,
        started_at: startedAt,
        completed_at: null,
      },
      updated_at: startedAt,
    });
  } else if (
    state.cleanup.status !== "pending" ||
    state.cleanup.cleanup_head !== head ||
    state.cleanup.archive_path !== archive ||
    state.cleanup.destructive !== (options.destructive === true) ||
    JSON.stringify(state.cleanup.preserve_ignored || []) !==
      JSON.stringify(selection)
  ) {
    throw new VNextWorkspaceError(
      "TASK_WORKTREE_CLEANUP_CONFLICT",
      "Existing cleanup evidence does not match this exact retry",
    );
  }

  const archiveParent = path.dirname(archive);
  fs.mkdirSync(archiveParent, { recursive: true });
  const lock = acquireTaskStateLock(archiveParent);
  try {
    return publishCleanup(options, {
      integration,
      lifecycle,
      head,
      archive,
      task,
      pendingState,
      selection,
      snapshot,
    });
  } finally {
    lock.release();
  }
}

function publishCleanup(
  options,
  {
    integration,
    lifecycle,
    head,
    archive,
    task,
    pendingState,
    selection,
    snapshot,
  },
) {
  let archivedTask;
  if (fs.existsSync(archive)) {
    archivedTask = validateCompletedArchive(archive, pendingState);
  } else {
    const archiveParent = path.dirname(archive);
    const staging = path.join(
      archiveParent,
      `.${options.taskId}.${process.pid}.${crypto.randomUUID()}.tmp`,
    );
    try {
      fs.cpSync(task.directory, staging, {
        recursive: true,
        errorOnExist: true,
        force: false,
      });
      if (snapshot.length > 0) {
        const bundle = cleanupEvidencePath(
          staging,
          pendingState.cleanup.revision,
        );
        const evidenceParent = path.dirname(bundle);
        const parentStat = fs.lstatSync(evidenceParent, {
          throwIfNoEntry: false,
        });
        if (
          (parentStat && !parentStat.isDirectory()) ||
          fs.lstatSync(bundle, { throwIfNoEntry: false })
        ) {
          throw new VNextWorkspaceError(
            "TASK_WORKTREE_CLEANUP_CONFLICT",
            "Cleanup evidence bundle already exists",
          );
        }
        fs.mkdirSync(evidenceParent, { recursive: true });
        fs.mkdirSync(bundle);
        for (const entry of snapshot) {
          const target = path.join(bundle, "files", entry.path);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.copyFileSync(
            path.join(lifecycle.task_root, entry.path),
            target,
            fs.constants.COPYFILE_EXCL,
          );
          if (
            JSON.stringify(fileDigest(target)) !==
            JSON.stringify({ sha256: entry.sha256, size: entry.size })
          ) {
            throw new VNextWorkspaceError(
              "TASK_WORKTREE_EVIDENCE_CHANGED",
              "Selected evidence changed during preservation",
              { path: entry.path },
            );
          }
        }
        writeJsonReplace(path.join(bundle, "manifest.json"), {
          entries: snapshot,
        });
      }
      const completedAt = (options.now || (() => new Date().toISOString()))();
      const manifest = {
        schema: TASK_WORKTREE_ARCHIVE_MANIFEST_SCHEMA,
        task_id: options.taskId,
        cleanup_revision: pendingState.cleanup.revision,
        entries: archiveEntries(staging),
        created_at: completedAt,
      };
      const completedState = {
        ...pendingState,
        revision: pendingState.revision + 1,
        cleanup: {
          ...pendingState.cleanup,
          status: "completed",
          preserved_ignored: snapshot,
          manifest,
          completed_at: completedAt,
        },
        updated_at: completedAt,
      };
      validateState(completedState, options.taskId);
      writeJsonReplace(path.join(staging, "state.json"), completedState);
      fs.renameSync(staging, archive);
      archivedTask = validateCompletedArchive(archive, pendingState);
    } finally {
      if (fs.existsSync(staging))
        fs.rmSync(staging, { recursive: true, force: true });
    }
  }
  if (
    JSON.stringify(archivedTask.state.cleanup.preserve_ignored || []) !==
      JSON.stringify(selection) ||
    JSON.stringify(archivedTask.state.cleanup.preserved_ignored || []) !==
      JSON.stringify(snapshotIgnoredEvidence(lifecycle.task_root, selection))
  ) {
    throw new VNextWorkspaceError(
      "TASK_WORKTREE_EVIDENCE_CHANGED",
      "Selected evidence no longer matches the published archive",
    );
  }
  const remainingIgnored = ignoredNonDisposablePaths(
    lifecycle.task_root,
    options.taskId,
    selection,
  );
  if (remainingIgnored.length > 0) {
    throw new VNextWorkspaceError(
      "TASK_WORKTREE_IGNORED_CONTENT",
      "Cleanup refuses unselected ignored content",
      { paths: remainingIgnored },
    );
  }
  removeLifecycleWorktree(integration.path, lifecycle, head);
  return {
    cleaned: true,
    unchanged: false,
    task_id: options.taskId,
    integration_root: integration.path,
    former_task_root: lifecycle.task_root,
    branch_ref: lifecycle.branch_ref,
    cleanup_head: head,
    archive,
    preserved_ignored: cleanupEvidenceResult(
      archive,
      archivedTask.state.cleanup,
    ),
    state: archivedTask.state,
  };
}

function reopenArchivedTaskWorktree(options) {
  const located = resolveRepositoryTask({
    cwd: options.cwd,
    taskId: options.taskId,
  });
  if (located.location !== "archive") {
    return {
      task_root: located.root,
      restored: false,
      task: located,
    };
  }
  const lock = acquireTaskStateLock(path.dirname(located.directory));
  try {
    return restoreArchivedTask(options, located);
  } finally {
    lock.release();
  }
}

function restoreArchivedTask(options, located) {
  const archived = validateCompletedArchive(located.directory);
  const state = archived.state;
  const cleanup = state.cleanup;
  const lifecycle = state.lifecycle;
  if (
    state.mode !== "managed" ||
    state.status !== "delivered" ||
    !cleanup ||
    cleanup.status !== "completed"
  ) {
    throw new VNextWorkspaceError(
      "MANAGED_REOPEN_NOT_AVAILABLE",
      "Only a completed archive for delivered Managed work can be restored",
    );
  }
  const integration = resolveWorkspaceIdentity(
    lifecycle.integration_root,
    lifecycle.integration_root,
  );
  if (
    integration.repository !== lifecycle.repository ||
    fs.lstatSync(lifecycle.task_root, { throwIfNoEntry: false }) ||
    parseWorktreeRegistrations(
      runGit(integration.path, ["worktree", "list", "--porcelain", "-z"]),
    ).some(
      (registration) =>
        canonicalListedPath(registration.path) === lifecycle.task_root,
    ) ||
    exactRefTarget(integration.path, lifecycle.branch_ref) !==
      cleanup.cleanup_head
  ) {
    throw new VNextWorkspaceError(
      "TASK_WORKTREE_RESTORE_COLLISION",
      "Archived task branch, commit, path, or registration is no longer restorable",
    );
  }
  const holding = `${located.directory}.restore-${
    process.pid
  }-${crypto.randomUUID()}`;
  const nested =
    lifecycle.task_root ===
    path.join(integration.path, ".do", "worktrees", options.taskId);
  if (nested) {
    prepareNestedTaskWorktree(
      integration.path,
      integration.repository,
      lifecycle.task_root,
    );
  }
  fs.renameSync(located.directory, holding);
  let added = false;
  try {
    runGit(integration.path, [
      "worktree",
      "add",
      lifecycle.task_root,
      lifecycle.branch_ref.slice("refs/heads/".length),
    ]);
    added = true;
    const identity = resolveWorkspaceIdentity(
      integration.path,
      lifecycle.task_root,
    );
    if (
      identity.head !== cleanup.cleanup_head ||
      identity.branch_ref !== lifecycle.branch_ref ||
      identity.repository !== lifecycle.repository
    ) {
      throw new VNextWorkspaceError(
        "TASK_WORKTREE_RESTORE_MISMATCH",
        "Restored worktree does not match the archived branch and cleanup commit",
      );
    }
    const diagnostics = nested
      ? taskStateDiagnostics(identity.path, options.taskId)
      : [];
    const targetDirectory = path.join(
      identity.path,
      ".do",
      "tasks",
      options.taskId,
    );
    fs.mkdirSync(path.dirname(targetDirectory), { recursive: true });
    fs.cpSync(holding, targetDirectory, {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
    const restoredState = {
      ...state,
      revision: state.revision + 1,
      workspace: { ...state.workspace, git_dir: identity.git_dir },
      lifecycle: { ...lifecycle, git_dir: identity.git_dir },
      cleanup: null,
      updated_at: (options.now || (() => new Date().toISOString()))(),
    };
    validateState(restoredState, options.taskId);
    writeJsonReplace(path.join(targetDirectory, "state.json"), restoredState);
    const task = readTask({ cwd: identity.path, taskId: options.taskId });
    const reopened = options.reopen
      ? options.reopen(identity.path, task)
      : null;
    fs.rmSync(holding, { recursive: true, force: false });
    return {
      task_root: identity.path,
      restored: true,
      task: readTask({ cwd: identity.path, taskId: options.taskId }),
      ...(diagnostics.length ? { diagnostics } : {}),
      reopened:
        reopened && diagnostics.length
          ? {
              ...reopened,
              diagnostics: [...(reopened.diagnostics || []), ...diagnostics],
            }
          : reopened,
    };
  } catch (error) {
    try {
      if (
        added &&
        exactLifecycleRegistration(
          integration.path,
          {
            ...lifecycle,
            git_dir: fs.existsSync(lifecycle.task_root)
              ? worktreeGitDirectory(lifecycle.task_root)
              : lifecycle.git_dir,
          },
          cleanup.cleanup_head,
        )
      ) {
        runGit(integration.path, [
          "worktree",
          "remove",
          "--force",
          lifecycle.task_root,
        ]);
      }
      if (!fs.existsSync(located.directory) && fs.existsSync(holding))
        fs.renameSync(holding, located.directory);
    } catch (rollbackError) {
      error.details = {
        ...(error.details || {}),
        recovery: {
          task_id: options.taskId,
          archive_holding: holding,
          task_root: lifecycle.task_root,
          cause: rollbackError.message,
        },
      };
    }
    throw error;
  }
}

function canonicalListedPath(value) {
  try {
    return fs.realpathSync(value);
  } catch (error) {
    if (error && error.code === "ENOENT") return path.resolve(value);
    throw error;
  }
}

function assertUniqueRegistration(primaryPath, targetPath) {
  const listed = parseWorktreePaths(
    runGit(primaryPath, ["worktree", "list", "--porcelain", "-z"]),
  );
  const matches = listed.filter(
    (listedPath) => canonicalListedPath(listedPath) === targetPath,
  );
  if (matches.length === 0) {
    throw new VNextWorkspaceError(
      "WORKSPACE_NOT_REGISTERED",
      "The exact workspace path is not registered as a worktree",
      { path: targetPath, registered_paths: listed },
    );
  }
  if (matches.length !== 1) {
    throw new VNextWorkspaceError(
      "WORKSPACE_AMBIGUOUS",
      "The workspace path has more than one matching worktree registration",
      { path: targetPath, matches },
    );
  }
}

function symbolicBranch(workspacePath) {
  const result = runGitRaw(workspacePath, ["symbolic-ref", "-q", "HEAD"], {
    allowFailure: true,
  });
  if (result.status !== 0 || !result.stdout.trim()) {
    throw new VNextWorkspaceError(
      "UNSAFE_DETACHED_HEAD",
      "Managed work requires an attached branch in the selected worktree",
      { path: workspacePath },
    );
  }
  return result.stdout.trim();
}

function headCommit(workspacePath, options = {}) {
  const result = runGitRaw(
    workspacePath,
    ["rev-parse", "--verify", "HEAD^{commit}"],
    { ...options, allowFailure: true },
  );
  if (result.status !== 0 || !/^[0-9a-f]{40,64}$/.test(result.stdout.trim())) {
    throw new VNextWorkspaceError(
      "UNSAFE_UNBORN_HEAD",
      "Managed work requires an existing HEAD commit",
      { path: workspacePath },
    );
  }
  return result.stdout.trim();
}

function resolveLocalCommit(workspacePath, ref, options = {}) {
  const result = runGitRaw(
    workspacePath,
    ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
    { ...options, allowFailure: true },
  );
  return result.status === 0 ? result.stdout.trim() : null;
}

function gitPath(workspacePath, marker) {
  const value = runGit(workspacePath, [
    "rev-parse",
    "--git-path",
    marker,
  ]).trim();
  return path.isAbsolute(value) ? value : path.resolve(workspacePath, value);
}

function assertSafeGitState(workspacePath, options = {}) {
  symbolicBranch(workspacePath);
  headCommit(workspacePath, options);
  for (const [marker, operation] of GIT_OPERATION_MARKERS) {
    if (fs.existsSync(gitPath(workspacePath, marker))) {
      throw new VNextWorkspaceError(
        "UNSAFE_GIT_OPERATION",
        `Managed work is refused while ${operation} is in progress`,
        { path: workspacePath, operation, marker },
      );
    }
  }
  const unmerged = runGit(workspacePath, ["ls-files", "-u", "-z"], {
    ...options,
    encoding: null,
  });
  if (unmerged.length > 0) {
    throw new VNextWorkspaceError(
      "UNSAFE_UNRESOLVED_INDEX",
      "Managed work is refused while the index contains unresolved entries",
      { path: workspacePath },
    );
  }
}

function resolveRegisteredWorkspace(primaryPath, selectedPath) {
  const primary = canonicalExistingDirectory(
    primaryPath,
    "PRIMARY_WORKSPACE_MISSING",
  );
  const target = canonicalExistingDirectory(selectedPath);
  const primaryRepository = repositoryIdentity(primary);
  const targetRepository = repositoryIdentity(target);
  if (targetRepository !== primaryRepository) {
    throw new VNextWorkspaceError(
      "WORKSPACE_FOREIGN",
      "The selected path belongs to a different Git repository",
      {
        path: target,
        expected_repository: primaryRepository,
        actual_repository: targetRepository,
      },
    );
  }
  const root = worktreeRoot(target);
  if (root !== target) {
    throw new VNextWorkspaceError(
      "WORKSPACE_PATH_MISMATCH",
      "The workspace must name the exact worktree root",
      { path: target, worktree_root: root },
    );
  }
  assertUniqueRegistration(primary, target);
  return {
    path: target,
    repository: primaryRepository,
    git_dir: worktreeGitDirectory(target),
  };
}

function resolveWorkspaceIdentity(
  primaryPath,
  selectedPath = primaryPath,
  options,
) {
  const identity = resolveRegisteredWorkspace(primaryPath, selectedPath);
  assertSafeGitState(identity.path, options);
  return {
    ...identity,
    branch_ref: symbolicBranch(identity.path),
    head: headCommit(identity.path, options),
  };
}

function taskPathspec(taskId) {
  return `.do/tasks/${taskId}`;
}

function withPrivateIndex(workspacePath, callback) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "do-vnext-index-"));
  const indexPath = path.join(temporary, "index");
  const env = { GIT_INDEX_FILE: indexPath };
  try {
    return callback(env);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

function removeTaskPath(workspacePath, taskId, options) {
  runGit(
    workspacePath,
    ["rm", "-r", "--cached", "--ignore-unmatch", "--", taskPathspec(taskId)],
    options,
  );
}

function snapshotVisibleTree(workspacePath, taskId, options = {}) {
  return withPrivateIndex(workspacePath, (indexEnv) => {
    const gitOptions = { ...options, env: { ...options.env, ...indexEnv } };
    runGit(workspacePath, ["read-tree", options.seed || "HEAD"], gitOptions);
    runGit(workspacePath, ["add", "-A", "--", "."], gitOptions);
    removeTaskPath(workspacePath, taskId, gitOptions);
    return runGit(workspacePath, ["write-tree"], gitOptions).trim();
  });
}

function statusDigest(workspacePath, taskId, tree, options = {}) {
  const status = runGit(
    workspacePath,
    [
      "status",
      "--porcelain=v2",
      "-z",
      "--untracked-files=all",
      "--",
      ".",
      `:(exclude)${taskPathspec(taskId)}`,
    ],
    { ...options, encoding: null },
  );
  return crypto
    .createHash("sha256")
    .update(Buffer.from(`${tree}\0`, "utf8"))
    .update(status)
    .digest("hex");
}

function createSnapshotCommit(
  workspacePath,
  tree,
  parent,
  message,
  options = {},
) {
  const identity = {
    GIT_AUTHOR_NAME: "do-lang",
    GIT_AUTHOR_EMAIL: "do-lang@localhost",
    GIT_COMMITTER_NAME: "do-lang",
    GIT_COMMITTER_EMAIL: "do-lang@localhost",
  };
  return runGit(
    workspacePath,
    ["commit-tree", tree, "-p", parent, "-m", message],
    { ...options, env: { ...options.env, ...identity } },
  ).trim();
}

function exactRefTarget(workspacePath, ref, options = {}) {
  const result = runGitRaw(workspacePath, ["rev-parse", "--verify", ref], {
    ...options,
    allowFailure: true,
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

function createPrivateRef(workspacePath, ref, target) {
  if (exactRefTarget(workspacePath, ref) !== null) {
    throw new VNextWorkspaceError(
      "WORKSPACE_BASELINE_EXISTS",
      `Task-owned Git ref already exists: ${ref}`,
      { ref },
    );
  }
  runGit(workspacePath, ["update-ref", ref, target, ""]);
}

function deletePrivateRefIfExact(workspacePath, ref, target) {
  if (
    typeof target === "string" &&
    exactRefTarget(workspacePath, ref) === target
  ) {
    runGit(workspacePath, ["update-ref", "-d", ref, target]);
  }
}

function captureWorkspaceBaseline(options) {
  const identity = resolveWorkspaceIdentity(
    options.cwd || process.cwd(),
    options.path || options.cwd || process.cwd(),
  );
  const ref = `refs/do/tasks/${options.taskId}/baseline`;
  if (exactRefTarget(identity.path, ref) !== null) {
    throw new VNextWorkspaceError(
      "WORKSPACE_BASELINE_EXISTS",
      "The pre-edit baseline ref already exists and cannot be replaced",
      { ref },
    );
  }
  const tree = snapshotVisibleTree(identity.path, options.taskId);
  const snapshotCommit = createSnapshotCommit(
    identity.path,
    tree,
    identity.head,
    `do-lang baseline for ${options.taskId}`,
  );
  createPrivateRef(identity.path, ref, snapshotCommit);
  const now = (options.now || (() => new Date().toISOString()))();
  return {
    schema: BASELINE_SCHEMA,
    kind: "worktree",
    path: identity.path,
    repository: identity.repository,
    git_dir: identity.git_dir,
    branch_ref: identity.branch_ref,
    baseline_head: identity.head,
    baseline_tree: tree,
    baseline_snapshot_commit: snapshotCommit,
    baseline_ref: ref,
    baseline_status_digest: statusDigest(identity.path, options.taskId, tree),
    captured_at: now,
    source: "snapshot",
  };
}

function verifyObject(workspacePath, object, expectedType, field, options) {
  if (typeof object !== "string" || !/^[0-9a-f]{40,64}$/.test(object)) {
    throw new VNextWorkspaceError(
      "INVALID_WORKSPACE_BASELINE",
      `${field} must be a full Git object id`,
    );
  }
  const type = runGit(
    workspacePath,
    ["cat-file", "-t", object],
    options,
  ).trim();
  if (type !== expectedType) {
    throw new VNextWorkspaceError(
      "INVALID_WORKSPACE_BASELINE",
      `${field} must identify a Git ${expectedType}`,
      { field, object, actual_type: type },
    );
  }
}

function verifyBoundWorkspace(cwd, binding, options = {}) {
  if (!binding) {
    throw new VNextWorkspaceError(
      "WORKSPACE_ADOPTION_REQUIRED",
      "This task has no authoritative Git boundary",
    );
  }
  const identity = resolveWorkspaceIdentity(cwd, binding.path, options);
  for (const [field, actual] of [
    ["repository", identity.repository],
    ["git_dir", identity.git_dir],
    ["branch_ref", identity.branch_ref],
  ]) {
    if (binding[field] !== actual) {
      throw new VNextWorkspaceError(
        "WORKSPACE_IDENTITY_CHANGED",
        `The selected worktree no longer matches workspace.${field}`,
        { field, expected: binding[field], actual },
      );
    }
  }
  verifyObject(
    identity.path,
    binding.baseline_head,
    "commit",
    "baseline_head",
    options,
  );
  verifyObject(
    identity.path,
    binding.baseline_tree,
    "tree",
    "baseline_tree",
    options,
  );
  verifyObject(
    identity.path,
    binding.baseline_snapshot_commit,
    "commit",
    "baseline_snapshot_commit",
    options,
  );
  const refTarget = exactRefTarget(
    identity.path,
    binding.baseline_ref,
    options,
  );
  if (refTarget !== binding.baseline_snapshot_commit) {
    throw new VNextWorkspaceError(
      "WORKSPACE_BASELINE_REF_CHANGED",
      "The task-owned baseline ref is missing or has changed",
      {
        ref: binding.baseline_ref,
        expected: binding.baseline_snapshot_commit,
        actual: refTarget,
      },
    );
  }
  const commitTree = runGit(
    identity.path,
    ["show", "-s", "--format=%T", binding.baseline_snapshot_commit],
    options,
  ).trim();
  if (commitTree !== binding.baseline_tree) {
    throw new VNextWorkspaceError(
      "WORKSPACE_BASELINE_REF_CHANGED",
      "The baseline snapshot commit no longer identifies the recorded tree",
    );
  }
  const related = runGitRaw(
    identity.path,
    ["merge-base", "--is-ancestor", binding.baseline_head, identity.head],
    { ...options, allowFailure: true },
  );
  if (related.status !== 0) {
    throw new VNextWorkspaceError(
      "WORKSPACE_BRANCH_DIVERGED",
      "The current branch no longer descends from the task baseline commit",
      { baseline_head: binding.baseline_head, current_head: identity.head },
    );
  }
  return {
    ...binding,
    verified: true,
    bound: true,
    current_head: identity.head,
  };
}

function inspectWorkspace(options) {
  const task = readTask(options);
  if (task.state.workspace === null) {
    return {
      kind: "unbound",
      path: canonicalExistingDirectory(options.cwd || process.cwd()),
      bound: false,
      verified: false,
      adoption_required: true,
    };
  }
  return verifyBoundWorkspace(
    options.cwd || process.cwd(),
    task.state.workspace,
  );
}

function requireManagedWorkspace(options) {
  const task = readTask(options);
  if (task.state.workspace !== null) {
    return verifyBoundWorkspace(
      options.cwd || process.cwd(),
      task.state.workspace,
    );
  }
  if (task.state.mode !== "managed") {
    return {
      kind: "unbound",
      path: canonicalExistingDirectory(options.cwd || process.cwd()),
      bound: false,
      verified: false,
      adoption_required: false,
    };
  }
  return verifyBoundWorkspace(
    options.cwd || process.cwd(),
    task.state.workspace,
  );
}

function changedFiles(workspacePath, baseTree, finalTree) {
  const output = runGit(
    workspacePath,
    [
      "diff-tree",
      "--no-commit-id",
      "--name-only",
      "-r",
      "-z",
      "--find-renames",
      baseTree,
      finalTree,
    ],
    { encoding: null },
  );
  return output
    .toString("utf8")
    .split("\0")
    .filter((entry) => entry.length > 0);
}

function deliveryChangedFiles(
  workspacePath,
  baseTree,
  finalTree,
  options = {},
) {
  const output = runGit(
    workspacePath,
    [
      "diff-tree",
      "--no-commit-id",
      "--name-only",
      "-r",
      "-z",
      "--no-renames",
      baseTree,
      finalTree,
    ],
    { ...options, encoding: null },
  );
  return output
    .toString("utf8")
    .split("\0")
    .filter((entry) => entry.length > 0);
}

function treeEntries(workspacePath, tree, files) {
  const output = runGit(
    workspacePath,
    [
      "ls-tree",
      "-z",
      "--full-tree",
      tree,
      "--",
      ...files.map((file) => `:(literal)${file}`),
    ],
    { encoding: null },
  );
  return new Map(
    output
      .toString("utf8")
      .split("\0")
      .filter(Boolean)
      .map((entry) => {
        const separator = entry.indexOf("\t");
        const [mode, type, object] = entry.slice(0, separator).split(" ");
        const file = entry.slice(separator + 1);
        return [file, { mode, type, object }];
      }),
  );
}

function verifySnapshotTree(binding, snapshot, expectedRef, code, label) {
  if (
    snapshot.ref !== expectedRef ||
    exactRefTarget(binding.path, expectedRef) !== snapshot.commit
  ) {
    throw new VNextWorkspaceError(
      code,
      `The ${label} ref is missing or no longer names its snapshot`,
      { expected_ref: expectedRef, observed_ref: snapshot.ref },
    );
  }
  verifyObject(binding.path, snapshot.commit, "commit", `${label} snapshot`);
  const tree = runGit(binding.path, [
    "show",
    "-s",
    "--format=%T",
    snapshot.commit,
  ]).trim();
  if (tree !== snapshot.tree) {
    throw new VNextWorkspaceError(
      code,
      `The ${label} snapshot no longer names its recorded tree`,
    );
  }
  return tree;
}

function verifyApprovedReviewTree(binding, state, code) {
  const { latest_approved_scope: scope } = state.reviews;
  const epoch = state.revision_epochs.current;
  if (!scope || scope.epoch !== epoch.number || needsBaseRefreshReview(state)) {
    throw new VNextWorkspaceError(
      code,
      "The latest approved Managed review scope is required",
    );
  }
  return verifyReviewSnapshot(binding, state.task_id, epoch, scope, code);
}

function verifyReviewSnapshot(binding, taskId, epoch, scope, code) {
  const { reviewRef } = revisionArtifactIdentity(
    taskId,
    epoch.number,
    epoch.artifact_namespace,
    "code",
    scope.ordinal,
  );
  return verifySnapshotTree(
    binding,
    {
      ref: scope.final_ref,
      commit: scope.final_snapshot_commit,
      tree: scope.final_tree,
    },
    reviewRef,
    code,
    "latest approved review",
  );
}

function verifyBaseRefreshReviewTree(binding, state, sourceTree) {
  if (!state.base_refreshes?.length) return;
  const code = "BASE_REFRESH_REVIEW_REQUIRED";
  if (verifyApprovedReviewTree(binding, state, code) !== sourceTree) {
    throw new VNextWorkspaceError(
      code,
      "The current source differs from the approved post-refresh review tree. " +
        "To keep the changes, set them aside and restore the exact approved tree. " +
        "Reapply the changes during the authorized repair, after its anchor is captured, " +
        "then complete a fresh code review before verification.",
    );
  }
}

function verifyNoOpRepairTree(binding, task, ordinal, code) {
  const state = task.state;
  const anchor = state.reviews.latest_repair_anchor;
  const epoch = state.revision_epochs.current;
  const { ref } = repairArtifactIdentity(
    state.task_id,
    epoch.number,
    epoch.artifact_namespace,
    anchor.ordinal,
  );
  const tree = verifySnapshotTree(
    binding,
    {
      ref: anchor.ref,
      commit: anchor.snapshot_commit,
      tree: anchor.tree,
    },
    ref,
    code,
    "latest repair anchor",
  );
  const review = revisionArtifactIdentity(
    state.task_id,
    epoch.number,
    epoch.artifact_namespace,
    "code",
    ordinal,
  );
  const providerPrefix = `${path.basename(review.artifact, ".md")}-provider-`;
  const artifacts = fs.readdirSync(path.join(task.directory, "reviews"));
  if (
    exactRefTarget(binding.path, review.reviewRef) !== null ||
    artifacts.some(
      (name) =>
        [review.artifact, review.patch, review.changedFiles].includes(name) ||
        name.startsWith(providerPrefix),
    )
  ) {
    throw new VNextWorkspaceError(
      code,
      "The repair review ordinal already has Git or provider evidence; resolve that review first",
    );
  }
  return tree;
}

function deliveryProofFiles(binding, state, snapshotTree) {
  const baseline = state.workspace.baseline_tree;
  const current = deliveryChangedFiles(binding.path, baseline, snapshotTree);
  const refresh = state.base_refreshes?.at(-1);
  if (state.mode !== "managed" || (refresh && current.length)) return current;

  // Restored paths can come from any approved round, including one closed
  // by start-feature. After a refresh, whole-tree proof needs only one
  // nonempty approved delta on the active baseline.
  const files = new Set(current);
  const { history } = state.revision_epochs;
  const code = "DELIVERY_TASK_CONTENT_UNPROVEN";
  for (let i = history.length - 1; i >= 0; i--) {
    const epoch = history[i];
    if (refresh && epoch.number < refresh.epoch) break;
    const scope = epoch.reviews.latest_approved_scope;
    if (!scope && epoch.delivery.status !== "recorded") continue;
    if (!scope || scope.epoch !== epoch.number) {
      throw new VNextWorkspaceError(
        code,
        `Missing or inconsistent approved review scope for round ${epoch.number}`,
      );
    }
    try {
      const tree = verifyReviewSnapshot(
        binding,
        state.task_id,
        epoch,
        scope,
        code,
      );
      for (const file of deliveryChangedFiles(binding.path, baseline, tree)) {
        files.add(file);
      }
    } catch (error) {
      throw new VNextWorkspaceError(
        code,
        `Cannot prove the approved snapshot for round ${epoch.number}: ${error.message}`,
        error.details,
      );
    }
    if (refresh && files.size) break;
  }
  if (
    !current.length &&
    files.size &&
    binding.current_head === binding.baseline_head
  ) {
    throw new VNextWorkspaceError(
      code,
      "The active base commit cannot prove a committed full revert",
    );
  }
  return [...files];
}

function verifyTaskContentInCommit(binding, task, commit) {
  let snapshotTree;
  let source;
  if (task.state.mode === "managed") {
    snapshotTree = verifyApprovedReviewTree(
      binding,
      task.state,
      "DELIVERY_TASK_CONTENT_UNPROVEN",
    );
    source = "approved_review_scope";
  } else {
    snapshotTree = snapshotVisibleTree(binding.path, task.state.task_id);
    source = "current_task_delta";
  }

  const files = deliveryProofFiles(binding, task.state, snapshotTree);
  assertTaskExcluded(files, task.state.task_id);
  if (files.length === 0) {
    throw new VNextWorkspaceError(
      "DELIVERY_TASK_CONTENT_UNPROVEN",
      "External delivery cannot prove any task-owned change after the immutable baseline",
    );
  }
  if (task.state.base_refreshes?.length) {
    const verification = task.state.verification.current;
    const committedTree = withPrivateIndex(binding.path, (env) => {
      runGit(binding.path, ["read-tree", commit], { env });
      removeTaskPath(binding.path, task.state.task_id, { env });
      return runGit(binding.path, ["write-tree"], { env }).trim();
    });
    if (
      verification?.status !== "completed" ||
      verification.source_tree !== snapshotTree ||
      committedTree !== snapshotTree
    ) {
      throw new VNextWorkspaceError(
        "DELIVERY_TASK_CONTENT_UNPROVEN",
        "The authorized commit must exactly match the approved and verified post-refresh tree",
        {
          commit,
          committed_tree: committedTree,
          approved_tree: snapshotTree,
          verified_tree: verification?.source_tree ?? null,
          mismatches:
            committedTree === snapshotTree
              ? []
              : deliveryChangedFiles(binding.path, snapshotTree, committedTree).map(
                  (file) => ({ file }),
                ),
        },
      );
    }
    return {
      source,
      snapshot_tree: snapshotTree,
      changed_files: files,
      matched_entries: files.length,
      committed_tree: committedTree,
    };
  }

  const expected = treeEntries(binding.path, snapshotTree, files);
  const observed = treeEntries(binding.path, commit, files);
  const mismatches = files
    .filter(
      (file) =>
        JSON.stringify(expected.get(file) || null) !==
        JSON.stringify(observed.get(file) || null),
    )
    .map((file) => ({
      file,
      expected: expected.get(file) || null,
      observed: observed.get(file) || null,
    }));
  if (mismatches.length > 0) {
    throw new VNextWorkspaceError(
      "DELIVERY_TASK_CONTENT_UNPROVEN",
      "The authorized commit does not contain the task's latest approved or " +
        "current task-owned snapshot",
      { commit, mismatches },
    );
  }
  return {
    source,
    snapshot_tree: snapshotTree,
    changed_files: files,
    matched_entries: files.length,
  };
}

function sha256(content) {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function assertTaskExcluded(files, taskId) {
  const excluded = taskPathspec(taskId);
  if (
    files.some((file) => file === excluded || file.startsWith(`${excluded}/`))
  ) {
    throw new VNextWorkspaceError(
      "REVIEW_SCOPE_EXCLUSION_MISMATCH",
      "The review scope included the current task's machine-owned directory",
      { excluded, changed_files: files },
    );
  }
  return excluded;
}

function reviewPatchDigest(filePath) {
  const decoder = new StringDecoder("utf8");
  let hasContent = false;
  const digest = fileDigest(filePath, (chunk) => {
    hasContent ||= /\S/.test(decoder.write(chunk));
  });
  return hasContent || /\S/.test(decoder.end()) ? digest.sha256 : null;
}

function captureReviewScope(options) {
  const task = readTask(options);
  const binding = verifyBoundWorkspace(
    options.cwd || process.cwd(),
    task.state.workspace,
  );
  const pending = task.state.reviews.pending_adjudication;
  if (!pending || pending.kind !== "code" || pending.provider_result !== null) {
    throw new VNextWorkspaceError(
      "REVIEW_SCOPE_NOT_AVAILABLE",
      "A code-review scope requires the pending unfulfilled code-review ordinal",
    );
  }
  if (pending.scope) {
    throw new VNextWorkspaceError(
      "REVIEW_SCOPE_EXISTS",
      "The pending review ordinal already owns an immutable scope",
    );
  }
  const epoch = task.state.revision_epochs.current;
  const refresh = task.state.base_refreshes?.at(-1);
  const approved = task.state.reviews.latest_approved_scope;
  // Until the refreshed delta is approved, a repair anchor cannot replace its base.
  const requiresCumulativeReview =
    refresh?.epoch === epoch.number &&
    (!approved || approved.ordinal <= refresh.code_review_used);
  const anchor = requiresCumulativeReview
    ? null
    : pending.ordinal === 1 && epoch.execution_anchor
      ? epoch.execution_anchor
      : task.state.reviews.latest_repair_anchor;
  const base = anchor || {
    ref: task.state.workspace.baseline_ref,
    tree: task.state.workspace.baseline_tree,
    kind: "task_baseline",
  };
  const finalTree = snapshotVisibleTree(binding.path, options.taskId);
  const files = changedFiles(binding.path, base.tree, finalTree);
  const excludedTaskPath = assertTaskExcluded(files, options.taskId);
  const ordinal = pending.ordinal;
  const identity = revisionArtifactIdentity(
    options.taskId,
    epoch.number,
    epoch.artifact_namespace,
    "code",
    ordinal,
  );
  const ref = identity.reviewRef;
  const reviews = path.join(task.directory, "reviews");
  const patchPath = path.join(reviews, identity.patch);
  const filesPath = path.join(reviews, identity.changedFiles);
  const filesJson = `${JSON.stringify(files, null, 2)}\n`;
  const staged = path.join(
    reviews,
    `.${identity.patch}.${crypto.randomUUID()}.tmp`,
  );
  const stderrPath = `${staged}.stderr`;
  const owned = new Set();
  let ownedCommit;
  function withExclusiveFile(filePath, write) {
    const fd = fs.openSync(filePath, "wx", 0o600);
    owned.add(filePath);
    try {
      return write(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
  try {
    const args = [
      "diff",
      "--binary",
      "--full-index",
      "--find-renames",
      base.tree,
      finalTree,
      "--",
    ];
    const result = withExclusiveFile(staged, (stdout) =>
      withExclusiveFile(stderrPath, (stderr) =>
        spawnSync("git", ["-C", binding.path, ...args], {
          stdio: ["ignore", stdout, stderr],
        }),
      ),
    );
    if (result.error || result.status !== 0) {
      throw gitFailure(binding.path, args, result, staged, stderrPath);
    }
    const patchDigest = reviewPatchDigest(staged);
    if (!patchDigest || files.length === 0) {
      throw new VNextWorkspaceError(
        "EMPTY_REVIEW_SCOPE",
        "Code review refuses an empty or ambiguous task-owned diff",
        { base_tree: base.tree, final_tree: finalTree, changed_files: files },
      );
    }
    const finalCommit = createSnapshotCommit(
      binding.path,
      finalTree,
      binding.current_head,
      `do-lang code review ${ordinal} for ${options.taskId}`,
    );
    createPrivateRef(binding.path, ref, finalCommit);
    ownedCommit = finalCommit;
    fs.linkSync(staged, patchPath);
    owned.add(patchPath);
    withExclusiveFile(filesPath, (fd) => fs.writeFileSync(fd, filesJson));
    for (const temporary of [staged, stderrPath]) {
      fs.unlinkSync(temporary);
      owned.delete(temporary);
    }
    const scope = {
      epoch: epoch.number,
      ordinal,
      base_kind: base.kind,
      base_ref: base.ref,
      base_tree: base.tree,
      final_ref: ref,
      final_tree: finalTree,
      final_snapshot_commit: finalCommit,
      patch_path: patchPath,
      patch_digest: patchDigest,
      changed_files_path: filesPath,
      changed_files_digest: sha256(filesJson),
      changed_files: files,
      excluded_task_path: excludedTaskPath,
      captured_at: (options.now || (() => new Date().toISOString()))(),
    };
    const state = persistTaskState(task, {
      ...task.state,
      reviews: {
        ...task.state.reviews,
        pending_adjudication: { ...pending, scope },
      },
      updated_at: scope.captured_at,
    });
    return { directory: task.directory, scope, state };
  } catch (error) {
    let cleanupError;
    for (const filePath of owned) {
      try {
        fs.unlinkSync(filePath);
      } catch (unlinkError) {
        if (unlinkError.code !== "ENOENT") cleanupError ??= unlinkError;
      }
    }
    if (ownedCommit) deletePrivateRefIfExact(binding.path, ref, ownedCommit);
    throw cleanupError || error;
  }
}

function readReviewScope(options) {
  const task = readTask(options);
  const binding = verifyBoundWorkspace(
    options.cwd || process.cwd(),
    task.state.workspace,
  );
  const pending = task.state.reviews.pending_adjudication;
  if (
    !pending ||
    pending.kind !== "code" ||
    pending.ordinal !== options.ordinal ||
    !pending.scope
  ) {
    throw new VNextWorkspaceError(
      "REVIEW_SCOPE_NOT_AVAILABLE",
      "The exact pending code-review ordinal has no persisted kernel scope",
    );
  }
  const scope = pending.scope;
  const epoch = task.state.revision_epochs.current;
  const identity = revisionArtifactIdentity(
    options.taskId,
    epoch.number,
    epoch.artifact_namespace,
    "code",
    pending.ordinal,
  );
  const expectedPatchPath = path.join(
    task.directory,
    "reviews",
    identity.patch,
  );
  const expectedFilesPath = path.join(
    task.directory,
    "reviews",
    identity.changedFiles,
  );
  if (
    scope.epoch !== epoch.number ||
    scope.ordinal !== pending.ordinal ||
    scope.final_ref !== identity.reviewRef ||
    path.resolve(scope.patch_path) !== expectedPatchPath ||
    path.resolve(scope.changed_files_path) !== expectedFilesPath ||
    scope.excluded_task_path !== taskPathspec(options.taskId)
  ) {
    throw new VNextWorkspaceError(
      "REVIEW_SCOPE_EXCLUSION_MISMATCH",
      "The persisted review scope paths or task exclusion are ambiguous",
    );
  }
  let patchBytes;
  let filesJson;
  let files;
  try {
    patchBytes = fs.readFileSync(scope.patch_path);
    filesJson = fs.readFileSync(scope.changed_files_path, "utf8");
    files = JSON.parse(filesJson);
  } catch (error) {
    throw new VNextWorkspaceError(
      "REVIEW_SCOPE_INVALID",
      "The persisted review scope artifacts are missing or unreadable",
      { cause: error.message },
    );
  }
  const patch =
    sha256(patchBytes) === scope.patch_digest
      ? patchBytes.toString("utf8")
      : "";
  if (
    !/\S/.test(patch) ||
    sha256(filesJson) !== scope.changed_files_digest ||
    JSON.stringify(files) !== JSON.stringify(scope.changed_files) ||
    !Array.isArray(files) ||
    files.length === 0
  ) {
    throw new VNextWorkspaceError(
      "REVIEW_SCOPE_INVALID",
      "The persisted review patch or changed-file evidence no longer matches its digest",
    );
  }
  assertTaskExcluded(files, options.taskId);
  for (const [ref, expected] of [
    [
      scope.base_ref,
      scope.base_kind === "task_baseline"
        ? task.state.workspace.baseline_snapshot_commit
        : scope.base_kind === "execution"
          ? epoch.execution_anchor.snapshot_commit
          : task.state.reviews.latest_repair_anchor?.snapshot_commit,
    ],
    [scope.final_ref, scope.final_snapshot_commit],
  ]) {
    if (!expected || exactRefTarget(binding.path, ref) !== expected) {
      throw new VNextWorkspaceError(
        "REVIEW_SCOPE_REF_CHANGED",
        "A persisted review-scope ref is missing or no longer names its recorded snapshot",
        { ref, expected: expected || null },
      );
    }
  }
  const finalTree = runGit(binding.path, [
    "show",
    "-s",
    "--format=%T",
    scope.final_snapshot_commit,
  ]).trim();
  if (finalTree !== scope.final_tree) {
    throw new VNextWorkspaceError(
      "REVIEW_SCOPE_REF_CHANGED",
      "The persisted final review snapshot no longer names its recorded tree",
    );
  }
  return { scope, patch, changed_files: files };
}

// Called under the task revision lock so a retry cannot adopt a ref while
// another claim is rolling it back. Publish ownership and the base together.
function writeExecutionClaim(task, next) {
  const { task_id: taskId, workspace, revision_epochs } = task.state;
  const binding = verifyBoundWorkspace(
    path.resolve(task.directory, "..", "..", ".."),
    workspace,
  );
  const epoch = revision_epochs.current;
  const ref = executionAnchorRef(taskId, epoch.number);
  const saved = epoch.execution_anchor;
  if (saved) {
    verifySnapshotTree(
      binding,
      { ref: saved.ref, commit: saved.snapshot_commit, tree: saved.tree },
      ref,
      "EXECUTION_ANCHOR_CHANGED",
      "execution anchor",
    );
    return writeLockedTaskState(task, next);
  }
  const tree = snapshotVisibleTree(binding.path, taskId);
  // A crash between ref creation and state publication must reproduce the
  // same commit only for this epoch, HEAD and still-unmodified visible tree.
  const commit = createSnapshotCommit(
    binding.path,
    tree,
    binding.current_head,
    `do-lang execution base for ${taskId} epoch ${epoch.number}`,
    {
      env: {
        GIT_AUTHOR_DATE: epoch.opened_at,
        GIT_COMMITTER_DATE: epoch.opened_at,
      },
    },
  );
  const existing = exactRefTarget(binding.path, ref);
  if (existing !== null && existing !== commit) {
    throw new VNextWorkspaceError(
      "EXECUTION_ANCHOR_CHANGED",
      "The interrupted execution claim no longer matches its Git snapshot",
    );
  }
  const anchor = {
    kind: "execution",
    epoch: epoch.number,
    ordinal: 1,
    ref,
    tree,
    snapshot_commit: commit,
    captured_at: next.updated_at,
  };
  if (existing === null) createPrivateRef(binding.path, ref, commit);
  try {
    return writeLockedTaskState(task, {
      ...next,
      revision_epochs: {
        ...revision_epochs,
        current: { ...epoch, execution_anchor: anchor },
      },
    });
  } catch (error) {
    if (existing === null) deletePrivateRefIfExact(binding.path, ref, commit);
    throw error;
  }
}

function captureRepairAnchor(options) {
  const task = readTask(options);
  const correction = task.state.reviews.correction;
  if (!correction || correction.kind !== "repair") {
    throw new VNextWorkspaceError(
      "REPAIR_ANCHOR_NOT_AVAILABLE",
      "A repair anchor requires a consumed repair correction",
    );
  }
  if (correction.anchor)
    return { anchor: correction.anchor, state: task.state };
  const binding = verifyBoundWorkspace(
    options.cwd || process.cwd(),
    task.state.workspace,
  );
  const tree = snapshotVisibleTree(binding.path, options.taskId);
  const epoch = task.state.revision_epochs.current;
  const identity = repairArtifactIdentity(
    options.taskId,
    epoch.number,
    epoch.artifact_namespace,
    correction.ordinal,
  );
  const ref = identity.ref;
  const commit = createSnapshotCommit(
    binding.path,
    tree,
    binding.current_head,
    `do-lang repair ${correction.ordinal} base for ${options.taskId}`,
  );
  createPrivateRef(binding.path, ref, commit);
  const anchor = {
    kind: "repair",
    epoch: epoch.number,
    ordinal: correction.ordinal,
    ref,
    tree,
    snapshot_commit: commit,
    captured_at: (options.now || (() => new Date().toISOString()))(),
  };
  try {
    const state = persistTaskState(task, {
      ...task.state,
      reviews: {
        ...task.state.reviews,
        correction: { ...correction, anchor },
        latest_repair_anchor: anchor,
      },
      updated_at: anchor.captured_at,
    });
    return { anchor, state };
  } catch (error) {
    deletePrivateRefIfExact(binding.path, ref, commit);
    throw error;
  }
}

function recordBackendEvidence(options) {
  const task = readTask(options);
  const active = task.state.attempts.active;
  if (
    !active ||
    active.status !== "active" ||
    active.id !== options.attemptId ||
    active.fence !== options.fence ||
    active.role !== options.role
  ) {
    throw new VNextWorkspaceError(
      "BACKEND_EVIDENCE_ATTEMPT_MISMATCH",
      "Backend evidence must belong to the exact active role attempt",
      { active },
    );
  }
  verifyBoundWorkspace(options.cwd || process.cwd(), task.state.workspace);
  const configured = task.state.project_context?.backend_verification;
  if (!configured) {
    throw new VNextWorkspaceError(
      "BACKEND_VERIFICATION_NOT_CONFIGURED",
      "No authoritative backend verification protocol is configured for this task",
    );
  }
  const repository = canonicalExistingDirectory(options.repository);
  if (
    repository !== configured.repository ||
    options.protocol !== configured.protocol ||
    configured.protocol !== SUPPORTED_BACKEND_PROTOCOL
  ) {
    throw new VNextWorkspaceError(
      "BACKEND_EVIDENCE_SOURCE_MISMATCH",
      "Backend evidence must match the task-snapshotted repository and protocol",
      {
        expected_repository: configured.repository,
        expected_protocol: configured.protocol,
      },
    );
  }
  const repositoryRoot = worktreeRoot(repository);
  if (repositoryRoot !== repository) {
    throw new VNextWorkspaceError(
      "BACKEND_EVIDENCE_SOURCE_MISMATCH",
      "The configured backend repository must name its exact worktree root",
      { repository, repository_root: repositoryRoot },
    );
  }
  runGit(repository, ["remote", "get-url", configured.remote]);
  const expectedMainRef = `refs/remotes/${configured.remote}/${configured.main_branch}`;
  const fetchGit = options.spawnGit || spawnSync;
  const fetchResult = fetchGit(
    "git",
    [
      "-C",
      repository,
      "-c",
      "credential.interactive=never",
      "fetch",
      "--no-tags",
      "--no-recurse-submodules",
      configured.remote,
      `+refs/heads/${configured.main_branch}:${expectedMainRef}`,
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_ASKPASS: "",
        GIT_TERMINAL_PROMPT: "0",
        GCM_INTERACTIVE: "Never",
        SSH_ASKPASS: "",
        SSH_ASKPASS_REQUIRE: "never",
      },
      input: "",
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024 * 1024,
      timeout: BACKEND_FETCH_TIMEOUT_MS,
    },
  );
  if (fetchResult.error || fetchResult.status !== 0) {
    const timedOut = fetchResult.error?.code === "ETIMEDOUT";
    throw new VNextWorkspaceError(
      "BACKEND_REMOTE_MAIN_UNPROVEN",
      timedOut
        ? `The backend remote-main fetch exceeded its ${BACKEND_FETCH_TIMEOUT_MS}ms deadline`
        : "The kernel could not fetch the backend's current remote main",
      {
        repository,
        remote: configured.remote,
        main_branch: configured.main_branch,
        outcome: timedOut ? "timed_out" : "failed",
        timeout_ms: BACKEND_FETCH_TIMEOUT_MS,
        cause: String(
          fetchResult.error?.message ||
            fetchResult.stderr ||
            fetchResult.stdout ||
            "git fetch failed",
        ).trim(),
        status: fetchResult.status,
      },
    );
  }
  const mainCommit = runGit(repository, [
    "rev-parse",
    "--verify",
    `${expectedMainRef}^{commit}`,
  ]).trim();
  verifyObject(repository, mainCommit, "commit", "main_commit");

  const queryOpenPrs =
    options.queryOpenPrs ||
    ((targetRepository) =>
      queryGitHubOpenPrs(targetRepository, options.spawnGh || spawnSync));
  let openPrs;
  try {
    openPrs = queryOpenPrs(repository);
  } catch (error) {
    if (
      error instanceof VNextWorkspaceError &&
      error.code === "BACKEND_OPEN_PRS_UNPROVEN"
    ) {
      throw error;
    }
    throw new VNextWorkspaceError(
      "BACKEND_OPEN_PRS_UNPROVEN",
      "The kernel could not prove the backend's current open pull requests",
      {
        repository,
        outcome: "failed",
        timeout_ms: BACKEND_OPEN_PRS_TIMEOUT_MS,
        cause: error.message,
        status: error.status ?? null,
      },
    );
  }
  if (
    !Array.isArray(openPrs) ||
    openPrs.some(
      (item) =>
        typeof item !== "string" ||
        !item.trim() ||
        item.length > 500 ||
        /[\r\n]/.test(item),
    )
  ) {
    throw new VNextWorkspaceError(
      "INVALID_BACKEND_EVIDENCE",
      "Kernel-observed open pull-request evidence must be an array of concise records",
    );
  }
  const startedAt = Date.parse(active.started_at);
  const now = (options.now || (() => new Date().toISOString()))();
  const recordedAt = Date.parse(now);
  if (!Number.isFinite(recordedAt) || recordedAt < startedAt) {
    throw new VNextWorkspaceError(
      "INVALID_BACKEND_EVIDENCE",
      "Kernel-observed backend evidence must be recorded during the exact active attempt",
    );
  }
  const evidence = {
    attempt_id: active.id,
    attempt_fence: active.fence,
    role: active.role,
    repository,
    protocol: configured.protocol,
    main_ref: expectedMainRef,
    main_commit: mainCommit,
    main_checked_at: now,
    prs_checked_at: now,
    relevant_prs: openPrs,
    recorded_at: now,
  };
  const state = persistTaskState(task, {
    ...task.state,
    backend_evidence: evidence,
    updated_at: now,
  });
  return { directory: task.directory, evidence, state };
}

function queryGitHubOpenPrs(repository, spawnGh) {
  const result = spawnGh(
    "gh",
    [
      "api",
      "--paginate",
      "--slurp",
      "repos/{owner}/{repo}/pulls?state=open&per_page=100",
    ],
    {
      cwd: repository,
      encoding: "utf8",
      env: {
        ...process.env,
        GH_PAGER: "",
        GH_PROMPT_DISABLED: "1",
        NO_COLOR: "1",
        PAGER: "",
      },
      input: "",
      killSignal: "SIGKILL",
      maxBuffer: 16 * 1024 * 1024,
      timeout: BACKEND_OPEN_PRS_TIMEOUT_MS,
    },
  );
  if (result.error || result.status !== 0) {
    const timedOut = result.error?.code === "ETIMEDOUT";
    throw new VNextWorkspaceError(
      "BACKEND_OPEN_PRS_UNPROVEN",
      timedOut
        ? `The backend open-PR query exceeded its ${BACKEND_OPEN_PRS_TIMEOUT_MS}ms deadline`
        : "The kernel could not query the backend's current open pull requests",
      {
        repository,
        outcome: timedOut ? "timed_out" : "failed",
        timeout_ms: BACKEND_OPEN_PRS_TIMEOUT_MS,
        cause: String(
          result.error?.message ||
            result.stderr ||
            result.stdout ||
            "gh api failed",
        ).trim(),
        status: result.status,
      },
    );
  }
  let pages;
  try {
    pages = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(`gh returned invalid JSON: ${error.message}`);
  }
  if (!Array.isArray(pages) || pages.some((page) => !Array.isArray(page))) {
    throw new Error("gh did not return a complete paginated pull-request list");
  }
  return pages.flat().map((pullRequest) => {
    if (
      !pullRequest ||
      !Number.isSafeInteger(pullRequest.number) ||
      typeof pullRequest.html_url !== "string" ||
      typeof pullRequest.base?.ref !== "string" ||
      typeof pullRequest.head?.ref !== "string" ||
      typeof pullRequest.head?.sha !== "string"
    ) {
      throw new Error("gh returned an incomplete pull-request record");
    }
    return JSON.stringify({
      number: pullRequest.number,
      url: pullRequest.html_url,
      base_ref: pullRequest.base.ref,
      head_ref: pullRequest.head.ref,
      head_commit: pullRequest.head.sha,
    });
  });
}

function queryGitHubPullRequest(repository, number, spawnGh = spawnSync) {
  const result = spawnGh(
    "gh",
    ["api", `repos/{owner}/{repo}/pulls/${number}`],
    {
      cwd: repository,
      encoding: "utf8",
      env: {
        ...process.env,
        GH_PAGER: "",
        GH_PROMPT_DISABLED: "1",
        NO_COLOR: "1",
        PAGER: "",
      },
      input: "",
      killSignal: "SIGKILL",
      maxBuffer: 4 * 1024 * 1024,
      timeout: DELIVERY_PULL_REQUEST_TIMEOUT_MS,
    },
  );
  if (result.error || result.status !== 0) {
    const timedOut = result.error?.code === "ETIMEDOUT";
    throw new VNextWorkspaceError(
      "DELIVERY_PULL_REQUEST_UNPROVEN",
      timedOut
        ? `The delivery pull-request query exceeded its ${DELIVERY_PULL_REQUEST_TIMEOUT_MS}ms deadline`
        : "The kernel could not query the authorized pull request",
      {
        number,
        outcome: timedOut ? "timed_out" : "failed",
        cause: String(
          result.error?.message ||
            result.stderr ||
            result.stdout ||
            "gh api failed",
        ).trim(),
      },
    );
  }
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    throw new VNextWorkspaceError(
      "DELIVERY_PULL_REQUEST_UNPROVEN",
      "The pull-request query returned invalid JSON",
      { number, cause: error.message },
    );
  }
}

function verifyDeliveryEvidence(options) {
  const task = options.task || readTask(options);
  const actions = options.applicableActions;
  const target = options.target;
  if (!Array.isArray(actions) || actions.length === 0) {
    throw new VNextWorkspaceError(
      "DELIVERY_EXTERNAL_ACTIONS_REQUIRED",
      "External delivery verification requires at least one applicable action",
    );
  }
  if (
    !target ||
    typeof target !== "object" ||
    Array.isArray(target) ||
    Object.keys(target).some(
      (key) =>
        ![
          "branch",
          "commit",
          "remote",
          "remote_branch",
          "pull_request_number",
        ].includes(key),
    ) ||
    typeof target.branch !== "string" ||
    !target.branch.trim() ||
    /[\r\n]/.test(target.branch) ||
    typeof target.commit !== "string" ||
    !/^[0-9a-f]{40,64}$/.test(target.commit)
  ) {
    throw new VNextWorkspaceError(
      "INVALID_DELIVERY_TARGET",
      "External delivery target must contain exact branch and full commit, with only documented optional fields",
    );
  }
  const binding = verifyBoundWorkspace(
    options.cwd || process.cwd(),
    task.state.workspace,
  );
  const branch = binding.branch_ref.replace(/^refs\/heads\//, "");
  if (target.branch !== branch || target.commit !== binding.current_head) {
    throw new VNextWorkspaceError(
      "DELIVERY_TARGET_MISMATCH",
      "The authorized delivery target does not match the bound workspace branch and HEAD",
      {
        authorized: { branch: target.branch, commit: target.commit },
        observed: { branch, commit: binding.current_head },
      },
    );
  }
  const hasRemoteBranch = Object.prototype.hasOwnProperty.call(
    target,
    "remote_branch",
  );
  const remoteBranch = hasRemoteBranch ? target.remote_branch : branch;
  if (
    hasRemoteBranch &&
    (typeof remoteBranch !== "string" ||
      !remoteBranch ||
      remoteBranch.startsWith("refs/heads/") ||
      remoteBranch.includes("\0") ||
      runGitRaw(binding.path, ["check-ref-format", `refs/heads/${remoteBranch}`], {
        allowFailure: true,
      }).status !== 0)
  ) {
    throw new VNextWorkspaceError(
      "INVALID_DELIVERY_TARGET",
      "remote_branch must be a literal non-empty short Git branch name",
    );
  }
  const remoteBranchRef = `refs/heads/${remoteBranch}`;
  verifyObject(binding.path, binding.current_head, "commit", "delivery.commit");
  const evidence = {
    workspace: binding.path,
    repository: binding.repository,
    branch_ref: binding.branch_ref,
    head_commit: binding.current_head,
    task_content: verifyTaskContentInCommit(
      binding,
      task,
      binding.current_head,
    ),
  };
  if (actions.includes("commit")) {
    evidence.commit = {
      branch_ref: binding.branch_ref,
      commit: binding.current_head,
      object_type: "commit",
    };
  }
  if (actions.includes("push")) {
    if (
      typeof target.remote !== "string" ||
      !/^[A-Za-z0-9._-]+$/.test(target.remote)
    ) {
      throw new VNextWorkspaceError(
        "INVALID_DELIVERY_TARGET",
        "Push verification requires a safe Git remote name",
      );
    }
    const remoteUrl = runGit(binding.path, [
      "remote",
      "get-url",
      target.remote,
    ]).trim();
    const queryRemote = options.spawnGit || spawnSync;
    const result = queryRemote(
      "git",
      [
        "-C",
        binding.path,
        "-c",
        "credential.interactive=never",
        "ls-remote",
        "--heads",
        "--exit-code",
        target.remote,
        remoteBranchRef,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_ASKPASS: "",
          GIT_TERMINAL_PROMPT: "0",
          GCM_INTERACTIVE: "Never",
          SSH_ASKPASS: "",
          SSH_ASKPASS_REQUIRE: "never",
        },
        input: "",
        killSignal: "SIGKILL",
        maxBuffer: 4 * 1024 * 1024,
        timeout: DELIVERY_REMOTE_TIMEOUT_MS,
      },
    );
    if (result.error || result.status !== 0) {
      throw new VNextWorkspaceError(
        "DELIVERY_PUSH_UNPROVEN",
        "The kernel could not prove the authorized branch on its Git remote",
        {
          remote: target.remote,
          branch_ref: remoteBranchRef,
          cause: String(
            result.error?.message ||
              result.stderr ||
              result.stdout ||
              "git ls-remote failed",
          ).trim(),
        },
      );
    }
    const matches = String(result.stdout)
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => line.split(/\s+/))
      .filter((parts) => parts[1] === remoteBranchRef);
    if (matches.length !== 1 || matches[0][0] !== binding.current_head) {
      throw new VNextWorkspaceError(
        "DELIVERY_PUSH_MISMATCH",
        "The observed remote branch does not identify the bound workspace HEAD",
        {
          remote: target.remote,
          branch_ref: remoteBranchRef,
          expected_commit: binding.current_head,
          observed: matches,
        },
      );
    }
    evidence.push = {
      remote: target.remote,
      remote_url: remoteUrl,
      branch_ref: remoteBranchRef,
      commit: matches[0][0],
    };
  }
  if (actions.includes("pull_request")) {
    if (
      !Number.isSafeInteger(target.pull_request_number) ||
      target.pull_request_number < 1
    ) {
      throw new VNextWorkspaceError(
        "INVALID_DELIVERY_TARGET",
        "Pull-request verification requires a positive pull_request_number",
      );
    }
    const pullRequest = (options.queryPullRequest || queryGitHubPullRequest)(
      binding.path,
      target.pull_request_number,
      options.spawnGh || spawnSync,
    );
    if (
      !pullRequest ||
      pullRequest.number !== target.pull_request_number ||
      typeof pullRequest.html_url !== "string" ||
      !pullRequest.html_url.trim() ||
      pullRequest.state !== "open" ||
      pullRequest.head?.ref !== remoteBranch ||
      pullRequest.head?.sha !== binding.current_head ||
      typeof pullRequest.base?.ref !== "string" ||
      !pullRequest.base.ref.trim()
    ) {
      throw new VNextWorkspaceError(
        "DELIVERY_PULL_REQUEST_MISMATCH",
        "The observed open pull request does not match the authorized number, branch, and commit",
        { number: target.pull_request_number },
      );
    }
    evidence.pull_request = {
      number: pullRequest.number,
      url: pullRequest.html_url,
      state: pullRequest.state,
      base_ref: pullRequest.base.ref,
      head_ref: pullRequest.head.ref,
      head_commit: pullRequest.head.sha,
    };
  }
  return evidence;
}

module.exports = {
  BASELINE_SCHEMA,
  VNextWorkspaceError,
  assertSafeGitState,
  assertUniqueRegistration,
  captureRepairAnchor,
  writeExecutionClaim,
  captureReviewScope,
  captureWorkspaceBaseline,
  createSnapshotCommit,
  changedFiles,
  cleanupTaskWorktree,
  coordinationStatus,
  createTaskWorktree,
  readInitProjectConfig,
  deletePrivateRefIfExact,
  deliveryChangedFiles,
  exactRefTarget,
  gitPath,
  inspectWorkspace,
  inventoryRepositoryTasks,
  materialCreationEvidence,
  parseWorktreePaths,
  parseWorktreeRegistrations,
  recoverTaskWorktreeCreate,
  relocateTaskPaths,
  repositoryIdentity,
  reopenArchivedTaskWorktree,
  readReviewScope,
  recordBackendEvidence,
  requireManagedWorkspace,
  resolveLocalCommit,
  resolveProjectConfigRoot,
  resolveProjectConfigContext,
  resolveRepositoryTask,
  resolveWorkspaceIdentity,
  runGit,
  runGitRaw,
  snapshotVisibleTree,
  statusDigest,
  verifyApprovedReviewTree,
  verifyBaseRefreshReviewTree,
  verifyNoOpRepairTree,
  verifyDeliveryEvidence,
  verifyBoundWorkspace,
  withPrivateIndex,
};
