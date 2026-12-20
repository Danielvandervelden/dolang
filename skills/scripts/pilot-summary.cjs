"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { measureTaskArtifactsInDirectory } = require("./task-state.cjs");
const {
  inventoryRepositoryTasks,
  resolveRepositoryTask,
} = require("./workspace.cjs");

const REVIEW_FAILURE_PATTERN =
  /^(?:epoch-\d+-)?(?:plan|code)-\d+-provider-\d+\.md$/;

function aggregateReviewUsage(state) {
  const totals = Object.fromEntries(
    ["plan_review", "replan", "code_review", "repair"].map((key) => [
      key,
      state.reviews[key].used,
    ]),
  );
  for (const epoch of state.revision_epochs.history) {
    if (epoch.kind !== "closed") continue;
    for (const key of Object.keys(totals)) {
      totals[key] += epoch.reviews[key].used;
    }
  }
  return totals;
}

function increment(record, key, amount = 1) {
  record[key] = (record[key] || 0) + amount;
}

function recordedElapsed(state) {
  const start = Date.parse(state.created_at);
  const end = Date.parse(state.updated_at);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    return null;
  }
  return end - start;
}

function summarizePilot(options = {}) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const inventory = inventoryRepositoryTasks({ cwd });
  const taskIds = Array.from(
    new Set(inventory.artifacts.map((artifact) => artifact.id)),
  ).sort();
  const summary = {
    schema: "do.pilot-summary.v1",
    workspace: cwd,
    tasks: {
      total: taskIds.length,
      readable: 0,
      unreadable: 0,
      modes: { direct: 0, managed: 0 },
      statuses: {},
    },
    review_usage: {
      plan_review: 0,
      replan: 0,
      code_review: 0,
      repair: 0,
    },
    provider_failures: {
      review_attempts: 0,
      active_required: 0,
      known_total: 0,
      historical_required: null,
      missing_reason:
        "Recovered required-provider failures are not retained in canonical task state.",
    },
    artifacts: {
      combined_lines: 0,
      classifications: {
        within_target: 0,
        target_miss: 0,
        hard_gate: 0,
      },
    },
    uat: {},
    elapsed_wall_time_ms: {
      recorded_total: 0,
      tasks_measured: 0,
      tasks_missing: 0,
    },
    task_details: [],
  };

  for (const taskId of taskIds) {
    let task;
    try {
      task = resolveRepositoryTask({ cwd, taskId, inventory });
    } catch (error) {
      summary.tasks.unreadable += 1;
      summary.elapsed_wall_time_ms.tasks_missing += 1;
      summary.task_details.push({
        task_id: taskId,
        available: false,
        error: {
          code: error && error.code ? error.code : "TASK_EVIDENCE_UNAVAILABLE",
          message:
            error && error.message
              ? error.message
              : "Canonical task evidence is unavailable",
        },
      });
      continue;
    }
    summary.tasks.readable += 1;
    const state = task.state;
    const artifacts = measureTaskArtifactsInDirectory(task.directory);
    const reviewFailures = fs
      .readdirSync(path.join(task.directory, "reviews"))
      .filter((name) => REVIEW_FAILURE_PATTERN.test(name)).length;
    const activeRequiredFailure = state.provider_blocker ? 1 : 0;
    const elapsed = recordedElapsed(state);
    const reviewUsage = aggregateReviewUsage(state);

    increment(summary.tasks.modes, state.mode);
    increment(summary.tasks.statuses, state.status);
    for (const key of Object.keys(summary.review_usage)) {
      summary.review_usage[key] += reviewUsage[key];
    }
    summary.provider_failures.review_attempts += reviewFailures;
    summary.provider_failures.active_required += activeRequiredFailure;
    summary.artifacts.combined_lines += artifacts.combined_lines;
    increment(summary.artifacts.classifications, artifacts.classification);
    increment(summary.uat, state.uat.status);
    if (elapsed === null) {
      summary.elapsed_wall_time_ms.tasks_missing += 1;
    } else {
      summary.elapsed_wall_time_ms.recorded_total += elapsed;
      summary.elapsed_wall_time_ms.tasks_measured += 1;
    }
    summary.task_details.push({
      task_id: taskId,
      available: true,
      mode: state.mode,
      status: state.status,
      review_usage: reviewUsage,
      revision_epoch: state.revision_epochs.current.number,
      closed_revision_epochs: state.revision_epochs.history.length,
      provider_failures: {
        review_attempts: reviewFailures,
        active_required: activeRequiredFailure,
      },
      artifact_lines: artifacts.combined_lines,
      artifact_classification: artifacts.classification,
      uat: state.uat.status,
      elapsed_wall_time_ms: elapsed,
    });
  }
  summary.provider_failures.known_total =
    summary.provider_failures.review_attempts +
    summary.provider_failures.active_required;
  return summary;
}

module.exports = { recordedElapsed, summarizePilot };
