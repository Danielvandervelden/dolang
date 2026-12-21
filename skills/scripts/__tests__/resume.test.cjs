"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("node:child_process");
const { afterEach, beforeEach, describe, test } = require("node:test");

const { recordUat } = require("../completion.cjs");
const { createProject } = require("../project-state.cjs");
const { deriveTaskResume, discover } = require("../resume.cjs");
const {
  beginCorrection,
  blockForPlanningDecision,
  blockForProvider,
  claimAttempt,
  completeAttempt,
  consumeReview,
  createTask,
  finishCorrection,
  raiseReviewLimit,
  readTask,
  recoverProvider,
  recordReviewAdjudication,
  recordReviewProviderResult,
  correctReviewFormat,
  cancelAttempt,
  transitionTask,
} = require("../task-state.cjs");
const {
  captureWorkspaceBaseline,
  captureReviewScope,
  captureRepairAnchor,
} = require("../workspace.cjs");

function createReadyContract(root, taskId, mode = "managed", options = {}) {
  const created = createTask({
    cwd: root,
    taskId,
    title: taskId,
    goal: `Deliver ${taskId}.`,
    mode,
    ...options,
  });
  fs.writeFileSync(
    path.join(created.directory, "task.md"),
    `# ${taskId}\n\n## Goal\n\nDeliver it.\n\n## Acceptance criteria\n\n- It works.\n\n## Non-goals\n\n- Delivery.\n\n## Test intent\n\n- Protect resume.\n`,
  );
  return created;
}

function writePlan(directory) {
  fs.writeFileSync(
    path.join(directory, "plan.md"),
    "# Plan\n\n1. Implement the current contract.\n",
  );
}

function adjudicate(
  root,
  taskId,
  kind,
  ordinal,
  blockers = [],
  outcome = "completed",
) {
  const attempt = claimAttempt({
    cwd: root,
    taskId,
    role: `${kind}_review`,
    provider: "claude",
    access: "read",
  }).attempt;
  if (outcome === "provider_failed") {
    return recordReviewProviderResult({
      cwd: root,
      taskId,
      kind,
      ordinal,
      attemptId: attempt.id,
      fence: attempt.fence,
      failure: { errorCode: "PROVIDER_FAILED", message: "Reviewer failed." },
    });
  } else {
    const findings = blockers.map((blocker) => ({
      ...(kind === "code" ? { location: "src/example.cjs:1" } : {}),
      proposed_severity: "blocking",
      failure_kind: "runtime_contract",
      acceptance_criterion: "Resume safely.",
      evidence: blocker,
      reachable_state: "Cold resume follows the review.",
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
  }
  return recordReviewAdjudication({
    cwd: root,
    taskId,
    kind,
    ordinal,
    inputScope: `${kind} attempt ${ordinal}`,
    blockers,
  });
}

function advanceToVerification(root, taskId) {
  consumeReview({ cwd: root, taskId, kind: "plan" });
  adjudicate(root, taskId, "plan", 1);
  transitionTask({
    cwd: root,
    taskId,
    expectedStatus: "scoped",
    nextStatus: "planned",
  });
  transitionTask({
    cwd: root,
    taskId,
    expectedStatus: "planned",
    nextStatus: "executing",
  });
  transitionTask({
    cwd: root,
    taskId,
    expectedStatus: "executing",
    nextStatus: "verifying",
  });
}

describe("vNext cold resume", () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "do-vnext-resume-"));
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test("derives generic ordinal review directives and stops early on approval", () => {
    const created = createReadyContract(root, "cold-resume");
    const initialResume = deriveTaskResume({
      cwd: root,
      taskId: "cold-resume",
    });
    assert.equal(initialResume.directive.action, "invoke_planner");
    assert.equal(initialResume.revision_epoch.number, 1);
    assert.equal(initialResume.revision_epoch.artifact_namespace, "legacy");
    assert.deepEqual(initialResume.revision_epochs.history, []);
    writePlan(created.directory);
    assert.deepEqual(
      deriveTaskResume({ cwd: root, taskId: "cold-resume" }).directive,
      {
        boundary: "plan_review",
        action: "invoke_review",
        kind: "plan",
        ordinal: 1,
      },
    );

    consumeReview({ cwd: root, taskId: "cold-resume", kind: "plan" });
    assert.equal(
      deriveTaskResume({ cwd: root, taskId: "cold-resume" }).directive.action,
      "invoke_consumed_review",
    );
    adjudicate(root, "cold-resume", "plan", 1, [], "provider_failed");
    assert.equal(
      deriveTaskResume({ cwd: root, taskId: "cold-resume" }).directive.action,
      "invoke_consumed_review",
    );
    assert.equal(
      deriveTaskResume({ cwd: root, taskId: "cold-resume" }).reviews.plan_review
        .used,
      0,
    );
    const storedAttempt = claimAttempt({
      cwd: root,
      taskId: "cold-resume",
      role: "plan_review",
      provider: "claude",
      access: "read",
    }).attempt;
    recordReviewProviderResult({
      cwd: root,
      taskId: "cold-resume",
      kind: "plan",
      ordinal: 1,
      attemptId: storedAttempt.id,
      fence: storedAttempt.fence,
      response: 'The plan is ready.\n{"verdict":"pass","findings":[]}',
    });
    const pendingAdjudication = deriveTaskResume({
      cwd: root,
      taskId: "cold-resume",
    });
    assert.equal(pendingAdjudication.directive.action, "adjudicate_review");
    assert.deepEqual(pendingAdjudication.directive.provider_result, {
      outcome: "completed",
      verdict: "pass",
      findings: [],
      host: "codex",
      provider: "claude",
    });
    recordReviewAdjudication({
      cwd: root,
      taskId: "cold-resume",
      kind: "plan",
      ordinal: 1,
      inputScope: "plan attempt 1",
      blockers: [],
    });
    assert.equal(
      deriveTaskResume({ cwd: root, taskId: "cold-resume" }).directive.action,
      "finalize_planning",
    );

    transitionTask({
      cwd: root,
      taskId: "cold-resume",
      expectedStatus: "scoped",
      nextStatus: "planned",
    });
    transitionTask({
      cwd: root,
      taskId: "cold-resume",
      expectedStatus: "planned",
      nextStatus: "executing",
    });
    transitionTask({
      cwd: root,
      taskId: "cold-resume",
      expectedStatus: "executing",
      nextStatus: "verifying",
    });
    assert.equal(
      deriveTaskResume({ cwd: root, taskId: "cold-resume" }).directive.ordinal,
      1,
    );
    consumeReview({ cwd: root, taskId: "cold-resume", kind: "code" });
    adjudicate(root, "cold-resume", "code", 1);
    assert.equal(
      deriveTaskResume({ cwd: root, taskId: "cold-resume" }).directive.action,
      "begin_verification",
    );

    fs.writeFileSync(
      path.join(created.directory, "result.md"),
      "# Result\n\nVerified.\n",
    );
    transitionTask({
      cwd: root,
      taskId: "cold-resume",
      expectedStatus: "verifying",
      nextStatus: "ready",
    });
    assert.equal(
      deriveTaskResume({ cwd: root, taskId: "cold-resume" }).directive.action,
      "await_uat",
    );
    recordUat({
      cwd: root,
      taskId: "cold-resume",
      outcome: "passed",
      evidence: "User passed UAT.",
    });
    assert.equal(
      deriveTaskResume({ cwd: root, taskId: "cold-resume" }).directive.action,
      "await_handoff",
    );
  });

  for (const role of ["replan", "repair"]) {
    test(`retries consumed ${role} at its limit without renewing budgets or skipping review`, () => {
      for (const args of [
        ["init", "-b", "main"],
        ["config", "user.name", "Test User"],
        ["config", "user.email", "test@example.com"],
        ["commit", "--allow-empty", "-m", "test: baseline"],
      ]) {
        const result = spawnSync("git", ["-C", root, ...args], {
          encoding: "utf8",
        });
        assert.equal(result.status, 0, result.stderr);
      }
      const taskId = `retry-${role}`;
      const options = { cwd: root, taskId };
      const lane = role === "replan" ? "plan" : "code";
      const created = createReadyContract(root, taskId, "managed", {
        workspace: captureWorkspaceBaseline(options),
        reviewLimits: {
          plan_review: 4,
          replan: 3,
          code_review: 4,
          repair: 3,
          provider_retry: 3,
        },
      });
      writePlan(created.directory);
      if (role === "repair") advanceToVerification(root, taskId);
      for (const ordinal of [1, 2, 3]) {
        if (role === "repair")
          fs.writeFileSync(
            path.join(root, "retry.cjs"),
            `module.exports = ${ordinal};\n`,
          );
        consumeReview({ ...options, kind: lane });
        if (role === "repair") captureReviewScope(options);
        adjudicate(root, taskId, lane, ordinal, [
          "Retry overwrites a newer record",
        ]);
        beginCorrection({ ...options, kind: role });
        if (role === "repair") captureRepairAnchor(options);
        if (ordinal < 3) finishCorrection({ ...options, kind: role });
      }
      const before = readTask(options).state.reviews;
      assert.deepEqual(before[role], { used: 3, limit: 3 });
      if (role === "repair") assert.ok(before.correction.anchor);
      const original = claimAttempt({
        ...options,
        role,
        provider: "codex",
        access: "write",
      }).attempt;
      blockForProvider({
        ...options,
        role,
        provider: "codex",
        outcome: "failed",
        errorCode: "ORIGINAL_EXIT",
        message: "Provider exited.",
        attemptId: original.id,
        fence: original.fence,
      });
      assert.equal(
        deriveTaskResume(options).directive.action,
        "recover_provider",
      );
      const recovered = recoverProvider(options);
      assert.equal(recovered.recovered_blocker.role, role);
      assert.deepEqual(recovered.state.reviews, before);
      assert.deepEqual(deriveTaskResume(options).directive, {
        boundary: role,
        action: `resume_consumed_${role}`,
        ordinal: 3,
      });
      const retry = claimAttempt({
        ...options,
        role: recovered.recovered_blocker.role,
        provider: "codex",
        access: "write",
      }).attempt;
      assert.equal(retry.fence, original.fence + 1);
      assert.deepEqual(readTask(options).state.reviews, before);
      completeAttempt({ ...options, attemptId: retry.id, fence: retry.fence });
      finishCorrection({ ...options, kind: role });
      assert.deepEqual(deriveTaskResume(options).directive, {
        boundary: `${lane}_review`,
        action: "invoke_review",
        kind: lane,
        ordinal: 4,
      });
      if (role === "repair")
        fs.writeFileSync(path.join(root, "retry.cjs"), "module.exports = 4;\n");
      consumeReview({ ...options, kind: lane });
      if (role === "repair") captureReviewScope(options);
      adjudicate(root, taskId, lane, 4, ["Retry overwrites a newer record"]);
      const exhausted = beginCorrection({ ...options, kind: role });
      assert.equal(exhausted.exhausted, true);
      assert.equal(exhausted.state.workflow_blocker.budget, role);
      assert.deepEqual(exhausted.state.reviews[role], { used: 3, limit: 3 });
    });
  }

  test("cold resume retains the exact unconfirmed timed-out writer", () => {
    const options = { cwd: root, taskId: "timeout-resume" };
    const created = createReadyContract(root, options.taskId);
    writePlan(created.directory);
    const attempt = claimAttempt({
      ...options,
      role: "planning",
      provider: "codex",
      access: "write",
    }).attempt;
    blockForProvider({
      ...options,
      role: "planning",
      provider: "codex",
      outcome: "timed_out",
      errorCode: "PROVIDER_TIMEOUT",
      message: "Writer may still be active.",
      attemptId: attempt.id,
      fence: attempt.fence,
    });
    const resumed = deriveTaskResume(options);
    assert.equal(resumed.directive.action, "confirm_writer_stopped");
    assert.equal(resumed.directive.replacement_allowed, false);
    assert.equal(resumed.directive.attempt.id, attempt.id);
    assert.equal(resumed.directive.attempt.fence, attempt.fence);
    assert.equal(resumed.directive.attempt.status, "termination_unconfirmed");
    assert.equal(resumed.directive.blocker.outcome, "timed_out");
  });

  test("resumes a consumed correction and requires its next scoped review", () => {
    const created = createReadyContract(root, "repair-resume");
    writePlan(created.directory);
    advanceToVerification(root, "repair-resume");
    consumeReview({ cwd: root, taskId: "repair-resume", kind: "code" });
    adjudicate(root, "repair-resume", "code", 1, ["Reachable runtime failure"]);
    beginCorrection({ cwd: root, taskId: "repair-resume", kind: "repair" });
    assert.deepEqual(
      deriveTaskResume({ cwd: root, taskId: "repair-resume" }).directive,
      {
        boundary: "repair",
        action: "resume_consumed_repair",
        ordinal: 1,
      },
    );
    finishCorrection({
      cwd: root,
      taskId: "repair-resume",
      kind: "repair",
    });
    assert.deepEqual(
      deriveTaskResume({ cwd: root, taskId: "repair-resume" }).directive,
      {
        boundary: "code_review",
        action: "invoke_review",
        kind: "code",
        ordinal: 2,
      },
    );
  });

  test("keeps carried blockers after a consumed review provider failure", () => {
    const created = createReadyContract(root, "provider-failure");
    writePlan(created.directory);
    advanceToVerification(root, "provider-failure");
    consumeReview({ cwd: root, taskId: "provider-failure", kind: "code" });
    adjudicate(root, "provider-failure", "code", 1, ["Carried blocker"]);
    beginCorrection({ cwd: root, taskId: "provider-failure", kind: "repair" });
    finishCorrection({ cwd: root, taskId: "provider-failure", kind: "repair" });
    consumeReview({ cwd: root, taskId: "provider-failure", kind: "code" });
    adjudicate(root, "provider-failure", "code", 2, [], "provider_failed");
    const resumed = deriveTaskResume({ cwd: root, taskId: "provider-failure" });
    assert.equal(resumed.reviews.code_review.used, 1);
    assert.deepEqual(resumed.directive.blockers, ["Carried blocker"]);
    assert.equal(resumed.directive.action, "invoke_consumed_review");
    assert.equal(resumed.directive.ordinal, 2);
    assert.equal(resumed.directive.provider_failures.length, 1);
  });

  function pendingCodeReview(taskId) {
    const options = { cwd: root, taskId };
    const created = createReadyContract(root, taskId);
    writePlan(created.directory);
    advanceToVerification(root, taskId);
    const { ordinal } = consumeReview({ ...options, kind: "code" });
    const review = { ...options, kind: "code", ordinal };
    function record(response) {
      const { attempt } = claimAttempt({
        ...options,
        role: "code_review",
        provider: "claude",
        access: "read",
      });
      return recordReviewProviderResult({
        ...review,
        attemptId: attempt.id,
        fence: attempt.fence,
        response,
      });
    }
    return { options, review, record };
  }

  test("a complete Managed code review with a trailing comma resumes only format correction", () => {
    const { options, review, record } = pendingCodeReview("code-format");
    record('{"verdict":"approved","findings":[],}');
    const { directive } = deriveTaskResume(options);
    assert.equal(directive.action, "correct_review_format");
    assert.match(directive.guidance, /only correct-review-format/);
    assert.ok(directive.format_recovery);
    correctReviewFormat(review, {
      spawn: () => ({
        status: 0,
        stdout: JSON.stringify({
          structured_output: { verdict: "approved", findings: [] },
        }),
      }),
    });
    const done = deriveTaskResume(options);
    assert.equal(done.directive.action, "adjudicate_review");
    assert.equal(done.directive.provider_result.verdict, "approved");
    assert.equal(done.directive.provider_failures.length, 1);
    assert.equal(done.reviews.code_review.used, 0);
  });

  test("unrecoverable Managed code reviews exhaust only the same ordinal's provider retries", () => {
    const { options, record } = pendingCodeReview("code-retry-limit");
    const { provider_retry, code_review, repair } =
      readTask(options).state.reviews;
    for (let i = 0; i < provider_retry.limit; i++) {
      record('{"verdict":"findings","findings":[]}');
    }
    const { directive, reviews } = deriveTaskResume(options);
    assert.equal(directive.action, "await_limit_override");
    assert.equal(directive.blocker.type, "provider_retry_exhaustion");
    assert.equal(directive.blocker.used, provider_retry.limit);
    assert.equal(reviews.pending_adjudication.ordinal, 1);
    assert.equal(reviews.pending_adjudication.format_recovery, undefined);
    assert.deepEqual(reviews.code_review, code_review);
    assert.deepEqual(reviews.repair, repair);
  });

  test("cold resume retains format recovery across ownership, exhaustion and an explicit retry increase", () => {
    const taskId = "resume-format";
    const created = createReadyContract(root, taskId);
    writePlan(created.directory);
    consumeReview({ cwd: root, taskId, kind: "plan" });
    let attempt = claimAttempt({
      cwd: root,
      taskId,
      role: "plan_review",
      provider: "claude",
      access: "read",
    }).attempt;
    recordReviewProviderResult({
      cwd: root,
      taskId,
      kind: "plan",
      ordinal: 1,
      attemptId: attempt.id,
      fence: attempt.fence,
      response: '{"verdict":"pass","findings":[],}',
    });
    assert.equal(
      deriveTaskResume({ cwd: root, taskId }).directive.action,
      "correct_review_format",
    );
    attempt = claimAttempt({
      cwd: root,
      taskId,
      role: "plan_review",
      provider: "claude",
      access: "read",
    }).attempt;
    const activeResume = deriveTaskResume({ cwd: root, taskId });
    assert.equal(activeResume.directive.action, "resume_active_attempt");
    assert.equal(activeResume.directive.attempt.id, attempt.id);
    assert.throws(
      () =>
        correctReviewFormat({ cwd: root, taskId, kind: "plan", ordinal: 1 }),
      { code: "ATTEMPT_ACTIVE" },
    );
    cancelAttempt({
      cwd: root,
      taskId,
      attemptId: attempt.id,
      fence: attempt.fence,
      reason: "Read-only attempt stopped.",
    });
    correctReviewFormat(
      { cwd: root, taskId, kind: "plan", ordinal: 1 },
      { spawn: () => ({ status: 1, stderr: "unavailable" }) },
    );
    assert.equal(
      deriveTaskResume({ cwd: root, taskId }).directive.action,
      "await_limit_override",
    );
    raiseReviewLimit({
      cwd: root,
      taskId,
      budget: "provider_retry",
      limit: 4,
      reason: "User authorizes one format retry.",
    });
    assert.equal(
      deriveTaskResume({ cwd: root, taskId }).directive.action,
      "correct_review_format",
    );
    correctReviewFormat(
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
    const done = deriveTaskResume({ cwd: root, taskId });
    assert.equal(done.directive.action, "adjudicate_review");
    assert.equal(done.directive.ordinal, 1);
    assert.equal(done.reviews.plan_review.used, 0);
    assert.equal(done.directive.provider_failures.length, 3);
  });

  test("retries an exhausted provider failure after a separate provider-retry increase without spending repair", () => {
    const created = createReadyContract(root, "failed-review-override");
    writePlan(created.directory);
    advanceToVerification(root, "failed-review-override");
    const initial = readTask({ cwd: root, taskId: "failed-review-override" });
    initial.state.reviews.repair.limit = 1;
    initial.state.revision_epochs.base_limits.repair = 1;
    fs.writeFileSync(
      path.join(created.directory, "state.json"),
      `${JSON.stringify(initial.state, null, 2)}\n`,
    );
    consumeReview({
      cwd: root,
      taskId: "failed-review-override",
      kind: "code",
    });
    adjudicate(root, "failed-review-override", "code", 1, ["Carried blocker"]);
    beginCorrection({
      cwd: root,
      taskId: "failed-review-override",
      kind: "repair",
    });
    finishCorrection({
      cwd: root,
      taskId: "failed-review-override",
      kind: "repair",
    });
    consumeReview({
      cwd: root,
      taskId: "failed-review-override",
      kind: "code",
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      adjudicate(
        root,
        "failed-review-override",
        "code",
        2,
        [],
        "provider_failed",
      );
    }

    const blocked = deriveTaskResume({
      cwd: root,
      taskId: "failed-review-override",
    });
    assert.equal(blocked.directive.action, "await_limit_override");
    raiseReviewLimit({
      cwd: root,
      taskId: "failed-review-override",
      budget: "provider_retry",
      limit: 4,
      reason: "User authorizes one retry after the provider failed.",
    });

    const resumed = deriveTaskResume({
      cwd: root,
      taskId: "failed-review-override",
    });
    assert.equal(resumed.directive.action, "invoke_consumed_review");
    assert.equal(resumed.directive.ordinal, 2);
    assert.equal(resumed.reviews.code_review.used, 1);
    assert.equal(resumed.reviews.repair.used, 1);
  });

  test("persists exhaustion and exposes only an explicit override resume", () => {
    const created = createReadyContract(root, "exhausted-resume");
    writePlan(created.directory);
    advanceToVerification(root, "exhausted-resume");
    for (const ordinal of [1, 2, 3]) {
      consumeReview({ cwd: root, taskId: "exhausted-resume", kind: "code" });
      adjudicate(root, "exhausted-resume", "code", ordinal, [
        `failure ${ordinal}`,
      ]);
      if (ordinal < 3) {
        beginCorrection({
          cwd: root,
          taskId: "exhausted-resume",
          kind: "repair",
        });
        finishCorrection({
          cwd: root,
          taskId: "exhausted-resume",
          kind: "repair",
        });
      }
    }
    beginCorrection({
      cwd: root,
      taskId: "exhausted-resume",
      kind: "repair",
    });
    const blocked = deriveTaskResume({ cwd: root, taskId: "exhausted-resume" });
    assert.equal(blocked.directive.action, "await_limit_override");
    assert.equal(blocked.directive.blocker.budget, "code_review");
    raiseReviewLimit({
      cwd: root,
      taskId: "exhausted-resume",
      budget: "code_review",
      limit: 4,
      reason: "User explicitly authorizes a fourth scoped review.",
    });
    assert.equal(
      deriveTaskResume({ cwd: root, taskId: "exhausted-resume" }).directive
        .action,
      "begin_correction_or_block",
    );
  });

  test("routes failed Managed UAT through repair while Direct stays direct", () => {
    const managed = createReadyContract(root, "uat-repair");
    writePlan(managed.directory);
    advanceToVerification(root, "uat-repair");
    consumeReview({ cwd: root, taskId: "uat-repair", kind: "code" });
    adjudicate(root, "uat-repair", "code", 1);
    fs.writeFileSync(
      path.join(managed.directory, "result.md"),
      "# Result\n\nVerified.\n",
    );
    transitionTask({
      cwd: root,
      taskId: "uat-repair",
      expectedStatus: "verifying",
      nextStatus: "ready",
    });
    const failed = recordUat({
      cwd: root,
      taskId: "uat-repair",
      outcome: "failed",
      evidence: "Save still fails.",
    });
    assert.equal(failed.state.status, "executing");
    assert.equal(failed.state.reviews.repair.used, 1);
    assert.equal(
      deriveTaskResume({ cwd: root, taskId: "uat-repair" }).directive.action,
      "resume_consumed_repair",
    );

    const direct = createReadyContract(root, "direct-uat", "direct");
    transitionTask({
      cwd: root,
      taskId: "direct-uat",
      expectedStatus: "scoped",
      nextStatus: "executing",
    });
    transitionTask({
      cwd: root,
      taskId: "direct-uat",
      expectedStatus: "executing",
      nextStatus: "verifying",
    });
    fs.writeFileSync(
      path.join(direct.directory, "result.md"),
      "# Result\n\nVerified.\n",
    );
    transitionTask({
      cwd: root,
      taskId: "direct-uat",
      expectedStatus: "verifying",
      nextStatus: "ready",
    });
    assert.equal(
      recordUat({
        cwd: root,
        taskId: "direct-uat",
        outcome: "failed",
        evidence: "Retry.",
      }).state.status,
      "executing",
    );
  });

  test("ignores flat task, backlog and state files and projects without state", () => {
    const directory = path.join(root, ".do");
    fs.mkdirSync(path.join(directory, "tasks"), { recursive: true });
    fs.mkdirSync(path.join(directory, "projects", "old"), { recursive: true });
    for (const file of [
      "tasks/old.md",
      "BACKLOG.md",
      "state.json",
      "projects/old/project.md",
    ]) {
      fs.writeFileSync(path.join(directory, file), "{}");
    }
    assert.deepEqual(discover({ cwd: root }), {
      selection: "none",
      candidates: [],
    });
  });

  test("recovers placeholders, discovers active items, and delegates project resume", () => {
    createTask({
      cwd: root,
      taskId: "interrupted-init",
      title: "Interrupted",
      goal: "Resume.",
      mode: "managed",
    });
    assert.equal(
      deriveTaskResume({ cwd: root, taskId: "interrupted-init" }).directive
        .action,
      "complete_contract",
    );
    fs.rmSync(path.join(root, ".do", "tasks", "interrupted-init"), {
      recursive: true,
      force: true,
    });

    createReadyContract(root, "project-task", "direct");
    assert.equal(discover({ cwd: root }).selected.id, "project-task");
    const project = createProject({
      cwd: root,
      definition: {
        id: "resume-project",
        title: "Resume project",
        goal: "Resume one task.",
        phases: [
          {
            id: "delivery",
            outcome: "Delivered.",
            tasks: ["project-task"],
          },
        ],
      },
    });
    const result = discover({
      cwd: root,
      id: "resume-project",
      kind: "project",
    });
    assert.equal(
      result.selected.resume.next.resume.directive.action,
      "execute_direct",
    );

    const document = path.join(project.directory, "project.md");
    fs.writeFileSync(document, "# Missing frontmatter\n");
    const mixed = discover({ cwd: root });
    assert.equal(mixed.selection, "ambiguous");
    const unreadable = mixed.candidates.find((item) => item.kind === "project").unreadable;
    assert.equal(unreadable.code, "INVALID_PROJECT_DOCUMENT");
    assert.equal(unreadable.details.artifact, document);
  });

  test("fails closed on malformed canonical state and documents", () => {
    const missing = createReadyContract(root, "missing-reviews");
    fs.rmdirSync(path.join(missing.directory, "reviews"));
    assert.throws(
      () => deriveTaskResume({ cwd: root, taskId: "missing-reviews" }),
      { code: "MISSING_TASK_ARTIFACT" },
    );
    fs.rmSync(missing.directory, { recursive: true });

    const created = createReadyContract(root, "bad-state");
    fs.writeFileSync(path.join(created.directory, "state.json"), "not-json\n");
    const discovered = discover({ cwd: root });
    assert.equal(discovered.selected.status, "unreadable");
    assert.equal(discovered.selected.unreadable.code, "INVALID_TASK_STATE");

    fs.rmSync(created.directory, { recursive: true, force: true });
    const malformed = createReadyContract(root, "bad-contract");
    fs.writeFileSync(
      path.join(malformed.directory, "task.md"),
      "# Bad\n\n## Goal\n\nOnly goal.\n",
    );
    assert.throws(
      () => deriveTaskResume({ cwd: root, taskId: "bad-contract" }),
      (error) =>
        error.code === "INVALID_TASK_ARTIFACT" &&
        /Acceptance criteria/.test(error.details.cause),
    );
  });

  test("cold resume reports the active attempt and exact planning question", () => {
    const created = createReadyContract(root, "attempt-resume");
    const attempt = claimAttempt({
      cwd: root,
      taskId: "attempt-resume",
      role: "planning",
      provider: "codex",
      access: "write",
    }).attempt;
    const active = deriveTaskResume({ cwd: root, taskId: "attempt-resume" });
    assert.equal(active.directive.action, "resume_active_attempt");
    assert.equal(active.directive.replacement_allowed, false);
    assert.equal(active.directive.attempt.id, attempt.id);

    blockForPlanningDecision({
      cwd: root,
      taskId: "attempt-resume",
      attemptId: attempt.id,
      fence: attempt.fence,
      question: "Which retention policy is required?",
      evidenceGap: "The contract names no retention duration.",
    });
    const blocked = deriveTaskResume({ cwd: root, taskId: "attempt-resume" });
    assert.equal(blocked.directive.action, "await_planning_decision");
    assert.equal(
      blocked.directive.question,
      "Which retention policy is required?",
    );
    assert.equal(blocked.status, "blocked");
    assert.equal(
      fs.existsSync(path.join(created.directory, "state.json")),
      true,
    );
  });
});
