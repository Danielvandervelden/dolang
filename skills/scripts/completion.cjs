"use strict";

const {
  DELIVERY_ACTIONS,
  DELIVERY_RECEIPT_SCHEMA,
  VNextTaskStateError,
  pendingHandoff,
  persistTaskState,
  readTask,
  reopenManagedForCorrection,
  validateState,
} = require("./task-state.cjs");
const { updateResult } = require("./result-state.cjs");
const { verifyDeliveryEvidence } = require("./workspace.cjs");

const UAT_OUTCOMES = new Set(["passed", "not_applicable", "failed"]);

function persistCompletionState(task, next) {
  const state = persistTaskState(task, next);
  updateResult(task.directory, state);
  return state;
}

function oneLine(value, field) {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > 500
  ) {
    throw new VNextTaskStateError(
      "INVALID_COMPLETION_INPUT",
      `${field} must be a non-empty string of at most 500 characters`,
    );
  }
  return value.replace(/\s+/g, " ").trim();
}

function recordUat(options) {
  const task = readTask(options);
  if (task.state.status !== "ready") {
    throw new VNextTaskStateError(
      "UAT_NOT_READY",
      `UAT can be recorded only while a task is ready, not ${task.state.status}`,
    );
  }
  if (task.state.uat.status !== "pending") {
    throw new VNextTaskStateError(
      "UAT_ALREADY_RECORDED",
      `UAT is already ${task.state.uat.status}; reopen the task before replacing it`,
    );
  }
  if (!UAT_OUTCOMES.has(options.outcome)) {
    throw new VNextTaskStateError(
      "INVALID_UAT_OUTCOME",
      "UAT outcome must be passed, not_applicable, or failed",
    );
  }
  const now = (options.now || (() => new Date().toISOString()))();
  const uat = {
    status: options.outcome,
    evidence: oneLine(options.evidence, "evidence"),
    recorded_at: now,
  };
  if (options.outcome === "failed" && task.state.mode === "managed") {
    return reopenManagedForCorrection({
      ...options,
      failure: `UAT failed: ${uat.evidence}`,
      uat,
      now: () => now,
    });
  }
  const next = {
    ...task.state,
    status: options.outcome === "failed" ? "executing" : "ready",
    uat,
    handoff: pendingHandoff(),
    verification:
      options.outcome === "failed"
        ? {
            ...task.state.verification,
            current: null,
            invalidated_reason: "UAT failed and source became writable again",
          }
        : task.state.verification,
    updated_at: now,
  };
  validateState(next, task.state.task_id);
  const state = persistCompletionState(task, next);
  return { directory: task.directory, state };
}

function authorizeHandoff(options) {
  const task = readTask(options);
  if (task.state.uat_server?.cleanup_required) {
    throw new VNextTaskStateError(
      "UAT_SERVER_CLEANUP_REQUIRED",
      "Stop the task-owned UAT server before handoff",
      { ownership_token: task.state.uat_server.ownership_token },
    );
  }
  if (task.state.status !== "ready") {
    throw new VNextTaskStateError(
      "HANDOFF_NOT_READY",
      `Handoff can record only a ready task, not ${task.state.status}`,
    );
  }
  if (!["passed", "not_applicable"].includes(task.state.uat.status)) {
    throw new VNextTaskStateError(
      "UAT_REQUIRED",
      "Record passed or deliberately not-applicable UAT before handoff",
    );
  }
  if (options.authorized !== true) {
    throw new VNextTaskStateError(
      "HANDOFF_AUTHORITY_REQUIRED",
      "Handoff requires authorized: true from the user's explicit decision",
    );
  }
  if (task.state.handoff.status !== "pending") {
    throw new VNextTaskStateError(
      "HANDOFF_ALREADY_RECORDED",
      "This task already has a handoff record",
    );
  }
  const now = (options.now || (() => new Date().toISOString()))();
  const next = {
    ...task.state,
    status: "handed_off",
    handoff: {
      status: "authorized",
      authorization: "explicit_user",
      summary: oneLine(options.summary, "summary"),
      recorded_at: now,
    },
    updated_at: now,
  };
  validateState(next, task.state.task_id);
  const state = persistCompletionState(task, next);
  return { directory: task.directory, state };
}

function normalizeDeliveryActions(value) {
  if (
    !Array.isArray(value) ||
    new Set(value).size !== value.length ||
    value.some((action) => !DELIVERY_ACTIONS.has(action))
  ) {
    throw new VNextTaskStateError(
      "INVALID_DELIVERY_ACTIONS",
      "applicable_actions must be a unique array containing only commit, push, or pull_request",
    );
  }
  return [...value].sort(
    (left, right) =>
      ["commit", "push", "pull_request"].indexOf(left) -
      ["commit", "push", "pull_request"].indexOf(right),
  );
}

function deliverTask(options) {
  const task = readTask(options);
  if (task.state.status !== "handed_off") {
    throw new VNextTaskStateError(
      "DELIVERY_NOT_HANDED_OFF",
      `Delivery requires handed-off work, not ${task.state.status}`,
    );
  }
  if (options.authorized !== true) {
    throw new VNextTaskStateError(
      "DELIVERY_AUTHORITY_REQUIRED",
      "Delivery requires authorized: true from a separate explicit user decision",
    );
  }
  if (task.state.delivery.status !== "pending") {
    throw new VNextTaskStateError(
      "DELIVERY_ALREADY_RECORDED",
      "This task already has current delivery evidence",
    );
  }
  const actions = normalizeDeliveryActions(options.applicableActions);
  if (actions.length === 0 && options.target != null) {
    throw new VNextTaskStateError(
      "LOCAL_DELIVERY_TARGET_NOT_ALLOWED",
      "Local-only delivery has no Git or GitHub target",
    );
  }
  const now = (options.now || (() => new Date().toISOString()))();
  const epoch = task.state.revision_epochs.current.number;
  const evidence =
    actions.length === 0
      ? { external_actions: "not_applicable" }
      : verifyDeliveryEvidence({
          cwd: options.cwd,
          taskId: options.taskId,
          task,
          applicableActions: actions,
          target: options.target,
        });
  const receipt = {
    schema: DELIVERY_RECEIPT_SCHEMA,
    epoch,
    kind: actions.length === 0 ? "local_only" : "verified_external",
    applicable_actions: actions,
    completed_actions: actions,
    evidence,
    recorded_at: now,
  };
  const next = {
    ...task.state,
    status: "delivered",
    delivery: {
      epoch,
      status: "recorded",
      authority: {
        type: "explicit_user",
        applicable_actions: actions,
        recorded_at: now,
      },
      receipt,
      previous_receipts: task.state.delivery.previous_receipts,
    },
    revision_request: null,
    updated_at: now,
  };
  validateState(next, task.state.task_id);
  const state = persistCompletionState(task, next);
  return { directory: task.directory, receipt, state };
}

module.exports = {
  UAT_OUTCOMES,
  authorizeHandoff,
  deliverTask,
  persistCompletionState,
  recordUat,
  updateResult,
};
