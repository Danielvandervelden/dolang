"use strict";

const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { afterEach, beforeEach, describe, test } = require("node:test");
const {
  acquireTaskStateLock,
  beginCorrection,
  blockTask,
  blockForPlanningDecision,
  blockForProvider,
  cancelAttempt,
  claimAttempt,
  completeAttempt,
  consumeReview,
  createTask,
  finishCorrection,
  measureTaskArtifacts,
  persistTaskState,
  promoteToManaged,
  raiseReviewLimit,
  readTask,
  recoverProvider,
  recordCorrectionFailure,
  recordReviewAdjudication,
  recordReviewProviderResult,
  correctReviewFormat,
  replayReviewFormat,
  resolvePlanningDecision,
  transitionTask,
  VNextTaskStateError,
} = require("../task-state.cjs");

describe("vNext task state", () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "do-vnext-task-"));
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function adjudicate(taskId, kind, ordinal, blockers = []) {
    const attempt = claimAttempt({
      cwd: root,
      taskId,
      role: `${kind}_review`,
      provider: "claude",
      access: "read",
    }).attempt;
    const findings = blockers.map((blocker) => ({
      ...(kind === "code" ? { location: "src/example.cjs:1" } : {}),
      proposed_severity: "blocking",
      failure_kind: "runtime_contract",
      acceptance_criterion: "The current task contract is executable.",
      evidence: blocker,
      reachable_state: "The reviewed implementation or plan is used.",
      observable_outcome: blocker,
      correction: blocker,
    }));
    recordReviewProviderResult({
      cwd: root,
      taskId,
      kind,
      ordinal,
      attemptId: attempt.id,
      fence: attempt.fence,
      response: JSON.stringify({
        verdict:
          findings.length > 0
            ? "findings"
            : kind === "plan"
              ? "pass"
              : "approved",
        findings,
      }),
    });
    return recordReviewAdjudication({
      cwd: root,
      taskId,
      kind,
      ordinal,
      inputScope: `${kind} scope ${ordinal}`,
      blockers,
    });
  }

  function approvePlan(taskId) {
    const attempt = consumeReview({ cwd: root, taskId, kind: "plan" });
    adjudicate(taskId, "plan", attempt.ordinal);
  }

  test("correction-failure recording refuses unsafe states and malformed requests without mutation", () => {
    const request = {
      source: "user",
      feedback: "Preserve the requested export filters",
    };
    const cases = [
      ["direct", "CORRECTION_FAILURE_NOT_AVAILABLE"],
      ["wrong-status", "CORRECTION_FAILURE_NOT_AVAILABLE"],
      ["active", "ATTEMPT_ACTIVE"],
      ["pending", "REVIEW_ADJUDICATION_PENDING"],
      ["correction", "CORRECTION_IN_PROGRESS"],
      ["provider", "CORRECTION_FAILURE_NOT_AVAILABLE"],
      ["workflow", "CORRECTION_FAILURE_NOT_AVAILABLE"],
      ["empty", "INVALID_CORRECTION_FAILURE"],
      ["multiline", "INVALID_CORRECTION_FAILURE"],
      ["unknown", "INVALID_CORRECTION_FAILURE"],
      ["source-fields", "INVALID_CORRECTION_FAILURE"],
      ["long", "INVALID_CORRECTION_FAILURE"],
    ];
    for (const [taskId, code] of cases) {
      const options = { cwd: root, taskId };
      const task = createTask({
        ...options,
        mode: taskId === "direct" ? "direct" : "managed",
        title: taskId,
        goal: "Preserve correction boundaries",
      });
      if (taskId !== "direct") {
        approvePlan(taskId);
        transitionTask({
          ...options,
          expectedStatus: "scoped",
          nextStatus: "planned",
        });
        transitionTask({
          ...options,
          expectedStatus: "planned",
          nextStatus: "executing",
        });
      } else
        transitionTask({
          ...options,
          expectedStatus: "scoped",
          nextStatus: "executing",
        });
      if (["active", "provider"].includes(taskId)) {
        const attempt = claimAttempt({
          ...options,
          role: "execution",
          provider: "codex",
          access: "write",
        }).attempt;
        if (taskId === "provider")
          blockForProvider({
            ...options,
            role: "execution",
            provider: "codex",
            outcome: "failed",
            errorCode: "EXECUTION_FAILED",
            message: "Execution failed",
            attemptId: attempt.id,
            fence: attempt.fence,
          });
      } else if (taskId !== "wrong-status") {
        transitionTask({
          ...options,
          expectedStatus: "executing",
          nextStatus: "verifying",
        });
        if (taskId === "pending") consumeReview({ ...options, kind: "code" });
        if (taskId === "correction") {
          recordCorrectionFailure({ ...options, request });
          beginCorrection({ ...options, kind: "repair" });
        }
        if (taskId === "workflow")
          blockTask({
            ...options,
            expectedStatus: "verifying",
            cause: "A material product decision is missing",
          });
      }
      const invalid =
        {
          empty: { ...request, feedback: " " },
          multiline: { ...request, feedback: "Line one\nLine two" },
          unknown: { ...request, authorize: true },
          "source-fields": { ...request, failed_check_ids: ["invented"] },
          long: { ...request, feedback: "x".repeat(501) },
        }[taskId] || request;
      const statePath = path.join(task.directory, "state.json");
      const before = fs.readFileSync(statePath, "utf8");
      const artifacts = fs.readdirSync(path.join(task.directory, "reviews"));
      assert.throws(
        () => recordCorrectionFailure({ ...options, request: invalid }),
        { code },
        taskId,
      );
      assert.equal(fs.readFileSync(statePath, "utf8"), before, taskId);
      assert.deepEqual(
        fs.readdirSync(path.join(task.directory, "reviews")),
        artifacts,
        taskId,
      );
    }
  });

  test("creates the compact canonical task directory", () => {
    const created = createTask({
      cwd: root,
      taskId: "add-health-check",
      title: "Add health check",
      goal: "Expose service health.",
      mode: "direct",
      now: () => "2026-09-02T12:00:00.000Z",
    });

    assert.deepEqual(fs.readdirSync(created.directory).sort(), [
      "plan.md",
      "result.md",
      "reviews",
      "state.json",
      "task.md",
    ]);
    assert.equal(created.state.generation, "vnext");
    assert.equal(created.state.status, "scoped");
    assert.deepEqual(created.state.reviews.plan_review, { limit: 3, used: 0 });
    assert.equal(
      readTask({ cwd: root, taskId: "add-health-check" }).state.mode,
      "direct",
    );
  });

  test("refuses state owned by the stable workflow", () => {
    const directory = path.join(root, ".do", "tasks", "legacy-task");
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, "state.json"),
      JSON.stringify({ schema: "do.task-state.v1", task_id: "legacy-task" }),
    );

    assert.throws(
      () => readTask({ cwd: root, taskId: "legacy-task" }),
      (error) =>
        error instanceof VNextTaskStateError &&
        error.code === "LEGACY_TASK_REFUSED",
    );
  });

  test("runs two blocker/correction rounds and stops early on approval", () => {
    createTask({
      cwd: root,
      taskId: "bounded-review",
      title: "Bound review",
      goal: "Prevent renewable review loops.",
      mode: "managed",
      now: () => "2026-09-02T12:00:00.000Z",
    });

    approvePlan("bounded-review");
    transitionTask({
      cwd: root,
      taskId: "bounded-review",
      expectedStatus: "scoped",
      nextStatus: "planned",
    });
    transitionTask({
      cwd: root,
      taskId: "bounded-review",
      expectedStatus: "planned",
      nextStatus: "executing",
    });
    transitionTask({
      cwd: root,
      taskId: "bounded-review",
      expectedStatus: "executing",
      nextStatus: "verifying",
    });

    for (const ordinal of [1, 2]) {
      const attempt = consumeReview({
        cwd: root,
        taskId: "bounded-review",
        kind: "code",
      });
      assert.equal(attempt.ordinal, ordinal);
      adjudicate("bounded-review", "code", ordinal, [`blocker ${ordinal}`]);
      const correction = beginCorrection({
        cwd: root,
        taskId: "bounded-review",
        kind: "repair",
      });
      assert.equal(correction.ordinal, ordinal);
      finishCorrection({ cwd: root, taskId: "bounded-review", kind: "repair" });
    }
    const approved = consumeReview({
      cwd: root,
      taskId: "bounded-review",
      kind: "code",
    });
    adjudicate("bounded-review", "code", approved.ordinal);
    const ready = transitionTask({
      cwd: root,
      taskId: "bounded-review",
      expectedStatus: "verifying",
      nextStatus: "ready",
    });
    assert.deepEqual(ready.state.reviews.code_review, { limit: 3, used: 3 });
    assert.deepEqual(ready.state.reviews.repair, { limit: 3, used: 2 });
  });

  test("retries an exact adjudication after state persistence fails without refunding its ordinal", () => {
    createTask({
      cwd: root,
      taskId: "retry-adjudication",
      title: "Retry adjudication",
      goal: "Recover an artifact-first adjudication crash.",
      mode: "managed",
    });
    const attempt = consumeReview({
      cwd: root,
      taskId: "retry-adjudication",
      kind: "plan",
    });
    const providerAttempt = claimAttempt({
      cwd: root,
      taskId: "retry-adjudication",
      role: "plan_review",
      provider: "claude",
      access: "read",
    }).attempt;
    const response = JSON.stringify({ verdict: "pass", findings: [] });
    recordReviewProviderResult({
      cwd: root,
      taskId: "retry-adjudication",
      kind: "plan",
      ordinal: attempt.ordinal,
      attemptId: providerAttempt.id,
      fence: providerAttempt.fence,
      response,
    });
    const request = {
      cwd: root,
      taskId: "retry-adjudication",
      kind: "plan",
      ordinal: attempt.ordinal,
      inputScope: "plan scope 1",
      blockers: ["Keep the verified blocker."],
    };
    const originalRenameSync = fs.renameSync;
    fs.renameSync = (source, destination) => {
      if (path.basename(destination) === "state.json") {
        const error = new Error("injected state rename failure");
        error.code = "EIO";
        throw error;
      }
      return originalRenameSync(source, destination);
    };
    try {
      assert.throws(
        () => recordReviewAdjudication(request),
        (error) => error.code === "EIO",
      );
    } finally {
      fs.renameSync = originalRenameSync;
    }

    const artifactPath = path.join(
      root,
      ".do",
      "tasks",
      "retry-adjudication",
      "reviews",
      "plan-1.md",
    );
    const matchingArtifact = fs.readFileSync(artifactPath, "utf8");
    const stranded = readTask({ cwd: root, taskId: "retry-adjudication" });
    assert.deepEqual(stranded.state.reviews.plan_review, {
      limit: 3,
      used: 0,
    });
    assert.deepEqual(stranded.state.reviews.pending_adjudication, {
      kind: "plan",
      ordinal: 1,
      provider_result: {
        outcome: "completed",
        verdict: "pass",
        findings: [],
        host: "codex",
        provider: "claude",
      },
      provider_failures: [],
      raw_response_provenance: {
        artifact: "plan-1-provider-1.raw.txt",
        attempt_id: providerAttempt.id,
        attempt_fence: providerAttempt.fence,
        sha256: crypto
          .createHash("sha256")
          .update(response, "utf8")
          .digest("hex"),
      },
    });

    fs.writeFileSync(artifactPath, "conflicting adjudication\n");
    assert.throws(
      () => recordReviewAdjudication(request),
      (error) => error.code === "REVIEW_ARTIFACT_CONFLICT",
    );
    fs.writeFileSync(artifactPath, matchingArtifact);

    const recovered = recordReviewAdjudication(request);
    assert.deepEqual(recovered.state.reviews.plan_review, {
      limit: 3,
      used: 1,
    });
    assert.equal(recovered.state.reviews.pending_adjudication, null);
    assert.deepEqual(recovered.state.reviews.unresolved_plan_blockers, [
      "Keep the verified blocker.",
    ]);
  });

  test("retains exact raw review text across an artifact-first result retry", () => {
    const taskId = "raw-review-retry";
    const created = createTask({
      cwd: root,
      taskId,
      title: "Retain raw review",
      goal: "Audit normalized provider output.",
      mode: "managed",
    });
    const review = consumeReview({ cwd: root, taskId, kind: "plan" });
    const attempt = claimAttempt({
      cwd: root,
      taskId,
      role: "plan_review",
      provider: "claude",
      access: "read",
    }).attempt;
    const response = [
      "I reviewed the plan and found no blockers.",
      '{"verdict":"pass","findings":[]}',
      "",
    ].join("\n");
    const rawPath = path.join(
      created.directory,
      "reviews",
      "plan-1-provider-1.raw.txt",
    );
    const request = {
      cwd: root,
      taskId,
      kind: "plan",
      ordinal: review.ordinal,
      attemptId: attempt.id,
      fence: attempt.fence,
      response,
    };
    const originalRenameSync = fs.renameSync;
    fs.renameSync = (source, destination) => {
      if (path.basename(destination) === "state.json") {
        const error = new Error("injected state rename failure");
        error.code = "EIO";
        throw error;
      }
      return originalRenameSync(source, destination);
    };
    try {
      assert.throws(() => recordReviewProviderResult(request), {
        code: "EIO",
      });
    } finally {
      fs.renameSync = originalRenameSync;
    }

    assert.equal(fs.readFileSync(rawPath, "utf8"), response);
    const stranded = readTask({ cwd: root, taskId });
    assert.equal(
      stranded.state.reviews.pending_adjudication.provider_result,
      null,
    );
    assert.equal(stranded.state.attempts.active.id, attempt.id);
    assert.throws(
      () =>
        recordReviewProviderResult({
          ...request,
          response: `Different preface.\n${response}`,
        }),
      (error) => error.code === "REVIEW_ARTIFACT_CONFLICT",
    );

    const recovered = recordReviewProviderResult(request);
    assert.equal(recovered.raw_response_artifact, rawPath);
    assert.deepEqual(recovered.provider_result, {
      outcome: "completed",
      verdict: "pass",
      findings: [],
      host: "codex",
      provider: "claude",
    });
    assert.deepEqual(
      Object.keys(recovered.state.reviews.pending_adjudication.provider_result),
      ["outcome", "verdict", "findings", "host", "provider"],
    );
    assert.deepEqual(
      recovered.state.reviews.pending_adjudication.raw_response_provenance,
      {
        artifact: "plan-1-provider-1.raw.txt",
        attempt_id: attempt.id,
        attempt_fence: attempt.fence,
        sha256: crypto
          .createHash("sha256")
          .update(response, "utf8")
          .digest("hex"),
      },
    );

    const adjudication = {
      cwd: root,
      taskId,
      kind: "plan",
      ordinal: review.ordinal,
      inputScope: "current plan",
      blockers: [],
    };
    fs.rmSync(rawPath);
    assert.throws(
      () => recordReviewAdjudication(adjudication),
      (error) => error.code === "RAW_REVIEW_RESPONSE_INVALID",
    );
    assert.equal(
      readTask({ cwd: root, taskId }).state.reviews.pending_adjudication
        .provider_result.verdict,
      "pass",
    );
    fs.writeFileSync(rawPath, response);

    const adjudicated = recordReviewAdjudication(adjudication);
    assert.match(
      fs.readFileSync(adjudicated.artifact, "utf8"),
      /Exact response: `plan-1-provider-1\.raw\.txt`/,
    );
    assert.match(
      fs.readFileSync(adjudicated.artifact, "utf8"),
      new RegExp(
        recovered.state.reviews.pending_adjudication.raw_response_provenance
          .sha256,
      ),
    );
  });

  test("adjudicates a pre-upgrade Managed result without inventing raw audit evidence", () => {
    const taskId = "managed-pre-raw-audit";
    const created = createTask({
      cwd: root,
      taskId,
      title: "Managed pre-raw audit",
      goal: "Resume an accepted review recorded before raw audit artifacts.",
      mode: "managed",
    });
    const review = consumeReview({ cwd: root, taskId, kind: "plan" });
    const task = readTask({ cwd: root, taskId });
    persistTaskState(task, {
      ...task.state,
      reviews: {
        ...task.state.reviews,
        pending_adjudication: {
          ...task.state.reviews.pending_adjudication,
          provider_result: {
            outcome: "completed",
            verdict: "pass",
            findings: [],
            host: "codex",
            provider: "claude",
          },
        },
      },
    });
    assert.equal(
      fs.existsSync(
        path.join(created.directory, "reviews", "plan-1-provider-1.raw.txt"),
      ),
      false,
    );

    const adjudicated = recordReviewAdjudication({
      cwd: root,
      taskId,
      kind: "plan",
      ordinal: review.ordinal,
      inputScope: "current plan",
      blockers: [],
    });
    const artifact = fs.readFileSync(adjudicated.artifact, "utf8");
    assert.doesNotMatch(artifact, /## Raw provider response/);
    assert.doesNotMatch(artifact, /plan-1-provider-1\.raw\.txt/);
    assert.deepEqual(adjudicated.state.reviews.plan_review, {
      limit: 3,
      used: 1,
    });
    assert.equal(adjudicated.state.reviews.pending_adjudication, null);
  });

  test("audits normalized leading-prose output for Direct code review", () => {
    const taskId = "direct-raw-review";
    createTask({
      cwd: root,
      taskId,
      title: "Direct raw review",
      goal: "Share review response auditing with Direct mode.",
      mode: "direct",
    });
    transitionTask({
      cwd: root,
      taskId,
      expectedStatus: "scoped",
      nextStatus: "executing",
    });
    transitionTask({
      cwd: root,
      taskId,
      expectedStatus: "executing",
      nextStatus: "verifying",
    });
    const task = readTask({ cwd: root, taskId });
    persistTaskState(task, {
      ...task.state,
      direct_review: {
        ...task.state.direct_review,
        status: "pending",
        ordinal: 1,
      },
    });
    const attempt = claimAttempt({
      cwd: root,
      taskId,
      role: "code_review",
      provider: "claude",
      access: "read",
    }).attempt;
    const response =
      'The implementation is ready.\n{"verdict":"approved","findings":[]}';
    const recorded = recordReviewProviderResult({
      cwd: root,
      taskId,
      kind: "direct_code",
      ordinal: 1,
      attemptId: attempt.id,
      fence: attempt.fence,
      response,
    });
    assert.equal(
      fs.readFileSync(recorded.raw_response_artifact, "utf8"),
      response,
    );
    assert.equal(
      path.basename(recorded.raw_response_artifact),
      "direct-code-1-provider-1.raw.txt",
    );
    const adjudication = {
      cwd: root,
      taskId,
      kind: "direct_code",
      ordinal: 1,
      blockers: [],
    };
    fs.writeFileSync(recorded.raw_response_artifact, `${response}\nchanged`);
    assert.throws(
      () => recordReviewAdjudication(adjudication),
      (error) => error.code === "RAW_REVIEW_RESPONSE_INVALID",
    );
    assert.equal(
      readTask({ cwd: root, taskId }).state.direct_review.status,
      "pending",
    );
    fs.writeFileSync(recorded.raw_response_artifact, response);

    const adjudicated = recordReviewAdjudication(adjudication);
    assert.match(
      fs.readFileSync(adjudicated.artifact, "utf8"),
      /Exact response: `direct-code-1-provider-1\.raw\.txt`/,
    );
  });

  test("adjudicates a pre-upgrade Direct result without inventing raw audit evidence", () => {
    const taskId = "direct-pre-raw-audit";
    const created = createTask({
      cwd: root,
      taskId,
      title: "Direct pre-raw audit",
      goal: "Resume an accepted Direct review recorded before raw audit artifacts.",
      mode: "direct",
    });
    transitionTask({
      cwd: root,
      taskId,
      expectedStatus: "scoped",
      nextStatus: "executing",
    });
    transitionTask({
      cwd: root,
      taskId,
      expectedStatus: "executing",
      nextStatus: "verifying",
    });
    const task = readTask({ cwd: root, taskId });
    persistTaskState(task, {
      ...task.state,
      direct_review: {
        ...task.state.direct_review,
        status: "pending",
        ordinal: 1,
        provider_result: {
          outcome: "completed",
          verdict: "approved",
          findings: [],
          host: "codex",
          provider: "claude",
        },
      },
    });
    assert.equal(
      fs.existsSync(
        path.join(
          created.directory,
          "reviews",
          "direct-code-1-provider-1.raw.txt",
        ),
      ),
      false,
    );

    const adjudicated = recordReviewAdjudication({
      cwd: root,
      taskId,
      kind: "direct_code",
      ordinal: 1,
      blockers: [],
    });
    const artifact = fs.readFileSync(adjudicated.artifact, "utf8");
    assert.doesNotMatch(artifact, /## Raw provider response/);
    assert.doesNotMatch(artifact, /direct-code-1-provider-1\.raw\.txt/);
    assert.equal(adjudicated.state.direct_review.status, "approved");
  });

  test("rejects malformed or contradictory revision epoch state", () => {
    const created = createTask({
      cwd: root,
      taskId: "invalid-epochs",
      title: "Invalid epochs",
      goal: "Reject manufactured revision budget resets.",
      mode: "managed",
    });
    const statePath = path.join(created.directory, "state.json");
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    state.revision_epochs.current.number = 3;
    state.revision_epochs.current.artifact_namespace = "epoch-3";
    state.delivery.epoch = 3;
    fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);

    assert.throws(() => readTask({ cwd: root, taskId: "invalid-epochs" }), {
      code: "INVALID_REVISION_EPOCH_STATE",
    });

    state.revision_epochs.current.number = 1;
    state.revision_epochs.current.artifact_namespace = "legacy";
    state.delivery.epoch = 1;
    state.revision_epochs.base_limits.plan_review += 1;
    fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
    assert.throws(() => readTask({ cwd: root, taskId: "invalid-epochs" }), {
      code: "INVALID_REVISION_EPOCH_STATE",
    });
  });

  test("guards Direct lifecycle transitions and promotes one-way to Managed", () => {
    createTask({
      cwd: root,
      taskId: "promote-on-discovery",
      title: "Promote on discovery",
      goal: "Stop inline work when material scope appears.",
      mode: "direct",
    });

    transitionTask({
      cwd: root,
      taskId: "promote-on-discovery",
      expectedStatus: "scoped",
      nextStatus: "executing",
    });
    assert.throws(
      () =>
        transitionTask({
          cwd: root,
          taskId: "promote-on-discovery",
          expectedStatus: "scoped",
          nextStatus: "verifying",
        }),
      (error) => error.code === "TASK_STATUS_CONFLICT",
    );

    const promoted = promoteToManaged({
      cwd: root,
      taskId: "promote-on-discovery",
    });
    assert.equal(promoted.state.mode, "managed");
    assert.equal(promoted.state.status, "scoped");
    assert.throws(
      () => promoteToManaged({ cwd: root, taskId: "promote-on-discovery" }),
      (error) => error.code === "TASK_ALREADY_MANAGED",
    );
  });

  test("requires Managed planning approval state before execution", () => {
    createTask({
      cwd: root,
      taskId: "managed-approval",
      title: "Managed approval",
      goal: "Persist the approval boundary before implementation.",
      mode: "managed",
    });

    assert.throws(
      () =>
        transitionTask({
          cwd: root,
          taskId: "managed-approval",
          expectedStatus: "scoped",
          nextStatus: "executing",
        }),
      (error) => error.code === "MODE_TRANSITION_REQUIRED",
    );
    approvePlan("managed-approval");
    transitionTask({
      cwd: root,
      taskId: "managed-approval",
      expectedStatus: "scoped",
      nextStatus: "planned",
    });
    const executing = transitionTask({
      cwd: root,
      taskId: "managed-approval",
      expectedStatus: "planned",
      nextStatus: "executing",
    });
    assert.equal(executing.state.status, "executing");
  });

  test("rejects a noncanonical plan title before planning advances and allows correction", () => {
    const options = { cwd: root, taskId: "canonical-plan-title" };
    const task = createTask({
      ...options,
      title: "Canonical plan title",
      goal: "Reject invalid plans before execution without losing approval.",
      mode: "managed",
    });
    const planPath = path.join(task.directory, "plan.md");
    const statePath = path.join(task.directory, "state.json");
    const body = "\n\n1. Implement the current contract.\n";
    fs.writeFileSync(planPath, `# Implement canonical plan validation${body}`);
    approvePlan(options.taskId);
    const originalState = fs.readFileSync(statePath, "utf8");
    const transition = {
      ...options,
      expectedStatus: "scoped",
      nextStatus: "planned",
    };

    assert.throws(() => transitionTask(transition), {
      code: "INVALID_TASK_ARTIFACT",
      details: {
        artifact: planPath,
        cause: "expected # Plan as the first content line",
      },
    });
    assert.equal(fs.readFileSync(statePath, "utf8"), originalState);

    fs.writeFileSync(planPath, `# Plan${body}`);
    assert.equal(transitionTask(transition).state.status, "planned");
    assert.equal(
      transitionTask({
        ...options,
        expectedStatus: "planned",
        nextStatus: "executing",
      }).state.status,
      "executing",
    );
  });

  test("requires a consumed repair before Managed verification can return to execution", () => {
    createTask({
      cwd: root,
      taskId: "managed-repair-transition",
      title: "Managed repair transition",
      goal: "Keep the repair budget authoritative.",
      mode: "managed",
    });
    approvePlan("managed-repair-transition");
    transitionTask({
      cwd: root,
      taskId: "managed-repair-transition",
      expectedStatus: "scoped",
      nextStatus: "planned",
    });
    transitionTask({
      cwd: root,
      taskId: "managed-repair-transition",
      expectedStatus: "planned",
      nextStatus: "executing",
    });
    transitionTask({
      cwd: root,
      taskId: "managed-repair-transition",
      expectedStatus: "executing",
      nextStatus: "verifying",
    });

    assert.throws(
      () =>
        transitionTask({
          cwd: root,
          taskId: "managed-repair-transition",
          expectedStatus: "verifying",
          nextStatus: "executing",
        }),
      (error) => error.code === "MANAGED_REPAIR_REQUIRED",
    );
  });

  test("a generic blocker resumes only its recorded lifecycle status", () => {
    createTask({
      cwd: root,
      taskId: "managed-blocked-resume",
      title: "Managed blocked resume",
      goal: "Prevent indirect repair-budget bypasses.",
      mode: "managed",
    });
    approvePlan("managed-blocked-resume");
    transitionTask({
      cwd: root,
      taskId: "managed-blocked-resume",
      expectedStatus: "scoped",
      nextStatus: "planned",
    });
    transitionTask({
      cwd: root,
      taskId: "managed-blocked-resume",
      expectedStatus: "planned",
      nextStatus: "executing",
    });
    transitionTask({
      cwd: root,
      taskId: "managed-blocked-resume",
      expectedStatus: "executing",
      nextStatus: "verifying",
    });
    const blocked = blockTask({
      cwd: root,
      taskId: "managed-blocked-resume",
      expectedStatus: "verifying",
      cause: "A required decision is unavailable.",
    });
    assert.equal(blocked.state.workflow_blocker.resume_status, "verifying");

    assert.throws(
      () =>
        transitionTask({
          cwd: root,
          taskId: "managed-blocked-resume",
          expectedStatus: "blocked",
          nextStatus: "executing",
        }),
      (error) => error.code === "WORKFLOW_RESUME_STATUS_MISMATCH",
    );
    const resumed = transitionTask({
      cwd: root,
      taskId: "managed-blocked-resume",
      expectedStatus: "blocked",
      nextStatus: "verifying",
    });
    assert.equal(resumed.state.status, "verifying");
    assert.equal(resumed.state.reviews.repair.used, 0);
  });

  test("blocks on exhausted paired budgets and resumes only after a reasoned increase", () => {
    createTask({
      cwd: root,
      taskId: "exhausted-cycle",
      title: "Exhausted cycle",
      goal: "Block unresolved failures.",
      mode: "managed",
    });
    approvePlan("exhausted-cycle");
    transitionTask({
      cwd: root,
      taskId: "exhausted-cycle",
      expectedStatus: "scoped",
      nextStatus: "planned",
    });
    transitionTask({
      cwd: root,
      taskId: "exhausted-cycle",
      expectedStatus: "planned",
      nextStatus: "executing",
    });
    transitionTask({
      cwd: root,
      taskId: "exhausted-cycle",
      expectedStatus: "executing",
      nextStatus: "verifying",
    });

    for (const ordinal of [1, 2, 3]) {
      consumeReview({ cwd: root, taskId: "exhausted-cycle", kind: "code" });
      adjudicate("exhausted-cycle", "code", ordinal, [
        `still broken ${ordinal}`,
      ]);
      if (ordinal < 3) {
        beginCorrection({
          cwd: root,
          taskId: "exhausted-cycle",
          kind: "repair",
        });
        finishCorrection({
          cwd: root,
          taskId: "exhausted-cycle",
          kind: "repair",
        });
      }
    }
    const exhausted = beginCorrection({
      cwd: root,
      taskId: "exhausted-cycle",
      kind: "repair",
    });
    assert.equal(exhausted.exhausted, true);
    assert.deepEqual(exhausted.state.workflow_blocker, {
      type: "cycle_exhaustion",
      budget: "code_review",
      used: 3,
      limit: 3,
      unresolved_failure: "still broken 3",
      resume_status: "verifying",
    });
    assert.throws(
      () =>
        transitionTask({
          cwd: root,
          taskId: "exhausted-cycle",
          expectedStatus: "blocked",
          nextStatus: "executing",
        }),
      (error) => error.code === "REVIEW_LIMIT_OVERRIDE_REQUIRED",
    );
    const raised = raiseReviewLimit({
      cwd: root,
      taskId: "exhausted-cycle",
      budget: "code_review",
      limit: 4,
      reason:
        "User authorizes one more scoped review for the retained blocker.",
      now: () => "2026-09-03T08:30:00.000Z",
    });
    assert.equal(raised.state.status, "verifying");
    assert.equal(raised.state.reviews.code_review.used, 3);
    assert.equal(raised.state.reviews.code_review.limit, 4);
    assert.equal(
      raised.state.reviews.overrides.code_review.reason,
      "User authorizes one more scoped review for the retained blocker.",
    );
  });

  test("refuses a generic blocked transition without a durable cause", () => {
    createTask({
      cwd: root,
      taskId: "missing-block-cause",
      title: "Missing block cause",
      goal: "Keep cold resume actionable.",
      mode: "direct",
    });
    transitionTask({
      cwd: root,
      taskId: "missing-block-cause",
      expectedStatus: "scoped",
      nextStatus: "executing",
    });

    assert.throws(
      () =>
        transitionTask({
          cwd: root,
          taskId: "missing-block-cause",
          expectedStatus: "executing",
          nextStatus: "blocked",
        }),
      (error) => error.code === "TASK_BLOCK_CAUSE_REQUIRED",
    );
  });

  test("enforces the combined canonical artifact hard gate", () => {
    const created = createTask({
      cwd: root,
      taskId: "oversized-task",
      title: "Oversized task",
      goal: "Detect task scope that should be split.",
      mode: "direct",
    });
    fs.writeFileSync(
      path.join(created.directory, "plan.md"),
      `${Array.from({ length: 501 }, (_, index) => `Step ${index + 1}`).join("\n")}\n`,
    );

    const measurement = measureTaskArtifacts({
      cwd: root,
      taskId: "oversized-task",
    });
    assert.equal(measurement.classification, "hard_gate");
    assert.equal(measurement.hard_gate, true);

    transitionTask({
      cwd: root,
      taskId: "oversized-task",
      expectedStatus: "scoped",
      nextStatus: "executing",
    });
    transitionTask({
      cwd: root,
      taskId: "oversized-task",
      expectedStatus: "executing",
      nextStatus: "verifying",
    });
    assert.throws(
      () =>
        transitionTask({
          cwd: root,
          taskId: "oversized-task",
          expectedStatus: "verifying",
          nextStatus: "ready",
        }),
      (error) =>
        error.code === "ARTIFACT_HARD_GATE" &&
        error.details.combined_lines > measurement.combined_lines &&
        error.details.hard_gate === true,
    );
  });

  test("fences exclusive Managed attempts and requires exact completion identity", () => {
    createTask({
      cwd: root,
      taskId: "attempt-owner",
      title: "Attempt owner",
      goal: "Keep one Managed owner.",
      mode: "managed",
    });
    const first = claimAttempt({
      cwd: root,
      taskId: "attempt-owner",
      role: "planning",
      provider: "codex",
      access: "write",
    }).attempt;
    assert.equal(first.fence, 1);
    assert.throws(
      () =>
        claimAttempt({
          cwd: root,
          taskId: "attempt-owner",
          role: "planning",
          provider: "codex",
          access: "write",
        }),
      (error) => error.code === "ATTEMPT_ACTIVE",
    );
    assert.throws(
      () =>
        completeAttempt({
          cwd: root,
          taskId: "attempt-owner",
          attemptId: first.id,
          fence: 2,
        }),
      (error) => error.code === "ATTEMPT_CONFLICT",
    );
    completeAttempt({
      cwd: root,
      taskId: "attempt-owner",
      attemptId: first.id,
      fence: first.fence,
    });
    const second = claimAttempt({
      cwd: root,
      taskId: "attempt-owner",
      role: "planning",
      provider: "codex",
      access: "write",
    }).attempt;
    assert.equal(second.fence, 2);
    assert.throws(
      () =>
        cancelAttempt({
          cwd: root,
          taskId: "attempt-owner",
          attemptId: second.id,
          fence: second.fence,
          reason: "A stop request alone is not process evidence.",
        }),
      (error) => error.code === "ATTEMPT_STOP_CONFIRMATION_REQUIRED",
    );
    cancelAttempt({
      cwd: root,
      taskId: "attempt-owner",
      attemptId: second.id,
      fence: second.fence,
      reason: "Coordinator explicitly stopped the native planner.",
      confirmedStopped: true,
    });
    const research = claimAttempt({
      cwd: root,
      taskId: "attempt-owner",
      role: "research",
      provider: "claude",
      access: "read",
    }).attempt;
    completeAttempt({
      cwd: root,
      taskId: "attempt-owner",
      attemptId: research.id,
      fence: research.fence,
    });
  });

  test("format-only recovery preserves the original and every finding until adjudication", () => {
    const taskId = "format-recovery";
    const created = createTask({
      cwd: root,
      taskId,
      title: "Format recovery",
      goal: "Preserve substance",
      mode: "managed",
    });
    const review = consumeReview({ cwd: root, taskId, kind: "plan" });
    const task = readTask({ cwd: root, taskId });
    persistTaskState(task, {
      ...task.state,
      reviews: {
        ...task.state.reviews,
        unresolved_plan_blockers: ["Keep the carried blocker."],
      },
    });
    const attempt = claimAttempt({
      cwd: root,
      taskId,
      role: "plan_review",
      provider: "claude",
      access: "read",
    }).attempt;
    const finding = {
      proposed_severity: "advisory",
      failure_kind: "advisory",
      acceptance_criterion: null,
      evidence: " Exact evidence ",
      reachable_state: "Review is read",
      observable_outcome: "Optional wording",
      correction: "Consider a note",
    };
    const reviewResult = {
      verdict: "pass",
      findings: [finding, { ...finding, evidence: "Second note" }],
    };
    const original = " \n" + JSON.stringify(reviewResult).slice(0, -1) + ",}\n";
    const request = {
      cwd: root,
      taskId,
      kind: "plan",
      ordinal: review.ordinal,
      attemptId: attempt.id,
      fence: attempt.fence,
      response: original,
    };
    assert.throws(
      () =>
        recordReviewProviderResult({ ...request, fence: attempt.fence + 1 }),
      { code: "ATTEMPT_CONFLICT" },
    );
    assert.deepEqual(
      fs.readdirSync(path.join(created.directory, "reviews")),
      [],
    );

    const rename = fs.renameSync;
    fs.renameSync = (source, target) => {
      if (path.basename(target) === "state.json")
        throw Object.assign(new Error("interrupted save"), { code: "EIO" });
      return rename(source, target);
    };
    try {
      assert.throws(() => recordReviewProviderResult(request), { code: "EIO" });
    } finally {
      fs.renameSync = rename;
    }
    const saved = recordReviewProviderResult(request);
    const pending = saved.state.reviews.pending_adjudication;
    assert.equal(pending.provider_result, null);
    assert.equal(pending.provider_failures.length, 1);
    assert.equal(pending.format_recovery.original.attempt_id, attempt.id);
    const originalPath = path.join(
      created.directory,
      "reviews",
      pending.format_recovery.original.artifact,
    );
    assert.equal(fs.readFileSync(originalPath, "utf8"), original);
    let calls = 0;
    let correctionWorkspace;
    const corrected = correctReviewFormat(
      { cwd: root, taskId, kind: "plan", ordinal: 1 },
      {
        spawn(command, args, options) {
          calls++;
          correctionWorkspace = options.cwd;
          assert.deepEqual(fs.readdirSync(options.cwd), []);
          assert.ok(options.input.includes(original));
          assert.doesNotMatch(
            options.input,
            /Keep the carried blocker|Canonical task|Scoped review diff/,
          );
          assert.equal(args[args.indexOf("--tools") + 1], "");
          assert.equal(command, "claude");
          const active = readTask({ cwd: root, taskId }).state.attempts.active;
          assert.equal(active.role, "plan_review");
          assert.ok(active.fence > attempt.fence);
          return {
            status: 0,
            stdout:
              JSON.stringify({
                subtype: "success",
                structured_output: reviewResult,
              }) + "\n",
          };
        },
      },
    );
    assert.equal(calls, 1);
    assert.equal(fs.existsSync(correctionWorkspace), false);
    assert.deepEqual(corrected.provider_result.findings, reviewResult.findings);
    assert.equal(corrected.provider_result.verdict, "findings");
    assert.equal(corrected.state.reviews.plan_review.used, 0);
    assert.equal(corrected.state.reviews.replan.used, 0);
    assert.deepEqual(corrected.state.reviews.unresolved_plan_blockers, [
      "Keep the carried blocker.",
    ]);
    assert.equal(fs.readFileSync(originalPath, "utf8"), original);
    assert.notEqual(
      corrected.state.reviews.pending_adjudication.raw_response_provenance
        .attempt_id,
      attempt.id,
    );
    assert.throws(
      () =>
        correctReviewFormat({ cwd: root, taskId, kind: "plan", ordinal: 1 }),
      { code: "REVIEW_FORMAT_RECOVERY_UNAVAILABLE" },
    );
    const adjudicated = recordReviewAdjudication({
      cwd: root,
      taskId,
      kind: "plan",
      ordinal: 1,
      inputScope: "Plan",
      blockers: [],
    });
    assert.equal(adjudicated.state.reviews.plan_review.used, 1);
    assert.match(
      fs.readFileSync(adjudicated.artifact, "utf8"),
      /plan-1-provider-1.raw.txt/,
    );
    assert.match(
      fs.readFileSync(adjudicated.artifact, "utf8"),
      /plan-1-provider-2.raw.txt/,
    );
  });

  test("replays interrupted format publication with fidelity, fencing and unchanged accounting", () => {
    for (const outcome of ["success", "invented-finding", "launch-failure"]) {
      const taskId = `interrupted-format-${outcome}`;
      const options = { cwd: root, taskId, kind: "plan", ordinal: 1 };
      const created = createTask({
        cwd: root,
        taskId,
        title: taskId,
        goal: "Recover saved correction",
        mode: "managed",
      });
      consumeReview(options);
      const attempt = claimAttempt({
        ...options,
        role: "plan_review",
        provider: "claude",
        access: "read",
      }).attempt;
      const original = '{"verdict":"pass","findings":[],}';
      recordReviewProviderResult({
        ...options,
        attemptId: attempt.id,
        fence: attempt.fence,
        response: original,
      });
      const before = readTask(options).state;
      let calls = 0;
      const rename = fs.renameSync;
      try {
        assert.throws(
          () =>
            correctReviewFormat(options, {
              spawn() {
                calls++;
                // Claim succeeds; only publication after the provider returns fails.
                fs.renameSync = (source, target) => {
                  if (path.basename(target) === "state.json")
                    throw Object.assign(new Error("interrupted publication"), {
                      code: "EIO",
                    });
                  return rename(source, target);
                };
                if (outcome === "launch-failure")
                  throw Object.assign(new Error("provider unavailable"), {
                    code: "ENOENT",
                  });
                return {
                  status: 0,
                  stdout: JSON.stringify({
                    structured_output: {
                      verdict: "pass",
                      findings:
                        outcome === "success"
                          ? []
                          : [
                              {
                                proposed_severity: "advisory",
                                failure_kind: "advisory",
                                acceptance_criterion: null,
                                evidence: "Invented evidence",
                                reachable_state: "Review is read",
                                observable_outcome: "Optional note",
                                correction: "Add a note",
                              },
                            ],
                    },
                  }),
                };
              },
            }),
          { code: "EIO" },
        );
      } finally {
        fs.renameSync = rename;
      }
      const interrupted = readTask(options).state;
      const active = interrupted.attempts.active;
      const replay = { ...options, attemptId: active.id, fence: active.fence };
      const reviews = path.join(created.directory, "reviews");
      const recordingPath = path.join(reviews, "plan-1-provider-2.format.json");
      const recording = fs.readFileSync(recordingPath, "utf8");
      assert.equal(
        interrupted.reviews.pending_adjudication.provider_failures.length,
        1,
      );
      assert.throws(() => correctReviewFormat(options), {
        code: "ATTEMPT_ACTIVE",
      });
      assert.throws(
        () => replayReviewFormat({ ...replay, fence: active.fence + 1 }),
        { code: "ATTEMPT_CONFLICT" },
      );
      assert.throws(() => replayReviewFormat({ ...replay, ordinal: 2 }), {
        code: "REVIEW_PROVIDER_RESULT_CONFLICT",
      });
      fs.writeFileSync(recordingPath, recording.replace(active.id, attempt.id));
      assert.throws(() => replayReviewFormat(replay), {
        code: "REVIEW_FORMAT_RECORDING_INVALID",
      });
      fs.writeFileSync(recordingPath, recording);
      const originalPath = path.join(reviews, "plan-1-provider-1.raw.txt");
      fs.writeFileSync(originalPath, original + " ");
      assert.throws(() => replayReviewFormat(replay), {
        code: "RAW_REVIEW_RESPONSE_INVALID",
      });
      fs.writeFileSync(originalPath, original);
      if (outcome !== "launch-failure") {
        const rawPath = path.join(reviews, "plan-1-provider-2.raw.txt");
        const raw = fs.readFileSync(rawPath, "utf8");
        fs.writeFileSync(rawPath, raw + " ");
        assert.throws(() => replayReviewFormat(replay), {
          code: "RAW_REVIEW_RESPONSE_INVALID",
        });
        fs.writeFileSync(rawPath, raw);
      }
      assert.deepEqual(readTask(options).state, interrupted);
      const failurePath = path.join(reviews, "plan-1-provider-2.md");
      const failureArtifact =
        outcome === "success" ? null : fs.readFileSync(failurePath, "utf8");
      const result = replayReviewFormat(replay);
      assert.equal(calls, 1);
      assert.equal(result.state.attempts.active, null);
      assert.equal(result.state.attempts.fence, active.fence);
      for (const key of ["plan_review", "code_review", "replan", "repair"])
        assert.deepEqual(result.state.reviews[key], before.reviews[key]);
      const pending = result.state.reviews.pending_adjudication;
      assert.equal(pending.ordinal, 1);
      assert.deepEqual(
        pending.format_recovery,
        before.reviews.pending_adjudication.format_recovery,
      );
      assert.equal(fs.readFileSync(recordingPath, "utf8"), recording);
      if (outcome === "success") {
        assert.equal(pending.provider_result.verdict, "pass");
        assert.equal(pending.provider_failures.length, 1);
        assert.equal(pending.raw_response_provenance.attempt_id, active.id);
      } else {
        assert.equal(pending.provider_result, null);
        assert.equal(pending.provider_failures.length, 2);
        assert.equal(pending.provider_failures[1].attempt_id, active.id);
        if (outcome === "invented-finding")
          assert.equal(
            pending.provider_failures[1].error_code,
            "REVIEW_FORMAT_FIDELITY_FAILED",
          );
        assert.equal(fs.readFileSync(failurePath, "utf8"), failureArtifact);
      }
      assert.throws(() => replayReviewFormat(replay));
      assert.deepEqual(readTask(options).state, result.state);
    }
  });

  test("plan review retains format recovery even when the original lacks recoverable substance", () => {
    for (const [taskId, response] of [
      [
        "ambiguous-review",
        '{"verdict":"pass","findings":[]}\n{"verdict":"pass","findings":[]}',
      ],
      ["empty-findings", '{"verdict":"findings","findings":[]}'],
      [
        "missing-evidence",
        JSON.stringify({
          verdict: "findings",
          findings: [
            {
              proposed_severity: "blocking",
              failure_kind: "acceptance",
              acceptance_criterion: "Preserve filters.",
              reachable_state: "Export a filtered list.",
              observable_outcome: "All rows appear.",
              correction: "Pass filters to the export.",
            },
          ],
        }),
      ],
    ]) {
      createTask({
        cwd: root,
        taskId,
        title: taskId,
        goal: "Never invent approval",
        mode: "managed",
      });
      consumeReview({ cwd: root, taskId, kind: "plan" });
      const attempt = claimAttempt({
        cwd: root,
        taskId,
        role: "plan_review",
        provider: "claude",
        access: "read",
      }).attempt;
      let recorded = recordReviewProviderResult({
        cwd: root,
        taskId,
        kind: "plan",
        ordinal: 1,
        attemptId: attempt.id,
        fence: attempt.fence,
        response,
      });
      const target =
        recorded.state.reviews.pending_adjudication.format_recovery;
      assert.ok(target);
      for (let index = 0; index < 2; index++) {
        recorded = correctReviewFormat(
          { cwd: root, taskId, kind: "plan", ordinal: 1 },
          {
            spawn: () => ({
              status: 0,
              stdout: JSON.stringify({
                structured_output: { verdict: "pass", findings: [] },
              }),
            }),
          },
        );
        assert.equal(
          recorded.provider_failure.error_code,
          "REVIEW_FORMAT_FIDELITY_FAILED",
        );
        assert.deepEqual(
          recorded.state.reviews.pending_adjudication.format_recovery,
          target,
        );
      }
      assert.equal(recorded.exhausted, true);
      assert.equal(recorded.state.status, "blocked");
      assert.equal(recorded.state.reviews.plan_review.used, 0);
      assert.equal(
        recorded.state.reviews.pending_adjudication.provider_failures.length,
        3,
      );
      assert.equal(recorded.state.attempts.active, null);
      assert.throws(
        () =>
          correctReviewFormat({ cwd: root, taskId, kind: "plan", ordinal: 1 }),
        { code: "ATTEMPT_ROLE_CONFLICT" },
      );
    }
  });

  test("Direct format cancellation and exhaustion spend only its optional opportunity", () => {
    const taskId = "direct-format-exhaustion";
    createTask({
      cwd: root,
      taskId,
      title: taskId,
      goal: "Bound Direct format recovery",
      mode: "direct",
    });
    transitionTask({
      cwd: root,
      taskId,
      expectedStatus: "scoped",
      nextStatus: "executing",
    });
    transitionTask({
      cwd: root,
      taskId,
      expectedStatus: "executing",
      nextStatus: "verifying",
    });
    const task = readTask({ cwd: root, taskId });
    persistTaskState(task, {
      ...task.state,
      direct_review: {
        ...task.state.direct_review,
        status: "pending",
        ordinal: 1,
      },
    });
    let attempt = claimAttempt({
      cwd: root,
      taskId,
      role: "code_review",
      provider: "claude",
      access: "read",
    }).attempt;
    const response = '{"verdict":"findings","findings":[]}';
    recordReviewProviderResult({
      cwd: root,
      taskId,
      kind: "direct_code",
      ordinal: 1,
      attemptId: attempt.id,
      fence: attempt.fence,
      response,
    });
    attempt = claimAttempt({
      cwd: root,
      taskId,
      role: "code_review",
      provider: "claude",
      access: "read",
    }).attempt;
    assert.throws(
      () =>
        recordReviewProviderResult({
          cwd: root,
          taskId,
          kind: "direct_code",
          ordinal: 1,
          attemptId: attempt.id,
          fence: attempt.fence,
          response: '{"verdict":"approved","findings":[]}',
        }),
      { code: "REVIEW_FORMAT_RECOVERY_REQUIRED" },
    );
    cancelAttempt({
      cwd: root,
      taskId,
      attemptId: attempt.id,
      fence: attempt.fence,
      reason: "Stopped interrupted read-only attempt.",
    });
    const result = correctReviewFormat(
      { cwd: root, taskId, kind: "direct_code", ordinal: 1 },
      {
        spawn: () => ({
          status: 0,
          stdout: JSON.stringify({
            structured_output: { verdict: "approved", findings: [] },
          }),
        }),
      },
    );
    assert.equal(result.state.status, "verifying");
    assert.equal(result.state.direct_review.status, "provider_unavailable");
    assert.equal(result.state.direct_review.provider_result, null);
    assert.equal(result.state.direct_review.provider_failures.length, 3);
    assert.equal(result.state.reviews.code_review.used, 0);
    assert.throws(
      () =>
        raiseReviewLimit({
          cwd: root,
          taskId,
          budget: "provider_retry",
          limit: 4,
          reason: "Explicit increase cannot reopen Direct.",
        }),
      { code: "REVIEW_LIMIT_OVERRIDE_NOT_APPLICABLE" },
    );
    assert.throws(
      () =>
        correctReviewFormat({
          cwd: root,
          taskId,
          kind: "direct_code",
          ordinal: 1,
        }),
      { code: "REVIEW_FORMAT_RECOVERY_UNAVAILABLE" },
    );
  });
  test("revision comparison refuses a stale writer without overwriting newer state", () => {
    createTask({
      cwd: root,
      taskId: "revision-conflict",
      title: "Revision conflict",
      goal: "Keep the newer state.",
      mode: "direct",
    });
    const stale = readTask({ cwd: root, taskId: "revision-conflict" });
    transitionTask({
      cwd: root,
      taskId: "revision-conflict",
      expectedStatus: "scoped",
      nextStatus: "executing",
    });
    assert.throws(
      () =>
        persistTaskState(stale, {
          ...stale.state,
          updated_at: "2026-09-03T12:00:00.000Z",
        }),
      (error) => error.code === "TASK_STATE_REVISION_CONFLICT",
    );
    assert.equal(
      readTask({ cwd: root, taskId: "revision-conflict" }).state.status,
      "executing",
    );
  });

  test("keeps a timed-out writer active until exact stopped-process recovery", () => {
    createTask({
      cwd: root,
      taskId: "writer-timeout",
      title: "Writer timeout",
      goal: "Refuse overlapping writers.",
      mode: "managed",
    });
    const attempt = claimAttempt({
      cwd: root,
      taskId: "writer-timeout",
      role: "planning",
      provider: "codex",
      access: "write",
    }).attempt;
    const blocked = blockForProvider({
      cwd: root,
      taskId: "writer-timeout",
      role: "planning",
      provider: "codex",
      outcome: "timed_out",
      errorCode: "deadline exceeded while awaiting provider output",
      message: "Codex exceeded the configured deadline.",
      attemptId: attempt.id,
      fence: attempt.fence,
    });
    assert.equal(blocked.state.provider_blocker.outcome, "timed_out");
    assert.equal(
      blocked.state.provider_blocker.error_code,
      "deadline exceeded while awaiting provider output",
    );
    assert.equal(
      blocked.state.attempts.active.status,
      "termination_unconfirmed",
    );
    assert.throws(
      () =>
        claimAttempt({
          cwd: root,
          taskId: "writer-timeout",
          role: "planning",
          provider: "codex",
          access: "write",
        }),
      { code: "ATTEMPT_ACTIVE" },
    );
    for (const mutation of [completeAttempt, cancelAttempt]) {
      assert.throws(
        () =>
          mutation({
            cwd: root,
            taskId: "writer-timeout",
            attemptId: attempt.id,
            fence: attempt.fence,
            reason: "Do not trust this cancellation.",
          }),
        (error) => error.code === "ATTEMPT_TERMINATION_UNCONFIRMED",
      );
    }
    assert.throws(
      () =>
        recoverProvider({
          cwd: root,
          taskId: "writer-timeout",
          attemptId: attempt.id,
          fence: attempt.fence,
        }),
      (error) => error.code === "ATTEMPT_RECOVERY_CONFIRMATION_REQUIRED",
    );
    for (const identity of [
      { attemptId: "wrong-attempt", fence: attempt.fence },
      { attemptId: attempt.id, fence: attempt.fence + 1 },
    ]) {
      assert.throws(
        () =>
          recoverProvider({
            cwd: root,
            taskId: "writer-timeout",
            ...identity,
            confirmedStopped: true,
          }),
        { code: "ATTEMPT_CONFLICT" },
      );
      assert.deepEqual(
        readTask({ cwd: root, taskId: "writer-timeout" }).state,
        blocked.state,
      );
    }
    const recovered = recoverProvider({
      cwd: root,
      taskId: "writer-timeout",
      attemptId: attempt.id,
      fence: attempt.fence,
      confirmedStopped: true,
    });
    assert.equal(recovered.state.status, "scoped");
    assert.equal(recovered.state.attempts.active, null);
    const retry = claimAttempt({
      cwd: root,
      taskId: "writer-timeout",
      role: "planning",
      provider: "codex",
      access: "write",
    }).attempt;
    assert.equal(retry.fence, attempt.fence + 1);
    assert.throws(
      () =>
        completeAttempt({
          cwd: root,
          taskId: "writer-timeout",
          attemptId: attempt.id,
          fence: attempt.fence,
        }),
      { code: "ATTEMPT_CONFLICT" },
    );
    assert.deepEqual(
      readTask({ cwd: root, taskId: "writer-timeout" }).state.attempts.active,
      retry,
    );
  });

  test("uses strict provider outcomes without interpreting error_code", () => {
    createTask({
      cwd: root,
      taskId: "provider-outcome",
      title: "Provider outcome",
      goal: "Use structural provider failure outcomes.",
      mode: "managed",
    });
    const attempt = claimAttempt({
      cwd: root,
      taskId: "provider-outcome",
      role: "planning",
      provider: "codex",
      access: "write",
    }).attempt;
    assert.throws(
      () =>
        blockForProvider({
          cwd: root,
          taskId: "provider-outcome",
          role: "planning",
          provider: "codex",
          outcome: "deadline-ish",
          errorCode: "PROVIDER_TIMEOUT",
          message: "Unknown classifications must not select safety behavior.",
          attemptId: attempt.id,
          fence: attempt.fence,
        }),
      (error) => error.code === "INVALID_PROVIDER_OUTCOME",
    );
    const unchanged = readTask({ cwd: root, taskId: "provider-outcome" });
    assert.equal(unchanged.state.status, "scoped");
    assert.equal(unchanged.state.attempts.active.id, attempt.id);

    const blocked = blockForProvider({
      cwd: root,
      taskId: "provider-outcome",
      role: "planning",
      provider: "codex",
      outcome: "failed",
      errorCode: "PROVIDER_TIMEOUT",
      message: "The structural outcome remains authoritative.",
      attemptId: attempt.id,
      fence: attempt.fence,
    });
    assert.equal(blocked.state.provider_blocker.outcome, "failed");
    assert.equal(blocked.state.attempts.active, null);
  });

  test("resolves a planning decision only from the matching answer in task.md", () => {
    const created = createTask({
      cwd: root,
      taskId: "planning-answer",
      title: "Planning answer",
      goal: "Retain a material user decision.",
      mode: "managed",
    });
    const attempt = claimAttempt({
      cwd: root,
      taskId: "planning-answer",
      role: "planning",
      provider: "codex",
      access: "write",
    }).attempt;
    blockForPlanningDecision({
      cwd: root,
      taskId: "planning-answer",
      attemptId: attempt.id,
      fence: attempt.fence,
      question: "Should deletion be reversible?",
      evidenceGap: "The task contract does not specify deletion recovery.",
    });
    assert.throws(
      () =>
        transitionTask({
          cwd: root,
          taskId: "planning-answer",
          expectedStatus: "blocked",
          nextStatus: "executing",
        }),
      (error) => error.code === "PLANNING_DECISION_RESOLUTION_REQUIRED",
    );
    assert.throws(
      () =>
        resolvePlanningDecision({
          cwd: root,
          taskId: "planning-answer",
          question: "Should deletion be reversible?",
          answer: "Deletion must move items to trash.",
        }),
      (error) => error.code === "PLANNING_DECISION_ANSWER_NOT_RECORDED",
    );
    fs.appendFileSync(
      path.join(created.directory, "task.md"),
      "\n## User decisions\n\nDeletion must move items to trash.\n",
    );
    const resolved = resolvePlanningDecision({
      cwd: root,
      taskId: "planning-answer",
      question: "Should deletion be reversible?",
      answer: "Deletion must move items to trash.",
    });
    assert.equal(resolved.state.status, "scoped");
    assert.equal(resolved.state.workflow_blocker, null);
  });

  test("resolves a planning decision when the recorded answer wraps across Markdown lines", () => {
    const created = createTask({
      cwd: root,
      taskId: "wrapped-planning-answer",
      title: "Wrapped planning answer",
      goal: "Retain a material user decision across Markdown wrapping.",
      mode: "managed",
    });
    const attempt = claimAttempt({
      cwd: root,
      taskId: "wrapped-planning-answer",
      role: "planning",
      provider: "codex",
      access: "write",
    }).attempt;
    blockForPlanningDecision({
      cwd: root,
      taskId: "wrapped-planning-answer",
      attemptId: attempt.id,
      fence: attempt.fence,
      question: "Should deletion be reversible?",
      evidenceGap: "The task contract does not specify deletion recovery.",
    });
    fs.appendFileSync(
      path.join(created.directory, "task.md"),
      "\n## User decisions\n\nDeletion must move items\nto trash.\n",
    );

    const resolved = resolvePlanningDecision({
      cwd: root,
      taskId: "wrapped-planning-answer",
      question: "Should deletion be reversible?",
      answer: "Deletion must move items to trash.",
    });

    assert.equal(resolved.state.status, "scoped");
    assert.equal(resolved.state.workflow_blocker, null);
  });

  test("a stale-lock reclaimer cannot delete a replacement owner's lock", () => {
    const created = createTask({
      cwd: root,
      taskId: "stale-lock-race",
      title: "Stale lock race",
      goal: "Recover without deleting a replacement lock.",
      mode: "direct",
    });
    const lockPath = path.join(created.directory, ".state.lock");
    fs.mkdirSync(lockPath);
    fs.writeFileSync(
      path.join(lockPath, "owner.json"),
      JSON.stringify({
        pid: 111,
        token: "dead-owner",
        acquired_at: "2026-09-03T10:00:00.000Z",
      }),
    );
    const originalRenameSync = fs.renameSync;
    fs.renameSync = (source, destination) => {
      originalRenameSync(source, destination);
      if (source === lockPath) {
        fs.mkdirSync(lockPath);
        fs.writeFileSync(
          path.join(lockPath, "owner.json"),
          JSON.stringify({
            pid: 222,
            token: "replacement-owner",
            acquired_at: "2026-09-03T11:59:59.000Z",
          }),
        );
      }
    };
    try {
      assert.throws(
        () =>
          acquireTaskStateLock(created.directory, {
            nowMs: () => Date.parse("2026-09-03T12:00:00.000Z"),
            processAlive: (pid) => pid === 222,
          }),
        (error) => error.code === "TASK_STATE_BUSY",
      );
    } finally {
      fs.renameSync = originalRenameSync;
    }
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(lockPath, "owner.json"), "utf8"))
        .token,
      "replacement-owner",
    );
  });

  test("task locks fail closed for live owners and recover a dead stale owner", () => {
    const created = createTask({
      cwd: root,
      taskId: "lock-recovery",
      title: "Lock recovery",
      goal: "Recover only proven dead owners.",
      mode: "direct",
    });
    const live = acquireTaskStateLock(created.directory);
    try {
      assert.throws(
        () => acquireTaskStateLock(created.directory),
        (error) => error.code === "TASK_STATE_BUSY",
      );
    } finally {
      live.release();
    }

    const lockPath = path.join(created.directory, ".state.lock");
    fs.mkdirSync(lockPath);
    fs.writeFileSync(
      path.join(lockPath, "owner.json"),
      JSON.stringify({
        pid: 111,
        token: "dead-stale-owner",
        acquired_at: "2026-09-03T10:00:00.000Z",
      }),
    );
    const recovered = acquireTaskStateLock(created.directory, {
      nowMs: () => Date.parse("2026-09-03T12:00:00.000Z"),
      processAlive: () => false,
    });
    assert.notEqual(recovered.owner.token, "dead-stale-owner");
    recovered.release();
    assert.equal(fs.existsSync(lockPath), false);
  });
});
