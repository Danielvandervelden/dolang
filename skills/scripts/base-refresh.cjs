"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { renderCompletionResult, updateResult } = require("./result-state.cjs");
const {
  acquireTaskStateLock,
  assertFeatureScopeInstalled,
  baseRefreshRef,
  cycleExhaustionBlocker,
  pendingDelivery,
  pendingHandoff,
  pendingUat,
  readTask,
  writeLockedTaskState,
} = require("./task-state.cjs");
const {
  createSnapshotCommit,
  deliveryChangedFiles,
  exactRefTarget,
  gitPath,
  resolveLocalCommit,
  runGit,
  runGitRaw,
  snapshotVisibleTree,
  statusDigest,
  verifyBoundWorkspace,
  withPrivateIndex,
  VNextWorkspaceError,
} = require("./workspace.cjs");

const LIVE_READ = {
  env: {
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
  },
};
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];

function fail(code, message, details) {
  throw new VNextWorkspaceError(code, message, details);
}

function decodeRecords(output) {
  const decoded = output.toString("utf8");
  if (
    !Buffer.from(decoded).equals(output) ||
    (decoded && !decoded.endsWith("\0"))
  ) {
    fail(
      "BASE_REFRESH_PATH_UNPROVEN",
      "Git did not provide lossless NUL-delimited paths",
    );
  }
  return decoded ? decoded.slice(0, -1).split("\0") : [];
}

function gitRecords(root, args, options) {
  return decodeRecords(runGit(root, args, { ...options, encoding: null }));
}

function assertIdle(state) {
  assertFeatureScopeInstalled(state);
  const reviews = state.reviews;
  if (
    state.mode !== "managed" ||
    !["verifying", "ready", "handed_off"].includes(state.status) ||
    state.attempts.active ||
    state.evidence_attempts.active ||
    reviews.pending_adjudication ||
    reviews.correction ||
    reviews.unresolved_plan_blockers.length ||
    reviews.unresolved_code_blockers.length ||
    state.provider_blocker ||
    state.workflow_blocker ||
    state.uat_server.cleanup_required ||
    state.cleanup ||
    state.verification.current?.status === "active"
  ) {
    fail(
      "BASE_REFRESH_NOT_AVAILABLE",
      "Refresh requires a quiescent Managed task in verifying, ready, or handed_off",
    );
  }
}

function indexDigest(binding) {
  const file = gitPath(binding.path, "index");
  if (
    file !== path.join(binding.git_dir, "index") ||
    !fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()
  ) {
    fail(
      "BASE_REFRESH_INDEX_UNPROVEN",
      "Refresh requires the bound worktree's ordinary Git index",
    );
  }
  return crypto
    .createHash("sha256")
    .update(fs.readFileSync(file))
    .digest("hex");
}

function indexMatches(root, treeish) {
  const args = [
    "diff-index",
    "--cached",
    "--quiet",
    "--ita-visible-in-index",
    treeish,
    "--",
  ];
  const compared = runGitRaw(root, args, { ...LIVE_READ, allowFailure: true });
  if (compared.status === 0 || compared.status === 1)
    return compared.status === 0;
  runGit(root, args, LIVE_READ);
}

function assertUnmaskedIndex(binding) {
  if (
    gitRecords(binding.path, ["ls-files", "-v", "-z"], LIVE_READ).some(
      (entry) => /^[Sa-z] /.test(entry),
    )
  ) {
    fail(
      "BASE_REFRESH_INDEX_UNPROVEN",
      "Refresh cannot prove the source with skip-worktree or assume-unchanged entries",
    );
  }
}

function originalSource(binding, taskId) {
  if (binding.current_head !== binding.baseline_head) {
    fail(
      "BASE_REFRESH_COMMITTED_WORK",
      "Refresh is pre-commit only; the task HEAD must equal its active base",
      { head: binding.current_head, base: binding.baseline_head },
    );
  }
  if (treeId(binding.path, binding.baseline_head) !== binding.baseline_tree) {
    fail(
      "BASE_REFRESH_BASELINE_UNPROVEN",
      "The active baseline already includes uncommitted content; refreshing it as task-owned would change scope",
      { base: binding.baseline_head, baseline_tree: binding.baseline_tree },
    );
  }
  const index = indexDigest(binding);
  if (!indexMatches(binding.path, binding.current_head)) {
    fail(
      "BASE_REFRESH_STAGED_WORK",
      "Unstage the staged changes without discarding them before refreshing",
    );
  }
  assertUnmaskedIndex(binding);
  return { index, tree: snapshotVisibleTree(binding.path, taskId, LIVE_READ) };
}

function configuredExcludes(root) {
  const args = ["config", "--path", "--get", "core.excludesFile"];
  const result = runGitRaw(root, args, { ...LIVE_READ, allowFailure: true });
  if (result.status === 0)
    return path.resolve(root, result.stdout.replace(/\n$/, ""));
  if (result.status !== 1) return runGit(root, args, LIVE_READ);
  return path.join(
    process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"),
    "git",
    "ignore",
  );
}

function copyIgnoreFile(from, to) {
  let content;
  try {
    content = fs.readFileSync(from);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return;
  }
  fs.writeFileSync(to, content);
}

function withIsolatedCheckout(binding, base, callback) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "do-base-refresh-"));
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
    ),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
  };
  const options = { env, replaceEnv: true };
  try {
    const format = runGit(
      binding.path,
      ["rev-parse", "--show-object-format"],
      LIVE_READ,
    ).trim();
    runGit(root, ["init", "--template=", `--object-format=${format}`], options);
    env.GIT_OBJECT_DIRECTORY = fs.realpathSync(
      gitPath(binding.path, "objects"),
    );
    for (const [key, value] of [
      ["core.hooksPath", "/dev/null"],
      ["core.attributesFile", "/dev/null"],
      ["core.excludesFile", "/dev/null"],
      ["rerere.enabled", "false"],
      ["merge.autoStash", "false"],
      ["merge.renormalize", "false"],
      ["rebase.updateRefs", "false"],
    ])
      runGit(root, ["config", key, value], options);
    runGit(root, ["checkout", "--detach", base], options);
    return callback(root, options);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function treeChanges(root, before, after, options) {
  const fields = gitRecords(
    root,
    [
      "diff-tree",
      "--no-commit-id",
      "-r",
      "--name-status",
      "-z",
      "--find-renames",
      "-l0",
      before,
      after,
    ],
    options,
  );
  const paths = new Set();
  const renames = [];
  for (let i = 0; i < fields.length;) {
    const kind = fields[i++];
    const from = fields[i++];
    paths.add(from);
    if (kind.startsWith("R")) {
      const to = fields[i++];
      paths.add(to);
      renames.push([from, to]);
    }
  }
  return { paths, renames };
}

function mergeOverlaps(root, before, upstream, task, options) {
  const left = treeChanges(root, before, upstream, options);
  const right = treeChanges(root, before, task, options);
  // An overlap at either end of a rename also implicates its other endpoint.
  const links = new Map();
  for (const [from, to] of [...left.renames, ...right.renames]) {
    for (const [a, b] of [
      [from, to],
      [to, from],
    ]) {
      if (!links.has(a)) links.set(a, []);
      links.get(a).push(b);
    }
  }
  const overlaps = [...left.paths].filter((file) => right.paths.has(file));
  const seen = new Set(overlaps);
  for (const file of overlaps) {
    for (const adjacent of links.get(file) || []) {
      if (!seen.has(adjacent)) {
        seen.add(adjacent);
        overlaps.push(adjacent);
      }
    }
  }
  return overlaps.sort();
}

function explicitMergePaths(root, paths, options, cached = false) {
  const fields = gitRecords(
    root,
    ["check-attr", ...(cached ? ["--cached"] : []), "--stdin", "-z", "--all"],
    { ...options, input: `${paths.join("\0")}\0` },
  );
  if (fields.length % 3 !== 0) {
    fail(
      "BASE_REFRESH_ATTRIBUTES_UNPROVEN",
      "Git did not return complete attribute records",
    );
  }
  return fields.filter((_, i) => i % 3 === 0 && fields[i + 1] === "merge");
}

function snapshotMergePaths(root, snapshots, paths, options) {
  return withPrivateIndex(root, (env) => {
    const indexOptions = { ...options, env: { ...options.env, ...env } };
    return snapshots.flatMap((snapshot) => {
      runGit(root, ["read-tree", snapshot], indexOptions);
      return explicitMergePaths(root, paths, indexOptions, true);
    });
  });
}

function treeId(root, treeish, options = LIVE_READ) {
  return runGit(
    root,
    ["rev-parse", "--verify", `${treeish}^{tree}`],
    options,
  ).trim();
}

function overlapsTaskArtifacts(file, taskId) {
  const artifacts = `.do/tasks/${taskId}`;
  return (
    file === artifacts ||
    file.startsWith(`${artifacts}/`) ||
    artifacts.startsWith(`${file}/`)
  );
}

function copyLocalIgnoreRules(bound, scratch, oldTree, baseTree, merged) {
  const dirs = new Set();
  for (const file of deliveryChangedFiles(bound, baseTree, merged, LIVE_READ)) {
    for (
      let dir = path.posix.dirname(file);
      !dirs.has(dir);
      dir = path.posix.dirname(dir)
    ) {
      dirs.add(dir);
      if (dir === ".") break;
    }
  }
  const old = treeEntries(bound, oldTree);
  const local = exactPaths(bound);
  const isolated = exactPaths(scratch);
  for (const dir of dirs) {
    const file = path.posix.join(dir, ".gitignore");
    const target = path.join(scratch, file);
    if (
      !old.has(file) &&
      (dir === "." ||
        (local(dir)?.isDirectory() && isolated(dir)?.isDirectory())) &&
      lstat(path.join(bound, file))?.isFile() &&
      !lstat(target)
    ) {
      copyIgnoreFile(path.join(bound, file), target);
    }
  }
}

function prepare(binding, taskId, source, base) {
  const old = binding.baseline_head;
  return withIsolatedCheckout(binding, base, (root, options) => {
    const baseTree = treeId(root, base, options);
    const artifactPaths = gitRecords(
      root,
      ["ls-tree", "-r", "--name-only", "-z", baseTree, "--", ".do"],
      options,
    ).filter((file) => overlapsTaskArtifacts(file, taskId));
    if (artifactPaths.length)
      fail(
        "BASE_REFRESH_CHECKOUT_COLLISION",
        "The selected base tracks the bound task artifacts or their parent path",
        { paths: artifactPaths },
      );
    const digest = statusDigest(root, taskId, baseTree, options);
    const oldCommit = createSnapshotCommit(
      root,
      source.tree,
      old,
      `do-lang pre-refresh source for ${taskId}`,
      options,
    );
    const overlaps = mergeOverlaps(root, old, base, oldCommit, options);
    if (overlaps.length) {
      const isolatedBase = explicitMergePaths(root, overlaps, options);
      const isolatedTask = snapshotMergePaths(root, [oldCommit], overlaps, options);
      const bound = snapshotMergePaths(
        binding.path,
        [base, oldCommit],
        overlaps,
        LIVE_READ,
      );
      const paths = [...new Set([...isolatedBase, ...isolatedTask, ...bound])].sort();
      if (paths.length)
        fail(
          "BASE_REFRESH_ATTRIBUTE_OVERLAP",
          "Overlapping paths have explicit merge attributes; no driver was run and the task is unchanged",
          { paths },
        );
    }

    const mergeArgs = [
      "-c",
      "user.name=do-lang",
      "-c",
      "user.email=do-lang@localhost",
      "merge",
      "--no-commit",
      "--no-ff",
      "--no-autostash",
      oldCommit,
    ];
    const merge = runGitRaw(root, mergeArgs, {
      ...options,
      allowFailure: true,
    });
    if (merge.status !== 0) {
      const unmerged = gitRecords(
        root,
        ["ls-files", "--unmerged", "-z"],
        options,
      );
      const paths = [
        ...new Set(
          unmerged.map((entry) => entry.slice(entry.indexOf("\t") + 1)),
        ),
      ].sort();
      fail(
        paths.length ? "BASE_REFRESH_CONFLICT" : "BASE_REFRESH_MERGE_FAILED",
        paths.length
          ? "Refresh conflicts; the bound task is unchanged"
          : "Git did not prepare a clean refresh",
        {
          paths,
          cause: String(merge.stderr || merge.error || merge.stdout).trim(),
        },
      );
    }
    const merged = runGit(root, ["write-tree"], options).trim();
    if (merged === baseTree) {
      fail(
        "BASE_REFRESH_ABSORBED",
        "The selected base already absorbs all task changes; the bound task is unchanged",
        {
          old_base: old,
          new_base: base,
          base_tree: baseTree,
          merged_tree: merged,
        },
      );
    }

    // Apply the bound ignore inputs only after the isolated merge.
    const excludes = path.join(root, ".git", "base-refresh-excludes");
    copyIgnoreFile(configuredExcludes(binding.path), excludes);
    fs.mkdirSync(path.join(root, ".git", "info"), { recursive: true });
    copyIgnoreFile(
      gitPath(binding.path, "info/exclude"),
      path.join(root, ".git", "info", "exclude"),
    );
    runGit(root, ["config", "core.excludesFile", excludes], options);
    const ignoreCase = runGitRaw(
      binding.path,
      ["config", "--bool", "--get", "core.ignoreCase"],
      { ...LIVE_READ, allowFailure: true },
    );
    if (ignoreCase.status === 0)
      runGit(
        root,
        ["config", "core.ignoreCase", ignoreCase.stdout.trim()],
        options,
      );
    else if (ignoreCase.status !== 1)
      fail(
        "BASE_REFRESH_VISIBILITY_UNPROVEN",
        "Cannot read the bound ignore-case policy",
      );
    copyLocalIgnoreRules(binding.path, root, source.tree, baseTree, merged);
    const visible = snapshotVisibleTree(root, taskId, options);
    if (visible !== merged) {
      fail(
        "BASE_REFRESH_VISIBILITY_UNPROVEN",
        "The prepared result cannot be represented as visible task source",
        { paths: deliveryChangedFiles(root, merged, visible, options) },
      );
    }
    const commit = createSnapshotCommit(
      root,
      merged,
      base,
      `do-lang prepared base refresh for ${taskId}`,
      options,
    );
    return {
      baseTree,
      digest,
      old_source: { tree: source.tree, commit: oldCommit },
      result: { tree: merged, commit },
    };
  });
}

function treeEntries(root, tree) {
  return new Map(
    gitRecords(root, ["ls-tree", "-r", "-z", tree], LIVE_READ).map((entry) => [
      entry.slice(entry.indexOf("\t") + 1),
      entry.slice(0, entry.indexOf("\t")),
    ]),
  );
}

function lstat(file) {
  try {
    return fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
  } catch (error) {
    if (error.code !== "ENOTDIR") throw error;
  }
}

// Do not treat a case-folded alias as a second entry or traverse a symlink.
function exactPaths(root) {
  const dirs = new Map();
  function stat(file) {
    const dir = path.posix.dirname(file);
    if (!dirs.has(dir)) {
      dirs.set(
        dir,
        dir === "." || stat(dir)?.isDirectory()
          ? new Set(fs.readdirSync(path.join(root, dir)))
          : null,
      );
    }
    if (dirs.get(dir)?.has(path.posix.basename(file)))
      return lstat(path.join(root, file));
  }
  return stat;
}

function preflightCollision(root, taskId, oldTree, newTree) {
  const old = treeEntries(root, oldTree);
  const next = treeEntries(root, newTree);
  const touched = deliveryChangedFiles(root, oldTree, newTree);
  const collisions = new Set();
  const removed = new Map();
  const exact = exactPaths(root);
  for (const file of touched) {
    if (old.has(file) && !next.has(file)) {
      const key = file.toLowerCase();
      if (!removed.has(key)) removed.set(key, []);
      removed.get(key).push(file);
    }
  }
  function checkDirectory(dir) {
    const names = fs.readdirSync(path.join(root, dir), { encoding: "buffer" });
    if (!names.length) collisions.add(dir);
    for (const name of names) {
      const child = `${dir}/${name.toString("utf8")}`;
      if (!Buffer.from(name.toString("utf8")).equals(name)) collisions.add(dir);
      else if (lstat(path.join(root, child))?.isDirectory() && !old.has(child))
        checkDirectory(child);
      else if (!old.has(child) || next.has(child)) collisions.add(child);
    }
  }
  for (const file of touched) {
    if (
      overlapsTaskArtifacts(file, taskId) ||
      old.get(file)?.startsWith("160000 ") ||
      next.get(file)?.startsWith("160000 ")
    ) {
      collisions.add(file);
      continue;
    }
    if (!next.has(file)) continue;
    const parts = file.split("/");
    let blockedParent = false;
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join("/");
      const stat = lstat(path.join(root, parent));
      if (!stat || stat.isDirectory()) continue;
      if (!old.has(parent) || next.has(parent)) collisions.add(parent);
      blockedParent = true;
      break; // Never inspect a child through a file or symlink.
    }
    const stat =
      old.has(file) || blockedParent ? null : lstat(path.join(root, file));
    if (stat?.isDirectory()) checkDirectory(file);
    else if (
      stat &&
      (exact(file) ||
        !removed.get(file.toLowerCase())?.some((source) => {
          const entry = exact(source);
          return entry?.dev === stat.dev && entry?.ino === stat.ino;
        }))
    )
      collisions.add(file);
  }
  if (collisions.size) {
    fail(
      "BASE_REFRESH_CHECKOUT_COLLISION",
      "The source transition could replace unrelated local content or task artifacts",
      { paths: [...collisions].sort() },
    );
  }
}

function checkoutTransition(root, before, after, dryRun) {
  withPrivateIndex(root, (env) => {
    const options = { ...LIVE_READ, env: { ...LIVE_READ.env, ...env } };
    runGit(root, ["read-tree", before], options);
    runGit(root, ["update-index", "--refresh"], options);
    runGit(
      root,
      [
        "read-tree",
        "-m",
        "-u",
        ...(dryRun ? ["--dry-run"] : []),
        before,
        after,
      ],
      options,
    );
  });
}

function recoverableSource(root, original, prepared) {
  const old = treeEntries(root, original);
  const next = treeEntries(root, prepared);
  const exact = exactPaths(root);
  const absent = new Set();
  const present = [];
  const missing = [];
  for (const file of new Set([...old.keys(), ...next.keys()])) {
    // Checkout preflight prohibits changing gitlinks. Leave them to the
    // normal visible-tree check instead of staging a submodule directory.
    if (old.get(file)?.startsWith("160000 ")) continue;
    const entry = exact(file);
    if (!entry) absent.add(file);
    if (entry && !entry.isDirectory()) present.push(file);
    else if (old.has(file)) missing.push(file);
  }
  const tree = withPrivateIndex(root, (env) => {
    const options = { ...LIVE_READ, env: { ...LIVE_READ.env, ...env } };
    runGit(root, ["read-tree", original], options);
    if (missing.length)
      runGit(root, ["update-index", "--force-remove", "-z", "--stdin"], {
        ...options,
        input: `${missing.join("\0")}\0`,
      });
    // Force only pinned pathnames, including carried source now hidden by
    // ignore rules. Any other contents must remain outside the transition.
    if (present.length)
      runGit(
        root,
        [
          "-c",
          "core.ignoreCase=false",
          "add",
          "-f",
          "--pathspec-from-file=-",
          "--pathspec-file-nul",
        ],
        {
          ...options,
          env: { ...options.env, GIT_LITERAL_PATHSPECS: "1" },
          input: `${present.join("\0")}\0`,
        },
      );
    return runGit(root, ["write-tree"], options).trim();
  });
  const live = treeEntries(root, tree);
  const paths = [...new Set([...old.keys(), ...next.keys(), ...live.keys()])]
    .filter((file) => {
      const entry = live.get(file);
      // read-tree can unlink a pinned file before writing its replacement.
      if (entry === undefined && absent.has(file)) return false;
      return entry !== old.get(file) && entry !== next.get(file);
    })
    .sort();
  if (paths.length)
    fail(
      "BASE_REFRESH_RECOVERY_UNPROVEN",
      "Live entries differ from both pinned sources; intervening changes are preserved",
      { paths },
    );
  return tree;
}

function applySource(root, taskId, before, after) {
  if (before === after) return;
  preflightCollision(root, taskId, before, after);
  checkoutTransition(root, before, after, false);
}

function pinRefreshRefs(root, record) {
  const refs = [
    [record.old_source.ref, record.old_source.commit],
    [record.result.ref, record.result.commit],
    [record.new_workspace.baseline_ref, record.new_workspace.baseline_head],
  ];
  const creates = [];
  for (const [ref, expected] of refs) {
    const target = exactRefTarget(root, ref);
    if (target === null) creates.push(`create ${ref} ${expected}\n`);
    else if (target !== expected)
      fail("BASE_REFRESH_RECOVERY_UNPROVEN", "A task-owned refresh ref changed", {
        ref,
        expected,
        observed: target,
      });
  }
  if (creates.length)
    runGit(
      root,
      [...NO_HOOKS, "update-ref", "--no-deref", "--stdin"],
      { ...LIVE_READ, input: creates.join("") },
    );
}

function refreshOutcome(state, record) {
  const exhausted =
    state.reviews.code_review.used >= state.reviews.code_review.limit;
  const evidence = {
    ...record,
    invalidated: {
      approved_scope: state.reviews.latest_approved_scope,
      repair_anchor: state.reviews.latest_repair_anchor,
      verification: state.verification.current,
      uat: state.uat,
      handoff: state.handoff,
    },
  };
  const nextState = {
    ...state,
    workspace: record.new_workspace,
    base_refreshes: [...(state.base_refreshes ?? []), evidence],
    status: exhausted ? "blocked" : "verifying",
    workflow_blocker: exhausted
      ? cycleExhaustionBlocker(
          state,
          "code_review",
          "The refreshed tree requires a fresh code review",
          "verifying",
        )
      : null,
    reviews: {
      ...state.reviews,
      latest_repair_anchor: null,
      latest_approved_scope: null,
    },
    verification: {
      ...state.verification,
      current: null,
      invalidated_reason: "Task base refreshed",
    },
    uat: pendingUat(),
    handoff: pendingHandoff(),
    delivery: pendingDelivery(state.delivery.previous_receipts, record.epoch),
    updated_at: new Date().toISOString(),
  };
  return { evidence, nextState };
}

function publish(task, binding, record, fresh) {
  const { task_id: taskId } = task.state;
  const root = binding.path;
  const old = record.old_workspace.baseline_head;
  const next = record.new_workspace.baseline_head;
  const head = binding.current_head;
  let index = indexDigest(binding);
  assertUnmaskedIndex(binding);
  const oldIndex = head === old && indexMatches(root, old);
  const newIndex = indexMatches(root, next);
  const original = record.old_source.tree;
  const prepared = record.result.tree;
  const visible = (seed) =>
    snapshotVisibleTree(root, taskId, { ...LIVE_READ, seed });
  if (
    ![old, next].includes(head) ||
    !(oldIndex || newIndex) ||
    (head === next && !newIndex) ||
    treeId(root, next) !== record.new_workspace.baseline_tree ||
    treeId(root, record.old_source.commit) !== original ||
    treeId(root, record.result.commit) !== prepared
  )
    fail(
      "BASE_REFRESH_RECOVERY_UNPROVEN",
      "The bound branch, index, or pinned objects no longer match the pending refresh",
    );

  const { pending_base_refresh, ...state } = task.state;
  const { evidence, nextState } = refreshOutcome(state, record);
  // Refuse an unrenderable result while the old task can still resume normally.
  renderCompletionResult(task.directory, nextState);
  const current = fresh ? original : recoverableSource(root, original, prepared);
  // A pending refresh must already have durable source and baseline refs.
  pinRefreshRefs(root, record);
  if (fresh) {
    task = {
      ...task,
      state: writeLockedTaskState(task, {
        ...state,
        pending_base_refresh: record,
      }),
    };
  }
  applySource(root, taskId, current, prepared);

  function updateBranch(from, to) {
    if (verifyBoundWorkspace(root, record.old_workspace).current_head !== from)
      fail(
        "BASE_REFRESH_RECOVERY_UNPROVEN",
        "The bound branch changed during refresh",
      );
    runGit(
      root,
      [...NO_HOOKS, "update-ref", "--no-deref", binding.branch_ref, to, from],
      LIVE_READ,
    );
  }
  function updateIndex(from, to) {
    if (indexDigest(binding) !== index)
      fail(
        "BASE_REFRESH_RECOVERY_UNPROVEN",
        "The index changed during refresh",
      );
    // Two-tree update preserves or refuses index changes made by a competing Git writer.
    runGit(root, ["read-tree", "-i", "-m", from, to], LIVE_READ);
    index = indexDigest(binding);
  }
  function rollback(observed, liveHead, liveIndex) {
    const paths = deliveryChangedFiles(root, prepared, observed, LIVE_READ);
    if (
      verifyBoundWorkspace(root, record.old_workspace).current_head !==
        liveHead ||
      indexDigest(binding) !== index ||
      !indexMatches(root, liveIndex)
    )
      fail(
        "BASE_REFRESH_RECOVERY_UNPROVEN",
        "The branch or index changed before visibility rollback",
        { paths },
      );
    applySource(
      root,
      taskId,
      recoverableSource(root, original, prepared),
      original,
    );
    // This order keeps HEAD/index combinations recoverable if rollback stops.
    if (liveHead === next) updateBranch(next, old);
    if (liveIndex === next) updateIndex(next, old);
    const restored = visible(old);
    if (
      restored !== original ||
      verifyBoundWorkspace(root, record.old_workspace).current_head !== old ||
      !indexMatches(root, old)
    )
      fail(
        "BASE_REFRESH_RECOVERY_UNPROVEN",
        "The original branch, index, or source could not be proven after visibility rollback",
        {
          paths,
          unrestored_paths: deliveryChangedFiles(
            root,
            original,
            restored,
            LIVE_READ,
          ),
        },
      );
    writeLockedTaskState(task, state);
    fail(
      "BASE_REFRESH_VISIBILITY_UNPROVEN",
      "The prepared source was not visible in the bound worktree; the original task was restored",
      { paths },
    );
  }
  const beforeAdvance = visible(next);
  if (beforeAdvance !== prepared)
    rollback(beforeAdvance, head, newIndex ? next : old);
  if (head === old) {
    if (!newIndex) updateIndex(old, next);
    if (!indexMatches(root, next))
      fail(
        "BASE_REFRESH_RECOVERY_UNPROVEN",
        "The index does not match the selected base",
      );
    updateBranch(old, next);
  }
  const updated = verifyBoundWorkspace(root, record.new_workspace);
  if (updated.current_head !== next || !indexMatches(root, next)) {
    fail(
      "BASE_REFRESH_RECOVERY_UNPROVEN",
      "The live HEAD or index does not match the prepared refresh",
    );
  }
  const afterAdvance = visible(next);
  if (afterAdvance !== prepared) rollback(afterAdvance, next, next);
  updateResult(task.directory, nextState);
  const published = writeLockedTaskState(task, nextState);
  return { directory: task.directory, refresh: evidence, state: published };
}

function refreshBase(options) {
  const { request } = options;
  if (
    !request ||
    typeof request !== "object" ||
    Array.isArray(request) ||
    Object.keys(request).length !== 2 ||
    request.authorized !== true ||
    typeof request.base_ref !== "string" ||
    !request.base_ref.trim() ||
    /[\0\r\n]/.test(request.base_ref)
  )
    fail(
      "INVALID_BASE_REFRESH_REQUEST",
      "Refresh requires exactly a nonempty base_ref and authorized: true",
    );
  const readOptions = { ...options, allowPendingBaseRefresh: true };
  const cwd = options.cwd || process.cwd();
  const initial = readTask(readOptions);
  const getBinding = (task) => {
    assertIdle(task.state);
    const binding = verifyBoundWorkspace(cwd, task.state.workspace);
    if (
      fs.realpathSync(cwd) !== binding.path ||
      binding.path === task.state.lifecycle?.integration_root ||
      (!task.state.lifecycle && binding.git_dir === binding.repository)
    ) {
      fail(
        "BASE_REFRESH_WORKSPACE_REQUIRED",
        "Refresh requires the exact task worktree, separate from integration",
      );
    }
    return binding;
  };
  let record = initial.state.pending_base_refresh;
  if (!record) {
    const binding = getBinding(initial);
    const base = resolveLocalCommit(binding.path, request.base_ref, LIVE_READ);
    const old = binding.baseline_head;
    if (
      !base ||
      base === old ||
      runGitRaw(binding.path, ["merge-base", "--is-ancestor", old, base], {
        ...LIVE_READ,
        allowFailure: true,
      }).status !== 0
    ) {
      fail(
        "BASE_REFRESH_BASE_INVALID",
        "Select an available local commit strictly descending from the active base",
        { base_ref: request.base_ref, old_base: old, selected_base: base },
      );
    }
    const source = originalSource(binding, options.taskId);
    const prepared = prepare(binding, options.taskId, source, base);
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    record = {
      id,
      expected_revision: initial.state.revision + 1,
      epoch: initial.state.revision_epochs.current.number,
      code_review_used: initial.state.reviews.code_review.used,
      old_workspace: initial.state.workspace,
      new_workspace: {
        ...initial.state.workspace,
        baseline_head: base,
        baseline_tree: prepared.baseTree,
        baseline_snapshot_commit: base,
        baseline_ref: baseRefreshRef(options.taskId, id, "baseline"),
        baseline_status_digest: prepared.digest,
        captured_at: now,
        source: "snapshot",
      },
      old_source: {
        ...prepared.old_source,
        ref: baseRefreshRef(options.taskId, id, "old-source"),
      },
      result: {
        ...prepared.result,
        ref: baseRefreshRef(options.taskId, id, "result"),
      },
      index_digest: source.index,
      recorded_at: now,
    };
  } else if (request.base_ref !== record.new_workspace.baseline_head) {
    fail(
      "BASE_REFRESH_PENDING",
      "Retry only the exact pinned commit from resume",
      { base_ref: record.new_workspace.baseline_head },
    );
  }
  const lock = acquireTaskStateLock(initial.directory);
  try {
    const task = readTask(readOptions);
    if (task.state.revision !== initial.state.revision) {
      fail(
        "TASK_STATE_REVISION_CONFLICT",
        "The task changed while preparing the refresh",
      );
    }
    const binding = getBinding(task);
    const fresh = !task.state.pending_base_refresh;
    if (fresh) {
      const source = originalSource(binding, options.taskId);
      if (
        source.tree !== record.old_source.tree ||
        source.index !== record.index_digest
      ) {
        fail(
          "BASE_REFRESH_SOURCE_DRIFT",
          "Source or index changed while preparing the refresh",
        );
      }
      preflightCollision(
        binding.path,
        options.taskId,
        source.tree,
        record.result.tree,
      );
      checkoutTransition(binding.path, source.tree, record.result.tree, true);
    }
    return publish(task, binding, record, fresh);
  } finally {
    lock.release();
  }
}

module.exports = { refreshBase };
