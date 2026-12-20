"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { afterEach, beforeEach, describe, test } = require("node:test");
const { runCleanConsumer } = require("../clean-consumer.cjs");
const {
  authorizeHandoff,
  deliverTask,
  recordUat,
} = require("../completion.cjs");
const { summarizePilot } = require("../pilot-summary.cjs");
const {
  createTask,
  persistTaskState,
  readTask,
  reopenManagedForCorrection,
  transitionTask,
} = require("../task-state.cjs");

describe("pilot-readiness verification and metrics", () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "do-vnext-pilot-"));
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function verifyingTask(taskId, cleanConsumer) {
    createTask({
      cwd: root,
      taskId,
      title: taskId,
      goal: "Protect a pilot runtime contract.",
      mode: "direct",
      verification: { clean_consumer: cleanConsumer },
      now: () => "2026-01-01T00:00:00.000Z",
    });
    transitionTask({
      cwd: root,
      taskId,
      expectedStatus: "scoped",
      nextStatus: "executing",
      now: () => "2026-01-01T00:00:01.000Z",
    });
    transitionTask({
      cwd: root,
      taskId,
      expectedStatus: "executing",
      nextStatus: "verifying",
      now: () => "2026-01-01T00:00:02.000Z",
    });
  }

  test("runs one requested clean-consumer command as arguments without a shell", () => {
    verifyingTask("package-task", {
      workspace: root,
      command: ["npm", "test", "--", "--clean"],
    });
    const calls = [];
    const result = runCleanConsumer(
      { cwd: root, taskId: "package-task" },
      {
        spawn(command, args, options) {
          calls.push({ command, args, options });
          return { status: 0, stdout: "consumer passed\n", stderr: "" };
        },
      },
    );

    assert.equal(result.executed, true);
    assert.equal(result.stdout, "consumer passed");
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].args, ["test", "--", "--clean"]);
    assert.equal(calls[0].options.cwd, root);
    assert.equal(Object.hasOwn(calls[0].options, "shell"), false);
  });

  test("does not execute clean-consumer work for an ordinary task", () => {
    verifyingTask("application-task", null);
    const result = runCleanConsumer(
      { cwd: root, taskId: "application-task" },
      { spawn: () => assert.fail("ordinary task must not spawn") },
    );

    assert.deepEqual(result, {
      directory: path.join(root, ".do/tasks/application-task"),
      requested: false,
      executed: false,
    });
  });

  test("summarizes canonical task evidence deterministically and marks unavailable history", () => {
    verifyingTask("direct-task", null);
    createTask({
      cwd: root,
      taskId: "managed-task",
      title: "Managed task",
      goal: "Exercise bounded reviews.",
      mode: "managed",
      now: () => "2026-01-01T00:00:00.000Z",
    });
    const managed = readTask({ cwd: root, taskId: "managed-task" });
    persistTaskState(managed, {
      ...managed.state,
      reviews: {
        ...managed.state.reviews,
        plan_review: { ...managed.state.reviews.plan_review, used: 1 },
        replan: { ...managed.state.reviews.replan, used: 1 },
      },
      updated_at: "not-recorded",
    });

    const first = summarizePilot({ cwd: root });
    const second = summarizePilot({ cwd: root });
    assert.deepEqual(first, second);
    assert.deepEqual(first.tasks, {
      total: 2,
      readable: 2,
      unreadable: 0,
      modes: { direct: 1, managed: 1 },
      statuses: { verifying: 1, scoped: 1 },
    });
    assert.deepEqual(first.review_usage, {
      plan_review: 1,
      replan: 1,
      code_review: 0,
      repair: 0,
    });
    assert.equal(first.provider_failures.known_total, 0);
    assert.equal(first.provider_failures.historical_required, null);
    assert.match(first.provider_failures.missing_reason, /not retained/);
    assert.deepEqual(first.elapsed_wall_time_ms, {
      recorded_total: 2_000,
      tasks_measured: 1,
      tasks_missing: 1,
    });
    assert.equal(first.artifacts.combined_lines > 0, true);
    assert.equal(first.uat.pending, 2);
  });

  test("reports unreadable historical task evidence without hiding readable tasks", () => {
    verifyingTask("readable-task", null);
    verifyingTask("legacy-active-task", null);
    const statePath = path.join(
      root,
      ".do/tasks/legacy-active-task/state.json",
    );
    const legacy = JSON.parse(fs.readFileSync(statePath, "utf8"));
    delete legacy.revision;
    delete legacy.attempts;
    fs.writeFileSync(statePath, `${JSON.stringify(legacy, null, 2)}\n`);

    const summary = summarizePilot({ cwd: root });

    assert.equal(summary.tasks.total, 2);
    assert.equal(summary.tasks.readable, 1);
    assert.equal(summary.tasks.unreadable, 1);
    assert.equal(summary.tasks.statuses.verifying, 1);
    assert.deepEqual(summary.elapsed_wall_time_ms, {
      recorded_total: 2_000,
      tasks_measured: 1,
      tasks_missing: 1,
    });
    assert.deepEqual(summary.task_details[0], {
      task_id: "legacy-active-task",
      available: false,
      error: {
        code: "UNSUPPORTED_TASK_STATE",
        message: "Task state is missing revision",
      },
    });
    assert.equal(summary.task_details[1].available, true);
  });

  test("aggregates logical usage across closed and current revision epochs", () => {
    const created = createTask({
      cwd: root,
      taskId: "epoch-metrics",
      title: "Epoch metrics",
      goal: "Retain usage across delivered revisions.",
      mode: "managed",
    });
    fs.writeFileSync(
      path.join(created.directory, "task.md"),
      "# Epoch metrics\n\n## Goal\n\nMeasure epochs.\n\n## Acceptance criteria\n\n- Totals remain.\n\n## Non-goals\n\n- External delivery.\n\n## Test intent\n\n- Protect totals.\n",
    );
    fs.writeFileSync(
      path.join(created.directory, "plan.md"),
      "# Plan\n\nMeasure the completed and current epoch.\n",
    );
    fs.writeFileSync(
      path.join(created.directory, "result.md"),
      "# Result\n\nReady for local delivery.\n",
    );
    const statePath = path.join(created.directory, "state.json");
    const ready = JSON.parse(fs.readFileSync(statePath, "utf8"));
    ready.status = "ready";
    ready.reviews.plan_review.used = 1;
    ready.reviews.code_review.used = 2;
    fs.writeFileSync(statePath, `${JSON.stringify(ready, null, 2)}\n`);
    recordUat({
      cwd: root,
      taskId: "epoch-metrics",
      outcome: "not_applicable",
      evidence: "Metrics have no visible flow.",
    });
    authorizeHandoff({
      cwd: root,
      taskId: "epoch-metrics",
      authorized: true,
      summary: "Metrics fixture handed off.",
    });
    deliverTask({
      cwd: root,
      taskId: "epoch-metrics",
      authorized: true,
      applicableActions: [],
    });
    reopenManagedForCorrection({
      cwd: root,
      taskId: "epoch-metrics",
      source: "user",
      feedback: "A concrete post-delivery metrics correction is required.",
    });

    const summary = summarizePilot({ cwd: root });
    assert.deepEqual(summary.review_usage, {
      plan_review: 1,
      replan: 0,
      code_review: 2,
      repair: 1,
    });
    assert.equal(summary.task_details[0].revision_epoch, 2);
    assert.equal(summary.task_details[0].closed_revision_epochs, 1);
  });
});
