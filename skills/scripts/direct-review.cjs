"use strict";

const crypto = require("crypto");
const {
  persistTaskState,
  readTask,
  VNextTaskStateError,
} = require("./task-state.cjs");
const {
  changedFiles,
  snapshotVisibleTree,
  statusDigest,
  verifyBoundWorkspace,
} = require("./workspace.cjs");

function beginDirectReview(options) {
  const task = readTask(options);
  if (
    task.state.mode !== "direct" ||
    task.state.status !== "verifying" ||
    task.state.direct_review.status !== "available"
  ) {
    throw new VNextTaskStateError(
      "DIRECT_REVIEW_NOT_AVAILABLE",
      "The one Direct implementation-review opportunity is not available",
    );
  }
  if (task.state.attempts.active) {
    throw new VNextTaskStateError("ATTEMPT_ACTIVE", "Finish the active attempt before Direct review");
  }
  const cwd = options.cwd || process.cwd();
  const binding = verifyBoundWorkspace(cwd, task.state.workspace);
  const finalTree = snapshotVisibleTree(binding.path, task.state.task_id);
  const scope = {
    id: crypto.randomUUID(),
    base_tree: task.state.workspace.baseline_tree,
    final_tree: finalTree,
    source_digest: statusDigest(binding.path, task.state.task_id, finalTree),
    changed_files: changedFiles(binding.path, task.state.workspace.baseline_tree, finalTree),
    captured_at: (options.now || (() => new Date().toISOString()))(),
  };
  const state = persistTaskState(task, {
    ...task.state,
    direct_review: {
      ...task.state.direct_review,
      status: "pending",
      ordinal: 1,
      provider_result: null,
      provider_failures: [],
      scope,
      blockers: [],
      recorded_at: null,
    },
    updated_at: scope.captured_at,
  });
  return { directory: task.directory, scope, state };
}

module.exports = { beginDirectReview };
