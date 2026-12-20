"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { afterEach, beforeEach, describe, test } = require("node:test");

const {
  abandonProject,
  completeProject,
  createProject,
  deriveProject,
  resumeProject,
  selectNextTask,
} = require("../project-state.cjs");
const { createTask, reopenManagedForCorrection } = require("../task-state.cjs");

function setTaskStatus(root, taskId, status) {
  const statePath = path.join(root, ".do", "tasks", taskId, "state.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  fs.writeFileSync(
    statePath,
    `${JSON.stringify(
      {
        ...state,
        status,
        ...(status === "delivered"
          ? {
              uat: {
                status: "not_applicable",
                evidence: "Project-state fixture has no user-visible behavior.",
                recorded_at: "2026-09-02T12:00:00.000Z",
              },
              handoff: {
                status: "authorized",
                authorization: "explicit_user",
                summary: "Fixture task handed off locally.",
                recorded_at: "2026-09-02T12:01:00.000Z",
              },
              delivery: {
                status: "recorded",
                epoch: state.revision_epochs.current.number,
                authority: {
                  type: "explicit_user",
                  applicable_actions: [],
                  recorded_at: "2026-09-02T12:02:00.000Z",
                },
                receipt: {
                  schema: "do.delivery-receipt.vnext.v1",
                  kind: "local_only",
                  epoch: state.revision_epochs.current.number,
                  applicable_actions: [],
                  completed_actions: [],
                  evidence: { external_actions: "not_applicable" },
                  recorded_at: "2026-09-02T12:02:00.000Z",
                },
                previous_receipts: [],
              },
            }
          : status === "abandoned"
            ? {
                abandonment: {
                  status: "recorded",
                  authorization: "explicit_user",
                  reason: "Project-state fixture abandonment.",
                  recorded_at: "2026-09-02T12:02:00.000Z",
                },
              }
            : {}),
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

function createManagedTask(root, taskId) {
  createTask({
    cwd: root,
    taskId,
    title: taskId,
    goal: `Deliver ${taskId}`,
    mode: "managed",
  });
}

function projectDefinition() {
  return {
    id: "product-launch",
    title: "Product launch",
    goal: "Ship the smallest useful product.",
    phases: [
      {
        id: "foundation",
        outcome: "The core is usable.",
        tasks: ["build-core", "verify-core"],
      },
      {
        id: "release",
        outcome: "The product is released.",
        tasks: ["ship-product"],
      },
    ],
    dependencies: {
      "build-core": [],
      "verify-core": ["build-core"],
      "ship-product": ["verify-core"],
    },
  };
}

describe("vNext project state", () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "do-vnext-project-"));
    for (const taskId of ["build-core", "verify-core", "ship-product"]) {
      createManagedTask(root, taskId);
    }
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test("creates two canonical artifacts and cold-resumes from current task state", () => {
    const created = createProject({
      cwd: root,
      definition: projectDefinition(),
    });
    assert.deepEqual(fs.readdirSync(created.directory).sort(), [
      "project.md",
      "state.json",
    ]);
    assert.match(
      fs.readFileSync(path.join(created.directory, "project.md"), "utf8"),
      /Outcome: The core is usable\./,
    );

    assert.deepEqual(
      selectNextTask({ cwd: root, projectId: "product-launch" }),
      {
        project_id: "product-launch",
        phase_id: "foundation",
        task_id: "build-core",
        task_status: "scoped",
        action: "resume",
        delegation: { workflow: "do:task", task_id: "build-core" },
        task_root: root,
      },
    );

    setTaskStatus(root, "build-core", "delivered");
    setTaskStatus(root, "verify-core", "ready");
    const resumed = resumeProject({ cwd: root, projectId: "product-launch" });
    assert.equal(resumed.counts.delivered, 1);
    assert.equal(resumed.next.task_id, "verify-core");
    assert.equal(resumed.next.action, "handoff");

    assert.throws(
      () => completeProject({ cwd: root, projectId: "product-launch" }),
      (error) =>
        error.code === "PROJECT_COMPLETION_BLOCKED" &&
        error.details.pending.some(
          (task) => task.task_id === "verify-core" && task.status === "ready",
        ),
    );

    setTaskStatus(root, "verify-core", "delivered");
    setTaskStatus(root, "ship-product", "abandoned");
    const completed = completeProject({
      cwd: root,
      projectId: "product-launch",
    });
    assert.equal(completed.state.status, "completed");
    assert.equal(
      deriveProject({ cwd: root, projectId: "product-launch" }).state.status,
      "completed",
    );
  });

  test("fails closed for an abandoned dependency and invalid task state", () => {
    createProject({ cwd: root, definition: projectDefinition() });
    setTaskStatus(root, "build-core", "abandoned");

    assert.throws(
      () => selectNextTask({ cwd: root, projectId: "product-launch" }),
      (error) =>
        error.code === "UNSATISFIED_PROJECT_DEPENDENCY" &&
        error.details.unsatisfied[0].status === "abandoned",
    );

    const taskStatePath = path.join(
      root,
      ".do",
      "tasks",
      "verify-core",
      "state.json",
    );
    const taskState = JSON.parse(fs.readFileSync(taskStatePath, "utf8"));
    fs.writeFileSync(
      taskStatePath,
      `${JSON.stringify({ ...taskState, generation: "stable" }, null, 2)}\n`,
      "utf8",
    );
    assert.throws(
      () => deriveProject({ cwd: root, projectId: "product-launch" }),
      (error) =>
        error.code === "INVALID_PROJECT_TASK_STATE" &&
        error.details.task_id === "verify-core" &&
        error.details.cause === "LEGACY_TASK_REFUSED",
    );

    fs.rmSync(taskStatePath);
    assert.throws(
      () => resumeProject({ cwd: root, projectId: "product-launch" }),
      (error) =>
        error.code === "INVALID_PROJECT_TASK_STATE" &&
        error.details.cause === "TASK_NOT_FOUND",
    );
  });

  test("keeps dependency-gated terminal tasks readable but refuses dishonest project completion", () => {
    createProject({ cwd: root, definition: projectDefinition() });
    setTaskStatus(root, "build-core", "abandoned");
    setTaskStatus(root, "verify-core", "delivered");
    setTaskStatus(root, "ship-product", "delivered");

    const resumed = resumeProject({ cwd: root, projectId: "product-launch" });
    const verifyCore = resumed.phases[0].tasks.find(
      (task) => task.task_id === "verify-core",
    );
    assert.equal(verifyCore.status, "delivered");
    assert.equal(verifyCore.progress_gated, true);
    assert.deepEqual(verifyCore.unsatisfied_dependencies, [
      { task_id: "build-core", status: "abandoned" },
    ]);
    assert.equal(resumed.next.action, "complete_project");

    assert.throws(
      () => completeProject({ cwd: root, projectId: "product-launch" }),
      (error) =>
        error.code === "PROJECT_COMPLETION_BLOCKED" &&
        error.details.unsatisfied_dependencies.some(
          (task) =>
            task.task_id === "verify-core" &&
            task.unsatisfied[0].task_id === "build-core" &&
            task.unsatisfied[0].status === "abandoned",
        ),
    );
  });

  test("rejects dependency order contradictions before writing a project", () => {
    const definition = projectDefinition();
    definition.dependencies["build-core"] = ["verify-core"];

    assert.throws(() => createProject({ cwd: root, definition }), {
      code: "INVALID_DEPENDENCY_ORDER",
    });
    assert.equal(
      fs.existsSync(path.join(root, ".do", "projects", "product-launch")),
      false,
    );
  });

  test("reports malformed JSON frontmatter as an invalid project artifact", () => {
    const { directory } = createProject({
      cwd: root,
      definition: projectDefinition(),
    });
    fs.writeFileSync(
      path.join(directory, "project.md"),
      "---json\n{bad\n---\n",
    );
    assert.throws(
      () => deriveProject({ cwd: root, projectId: "product-launch" }),
      { code: "INVALID_PROJECT_STATE" },
    );
  });

  test("refuses cross-generation project state and contradictory completion", () => {
    const created = createProject({
      cwd: root,
      definition: projectDefinition(),
    });
    const statePath = path.join(created.directory, "state.json");
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    fs.writeFileSync(
      statePath,
      `${JSON.stringify({ ...state, generation: "stable" }, null, 2)}\n`,
      "utf8",
    );
    assert.throws(
      () => deriveProject({ cwd: root, projectId: "product-launch" }),
      { code: "LEGACY_PROJECT_REFUSED" },
    );

    fs.writeFileSync(
      statePath,
      `${JSON.stringify({ ...state, status: "completed" }, null, 2)}\n`,
      "utf8",
    );
    assert.throws(
      () => deriveProject({ cwd: root, projectId: "product-launch" }),
      { code: "PROJECT_STATUS_CONTRADICTION" },
    );
  });

  test("project abandonment leaves task state untouched", () => {
    createProject({ cwd: root, definition: projectDefinition() });
    const taskStatePath = path.join(
      root,
      ".do",
      "tasks",
      "build-core",
      "state.json",
    );
    const before = fs.readFileSync(taskStatePath, "utf8");

    const abandoned = abandonProject({
      cwd: root,
      projectId: "product-launch",
    });

    assert.equal(abandoned.state.status, "abandoned");
    assert.equal(fs.readFileSync(taskStatePath, "utf8"), before);
  });

  test("keeps a started dependant readable but gates future progress when its prerequisite reopens", () => {
    createProject({ cwd: root, definition: projectDefinition() });
    setTaskStatus(root, "build-core", "delivered");
    const prerequisitePath = path.join(
      root,
      ".do",
      "tasks",
      "build-core",
      "state.json",
    );
    const prerequisite = JSON.parse(fs.readFileSync(prerequisitePath, "utf8"));
    prerequisite.reviews.plan_review.used = 1;
    prerequisite.reviews.code_review.used = 1;
    fs.writeFileSync(
      prerequisitePath,
      `${JSON.stringify(prerequisite, null, 2)}\n`,
    );
    setTaskStatus(root, "verify-core", "executing");

    reopenManagedForCorrection({
      cwd: root,
      taskId: "build-core",
      source: "user",
      feedback: "The user found a concrete prerequisite regression.",
    });

    const derived = deriveProject({ cwd: root, projectId: "product-launch" });
    const dependant = derived.phases[0].tasks.find(
      (task) => task.task_id === "verify-core",
    );
    assert.equal(dependant.status, "executing");
    assert.equal(dependant.progress_gated, true);
    assert.deepEqual(dependant.unsatisfied_dependencies, [
      { task_id: "build-core", status: "executing" },
    ]);
    assert.equal(
      selectNextTask({ cwd: root, projectId: "product-launch" }).task_id,
      "build-core",
    );
  });
});
