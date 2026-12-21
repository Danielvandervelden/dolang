"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { afterEach, beforeEach, describe, test } = require("node:test");
const { buildContextPack } = require("../context-pack.cjs");
const {
  beginContractEvidence,
  consumeContractEvidence,
  recordContractEvidence,
} = require("../contract-evidence.cjs");
const { beginDirectReview } = require("../direct-review.cjs");
const {
  beginCorrection,
  finishCorrection,
  raiseReviewLimit,
  recordCorrectionFailure,
  claimAttempt,
  completeAttempt,
  consumeReview,
  createTask,
  promoteToManaged,
  persistTaskState,
  readTask,
  recordReviewAdjudication,
  recordReviewProviderResult,
  transitionTask,
  validateState,
} = require("../task-state.cjs");
const { deriveTaskResume, discover } = require("../resume.cjs");
const {
  processIdentity,
  startUatServer,
  stopUatServer,
} = require("../uat-server.cjs");
const { recordUat, authorizeHandoff, deliverTask } = require("../completion.cjs");
const {
  beginVerification,
  finishVerification,
  runVerificationCheck,
} = require("../verification.cjs");
const {
  captureRepairAnchor,
  captureReviewScope,
  captureWorkspaceBaseline,
} = require("../workspace.cjs");

const KERNEL = path.join(__dirname, "..", "kernel.cjs");

function run(cwd, command, args) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
}

function createRepository() {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "do-benchmark-adjustments-"),
  );
  run(root, "git", ["init", "-b", "feat/test"]);
  run(root, "git", ["config", "user.email", "test@example.com"]);
  run(root, "git", ["config", "user.name", "Test"]);
  fs.writeFileSync(
    path.join(root, "contract.json"),
    '{"version":1,"name":"fixture"}\n',
  );
  fs.writeFileSync(path.join(root, "consumer.js"), "module.exports = 1;\n");
  run(root, "git", ["add", "."]);
  run(root, "git", ["commit", "-m", "test: baseline"]);
  return root;
}

function createBoundTask(root, taskId, options = {}) {
  const workspace = captureWorkspaceBaseline({ cwd: root, taskId });
  return createTask({
    cwd: root,
    taskId,
    title: taskId,
    goal: "Protect benchmark-adjusted behavior.",
    mode: options.mode || "direct",
    reviewLimits: options.reviewLimits,
    routing: options.routing || {
      contract_action: "none",
      contract_source_id: null,
      direct_path: options.mode === "managed" ? null : "ordinary",
    },
    projectContext: {
      status: options.contract ? "configured" : "none_configured",
      database_index: null,
      project_document: null,
      documents: [],
      backend_verification: null,
      contract_sources: options.contract
        ? [
            {
              id: "fixture-contract",
              protocol: "file-sha256-v1",
              path: fs.realpathSync(path.join(root, "contract.json")),
            },
          ]
        : [],
    },
    workspace,
  });
}

function approveReview(root, taskId, kind, blockers = []) {
  const { ordinal } = consumeReview({ cwd: root, taskId, kind });
  if (kind === "code") captureReviewScope({ cwd: root, taskId });
  const attempt = claimAttempt({
    cwd: root,
    taskId,
    role: `${kind}_review`,
    provider: "claude",
    access: "read",
  }).attempt;
  recordReviewProviderResult({
    cwd: root,
    taskId,
    kind,
    ordinal,
    attemptId: attempt.id,
    fence: attempt.fence,
    response: JSON.stringify({
      verdict: blockers.length
        ? "findings"
        : kind === "plan"
          ? "pass"
          : "approved",
      findings: blockers.map((blocker) => ({
        ...(kind === "code" ? { location: "consumer.js:1" } : {}),
        proposed_severity: "blocking",
        failure_kind: "runtime_contract",
        acceptance_criterion: "Consumer returns the required value.",
        evidence: blocker,
        reachable_state: "Consumer is invoked.",
        observable_outcome: blocker,
        correction: "Correct the consumer value.",
      })),
    }),
  });
  recordReviewAdjudication({
    cwd: root,
    taskId,
    kind,
    ordinal,
    inputScope: `${kind} review`,
    blockers,
  });
}

function managedVerifyingTask(root, taskId) {
  const task = createBoundTask(root, taskId, { mode: "managed" });
  fs.writeFileSync(
    path.join(task.directory, "task.md"),
    "# Consumer contract\n\n## Goal\n\nCorrect the consumer.\n\n## Acceptance criteria\n\n- Return the accepted value.\n\n## Non-goals\n\n- Delivery.\n\n## Test intent\n\n- Protect recovery behavior.\n",
  );
  fs.writeFileSync(
    path.join(task.directory, "plan.md"),
    "# Plan\n\nVerify the consumer.\n",
  );
  approveReview(root, taskId, "plan");
  for (const [expectedStatus, nextStatus] of [
    ["scoped", "planned"],
    ["planned", "executing"],
    ["executing", "verifying"],
  ])
    transitionTask({ cwd: root, taskId, expectedStatus, nextStatus });
  fs.writeFileSync(path.join(root, "consumer.js"), "module.exports = 2;\n");
  return task;
}

function failedVerification(root, taskId, extraChecks = []) {
  beginVerification({
    cwd: root,
    taskId,
    checks: [
      {
        id: "bounded-semantic-acceptance",
        command: [process.execPath, "-e", "process.exit(1)"],
        protects: "The promised consumer behavior.",
      },
      ...extraChecks,
    ],
  });
  return runVerificationCheck({
    cwd: root,
    taskId,
    checkId: "bounded-semantic-acceptance",
  }).state.verification.current;
}

function verificationFailureRequest(epoch) {
  return {
    source: "verification",
    feedback: "Consumer violates the accepted behavior",
    verification_epoch_id: epoch.id,
    failed_check_ids: ["bounded-semantic-acceptance"],
  };
}

function restartRequest(epoch, superseded = []) {
  return {
    reason: "User confirmed the old check selection is out of scope and approved the behavior check without a source change.",
    superseded_correction_digests: superseded.map((artifact) =>
      crypto.createHash("sha256").update(fs.readFileSync(artifact)).digest("hex"),
    ),
    current_verification: epoch && {
      verification_epoch_id: epoch.id,
      failed_check_ids: Object.entries(epoch.outcomes)
        .filter(([, outcome]) => outcome.status === "failed")
        .map(([id]) => id),
      pending_check_ids: epoch.checks
        .filter(({ id }) => !Object.hasOwn(epoch.outcomes, id))
        .map(({ id }) => id),
    },
    checks: [
      {
        id: "passing",
        command: [
          process.execPath,
          "-e",
          "if (require('./consumer') !== 2) process.exit(1)",
        ],
        protects: "Consumer returns the accepted value.",
      },
    ],
  };
}

function verificationCli({ cwd, taskId }, command, request) {
  return spawnSync(
    process.execPath,
    [
      KERNEL,
      command,
      "--id",
      taskId,
      ...(request ? ["--request-json", "-"] : []),
    ],
    { cwd, encoding: "utf8", input: request && JSON.stringify(request) },
  );
}

function assertOutputArtifacts(directory, epoch, checkId, stdout, stderr) {
  const artifacts = epoch.outcomes[checkId].output_artifacts;
  assert.equal(artifacts.epoch_id, epoch.id);
  assert.equal(artifacts.check_id, checkId);
  for (const [stream, expected] of Object.entries({ stdout, stderr })) {
    const artifact = artifacts[stream];
    const bytes = fs.readFileSync(path.join(directory, artifact.path));
    assert.deepEqual(bytes, Buffer.from(expected));
    assert.equal(artifact.byte_length, bytes.length);
    assert.equal(
      artifact.sha256,
      crypto.createHash("sha256").update(bytes).digest("hex"),
    );
  }
}

function readyUatTask(root, taskId) {
  createBoundTask(root, taskId);
  for (const [expectedStatus, nextStatus] of [
    ["scoped", "executing"],
    ["executing", "verifying"],
    ["verifying", "ready"],
  ]) {
    transitionTask({ cwd: root, taskId, expectedStatus, nextStatus });
  }
}

function controlledUat(root, taskId, invocation = ["run", "dev"]) {
  readyUatTask(root, taskId);
  const birth = "Fri Sep 18 10:00:00 2026";
  const fixture = {
    root: { pid: 800001, birth, observed_command: "npm" },
    listener: { pid: 800002, birth, observed_command: "node server.cjs" },
    listening: false,
    parent: 800001,
    group: 800001,
    inspectionFailed: false,
  };
  const inspect = (command, args) => {
    if (command === "lsof")
      return {
        status: fixture.listening ? 0 : 1,
        stdout: fixture.listening ? "800002\n" : "",
      };
    assert.equal(command, "ps");
    const identity =
      Number(args[1]) === 800001 ? fixture.root : fixture.listener;
    if (args.includes("ppid="))
      return { status: 0, stdout: String(fixture.parent) };
    if (args.includes("pgid="))
      return { status: 0, stdout: String(fixture.group) };
    if (fixture.inspectionFailed)
      return { status: 2, stdout: "", stderr: "inspection failed" };
    return identity
      ? {
          status: 0,
          stdout: `${identity.birth.padEnd(24)} ${identity.observed_command}\n`,
        }
      : { status: 1, stdout: "" };
  };
  const started = startUatServer({
    cwd: root,
    taskId,
    command: ["npm", ...invocation, "--", "--port", "32123"],
    port: 32123,
    spawnSync: inspect,
    spawn: () => {
      fixture.listening = true;
      return { pid: 800001, unref() {} };
    },
  });
  fixture.root.observed_command = [
    "npm",
    ...invocation,
    "--port",
    "32123",
  ].join(" ");
  return {
    fixture,
    started,
    options: {
      cwd: root,
      taskId,
      ownershipToken: started.ownership_token,
      spawnSync: inspect,
    },
  };
}

describe("benchmark-driven workflow adjustments", () => {
  let roots;

  beforeEach(() => {
    roots = [];
  });

  afterEach(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  });

  function approvalTask(taskId, options = {}) {
    const root = createRepository();
    roots.push(root);
    const task = createBoundTask(root, taskId, { ...options, mode: "managed" });
    fs.writeFileSync(
      path.join(task.directory, "task.md"),
      "# Consumer contract\n\n## Goal\n\nCorrect the consumer.\n\n## Acceptance criteria\n\n- Return the accepted value.\n\n## Non-goals\n\n- Delivery.\n\n## Test intent\n\n- Protect approval-gate recovery.\n",
    );
    fs.writeFileSync(
      path.join(task.directory, "plan.md"),
      "# Plan\n\nVerify the consumer.\n",
    );
    for (let count = 0; count < (options.priorReplans || 0); count += 1) {
      approveReview(root, taskId, "plan", ["Clarify the accepted value"]);
      beginCorrection({ cwd: root, taskId, kind: "replan" });
      finishCorrection({ cwd: root, taskId, kind: "replan" });
    }
    approveReview(root, taskId, "plan");
    transitionTask({
      cwd: root,
      taskId,
      expectedStatus: "scoped",
      nextStatus: "planned",
    });
    return { root, task, options: { cwd: root, taskId } };
  }

  test("returns an approval-gate plan change through consumed replan and fresh adjudication", () => {
    const taskId = "approval-plan-change";
    const { root, task, options } = approvalTask(taskId, { priorReplans: 1 });
    const request = {
      source: "user",
      kind: "replan",
      feedback: "  Preserve selected filters  ",
    };
    const cli = (command, args = [], input) => {
      const result = spawnSync(
        process.execPath,
        [KERNEL, command, "--id", taskId, ...args],
        {
          cwd: root,
          encoding: "utf8",
          input: input === undefined ? undefined : JSON.stringify(input),
        },
      );
      assert.equal(result.status, 0, result.stderr || result.stdout);
      return command === "brief" ? result.stdout : JSON.parse(result.stdout);
    };
    const resume = (action) =>
      assert.equal(cli("resume").directive.action, action);
    const refusePlanning = () =>
      assert.throws(
        () =>
          transitionTask({
            ...options,
            expectedStatus: "scoped",
            nextStatus: "planned",
          }),
        { code: "PLAN_REVIEW_REQUIRED" },
      );
    const before = readTask(options).state;
    // An interruption after the evidence write must reuse the immutable artifact.
    assert.throws(
      () =>
        recordCorrectionFailure({
          ...options,
          request,
          now: () => {
            throw new Error("interrupted");
          },
        }),
      /interrupted/,
    );
    assert.deepEqual(readTask(options).state, before);
    const recorded = cli(
      "record-correction-failure",
      ["--request-json", "-"],
      request,
    );
    const evidenceBytes = fs.readFileSync(recorded.artifact, "utf8");
    const digest = crypto
      .createHash("sha256")
      .update(evidenceBytes)
      .digest("hex");
    assert.deepEqual(JSON.parse(evidenceBytes), {
      task_id: taskId,
      revision_epoch: before.revision_epochs.current.number,
      source: "user",
      kind: "replan",
      feedback: "Preserve selected filters",
    });
    assert.deepEqual(recorded.state, {
      ...before,
      revision: before.revision + 1,
      updated_at: recorded.state.updated_at,
      status: "scoped",
      reviews: {
        ...before.reviews,
        unresolved_plan_blockers:
          recorded.state.reviews.unresolved_plan_blockers,
      },
    });
    assert.match(
      recorded.state.reviews.unresolved_plan_blockers[0],
      new RegExp(digest),
    );
    assert.ok(
      recorded.state.reviews.unresolved_plan_blockers[0].includes(
        path.basename(recorded.artifact),
      ),
    );
    assert.equal(
      fs
        .readdirSync(path.join(task.directory, "reviews"))
        .filter((name) => name.startsWith("correction-failure-")).length,
      1,
    );
    refusePlanning();
    resume("begin_correction_or_block");
    assert.equal(cli("begin-correction", ["--kind", "replan"]).ordinal, 2);
    refusePlanning();
    resume("resume_consumed_replan");
    const attempt = cli("claim-attempt", ["--request-json", "-"], {
      role: "replan",
      provider: "codex",
      access: "write",
    }).attempt;
    const brief = cli("brief", ["--request-json", "-"], {
      role: "replan",
      task_id: taskId,
      attempt_id: attempt.id,
      attempt_fence: attempt.fence,
    });
    assert.ok(
      brief.includes(recorded.state.reviews.unresolved_plan_blockers[0]),
    );
    fs.writeFileSync(
      path.join(task.directory, "plan.md"),
      "# Plan\n\nPreserve selected filters while correcting the consumer.\n",
    );
    cli("complete-attempt", ["--request-json", "-"], {
      attempt_id: attempt.id,
      attempt_fence: attempt.fence,
    });
    cli("finish-correction", ["--kind", "replan"]);
    resume("invoke_review");
    refusePlanning();
    assert.equal(cli("consume-review", ["--kind", "plan"]).ordinal, 3);
    resume("invoke_consumed_review");
    const reviewAttempt = cli("claim-attempt", ["--request-json", "-"], {
      role: "plan_review",
      provider: "claude",
      access: "read",
    }).attempt;
    cli("record-review-result", ["--request-json", "-"], {
      kind: "plan",
      ordinal: 3,
      attempt_id: reviewAttempt.id,
      attempt_fence: reviewAttempt.fence,
      response: JSON.stringify({ verdict: "pass", findings: [] }),
    });
    resume("adjudicate_review");
    refusePlanning();
    cli("adjudicate-review", ["--request-json", "-"], {
      kind: "plan",
      ordinal: 3,
      input_scope: "Revised plan preserves selected filters",
      blockers: [],
    });
    resume("finalize_planning");
    const final = cli("transition", [
      "--from",
      "scoped",
      "--to",
      "planned",
    ]).state;
    resume("await_approval");
    assert.equal(final.reviews.replan.used, before.reviews.replan.used + 1);
    assert.equal(
      final.reviews.plan_review.used,
      before.reviews.plan_review.used + 1,
    );
    for (const budget of ["code_review", "repair", "provider_retry"])
      assert.deepEqual(final.reviews[budget], before.reviews[budget]);
    for (const field of ["task_id", "workspace", "revision_epochs"])
      assert.deepEqual(final[field], before[field]);
    assert.deepEqual(final.reviews.unresolved_plan_blockers, []);
    assert.equal(fs.readFileSync(recorded.artifact, "utf8"), evidenceBytes);
    assert.equal(
      cli("transition", ["--from", "planned", "--to", "executing"]).state
        .status,
      "executing",
    );
  });

  test("refuses malformed or unavailable approval-gate requests without changing evidence or state", () => {
    const { root, task, options } = approvalTask("plan-change-refusals");
    const request = {
      source: "user",
      kind: "replan",
      feedback: "Preserve filters",
    };
    const reject = (input, code) => {
      const before = fs.readFileSync(path.join(task.directory, "state.json"));
      const files = fs.readdirSync(path.join(task.directory, "reviews"));
      const evidence = files.map((name) =>
        fs.readFileSync(path.join(task.directory, "reviews", name)),
      );
      assert.throws(
        () => recordCorrectionFailure({ ...options, request: input }),
        { code },
      );
      assert.deepEqual(
        fs.readFileSync(path.join(task.directory, "state.json")),
        before,
      );
      assert.deepEqual(
        fs.readdirSync(path.join(task.directory, "reviews")),
        files,
      );
      assert.deepEqual(
        files.map((name) =>
          fs.readFileSync(path.join(task.directory, "reviews", name)),
        ),
        evidence,
      );
    };
    for (const malformed of [
      { ...request, extra: true },
      { ...request, kind: "repair" },
      { ...request, source: "verification" },
      ...["", "  ", "line\nline", "line\rline", "x".repeat(251)].map(
        (feedback) => ({ ...request, feedback }),
      ),
    ])
      reject(malformed, "INVALID_CORRECTION_FAILURE");
    const attempt = claimAttempt({
      ...options,
      role: "research",
      provider: "codex",
      access: "read",
    }).attempt;
    reject(request, "ATTEMPT_ACTIVE");
    completeAttempt({
      ...options,
      attemptId: attempt.id,
      fence: attempt.fence,
    });
    // The code-only user variant must not implicitly become a plan change.
    reject(
      { source: "user", feedback: "Preserve filters" },
      "CORRECTION_FAILURE_NOT_AVAILABLE",
    );
    for (const [expectedStatus, nextStatus] of [
      ["planned", "executing"],
      ["executing", "verifying"],
    ]) {
      transitionTask({ ...options, expectedStatus, nextStatus });
      reject(request, "CORRECTION_FAILURE_NOT_AVAILABLE");
    }
    const direct = createBoundTask(root, "direct-plan-change");
    const directBefore = fs.readFileSync(
      path.join(direct.directory, "state.json"),
    );
    assert.throws(
      () =>
        recordCorrectionFailure({
          cwd: root,
          taskId: "direct-plan-change",
          request,
        }),
      { code: "CORRECTION_FAILURE_NOT_AVAILABLE" },
    );
    assert.deepEqual(
      fs.readFileSync(path.join(direct.directory, "state.json")),
      directBefore,
    );
    assert.deepEqual(
      fs.readdirSync(path.join(direct.directory, "reviews")),
      [],
    );
    const evidenceTaskId = "evidence-plan-change";
    const evidenceOptions = { cwd: root, taskId: evidenceTaskId };
    const evidenceTask = createBoundTask(root, evidenceTaskId, {
      contract: true,
      routing: {
        contract_action: "consume",
        contract_source_id: "fixture-contract",
        direct_path: "contract_aware",
      },
    });
    beginContractEvidence(evidenceOptions);
    promoteToManaged(evidenceOptions);
    fs.writeFileSync(
      path.join(evidenceTask.directory, "plan.md"),
      "# Plan\n\nVerify the consumer.\n",
    );
    approveReview(root, evidenceTaskId, "plan");
    transitionTask({
      ...evidenceOptions,
      expectedStatus: "scoped",
      nextStatus: "planned",
    });
    const evidenceBefore = fs.readFileSync(
      path.join(evidenceTask.directory, "state.json"),
    );
    const evidenceFiles = fs.readdirSync(
      path.join(evidenceTask.directory, "reviews"),
    );
    assert.throws(
      () => recordCorrectionFailure({ ...evidenceOptions, request }),
      { code: "ATTEMPT_ACTIVE" },
    );
    assert.deepEqual(
      fs.readFileSync(path.join(evidenceTask.directory, "state.json")),
      evidenceBefore,
    );
    assert.deepEqual(
      fs.readdirSync(path.join(evidenceTask.directory, "reviews")),
      evidenceFiles,
    );
    const scoped = approvalTask("scoped-plan-change");
    recordCorrectionFailure({ ...scoped.options, request });
    const scopedBefore = fs.readFileSync(
      path.join(scoped.task.directory, "state.json"),
    );
    const files = fs.readdirSync(path.join(scoped.task.directory, "reviews"));
    assert.throws(
      () => recordCorrectionFailure({ ...scoped.options, request }),
      { code: "CORRECTION_FAILURE_NOT_AVAILABLE" },
    );
    assert.deepEqual(
      fs.readFileSync(path.join(scoped.task.directory, "state.json")),
      scopedBefore,
    );
    assert.deepEqual(
      fs.readdirSync(path.join(scoped.task.directory, "reviews")),
      files,
    );
  });

  for (const budget of ["replan", "plan_review"]) {
    test(`retains spent ${budget} on an approval-gate change until an explicit matching raise`, () => {
      const { options } = approvalTask(
        `plan-change-${budget.replaceAll("_", "-")}`,
        {
          priorReplans: budget === "replan" ? 3 : 2,
          reviewLimits: {
            plan_review: budget === "replan" ? 5 : 3,
            replan: 3,
            code_review: 3,
            repair: 3,
            provider_retry: 3,
          },
        },
      );
      const before = readTask(options).state.reviews;
      const recorded = recordCorrectionFailure({
        ...options,
        request: {
          source: "user",
          kind: "replan",
          feedback: "Preserve selected filters",
        },
      });
      assert.deepEqual(recorded.state.reviews[budget], before[budget]);
      const exhausted = beginCorrection({ ...options, kind: "replan" });
      assert.equal(exhausted.exhausted, true);
      assert.equal(exhausted.state.workflow_blocker.budget, budget);
      assert.equal(
        deriveTaskResume(options).directive.action,
        "await_limit_override",
      );
      assert.throws(
        () =>
          raiseReviewLimit({
            ...options,
            budget: "repair",
            limit: 4,
            reason: "Wrong budget",
          }),
        { code: "REVIEW_LIMIT_OVERRIDE_NOT_APPLICABLE" },
      );
      raiseReviewLimit({
        ...options,
        budget,
        limit: before[budget].limit + 1,
        reason: "User authorizes the revised plan cycle",
      });
      assert.equal(
        deriveTaskResume(options).directive.action,
        "begin_correction_or_block",
      );
      const correction = beginCorrection({ ...options, kind: "replan" });
      assert.equal(correction.ordinal, before.replan.used + 1);
      assert.equal(
        correction.state.reviews.minimum_adjudication.plan,
        before.plan_review.used + 1,
      );
      assert.deepEqual(
        correction.state.reviews.unresolved_plan_blockers,
        recorded.state.reviews.unresolved_plan_blockers,
      );
    });
  }

  test("recovers exhausted review and repair budgets without editing state", () => {
    const root = createRepository();
    roots.push(root);
    const taskId = "exhausted-verification";
    const options = { cwd: root, taskId };
    const task = managedVerifyingTask(root, taskId);
    const repair = () => beginCorrection({ ...options, kind: "repair" });
    const finishRepair = () => {
      captureRepairAnchor(options);
      fs.appendFileSync(
        path.join(root, "consumer.js"),
        "// Correct the reviewed case.\n",
      );
      finishCorrection({ ...options, kind: "repair" });
    };
    for (const ordinal of [1, 2, 3]) {
      approveReview(root, taskId, "code", [`Consumer fails case ${ordinal}`]);
      if (ordinal < 3) {
        repair();
        finishRepair();
      }
    }
    assert.equal(repair().state.workflow_blocker.budget, "code_review");
    raiseReviewLimit({
      ...options,
      budget: "code_review",
      limit: 5,
      reason: "User authorizes two more reviews to correct the consumer",
    });
    assert.equal(repair().ordinal, 3);
    finishRepair();
    approveReview(root, taskId, "code");
    approveReview(root, taskId, "code");
    const epoch = failedVerification(root, taskId);
    assert.throws(() => finishVerification(options), {
      code: "VERIFICATION_FAILED",
    });
    const before = readTask(options).state;
    assert.deepEqual(before.reviews.code_review, { used: 5, limit: 5 });
    assert.deepEqual(before.reviews.repair, { used: 3, limit: 3 });
    assert.deepEqual(before.reviews.unresolved_code_blockers, []);
    const statePath = path.join(task.directory, "state.json");
    const stateBytes = fs.readFileSync(statePath, "utf8");
    assert.throws(
      () => consumeReview({ ...options, kind: "code" }),
      (error) => {
        assert.equal(error.code, "REVIEW_LIMIT_REACHED");
        assert.match(error.message, /record-correction-failure/);
        assert.match(error.message, /begin-correction --kind repair/);
        assert.match(error.message, /raise-review-limit/);
        return true;
      },
    );
    assert.equal(fs.readFileSync(statePath, "utf8"), stateBytes);
    const reviews = path.join(task.directory, "reviews");
    const oldArtifacts = Object.fromEntries(
      fs
        .readdirSync(reviews)
        .map((name) => [
          name,
          fs.readFileSync(path.join(reviews, name), "utf8"),
        ]),
    );
    const cli = spawnSync(
      process.execPath,
      [
        KERNEL,
        "record-correction-failure",
        "--id",
        taskId,
        "--request-json",
        "-",
      ],
      {
        cwd: root,
        encoding: "utf8",
        input: JSON.stringify(verificationFailureRequest(epoch)),
      },
    );
    assert.equal(cli.status, 0, cli.stderr);
    const recorded = JSON.parse(cli.stdout);
    const expected = structuredClone(before);
    expected.reviews.unresolved_code_blockers =
      recorded.state.reviews.unresolved_code_blockers;
    expected.revision = recorded.state.revision;
    expected.updated_at = recorded.state.updated_at;
    assert.deepEqual(recorded.state, expected);
    assert.equal(recorded.state.reviews.unresolved_code_blockers.length, 1);
    for (const [name, bytes] of Object.entries(oldArtifacts))
      assert.equal(fs.readFileSync(path.join(reviews, name), "utf8"), bytes);
    const evidenceBytes = fs.readFileSync(recorded.artifact, "utf8");
    assert.deepEqual(JSON.parse(evidenceBytes).verification_epoch, epoch);
    const exhaustedRepair = repair();
    assert.equal(exhaustedRepair.exhausted, true);
    assert.equal(exhaustedRepair.state.workflow_blocker.budget, "repair");
    assert.deepEqual(exhaustedRepair.state.verification.current, epoch);
    raiseReviewLimit({
      ...options,
      budget: "repair",
      limit: 4,
      reason: "User authorizes correcting the verified acceptance defect",
    });
    const exhaustedReview = repair();
    assert.equal(exhaustedReview.exhausted, true);
    assert.equal(exhaustedReview.state.workflow_blocker.budget, "code_review");
    raiseReviewLimit({
      ...options,
      budget: "code_review",
      limit: 6,
      reason: "User authorizes reviewing that correction",
    });
    const consumed = repair();
    assert.equal(consumed.exhausted, false);
    assert.equal(consumed.ordinal, 4);
    assert.equal(consumed.state.status, "executing");
    assert.deepEqual(consumed.state.reviews.code_review, { used: 5, limit: 6 });
    assert.deepEqual(consumed.state.reviews.repair, { used: 4, limit: 4 });
    assert.equal(consumed.state.verification.current, null);
    for (const key of ["plan_review", "replan", "provider_retry"])
      assert.deepEqual(
        consumed.state.reviews.overrides[key],
        before.reviews.overrides[key],
      );
    assert.equal(consumed.state.reviews.overrides.repair.limit, 4);
    assert.equal(consumed.state.reviews.overrides.code_review.limit, 6);
    finishRepair();
    approveReview(root, taskId, "code");
    beginVerification({
      ...options,
      checks: [
        {
          id: "corrected-acceptance",
          command: [process.execPath, "-e", "process.exit(0)"],
          protects: "Corrected consumer behavior",
        },
      ],
    });
    runVerificationCheck({ ...options, checkId: "corrected-acceptance" });
    assert.deepEqual(
      readTask(options).state.reviews.unresolved_code_blockers,
      [],
    );
    assert.equal(fs.readFileSync(recorded.artifact, "utf8"), evidenceBytes);
  });

  test("records verification failures with budget remaining and preserves retry identity", () => {
    const root = createRepository();
    roots.push(root);
    const taskId = "remaining-budget";
    const options = { cwd: root, taskId };
    const task = managedVerifyingTask(root, taskId);
    approveReview(root, taskId, "code");
    const epoch = failedVerification(root, taskId);
    const request = verificationFailureRequest(epoch);
    const initialState = fs.readFileSync(
      path.join(task.directory, "state.json"),
      "utf8",
    );
    assert.throws(
      () =>
        recordCorrectionFailure({
          ...options,
          request,
          now: () => {
            throw new Error("Interrupted before persistence");
          },
        }),
      /Interrupted before persistence/,
    );
    assert.equal(
      fs.readFileSync(path.join(task.directory, "state.json"), "utf8"),
      initialState,
    );
    assert.deepEqual(
      readTask(options).state.reviews.unresolved_code_blockers,
      [],
    );
    const recorded = recordCorrectionFailure({ ...options, request });
    assert.equal(
      fs
        .readdirSync(path.join(task.directory, "reviews"))
        .filter((name) => name.startsWith("correction-failure-")).length,
      1,
    );
    const bytes = fs.readFileSync(
      path.join(task.directory, "state.json"),
      "utf8",
    );
    const retry = recordCorrectionFailure({ ...options, request });
    assert.equal(retry.artifact, recorded.artifact);
    assert.equal(
      fs.readFileSync(path.join(task.directory, "state.json"), "utf8"),
      bytes,
    );
    const second = recordCorrectionFailure({
      ...options,
      request: { source: "user", feedback: "Preserve export filters" },
    });
    assert.deepEqual(
      second.state.reviews.unresolved_code_blockers.slice(0, 1),
      recorded.state.reviews.unresolved_code_blockers,
    );
    assert.deepEqual(
      JSON.parse(fs.readFileSync(second.artifact)).verification_epoch,
      epoch,
    );
    const repair = beginCorrection({ ...options, kind: "repair" });
    assert.equal(repair.ordinal, 1);
    assert.equal(repair.state.reviews.minimum_adjudication.code, 2);
    assert.equal(repair.state.reviews.code_review.limit, 3);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(recorded.artifact)).verification_epoch,
      epoch,
    );
  });

  test("records an explicit user correction without inventing failed verification", () => {
    const root = createRepository();
    roots.push(root);
    const taskId = "user-correction";
    const options = { cwd: root, taskId };
    managedVerifyingTask(root, taskId);
    approveReview(root, taskId, "code");
    const recorded = recordCorrectionFailure({
      ...options,
      request: {
        source: "user",
        feedback: "Keep selected filters when exporting",
      },
    });
    const evidence = JSON.parse(fs.readFileSync(recorded.artifact));
    assert.equal(evidence.source, "user");
    assert.equal(evidence.verification_epoch, null);
    assert.equal(recorded.state.verification.current, null);
    assert.equal(beginCorrection({ ...options, kind: "repair" }).ordinal, 1);
  });

  test("binds failure requests to current failed outcomes and refuses unknown CLI fields", () => {
    const root = createRepository();
    roots.push(root);
    const taskId = "verification-binding";
    const options = { cwd: root, taskId };
    const task = managedVerifyingTask(root, taskId);
    approveReview(root, taskId, "code");
    const reject = (request, code) => {
      const before = fs.readFileSync(
        path.join(task.directory, "state.json"),
        "utf8",
      );
      const files = fs.readdirSync(path.join(task.directory, "reviews"));
      assert.throws(() => recordCorrectionFailure({ ...options, request }), {
        code,
      });
      assert.equal(
        fs.readFileSync(path.join(task.directory, "state.json"), "utf8"),
        before,
      );
      assert.deepEqual(
        fs.readdirSync(path.join(task.directory, "reviews")),
        files,
      );
    };
    const request = verificationFailureRequest({
      id: "00000000-0000-4000-8000-000000000000",
    });
    reject(request, "CORRECTION_VERIFICATION_MISMATCH");
    const passed = beginVerification({
      ...options,
      checks: [
        {
          id: "success",
          command: [process.execPath, "-e", "process.exit(0)"],
          protects: "Successful check",
        },
      ],
    });
    runVerificationCheck({ ...options, checkId: "success" });
    reject(
      {
        ...request,
        verification_epoch_id: passed.state.verification.current.id,
      },
      "CORRECTION_VERIFICATION_MISMATCH",
    );
    const epoch = failedVerification(root, taskId, [
      {
        id: "pending",
        command: [process.execPath, "-e", "process.exit(0)"],
        protects: "Another unaccounted behavior",
      },
    ]);
    reject(request, "CORRECTION_VERIFICATION_MISMATCH");
    reject(
      { ...verificationFailureRequest(epoch), failed_check_ids: ["different"] },
      "CORRECTION_VERIFICATION_MISMATCH",
    );
    reject(
      {
        ...verificationFailureRequest(epoch),
        failed_check_ids: [
          "bounded-semantic-acceptance",
          "bounded-semantic-acceptance",
        ],
      },
      "INVALID_CORRECTION_FAILURE",
    );
    const before = fs.readFileSync(
      path.join(task.directory, "state.json"),
      "utf8",
    );
    const cli = spawnSync(
      process.execPath,
      [
        KERNEL,
        "record-correction-failure",
        "--id",
        taskId,
        "--request-json",
        "-",
      ],
      {
        cwd: root,
        encoding: "utf8",
        input: JSON.stringify({
          ...verificationFailureRequest(epoch),
          unknown: true,
        }),
      },
    );
    assert.notEqual(cli.status, 0);
    assert.match(cli.stderr, /INVALID_CORRECTION_FAILURE/);
    assert.equal(
      fs.readFileSync(path.join(task.directory, "state.json"), "utf8"),
      before,
    );
    // A verified failure may be recorded before unrelated checks are accounted.
    const recorded = recordCorrectionFailure({
      ...options,
      request: verificationFailureRequest(epoch),
    });
    assert.deepEqual(recorded.state.verification.current, epoch);
    assert.equal(
      recorded.state.verification.current.outcomes.pending,
      undefined,
    );
  });

  test("resume routes fully accounted Managed failures without losing review precedence", () => {
    const root = createRepository();
    roots.push(root);
    const taskId = "failed-resume";
    const options = { cwd: root, taskId };
    const task = managedVerifyingTask(root, taskId);
    approveReview(root, taskId, "code");
    const epoch = failedVerification(root, taskId, [
      {
        id: "other-check",
        command: [process.execPath, "-e", "process.exit(0)"],
        protects: "Other independent behavior",
      },
    ]);
    const action = () => deriveTaskResume(options).directive.action;
    assert.equal(action(), "account_verification_checks");
    runVerificationCheck({ ...options, checkId: "other-check" });
    const before = fs.readFileSync(
      path.join(task.directory, "state.json"),
      "utf8",
    );
    assert.deepEqual(deriveTaskResume(options).directive, {
      boundary: "verification",
      action: "record_verified_failure_or_obtain_user_decision",
      verification_epoch_id: epoch.id,
      failed_check_ids: ["bounded-semantic-acceptance"],
    });
    assert.equal(
      fs.readFileSync(path.join(task.directory, "state.json"), "utf8"),
      before,
    );
    consumeReview({ ...options, kind: "code" });
    assert.equal(action(), "invoke_consumed_review");
    captureReviewScope(options);
    const attempt = claimAttempt({
      ...options,
      role: "code_review",
      provider: "claude",
      access: "read",
    }).attempt;
    assert.equal(action(), "resume_active_attempt");
    recordReviewProviderResult({
      ...options,
      kind: "code",
      ordinal: 2,
      attemptId: attempt.id,
      fence: attempt.fence,
      response: JSON.stringify({ verdict: "approved", findings: [] }),
    });
    assert.equal(action(), "adjudicate_review");
    recordReviewAdjudication({
      ...options,
      kind: "code",
      ordinal: 2,
      inputScope: "Consumer correction",
      blockers: ["Verified consumer failure"],
    });
    assert.equal(action(), "begin_correction_or_block");
    beginCorrection({ ...options, kind: "repair" });
    captureRepairAnchor(options);
    fs.appendFileSync(path.join(root, "consumer.js"), "// Fix consumer\n");
    finishCorrection({ ...options, kind: "repair" });
    const repairedRun = failedVerification(root, taskId);
    assert.equal(action(), "invoke_review");
    approveReview(root, taskId, "code");
    assert.equal(action(), "record_verified_failure_or_obtain_user_decision");
    const repaired = readTask(options).state.reviews;
    assert.notEqual(
      repaired.latest_repair_anchor.tree,
      repaired.latest_approved_scope.final_tree,
    );
    const restarted = verificationCli(
      options,
      "restart-verification",
      restartRequest(repairedRun),
    );
    assert.equal(restarted.status, 0, restarted.stderr);
    const recovered = JSON.parse(restarted.stdout);
    assert.equal(
      recovered.verification.source_tree,
      repaired.latest_approved_scope.final_tree,
    );
    assert.deepEqual(recovered.state.reviews, repaired);
    runVerificationCheck({ ...options, checkId: "passing" });
    assert.equal(action(), "complete_result");

    const directId = "direct-failed-resume";
    const direct = createBoundTask(root, directId);
    fs.writeFileSync(
      path.join(direct.directory, "task.md"),
      fs.readFileSync(path.join(task.directory, "task.md")),
    );
    transitionTask({
      cwd: root,
      taskId: directId,
      expectedStatus: "scoped",
      nextStatus: "executing",
    });
    transitionTask({
      cwd: root,
      taskId: directId,
      expectedStatus: "executing",
      nextStatus: "verifying",
    });
    failedVerification(root, directId);
    assert.equal(
      deriveTaskResume({ cwd: root, taskId: directId }).directive.action,
      "resolve_direct_verification_failure",
    );
  });

  function directVerifyingTask(taskId, value = 2) {
    const cwd = createRepository();
    roots.push(cwd);
    const { directory } = createBoundTask(cwd, taskId);
    fs.writeFileSync(
      path.join(directory, "task.md"),
      "# Consumer\n\n## Goal\n\nUpdate the consumer.\n\n## Acceptance criteria\n\n- Return 2.\n\n## Non-goals\n\n- Delivery.\n\n## Test intent\n\n- Check the returned value.\n",
    );
    const options = { cwd, taskId };
    transitionTask({
      ...options,
      expectedStatus: "scoped",
      nextStatus: "executing",
    });
    fs.writeFileSync(
      path.join(cwd, "consumer.js"),
      `module.exports = ${value};\n`,
    );
    transitionTask({
      ...options,
      expectedStatus: "executing",
      nextStatus: "verifying",
    });
    return { ...options, directory };
  }

  test("Direct failure precedes result completion and restarts with fresh outcomes through ready", () => {
    const options = directVerifyingTask("direct-restart");
    const { checks } = restartRequest(null);
    failedVerification(options.cwd, options.taskId, checks);
    const { state: before } = runVerificationCheck({
      ...options,
      checkId: "passing",
    });
    const failed = before.verification.current;
    const directive = {
      boundary: "verification",
      action: "resolve_direct_verification_failure",
      verification_epoch_id: failed.id,
      failed_check_ids: ["bounded-semantic-acceptance"],
    };
    assert.deepEqual(deriveTaskResume(options).directive, directive);
    fs.writeFileSync(
      path.join(options.directory, "result.md"),
      "# Result\n\nUpdated the consumer.\n",
    );
    assert.deepEqual(deriveTaskResume(options).directive, directive);
    const request = restartRequest(failed);
    const result = verificationCli(options, "restart-verification", request);
    assert.equal(result.status, 0, result.stderr);
    const { state, verification, artifact } = JSON.parse(result.stdout);
    assert.deepEqual(state.reviews, before.reviews);
    assert.deepEqual(state.direct_review, before.direct_review);
    assert.notEqual(verification.id, failed.id);
    assert.equal(verification.source_tree, failed.source_tree);
    assert.deepEqual(verification.outcomes, {});
    const content = fs.readFileSync(artifact, "utf8");
    const digest = crypto.createHash("sha256").update(content).digest("hex");
    assert.equal(
      verification.restart_evidence,
      `reviews/verification-restart-${digest}.json`,
    );
    const evidence = JSON.parse(content);
    assert.equal(evidence.reason, request.reason);
    assert.deepEqual(evidence.superseded_verification, failed);
    assert.deepEqual(evidence.superseded_corrections, []);
    assert.deepEqual(evidence.pending_check_ids, []);
    assert.equal(evidence.approved_scope, null);
    assert.equal(evidence.repair_anchor, undefined);
    assert.equal(evidence.new_verification_epoch_id, verification.id);
    assert.deepEqual(evidence.new_verification_checks, verification.checks);
    assert.throws(() => finishVerification(options), {
      code: "VERIFICATION_INCOMPLETE",
    });
    runVerificationCheck({ ...options, checkId: "passing" });
    assert.equal(finishVerification(options).state.status, "ready");
  });

  test("Direct restart refuses incomplete, passing, mismatched, drifted or review-pending runs without writes", () => {
    const options = directVerifyingTask("direct-restart-refusal");
    const reviews = path.join(options.directory, "reviews");
    const refuse = (request, diagnostic) => {
      const before = readTask(options).state;
      const files = fs.readdirSync(reviews);
      const result = verificationCli(options, "restart-verification", request);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, diagnostic);
      assert.deepEqual(readTask(options).state, before);
      assert.deepEqual(fs.readdirSync(reviews), files);
    };
    const { checks } = restartRequest(null);
    beginVerification({ ...options, checks });
    const passed = runVerificationCheck({ ...options, checkId: "passing" });
    refuse(
      restartRequest(passed.state.verification.current),
      /VERIFICATION_RESTART_NOT_AVAILABLE/,
    );
    const partial = failedVerification(options.cwd, options.taskId, checks);
    assert.equal(
      deriveTaskResume(options).directive.action,
      "account_verification_checks",
    );
    refuse(restartRequest(partial), /VERIFICATION_RESTART_NOT_AVAILABLE/);
    const { state } = runVerificationCheck({ ...options, checkId: "passing" });
    const failed = state.verification.current;
    const request = restartRequest(failed);
    refuse(
      {
        ...request,
        current_verification: {
          ...request.current_verification,
          failed_check_ids: [],
        },
      },
      /VERIFICATION_RESTART_RUN_MISMATCH/,
    );
    refuse(
      { ...request, superseded_correction_digests: ["a".repeat(64)] },
      /VERIFICATION_RESTART_CORRECTION_MISMATCH/,
    );
    const file = path.join(options.cwd, "consumer.js");
    fs.writeFileSync(file, "module.exports = 3;\n");
    refuse(request, /VERIFICATION_RESTART_SOURCE_UNPROVEN/);
    fs.writeFileSync(file, "module.exports = 2;\n");
    beginDirectReview(options);
    assert.equal(
      deriveTaskResume(options).directive.action,
      "invoke_direct_review",
    );
    refuse(request, /VERIFICATION_RESTART_NOT_AVAILABLE/);
  });

  test("plain Direct begin replaces a failed restarted run without claiming its decision", () => {
    const options = directVerifyingTask("direct-refreeze", 3);
    const failed = failedVerification(options.cwd, options.taskId);
    const result = verificationCli(
      options,
      "restart-verification",
      restartRequest(failed),
    );
    assert.equal(result.status, 0, result.stderr);
    const { state, outcome } = runVerificationCheck({
      ...options,
      checkId: "passing",
    });
    assert.equal(outcome.status, "failed");
    assert.ok(state.verification.current.restart_evidence);
    const { verification } = beginVerification({
      ...options,
      checks: [{ ...restartRequest(null).checks[0], id: "consumer-value" }],
    });
    assert.notEqual(verification.id, state.verification.current.id);
    assert.equal(Object.hasOwn(verification, "restart_evidence"), false);
  });

  test("Direct source correction invalidates the run and verifies the edit inline", () => {
    const options = directVerifyingTask("direct-source-fix", 3);
    const { checks } = restartRequest(null);
    beginVerification({ ...options, checks });
    const { state, outcome } = runVerificationCheck({
      ...options,
      checkId: "passing",
    });
    assert.equal(outcome.status, "failed");
    assert.throws(
      () =>
        recordCorrectionFailure({
          ...options,
          request: { source: "user", feedback: "Correct the consumer value." },
        }),
      { code: "CORRECTION_FAILURE_NOT_AVAILABLE" },
    );
    const executing = transitionTask({
      ...options,
      expectedStatus: "verifying",
      nextStatus: "executing",
    });
    assert.equal(executing.state.verification.current, null);
    fs.writeFileSync(
      path.join(options.cwd, "consumer.js"),
      "module.exports = 2;\n",
    );
    transitionTask({
      ...options,
      expectedStatus: "executing",
      nextStatus: "verifying",
    });
    const { verification } = beginVerification({ ...options, checks });
    assert.notEqual(
      verification.source_tree,
      state.verification.current.source_tree,
    );
    assert.equal(
      runVerificationCheck({ ...options, checkId: "passing" }).outcome.status,
      "passed",
    );
  });

  test("restarts a failed Managed run before any repair and preserves its reviewed source", () => {
    const root = createRepository();
    roots.push(root);
    const options = { cwd: root, taskId: "early-verification-restart" };
    const task = managedVerifyingTask(root, options.taskId);
    approveReview(root, options.taskId, "code");
    const failed = failedVerification(root, options.taskId, [
      {
        id: "other-check",
        command: [process.execPath, "-e", "process.exit(0)"],
        protects: "Unrelated behavior.",
      },
    ]);
    const request = restartRequest(failed);
    const before = readTask(options).state;
    const bare = verificationCli(options, "begin-verification", {
      checks: request.checks,
    });
    assert.notEqual(bare.status, 0);
    assert.match(bare.stderr, /MANAGED_VERIFICATION_RESTART_REQUIRED/);
    const unauthorized = verificationCli(options, "restart-verification", {
      ...request,
      reason: "",
    });
    assert.notEqual(unauthorized.status, 0);
    assert.match(unauthorized.stderr, /INVALID_VERIFICATION_RESTART/);
    assert.deepEqual(readTask(options).state, before);

    const restarted = verificationCli(options, "restart-verification", request);
    assert.equal(restarted.status, 0, restarted.stderr);
    const { verification, state, artifact } = JSON.parse(restarted.stdout);
    assert.deepEqual(state.reviews, before.reviews);
    const evidence = JSON.parse(fs.readFileSync(artifact, "utf8"));
    assert.equal(evidence.reason, request.reason);
    assert.deepEqual(evidence.superseded_verification, failed);
    assert.deepEqual(evidence.pending_check_ids, ["other-check"]);
    assert.equal(evidence.new_verification_epoch_id, verification.id);
    assert.deepEqual(verification.outcomes, {});

    const refrozen = beginVerification({
      ...options,
      checks: request.checks.map((check) => ({
        ...check,
        protects: ` ${check.protects} `,
      })),
    }).verification;
    assert.equal(refrozen.restart_evidence, verification.restart_evidence);
    const substituted = verificationCli(options, "begin-verification", {
      checks: [
        { ...request.checks[0], command: [process.execPath, "-e", "0"] },
      ],
    });
    assert.notEqual(substituted.status, 0);
    assert.match(substituted.stderr, /VERIFICATION_RESTART_CHECKS_MISMATCH/);
    assert.deepEqual(readTask(options).state.verification.current, refrozen);
    assert.deepEqual(evidence.new_verification_checks, refrozen.checks);

    const consumer = path.join(root, "consumer.js");
    fs.writeFileSync(consumer, "module.exports = 3;\n");
    assert.throws(() => beginVerification({ ...options, checks: request.checks }), {
      code: "VERIFICATION_SOURCE_DRIFT",
    });
    assert.deepEqual(readTask(options).state.verification.current, refrozen);
    fs.writeFileSync(consumer, "module.exports = 2;\n");
    assert.equal(
      runVerificationCheck({ ...options, checkId: "passing" }).outcome.status,
      "passed",
    );
    fs.writeFileSync(
      path.join(task.directory, "result.md"),
      "# Result\n\nVerified.\n",
    );
    assert.equal(finishVerification(options).state.status, "ready");
  });

  test("restarts failed verification after a delivered task's real repair is approved", () => {
    const root = createRepository();
    roots.push(root);
    const options = { cwd: root, taskId: "reopened-verification-restart" };
    const task = managedVerifyingTask(root, options.taskId);
    approveReview(root, options.taskId, "code");
    const { checks } = restartRequest(null);
    beginVerification({ ...options, checks });
    runVerificationCheck({ ...options, checkId: "passing" });
    fs.writeFileSync(
      path.join(task.directory, "result.md"),
      "# Result\n\nVerified.\n",
    );
    assert.equal(finishVerification(options).state.status, "ready");
    recordUat({
      ...options,
      outcome: "passed",
      evidence: "Initial behavior accepted.",
    });
    authorizeHandoff({
      ...options,
      authorized: true,
      summary: "Initial result accepted.",
    });
    deliverTask({ ...options, authorized: true, applicableActions: [] });

    const reopened = verificationCli(options, "reopen-managed", {
      source: "user",
      feedback: "The consumer must return 3 for the revised calculation.",
    });
    assert.equal(reopened.status, 0, reopened.stderr);
    const { anchor } = captureRepairAnchor(options);
    fs.writeFileSync(path.join(root, "consumer.js"), "module.exports = 3;\n");
    finishCorrection({ ...options, kind: "repair" });
    approveReview(root, options.taskId, "code");
    const failed = failedVerification(root, options.taskId);
    const before = readTask(options).state;
    assert.equal(before.revision_epochs.current.number, 2);
    assert.equal(before.reviews.plan_review.used, 0);
    assert.equal(before.reviews.minimum_adjudication.plan, 1);
    assert.notEqual(
      before.reviews.latest_approved_scope.final_tree,
      anchor.tree,
    );

    const request = restartRequest(failed);
    request.checks[0].command = [
      process.execPath,
      "-e",
      "if (require('./consumer') !== 3) process.exit(1)",
    ];
    const restarted = verificationCli(options, "restart-verification", request);
    assert.equal(restarted.status, 0, restarted.stderr);
    const { state, verification } = JSON.parse(restarted.stdout);
    assert.deepEqual(state.reviews, before.reviews);
    assert.equal(
      verification.source_tree,
      before.reviews.latest_approved_scope.final_tree,
    );
    assert.equal(
      runVerificationCheck({ ...options, checkId: "passing" }).outcome.status,
      "passed",
    );
    assert.equal(finishVerification(options).state.status, "ready");
  });

  for (const shape of [
    "invalidated run",
    "unlaunched review claim",
    "newer live run",
    "dirty anchor",
  ]) {
    test(`recovers only reviewed source after EMPTY_REVIEW_SCOPE with ${shape}`, () => {
      const root = createRepository();
      roots.push(root);
      const options = {
        cwd: root,
        taskId: "post-repair-verification-restart",
      };
      const task = managedVerifyingTask(root, options.taskId);
      approveReview(root, options.taskId, "code");
      const pendingCheck = (id) => ({
        id,
        command: [process.execPath, "-e", "process.exit(0)"],
        protects: "Unrelated behavior.",
      });
      failedVerification(root, options.taskId, [pendingCheck("old-pending")]);
      const first = recordCorrectionFailure({
        ...options,
        request: { source: "user", feedback: "The old check is not applicable." },
      });
      beginCorrection({ ...options, kind: "repair" });
      if (shape === "dirty anchor") {
        fs.appendFileSync(
          path.join(root, "consumer.js"),
          "// Work not included in the approval\n",
        );
      }
      const { anchor } = captureRepairAnchor(options);
      finishCorrection({ ...options, kind: "repair" });
      let live = null;
      const corrections = [first.artifact];
      if (shape === "newer live run") {
        beginVerification({
          ...options,
          checks: [
            {
              ...pendingCheck("new-failure"),
              command: [process.execPath, "-e", "process.exit(1)"],
              protects: "An incorrectly chosen check.",
            },
            pendingCheck("new-pending"),
          ],
        });
        live = runVerificationCheck({
          ...options,
          checkId: "new-failure",
        }).state.verification.current;
        corrections.push(
          recordCorrectionFailure({
            ...options,
            request: {
              source: "user",
              feedback: "The newer failing check is also out of scope.",
            },
          }).artifact,
        );
      }
      const { ordinal } = consumeReview({ ...options, kind: "code" });
      assert.equal(ordinal, 2);
      const attempt = shape === "unlaunched review claim"
        ? claimAttempt({
            ...options,
            role: "code_review",
            provider: "claude",
            access: "read",
          }).attempt
        : null;
      assert.throws(() => captureReviewScope(options), { code: "EMPTY_REVIEW_SCOPE" });
      if (attempt) {
        const claimed = readTask(options).state;
        const cancelled = verificationCli(options, "cancel-attempt", {
          attempt_id: attempt.id,
          attempt_fence: attempt.fence,
          reason: "EMPTY_REVIEW_SCOPE",
          confirmed_not_launched: true,
        });
        assert.equal(cancelled.status, 0, cancelled.stderr);
        const { state } = JSON.parse(cancelled.stdout);
        assert.equal(state.attempts.active, null);
        assert.deepEqual(state.reviews, claimed.reviews);
      }
      assert.equal(
        deriveTaskResume(options).directive.action,
        "invoke_consumed_review",
      );

      const before = readTask(options).state;
      const reviewsPath = path.join(task.directory, "reviews");
      const beforeFiles = fs.readdirSync(reviewsPath);
      const originalEvidence = corrections.map((file) =>
        fs.readFileSync(file, "utf8"),
      );
      const request = restartRequest(live, corrections);
      const refuse = (input, diagnostic) => {
        const result = verificationCli(options, "restart-verification", input);
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, diagnostic);
        assert.deepEqual(readTask(options).state, before);
        assert.deepEqual(fs.readdirSync(reviewsPath), beforeFiles);
      };
      if (shape === "dirty anchor") {
        assert.notEqual(
          anchor.tree,
          before.reviews.latest_approved_scope.final_tree,
        );
        refuse(request, /VERIFICATION_RESTART_SOURCE_UNPROVEN/);
        return;
      }
      if (live) {
        assert.notEqual(
          JSON.parse(originalEvidence[0]).verification_epoch.id,
          live.id,
        );
        refuse(
          {
            ...request,
            superseded_correction_digests:
              request.superseded_correction_digests.slice(0, 1),
          },
          /VERIFICATION_RESTART_CORRECTION_MISMATCH/,
        );
        refuse(
          { ...request, current_verification: null },
          /VERIFICATION_RESTART_RUN_MISMATCH/,
        );
        refuse(
          {
            ...request,
            current_verification: {
              ...request.current_verification,
              pending_check_ids: [],
            },
          },
          /VERIFICATION_RESTART_RUN_MISMATCH/,
        );
      }
      const result = verificationCli(options, "restart-verification", request);
      assert.equal(result.status, 0, result.stderr);
      const { state, verification, artifact } = JSON.parse(result.stdout);
      assert.equal(verification.number, before.verification.epoch_counter + 1);
      assert.deepEqual(verification.outcomes, {});
      assert.deepEqual(state.reviews, {
        ...before.reviews,
        unresolved_code_blockers: [],
        pending_adjudication: null,
        minimum_adjudication: { ...before.reviews.minimum_adjudication, code: 1 },
      });
      assert.deepEqual(state.revision_epochs, before.revision_epochs);
      assert.deepEqual(
        corrections.map((file) => fs.readFileSync(file, "utf8")),
        originalEvidence,
      );
      const evidence = JSON.parse(fs.readFileSync(artifact, "utf8"));
      assert.deepEqual(
        evidence.approved_scope,
        before.reviews.latest_approved_scope,
      );
      assert.deepEqual(evidence.repair_anchor, anchor);
      assert.deepEqual(
        evidence.retired_reservation,
        before.reviews.pending_adjudication,
      );
      assert.equal(evidence.prior_minimum_code_adjudication, 2);
      assert.deepEqual(
        evidence.superseded_corrections.map(({ sha256 }) => sha256),
        request.superseded_correction_digests,
      );
      assert.deepEqual(evidence.superseded_verification, live);
      assert.deepEqual(evidence.pending_check_ids, live ? ["new-pending"] : []);
      assert.equal(
        deriveTaskResume(options).directive.action,
        "account_verification_checks",
      );
      assert.equal(
        runVerificationCheck({ ...options, checkId: "passing" }).outcome.status,
        "passed",
      );
      fs.writeFileSync(
        path.join(task.directory, "result.md"),
        "# Result\n\nVerified.\n",
      );
      const finished = verificationCli(options, "finish-verification");
      assert.equal(finished.status, 0, finished.stderr);
      assert.equal(JSON.parse(finished.stdout).state.status, "ready");
    });
  }

  test("binds contract-aware Direct evidence before edits and rejects stale reuse", () => {
    const root = createRepository();
    roots.push(root);
    createBoundTask(root, "contract-consumer", {
      contract: true,
      routing: {
        contract_action: "consume",
        contract_source_id: "fixture-contract",
        direct_path: "contract_aware",
      },
    });
    assert.throws(
      () =>
        transitionTask({
          cwd: root,
          taskId: "contract-consumer",
          expectedStatus: "scoped",
          nextStatus: "executing",
        }),
      (error) => error.code === "CONTRACT_EVIDENCE_REQUIRED",
    );
    const producer = beginContractEvidence({
      cwd: root,
      taskId: "contract-consumer",
    }).producer_attempt;
    const receipt = recordContractEvidence({
      cwd: root,
      taskId: "contract-consumer",
      producerAttemptId: producer.id,
      producerAttemptFence: producer.fence,
    }).receipt;
    const consumed = consumeContractEvidence({
      cwd: root,
      taskId: "contract-consumer",
      receiptId: receipt.id,
    });
    assert.equal(consumed.receipt.facts.version, 1);
    assert.equal(consumed.consumption.consumer_type, "direct");
    transitionTask({
      cwd: root,
      taskId: "contract-consumer",
      expectedStatus: "scoped",
      nextStatus: "executing",
    });

    fs.writeFileSync(
      path.join(root, "contract.json"),
      '{"version":2,"name":"fixture"}\n',
    );
    assert.throws(
      () =>
        consumeContractEvidence({
          cwd: root,
          taskId: "contract-consumer",
          receiptId: receipt.id,
        }),
      (error) => error.code === "CONTRACT_EVIDENCE_STALE",
    );
  });

  test("requires attempt-bound receipt revalidation after promotion to Managed", () => {
    const root = createRepository();
    roots.push(root);
    createBoundTask(root, "promoted-consumer", {
      contract: true,
      routing: {
        contract_action: "consume",
        contract_source_id: "fixture-contract",
        direct_path: "contract_aware",
      },
    });
    const producer = beginContractEvidence({
      cwd: root,
      taskId: "promoted-consumer",
    }).producer_attempt;
    const receipt = recordContractEvidence({
      cwd: root,
      taskId: "promoted-consumer",
      producerAttemptId: producer.id,
      producerAttemptFence: producer.fence,
    }).receipt;
    consumeContractEvidence({
      cwd: root,
      taskId: "promoted-consumer",
      receiptId: receipt.id,
    });
    promoteToManaged({ cwd: root, taskId: "promoted-consumer" });
    const attempt = claimAttempt({
      cwd: root,
      taskId: "promoted-consumer",
      role: "planning",
      provider: "codex",
      access: "write",
    }).attempt;
    const request = {
      role: "planning",
      task_id: "promoted-consumer",
      attempt_id: attempt.id,
      attempt_fence: attempt.fence,
    };

    assert.doesNotMatch(
      buildContextPack({ cwd: root, request }),
      /Kernel-validated contract receipt facts for this consumer/,
    );
    consumeContractEvidence({
      cwd: root,
      taskId: "promoted-consumer",
      receiptId: receipt.id,
      attemptId: attempt.id,
      attemptFence: attempt.fence,
      role: attempt.role,
    });
    assert.match(
      buildContextPack({ cwd: root, request }),
      /Kernel-validated contract receipt facts for this consumer/,
    );
  });

  test("refuses missing state without rewriting it and distinguishes malformed routing", () => {
    const root = createRepository();
    roots.push(root);
    const taskId = "old-direct";
    const created = createBoundTask(root, taskId);
    const malformedPath = path.join(created.directory, "state.json");
    const malformed = created.state;
    const incomplete = structuredClone(malformed);
    delete incomplete.routing;
    const before = JSON.stringify(incomplete);
    fs.writeFileSync(malformedPath, before);
    assert.throws(() => readTask({ cwd: root, taskId }), {
      code: "UNSUPPORTED_TASK_STATE",
    });
    assert.equal(fs.readFileSync(malformedPath, "utf8"), before);

    malformed.routing = {
      contract_action: "consume",
      contract_source_id: null,
      direct_path: "contract_aware",
    };
    fs.writeFileSync(malformedPath, `${JSON.stringify(malformed, null, 2)}\n`);
    assert.throws(
      () => readTask({ cwd: root, taskId }),
      (error) => error.code === "INVALID_ROUTING_STATE",
    );
  });

  test("retains complete verbose verification streams and both diagnostic tails", () => {
    const root = createRepository();
    roots.push(root);
    const taskId = "verbose-verification";
    const options = { cwd: root, taskId };
    const task = managedVerifyingTask(root, taskId);
    const stdoutEnd =
      "\n  late failure: expected 2, received 1\nFinal summary: 1 failed\n \n";
    const stderrEnd =
      "\n  stderr diagnostic: café\nStderr summary: failed\n \n";
    const stdout = "x".repeat(17 * 1024 * 1024) + stdoutEnd;
    const stderr = "y".repeat(12_000) + stderrEnd;
    const command = [
      process.execPath,
      "-e",
      [
        "const fs = require('node:fs');",
        `fs.writeFileSync(1, 'x'.repeat(17 * 1024 * 1024) + ${JSON.stringify(stdoutEnd)});`,
        `fs.writeFileSync(2, 'y'.repeat(12000) + ${JSON.stringify(stderrEnd)});`,
        "process.exit(7);",
      ].join("\n"),
    ];
    beginVerification({
      ...options,
      checks: [{ id: "verbose", command, protects: "Late failure diagnosis" }],
    });
    runVerificationCheck({ ...options, checkId: "verbose" });
    const epoch = readTask(options).state.verification.current;
    const outcome = epoch.outcomes.verbose;
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.exit_code, 7);
    assert.equal(outcome.signal, null);
    assert.deepEqual(outcome.command, command);
    assert.equal(outcome.workspace, fs.realpathSync(root));
    assert.ok(outcome.evidence.length <= 8_000);
    assert.match(outcome.evidence, /\[stdout\]/);
    assert.match(outcome.evidence, /\[stderr\]/);
    assert.match(outcome.evidence, /\[\.\.\. truncated \.\.\.\]/);
    assert.ok(outcome.evidence.includes(stdoutEnd));
    assert.ok(outcome.evidence.endsWith(stderrEnd));
    assertOutputArtifacts(task.directory, epoch, "verbose", stdout, stderr);
    assert.throws(() => finishVerification(options), {
      code: "VERIFICATION_FAILED",
    });
  });

  test("records launch and signal failures with stream artifacts and diagnostics", () => {
    const root = createRepository();
    roots.push(root);
    const taskId = "execution-failures";
    const options = { cwd: root, taskId };
    const task = managedVerifyingTask(root, taskId);
    beginVerification({
      ...options,
      checks: [
        {
          id: "missing",
          command: [path.join(root, "missing-executable")],
          protects: "Launch failure diagnosis",
        },
        {
          id: "signal",
          command: [
            process.execPath,
            "-e",
            "require('node:fs').writeFileSync(1, 'Before signal\\n'); process.kill(process.pid, 'SIGTERM');",
          ],
          protects: "Signal termination diagnosis",
        },
        {
          id: "timeout",
          command: [
            process.execPath,
            "-e",
            "const fs = require('node:fs'); fs.writeFileSync(1, 'x'.repeat(12000) + 'Timeout stdout tail'); fs.writeFileSync(2, 'Short diagnostic'); setInterval(() => {}, 1000);",
          ],
          protects: "Timeout diagnosis with both output streams",
        },
      ],
    });
    runVerificationCheck({ ...options, checkId: "missing" });
    runVerificationCheck({ ...options, checkId: "signal" });
    runVerificationCheck({ ...options, checkId: "timeout", timeoutMs: 1_000 });
    const epoch = readTask(options).state.verification.current;
    assert.equal(epoch.outcomes.missing.status, "failed");
    assert.equal(epoch.outcomes.missing.exit_code, null);
    assert.equal(epoch.outcomes.missing.signal, null);
    assert.match(epoch.outcomes.missing.evidence, /\[error\][\s\S]*ENOENT/);
    assertOutputArtifacts(task.directory, epoch, "missing", "", "");
    assert.equal(epoch.outcomes.signal.status, "failed");
    assert.equal(epoch.outcomes.signal.exit_code, null);
    assert.equal(epoch.outcomes.signal.signal, "SIGTERM");
    assert.match(epoch.outcomes.signal.evidence, /Before signal/);
    assertOutputArtifacts(
      task.directory,
      epoch,
      "signal",
      "Before signal\n",
      "",
    );
    assert.equal(epoch.outcomes.timeout.status, "failed");
    assert.equal(epoch.outcomes.timeout.exit_code, null);
    assert.equal(epoch.outcomes.timeout.signal, "SIGTERM");
    assert.ok(epoch.outcomes.timeout.evidence.length <= 8_000);
    assert.match(epoch.outcomes.timeout.evidence, /Timeout stdout tail/);
    assert.match(
      epoch.outcomes.timeout.evidence,
      /\[stderr\]\nShort diagnostic/,
    );
    assert.match(epoch.outcomes.timeout.evidence, /\[error\][\s\S]*ETIMEDOUT/);
    assertOutputArtifacts(
      task.directory,
      epoch,
      "timeout",
      "x".repeat(12_000) + "Timeout stdout tail",
      "Short diagnostic",
    );
  });

  test("keeps published timeout artifacts stable after inherited child writes", async () => {
    const root = createRepository();
    roots.push(root);
    const taskId = "timeout-child-output";
    const options = { cwd: root, taskId };
    const task = managedVerifyingTask(root, taskId);
    const release = path.join(task.directory, "release-child");
    const ready = path.join(task.directory, "child-ready");
    const done = path.join(task.directory, "child-done");
    const stdout = "Initial stdout\n";
    const stderr = "Initial stderr\n";
    const late = "Late output\n";
    const childCode = [
      "const fs = require('node:fs');",
      `fs.writeFileSync(1, ${JSON.stringify(stdout)});`,
      `fs.writeFileSync(2, ${JSON.stringify(stderr)});`,
      `fs.writeFileSync(${JSON.stringify(ready)}, 'ready');`,
      "setTimeout(() => process.exit(1), 10000).unref();",
      "const poll = setInterval(() => {",
      `if (!fs.existsSync(${JSON.stringify(release)})) return;`,
      `fs.writeFileSync(1, ${JSON.stringify(late)});`,
      `fs.writeFileSync(2, ${JSON.stringify(late)});`,
      `fs.writeFileSync(${JSON.stringify(done)}, JSON.stringify({ stdout: fs.fstatSync(1).size, stderr: fs.fstatSync(2).size }));`,
      "clearInterval(poll);",
      "}, 20);",
    ].join("\n");
    beginVerification({
      ...options,
      checks: [
        {
          id: "timeout",
          command: [
            process.execPath,
            "-e",
            [
              `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(childCode)}], { detached: true, stdio: ['ignore', 1, 2] }).unref();`,
              "setInterval(() => {}, 1000);",
            ].join("\n"),
          ],
          protects: "Published output stability after wrapper timeout",
        },
      ],
    });
    try {
      runVerificationCheck({ ...options, checkId: "timeout", timeoutMs: 1000 });
      const epoch = readTask(options).state.verification.current;
      const outcome = epoch.outcomes.timeout;
      assert.ok(fs.existsSync(ready), "child captured initial output");
      assert.equal(outcome.status, "failed");
      assert.equal(outcome.exit_code, null);
      assert.equal(outcome.signal, "SIGTERM");
      assert.match(outcome.evidence, /\[error\][\s\S]*ETIMEDOUT/);
      assertOutputArtifacts(task.directory, epoch, "timeout", stdout, stderr);
      const publishedState = fs.readFileSync(
        path.join(task.directory, "state.json"),
      );

      // Release the inherited descriptors only after the outcome is published.
      fs.writeFileSync(release, "release");
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(done) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.ok(fs.existsSync(done), "child completed its late writes");
      assert.deepEqual(JSON.parse(fs.readFileSync(done, "utf8")), {
        stdout: Buffer.byteLength(stdout + late),
        stderr: Buffer.byteLength(stderr + late),
      });
      assertOutputArtifacts(task.directory, epoch, "timeout", stdout, stderr);
      assert.deepEqual(
        fs.readFileSync(path.join(task.directory, "state.json")),
        publishedState,
      );
      assert.deepEqual(
        readTask(options).state.verification.current.outcomes.timeout,
        outcome,
      );
    } finally {
      fs.writeFileSync(release, "release");
    }
  });

  test("rejects unsafe output destinations without recording an outcome", () => {
    const root = createRepository();
    roots.push(root);
    const taskId = "output-destination";
    const options = { cwd: root, taskId };
    const task = managedVerifyingTask(root, taskId);
    beginVerification({
      ...options,
      checks: [
        {
          id: "behavior",
          command: [process.execPath, "-e", "process.exit(0)"],
          protects: "Artifact-first outcome publication",
        },
      ],
    });
    const reviews = path.join(task.directory, "reviews");
    const preserved = path.join(task.directory, "preserved-reviews");
    fs.renameSync(reviews, preserved);
    const priorFiles = fs
      .readdirSync(preserved)
      .map((name) => [name, fs.readFileSync(path.join(preserved, name))]);
    const statePath = path.join(task.directory, "state.json");
    const before = fs.readFileSync(statePath);
    fs.writeFileSync(reviews, "Existing evidence");
    assert.throws(
      () => runVerificationCheck({ ...options, checkId: "behavior" }),
      {
        code: "INVALID_VERIFICATION_ARTIFACT",
      },
    );
    assert.equal(fs.readFileSync(reviews, "utf8"), "Existing evidence");
    fs.unlinkSync(reviews);
    fs.symlinkSync(preserved, reviews, "dir");
    assert.throws(
      () => runVerificationCheck({ ...options, checkId: "behavior" }),
      {
        code: "INVALID_VERIFICATION_ARTIFACT",
      },
    );
    assert.deepEqual(fs.readFileSync(statePath), before);
    assert.deepEqual(readTask(options).state.verification.current.outcomes, {});
    for (const [name, bytes] of priorFiles)
      assert.deepEqual(fs.readFileSync(path.join(preserved, name)), bytes);
  });

  test("accounts revision-bound checks and uses finish-verification for readiness", () => {
    const root = createRepository();
    roots.push(root);
    const created = createBoundTask(root, "verify-source");
    fs.writeFileSync(
      path.join(created.directory, "task.md"),
      "# Direct verification\n\n## Goal\n\nReach ready.\n\n## Acceptance criteria\n\n- Verification succeeds.\n\n## Non-goals\n\n- Delivery.\n\n## Test intent\n\n- Protect result readiness.\n",
    );
    transitionTask({
      cwd: root,
      taskId: "verify-source",
      expectedStatus: "scoped",
      nextStatus: "executing",
    });
    fs.writeFileSync(path.join(root, "consumer.js"), "module.exports = 2;\n");
    transitionTask({
      cwd: root,
      taskId: "verify-source",
      expectedStatus: "executing",
      nextStatus: "verifying",
    });
    const begun = beginVerification({
      cwd: root,
      taskId: "verify-source",
      checks: [
        {
          id: "consumer-behavior",
          command: [
            process.execPath,
            "-e",
            "console.log('Consumer verified'); process.exit(require('./consumer') === 2 ? 0 : 1)",
          ],
          protects: "the changed consumer behavior",
        },
      ],
    });
    assert.equal(
      begun.verification.changed_files.includes("consumer.js"),
      true,
    );
    fs.rmdirSync(path.join(created.directory, "reviews"));
    const checked = runVerificationCheck({
      cwd: root,
      taskId: "verify-source",
      checkId: "consumer-behavior",
    });
    assert.equal(checked.outcome.status, "passed");
    assert.equal(checked.outcome.evidence, "[stdout]\nConsumer verified\n");
    assertOutputArtifacts(
      created.directory,
      checked.state.verification.current,
      "consumer-behavior",
      "Consumer verified\n",
      "",
    );
    const earlier = checked.outcome.output_artifacts;
    const legacy = structuredClone(checked.state);
    delete legacy.verification.current.outcomes["consumer-behavior"]
      .output_artifacts;
    assert.doesNotThrow(() => validateState(legacy, "verify-source"));
    for (const mutate of [
      (artifacts) => {
        artifacts.epoch_id = crypto.randomUUID();
      },
      (artifacts) => {
        artifacts.check_id = "another-check";
      },
      (artifacts) => {
        artifacts.stdout.path = "../outside.raw.txt";
      },
      (artifacts) => {
        artifacts.stdout.sha256 = "a".repeat(64) + "\n";
      },
      (artifacts) => {
        artifacts.stdout.byte_length = -1;
      },
    ]) {
      const malformed = structuredClone(checked.state);
      mutate(
        malformed.verification.current.outcomes["consumer-behavior"]
          .output_artifacts,
      );
      assert.throws(() => validateState(malformed, "verify-source"), {
        code: "INVALID_VERIFICATION_STATE",
      });
    }
    assert.throws(
      () => finishVerification({ cwd: root, taskId: "verify-source" }),
      (error) => error.code === "RESULT_SUMMARY_REQUIRED",
    );
    assert.equal(
      deriveTaskResume({ cwd: root, taskId: "verify-source" }).directive.action,
      "complete_result",
    );
    beginVerification({
      cwd: root,
      taskId: "verify-source",
      checks: begun.verification.checks.map(({ id, command, protects }) => ({
        id,
        command,
        protects,
      })),
    });
    const repeated = runVerificationCheck({
      cwd: root,
      taskId: "verify-source",
      checkId: "consumer-behavior",
    });
    assert.notEqual(
      repeated.outcome.output_artifacts.epoch_id,
      earlier.epoch_id,
    );
    for (const stream of ["stdout", "stderr"])
      assert.notEqual(
        repeated.outcome.output_artifacts[stream].path,
        earlier[stream].path,
      );
    assertOutputArtifacts(
      created.directory,
      checked.state.verification.current,
      "consumer-behavior",
      "Consumer verified\n",
      "",
    );
    fs.writeFileSync(
      path.join(root, ".do", "tasks", "verify-source", "result.md"),
      "# Result\n\nVerified.\n",
    );
    assert.equal(
      finishVerification({ cwd: root, taskId: "verify-source" }).state.status,
      "ready",
    );
  });

  test("drives a Managed task to ready through the kernel verification CLI", () => {
    const root = createRepository();
    roots.push(root);
    const created = createBoundTask(root, "managed-cli-ready", {
      mode: "managed",
    });
    fs.writeFileSync(
      path.join(created.directory, "task.md"),
      "# Managed CLI readiness\n\n## Goal\n\nReach ready.\n\n## Acceptance criteria\n\n- The CLI finishes verification.\n\n## Non-goals\n\n- Delivery.\n\n## Test intent\n\n- Exercise the Managed CLI path.\n",
    );
    fs.writeFileSync(
      path.join(created.directory, "plan.md"),
      "# Plan\n\n1. Change and verify the consumer.\n",
    );
    approveReview(root, "managed-cli-ready", "plan");
    transitionTask({
      cwd: root,
      taskId: "managed-cli-ready",
      expectedStatus: "scoped",
      nextStatus: "planned",
    });
    transitionTask({
      cwd: root,
      taskId: "managed-cli-ready",
      expectedStatus: "planned",
      nextStatus: "executing",
    });
    fs.writeFileSync(path.join(root, "consumer.js"), "module.exports = 2;\n");
    transitionTask({
      cwd: root,
      taskId: "managed-cli-ready",
      expectedStatus: "executing",
      nextStatus: "verifying",
    });
    approveReview(root, "managed-cli-ready", "code");
    assert.equal(
      deriveTaskResume({ cwd: root, taskId: "managed-cli-ready" }).directive
        .action,
      "begin_verification",
    );

    run(root, process.execPath, [
      KERNEL,
      "begin-verification",
      "--id",
      "managed-cli-ready",
      "--request-json",
      JSON.stringify({
        checks: [
          {
            id: "consumer-behavior",
            command: [
              process.execPath,
              "-e",
              "process.exit(require('./consumer') === 2 ? 0 : 1)",
            ],
            protects: "the changed consumer behavior",
          },
        ],
      }),
    ]);
    assert.equal(
      deriveTaskResume({ cwd: root, taskId: "managed-cli-ready" }).directive
        .action,
      "account_verification_checks",
    );
    run(root, process.execPath, [
      KERNEL,
      "run-verification-check",
      "--id",
      "managed-cli-ready",
      "--request-json",
      JSON.stringify({ check_id: "consumer-behavior" }),
    ]);
    assert.equal(
      deriveTaskResume({ cwd: root, taskId: "managed-cli-ready" }).directive
        .action,
      "complete_result",
    );
    const refused = spawnSync(
      process.execPath,
      [KERNEL, "finish-verification", "--id", "managed-cli-ready"],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(refused.status, 1);
    const refusal = JSON.parse(refused.stderr);
    assert.equal(refusal.error, "RESULT_SUMMARY_REQUIRED");
    assert.equal(
      refusal.message,
      "Complete result.md before finishing verification",
    );

    const verifying = readTask({ cwd: root, taskId: "managed-cli-ready" });
    assert.equal(verifying.state.status, "verifying");
    assert.equal(verifying.state.verification.current.status, "completed");
    assert.equal(
      verifying.state.verification.current.outcomes["consumer-behavior"].status,
      "passed",
    );
    const verifyingDiscovery = discover({
      cwd: root,
      id: "managed-cli-ready",
      kind: "task",
    });
    assert.equal(verifyingDiscovery.selected.status, "verifying");
    assert.equal(
      verifyingDiscovery.selected.resume.verification.current.status,
      "completed",
    );
    assert.deepEqual(verifyingDiscovery.selected.resume.directive, {
      boundary: "result",
      action: "complete_result",
      artifact: path.join(created.directory, "result.md"),
    });

    const resultPath = path.join(created.directory, "result.md");
    fs.writeFileSync(
      resultPath,
      fs.readFileSync(resultPath, "utf8").replace("Pending.", "Verified."),
    );
    assert.equal(
      deriveTaskResume({ cwd: root, taskId: "managed-cli-ready" }).directive
        .action,
      "finish_verification",
    );
    run(root, process.execPath, [
      KERNEL,
      "finish-verification",
      "--id",
      "managed-cli-ready",
    ]);
    const readyDiscovery = discover({
      cwd: root,
      id: "managed-cli-ready",
      kind: "task",
    });
    assert.equal(readyDiscovery.selected.status, "ready");
    assert.equal(readyDiscovery.selected.resume.evidence.result_ready, true);
  });

  test("spends one Direct review and promotes a coordinator-verified blocker", () => {
    const root = createRepository();
    roots.push(root);
    createBoundTask(root, "direct-review");
    transitionTask({
      cwd: root,
      taskId: "direct-review",
      expectedStatus: "scoped",
      nextStatus: "executing",
    });
    fs.writeFileSync(path.join(root, "consumer.js"), "module.exports = 2;\n");
    transitionTask({
      cwd: root,
      taskId: "direct-review",
      expectedStatus: "executing",
      nextStatus: "verifying",
    });
    beginDirectReview({ cwd: root, taskId: "direct-review" });
    const attempt = claimAttempt({
      cwd: root,
      taskId: "direct-review",
      role: "code_review",
      provider: "claude",
      access: "read",
    }).attempt;
    recordReviewProviderResult({
      cwd: root,
      taskId: "direct-review",
      kind: "direct_code",
      ordinal: 1,
      attemptId: attempt.id,
      fence: attempt.fence,
      response: JSON.stringify({
        verdict: "findings",
        findings: [
          {
            proposed_severity: "blocking",
            failure_kind: "wrong_product",
            location: "consumer.js:1",
            acceptance_criterion: "consumer works",
            evidence: "returns the wrong value",
            reachable_state: "module load",
            observable_outcome: "wrong value",
            correction: "return expected value",
          },
        ],
      }),
    });
    const adjudicated = recordReviewAdjudication({
      cwd: root,
      taskId: "direct-review",
      kind: "direct_code",
      ordinal: 1,
      blockers: ["consumer.js returns the wrong value"],
    });
    assert.equal(adjudicated.promoted, true);
    assert.equal(adjudicated.state.mode, "managed");
    assert.equal(adjudicated.state.status, "scoped");
    assert.equal(adjudicated.state.reviews.code_review.used, 0);
  });

  describe("npx title ownership", () => {
    function controlledNpx(command) {
      const root = createRepository();
      roots.push(root);
      const taskId = "uat-npx";
      readyUatTask(root, taskId);
      const birth = "Fri Sep 18 10:00:00 2026";
      const fixture = {
        root: {
          pid: 810001,
          birth,
          observed_command: `node /usr/local/bin/npx ${command.slice(1).join(" ")}`,
        },
        listener: { pid: 810002, birth, observed_command: "node vite.js" },
        listening: false,
        parent: 810001,
      };
      const inspect = (executable, args) => {
        if (executable === "lsof")
          return {
            status: fixture.listening ? 0 : 1,
            stdout: fixture.listening ? "810002\n" : "",
          };
        assert.equal(executable, "ps");
        if (args.includes("ppid="))
          return { status: 0, stdout: String(fixture.parent) };
        if (args.includes("pgid=")) return { status: 0, stdout: "810001" };
        const identity =
          Number(args[1]) === 810001 ? fixture.root : fixture.listener;
        return identity
          ? {
              status: 0,
              stdout: `${identity.birth.padEnd(24)} ${identity.observed_command}\n`,
            }
          : { status: 1, stdout: "" };
      };
      const started = startUatServer({
        cwd: root,
        taskId,
        command,
        port: 32123,
        spawnSync: inspect,
        spawn: () => {
          fixture.listening = true;
          return { pid: 810001, unref() {} };
        },
      });
      return {
        fixture,
        options: {
          cwd: root,
          taskId,
          ownershipToken: started.ownership_token,
          spawnSync: inspect,
        },
      };
    }

    for (const executable of ["npx", "/usr/local/bin/npx"]) {
      test(`stops and releases an owned ${executable} root after its npm exec title change`, (t) => {
        const { fixture, options } = controlledNpx([
          executable,
          "vite",
          "--host",
          "127.0.0.1",
          "--port",
          "32123",
        ]);
        fixture.root.observed_command =
          "npm exec vite --host 127.0.0.1 --port 32123";
        const signals = [];
        t.mock.method(process, "kill", (pid, signal) => {
          signals.push([pid, signal]);
          fixture.root = fixture.listener = null;
          fixture.listening = false;
          return true;
        });
        const stopped = stopUatServer(options);
        assert.equal(stopped.signalled, true);
        assert.deepEqual(signals, [[-810001, "SIGTERM"]]);
        const persisted = readTask(options).state.uat_server;
        assert.equal(persisted.status, "released");
        assert.equal(persisted.cleanup_required, false);
        assert.equal(persisted.reason, "stopped");
      });
    }

    test("refuses mismatched npm exec titles and broken listener ancestry without signalling or state changes", (t) => {
      const { fixture, options } = controlledNpx([
        "npx",
        "vite",
        "--port",
        "32123",
      ]);
      const statePath = path.join(readTask(options).directory, "state.json");
      const before = fs.readFileSync(statePath, "utf8");
      t.mock.method(process, "kill", () =>
        assert.fail("unproven process must not be signalled"),
      );
      for (const [title, parent, code] of [
        [
          "npm exec another-bin --port 32123",
          810001,
          "UAT_ROOT_IDENTITY_UNPROVEN",
        ],
        [
          "npm exec vite --port 32124",
          810001,
          "UAT_ROOT_IDENTITY_UNPROVEN",
        ],
        ["npm exec vite --port 32123", 1, "UAT_LISTENER_UNPROVEN"],
      ]) {
        fixture.root.observed_command = title;
        fixture.parent = parent;
        assert.throws(
          () => stopUatServer(options),
          (error) => error.code === code,
        );
        assert.equal(fs.readFileSync(statePath, "utf8"), before);
        assert.equal(readTask(options).state.uat_server.cleanup_required, true);
      }
    });

    test("refuses title changes for npx options before the bin", (t) => {
      const { fixture, options } = controlledNpx([
        "npx",
        "--yes",
        "vite",
        "--port",
        "32123",
      ]);
      fixture.root.observed_command = "npm exec vite --port 32123";
      const before = readTask(options).state.uat_server;
      t.mock.method(process, "kill", () =>
        assert.fail("unproven process must not be signalled"),
      );
      assert.throws(
        () => stopUatServer(options),
        (error) => error.code === "UAT_ROOT_IDENTITY_UNPROVEN",
      );
      assert.deepEqual(readTask(options).state.uat_server, before);
      assert.equal(before.cleanup_required, true);
    });
  });

  test("refuses unproven npm ownership without signalling or changing persisted state", (t) => {
    const root = createRepository();
    roots.push(root);
    const { fixture, options } = controlledUat(root, "uat-refusals");
    const originalRoot = { ...fixture.root };
    const originalListener = { ...fixture.listener };
    const task = readTask(options);
    const statePath = path.join(task.directory, "state.json");
    const before = fs.readFileSync(statePath, "utf8");
    const kill = t.mock.method(process, "kill", () =>
      assert.fail("unproven process must not be signalled"),
    );
    for (const [change, code] of [
      [
        () => {
          options.ownershipToken = "wrong-token";
        },
        "UAT_SERVER_OWNERSHIP_MISMATCH",
      ],
      [
        () => {
          fixture.root.observed_command = "npm run another-script --port 32123";
        },
        "UAT_ROOT_IDENTITY_UNPROVEN",
      ],
      [
        () => {
          fixture.listener.birth = "Fri Sep 18 11:00:00 2026";
        },
        "UAT_LISTENER_UNPROVEN",
      ],
      [
        () => {
          fixture.parent = 1;
        },
        "UAT_LISTENER_UNPROVEN",
      ],
      [
        () => {
          fixture.group = 800003;
        },
        "UAT_LISTENER_UNPROVEN",
      ],
      [
        () => {
          fixture.inspectionFailed = true;
        },
        "UAT_PROCESS_INSPECTION_UNPROVEN",
      ],
    ]) {
      options.ownershipToken = task.state.uat_server.ownership_token;
      fixture.root = { ...originalRoot };
      fixture.listener = { ...originalListener };
      fixture.parent = fixture.group = 800001;
      fixture.inspectionFailed = false;
      change();
      assert.throws(
        () => stopUatServer(options),
        (error) => error.code === code,
      );
      assert.equal(fs.readFileSync(statePath, "utf8"), before);
    }
    fixture.inspectionFailed = false;
    persistTaskState(task, {
      ...task.state,
      uat_server: {
        ...task.state.uat_server,
        listener: { ...task.state.uat_server.listener, birth: null },
      },
    });
    const incomplete = fs.readFileSync(statePath, "utf8");
    assert.throws(
      () => stopUatServer(options),
      (error) => error.code === "UAT_LISTENER_UNPROVEN",
    );
    assert.equal(fs.readFileSync(statePath, "utf8"), incomplete);
    assert.equal(kill.mock.callCount(), 0);
  });

  test("refuses mismatched npm start titles and replaced listeners without signalling", (t) => {
    const root = createRepository();
    roots.push(root);
    const { fixture, options } = controlledUat(root, "uat-start-refusals", [
      "start",
    ]);
    const statePath = path.join(readTask(options).directory, "state.json");
    const before = fs.readFileSync(statePath, "utf8");
    const kill = t.mock.method(process, "kill", () =>
      assert.fail("unproven process must not be signalled"),
    );
    fixture.root.observed_command = "npm start --port 32124";
    assert.throws(
      () => stopUatServer(options),
      (error) => error.code === "UAT_ROOT_IDENTITY_UNPROVEN",
    );
    assert.equal(fs.readFileSync(statePath, "utf8"), before);
    fixture.root.observed_command = "npm start --port 32123";
    fixture.listener.birth = "Fri Sep 18 11:00:00 2026";
    assert.throws(
      () => stopUatServer(options),
      (error) => error.code === "UAT_LISTENER_UNPROVEN",
    );
    assert.equal(fs.readFileSync(statePath, "utf8"), before);
    assert.equal(kill.mock.callCount(), 0);
  });

  for (const status of ["starting", "unresolved_child"]) {
    test(`releases a ${status} startup without a recorded listener only after root termination`, (t) => {
      const root = createRepository();
      roots.push(root);
      const options = { cwd: root, taskId: "uat-no-listener" };
      readyUatTask(root, options.taskId);
      let rootAlive = true;
      let launched = false;
      const birth = "Fri Sep 18 10:00:00 2026";
      options.spawnSync = (command, args) => {
        if (command === "lsof")
          return {
            status: launched && status === "starting" ? 2 : 1,
            stdout: "",
          };
        assert.equal(command, "ps");
        assert.equal(Number(args[1]), 800001);
        return rootAlive
          ? { status: 0, stdout: `${birth} node server.cjs\n` }
          : { status: 1, stdout: "" };
      };
      t.mock.method(Atomics, "wait", () => "timed-out");
      const kill = t.mock.method(process, "kill", (pid, signal) => {
        assert.equal(pid, -800001);
        assert.equal(signal, "SIGTERM");
        return true;
      });
      assert.throws(
        () =>
          startUatServer({
            ...options,
            command: ["node", "server.cjs"],
            port: 32123,
            spawn: () => {
              launched = true;
              return { pid: 800001, unref() {} };
            },
          }),
        (error) =>
          error.code ===
          (status === "starting"
            ? "UAT_PORT_UNPROVEN"
            : "UAT_CHILD_CLEANUP_UNRESOLVED"),
      );
      const persisted = readTask(options).state.uat_server;
      assert.equal(persisted.status, status);
      assert.equal(persisted.listener, null);
      assert.equal(persisted.root.birth, birth);
      options.ownershipToken = persisted.ownership_token;
      assert.throws(
        () => stopUatServer(options),
        (error) => error.code === "UAT_SERVER_CLEANUP_UNPROVEN",
      );
      assert.deepEqual(readTask(options).state.uat_server, persisted);
      const signals = kill.mock.callCount();
      rootAlive = false;
      const task = readTask(options);
      persistTaskState(task, {
        ...task.state,
        uat_server: {
          ...persisted,
          root: { ...persisted.root, birth: null },
        },
      });
      const incomplete = readTask(options).state.uat_server;
      assert.throws(
        () => stopUatServer(options),
        (error) => error.code === "UAT_ROOT_IDENTITY_UNPROVEN",
      );
      assert.deepEqual(readTask(options).state.uat_server, incomplete);
      persistTaskState(readTask(options), task.state);
      const stopped = stopUatServer(options);
      assert.equal(stopped.signalled, false);
      assert.equal(stopped.server.status, "released");
      assert.equal(stopped.server.cleanup_required, false);
      assert.equal(stopped.server.reason, "already_exited");
      assert.equal(kill.mock.callCount(), signals);
    });
  }

  test("keeps cleanup required for a surviving listener after root exit, including retries", (t) => {
    const root = createRepository();
    roots.push(root);
    const { fixture, options } = controlledUat(root, "uat-child-survives");
    t.mock.method(Atomics, "wait", () => "timed-out");
    const kill = t.mock.method(process, "kill", (pid, signal) => {
      assert.equal(pid, -800001);
      assert.equal(signal, "SIGTERM");
      fixture.root = null;
      return true;
    });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      assert.throws(
        () => stopUatServer(options),
        (error) => error.code === "UAT_SERVER_CLEANUP_UNPROVEN",
      );
      assert.equal(readTask(options).state.uat_server.cleanup_required, true);
    }
    assert.equal(kill.mock.callCount(), 1);
    const task = readTask(options);
    persistTaskState(task, {
      ...task.state,
      uat_server: {
        ...task.state.uat_server,
        status: "unresolved_child",
        listener: { ...task.state.uat_server.listener, birth: null },
      },
    });
    assert.throws(
      () => stopUatServer(options),
      (error) => error.code === "UAT_SERVER_CLEANUP_UNPROVEN",
    );
    assert.equal(readTask(options).state.uat_server.cleanup_required, true);
    persistTaskState(readTask(options), task.state);
    fixture.listener = null;
    assert.equal(stopUatServer(options).server.cleanup_required, false);
    assert.equal(kill.mock.callCount(), 1);
  });

  test("does not signal a reused root PID and releases only after the owned listener exits", (t) => {
    const root = createRepository();
    roots.push(root);
    const { fixture, options } = controlledUat(root, "uat-reused-root");
    const kill = t.mock.method(process, "kill", () =>
      assert.fail("reused PID must not be signalled"),
    );
    fixture.root.birth = "Fri Sep 18 11:00:00 2026";
    assert.throws(
      () => stopUatServer(options),
      (error) => error.code === "UAT_SERVER_CLEANUP_UNPROVEN",
    );
    fixture.listener = null;
    const stopped = stopUatServer(options);
    assert.equal(stopped.signalled, false);
    assert.equal(stopped.server.reason, "pid_reused");
    assert.equal(kill.mock.callCount(), 0);
  });

  for (const invocation of [["run", "dev"], ["start"], ["start", "--"]]) {
    test(
      `cleans up a persisted real npm ${invocation.join(" ")} launch after its title changes and permits handoff`,
      { timeout: 20_000 },
      () => {
        const root = createRepository();
        roots.push(root);
        readyUatTask(root, "uat-npm");
        const port = 33_000 + Math.floor(Math.random() * 1_000);
        const script = `${JSON.stringify(process.execPath)} server.cjs`;
        const forwarded =
          invocation.length > 1
            ? [
                "--host",
                "127.0.0.1",
                "--port",
                String(port),
                "--strictPort",
                "two words",
              ]
            : [];
        const launch = invocation.filter((arg) => arg !== "--");
        fs.writeFileSync(
          path.join(root, "package.json"),
          JSON.stringify({
            scripts: { dev: script, start: script },
          }),
        );
        fs.writeFileSync(
          path.join(root, "server.cjs"),
          `require('http').createServer((_,r)=>r.end('ok')).listen(${port});\n`,
        );
        const npm = run(root, "which", ["npm"]);
        const npmHome = path.join(root, "npm-home");
        fs.mkdirSync(npmHome);
        let child;
        let started;
        let cleanupComplete = false;
        let captured = false;
        try {
          started = startUatServer({
            cwd: root,
            taskId: "uat-npm",
            command: [
              npm,
              ...launch,
              ...(forwarded.length ? ["--", ...forwarded] : []),
            ],
            port,
            spawn: (command, args, options) => {
              child = spawn(command, args, {
                ...options,
                env: {
                  ...options.env,
                  HOME: npmHome,
                  npm_config_cache: path.join(npmHome, "cache"),
                  npm_config_userconfig: path.join(npmHome, "npmrc"),
                  npm_config_globalconfig: path.join(npmHome, "global-npmrc"),
                },
              });
              return child;
            },
            spawnSync: (command, args, options) => {
              const result = spawnSync(command, args, options);
              // Deterministically model npm's early title while retaining the real PID and birth.
              if (
                !captured &&
                command === "ps" &&
                args.includes("lstart=") &&
                Number(args[1]) === child.pid &&
                result.status === 0
              ) {
                captured = true;
                return {
                  ...result,
                  stdout: `${result.stdout.trim().slice(0, 24)} npm\n`,
                };
              }
              return result;
            },
          });
          const persisted = readTask({ cwd: root, taskId: "uat-npm" }).state
            .uat_server;
          const live = processIdentity(persisted.root.pid);
          assert.equal(persisted.root.observed_command, "npm");
          assert.equal(
            live.observed_command,
            ["npm", ...launch, ...forwarded].join(" "),
          );
          recordUat({
            cwd: root,
            taskId: "uat-npm",
            outcome: "passed",
            evidence: "Disposable npm server started.",
          });
          const handoff = {
            cwd: root,
            taskId: "uat-npm",
            authorized: true,
            summary: "Owned npm server stopped.",
          };
          assert.throws(
            () => authorizeHandoff(handoff),
            (error) => error.code === "UAT_SERVER_CLEANUP_REQUIRED",
          );
          const stopped = stopUatServer({
            cwd: root,
            taskId: "uat-npm",
            ownershipToken: persisted.ownership_token,
          });
          cleanupComplete = true;
          assert.equal(stopped.server.status, "released");
          assert.equal(stopped.server.cleanup_required, false);
          assert.deepEqual(stopped.server.root, persisted.root);
          assert.deepEqual(stopped.server.listener, persisted.listener);
          for (const identity of [persisted.root, persisted.listener]) {
            const current = processIdentity(identity.pid);
            assert.ok(
              !current ||
                current.birth !== identity.birth ||
                current.observed_command.includes("<defunct>"),
            );
          }
          assert.equal(authorizeHandoff(handoff).state.status, "handed_off");
        } finally {
          if (child?.pid && !cleanupComplete) {
            try {
              process.kill(-child.pid, "SIGTERM");
            } catch (error) {
              if (error.code !== "ESRCH") throw error;
            }
          }
        }
      },
    );
  }

  test(
    "starts and explicitly stops only its owned UAT process tree",
    { timeout: 15_000 },
    () => {
      const root = createRepository();
      roots.push(root);
      createBoundTask(root, "uat-owned");
      transitionTask({
        cwd: root,
        taskId: "uat-owned",
        expectedStatus: "scoped",
        nextStatus: "executing",
      });
      transitionTask({
        cwd: root,
        taskId: "uat-owned",
        expectedStatus: "executing",
        nextStatus: "verifying",
      });
      transitionTask({
        cwd: root,
        taskId: "uat-owned",
        expectedStatus: "verifying",
        nextStatus: "ready",
      });
      const port = 31_000 + Math.floor(Math.random() * 1_000);
      let child;
      let cleanupComplete = false;
      try {
        const started = startUatServer({
          cwd: root,
          taskId: "uat-owned",
          command: [
            process.execPath,
            "-e",
            `require('http').createServer((_,r)=>r.end('ok')).listen(${port})`,
          ],
          port,
          spawn: (...args) => {
            child = spawn(...args);
            return child;
          },
        });
        assert.equal(started.server.cleanup_required, true);
        const stopped = stopUatServer({
          cwd: root,
          taskId: "uat-owned",
          ownershipToken: started.ownership_token,
        });
        cleanupComplete = true;
        assert.equal(stopped.server.cleanup_required, false);
        assert.equal(
          readTask({ cwd: root, taskId: "uat-owned" }).state.uat_server.status,
          "released",
        );
      } finally {
        if (child?.pid && !cleanupComplete) {
          try {
            process.kill(-child.pid, "SIGTERM");
          } catch (error) {
            if (error.code !== "ESRCH") throw error;
          }
        }
      }
    },
  );
});
