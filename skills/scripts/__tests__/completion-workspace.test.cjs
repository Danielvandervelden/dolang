"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("node:child_process");
const { afterEach, beforeEach, describe, test } = require("node:test");
const { expandTemplate } = require("../../../bin/expand-templates.cjs");

const {
  authorizeHandoff,
  deliverTask,
  persistCompletionState,
  recordUat,
} = require("../completion.cjs");
const {
  abandonTask,
  claimAttempt,
  completeAttempt,
  consumeReview,
  createTask,
  finishCorrection,
  persistTaskState,
  readTask,
  recordReviewAdjudication,
  recordReviewProviderResult,
  reopenManagedForCorrection,
  startManagedFeature,
  transitionTask,
} = require("../task-state.cjs");
const { deriveTaskResume, discover } = require("../resume.cjs");
const KERNEL = path.join(__dirname, "..", "kernel.cjs");
const crypto = require("crypto");
const { buildContextPack } = require("../context-pack.cjs");
const {
  captureWorkspaceBaseline,
  captureReviewScope,
  createTaskWorktree,
} = require("../workspace.cjs");
const {
  beginVerification,
  runVerificationCheck,
  finishVerification,
} = require("../verification.cjs");

function createReadyTask(root, taskId) {
  const created = createTask({
    cwd: root,
    taskId,
    title: taskId,
    goal: `Complete ${taskId}.`,
    mode: "direct",
  });
  fs.writeFileSync(
    path.join(created.directory, "task.md"),
    `# ${taskId}\n\n## Goal\n\nComplete it.\n\n## Acceptance criteria\n\n- It works.\n\n## Non-goals\n\n- External delivery.\n\n## Test intent\n\n- Protect completion.\n`,
  );
  fs.writeFileSync(
    path.join(created.directory, "result.md"),
    "# Result\n\nImplemented and verified locally.\n",
  );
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
  transitionTask({
    cwd: root,
    taskId,
    expectedStatus: "verifying",
    nextStatus: "ready",
  });
  return created;
}

function makeManagedReady(root, taskId, options = {}) {
  const task = createReadyTask(root, taskId);
  const statePath = path.join(task.directory, "state.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  state.mode = "managed";
  state.routing.direct_path = null;
  state.direct_review.status = "not_applicable";
  state.reviews.plan_review.used = 1;
  state.reviews.code_review.used = options.exhausted ? 3 : 1;
  state.reviews.repair.used = options.exhausted ? 3 : 0;
  fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
  fs.writeFileSync(
    path.join(task.directory, "plan.md"),
    "# Plan\n\nImplement and verify the bounded change.\n",
  );
  return task;
}

describe("distinct feature epochs", () => {
  let container, root, taskId, directory;
  const digest = (text) =>
    crypto.createHash("sha256").update(text).digest("hex");
  function git(cwd, ...args) {
    const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  function state() {
    return readTask({ cwd: root, taskId }).state;
  }
  function runFeatureExample(platform, skill, requestPath) {
    const render = (name) =>
      expandTemplate(
        fs.readFileSync(path.join(__dirname, "../..", `${name}.md`), "utf8"),
        platform,
      );
    const blocks = [...render(skill).matchAll(/```bash\n([\s\S]*?)```/g)]
      .map((match) => match[1])
      .filter((block) => block.includes("do_task start-feature"));
    assert.equal(blocks.length, 1);
    const helper = render("task").match(
      /do_task\(\) \{ node "\$DO_KERNEL" "\$@" --cwd "\$DO_TASK_ROOT"; \}/,
    )[0];
    return spawnSync("bash", ["-e", "-c", `${helper}\n${blocks[0]}`], {
      cwd: container,
      encoding: "utf8",
      env: {
        ...process.env,
        DO_KERNEL: KERNEL,
        DO_TASK_ROOT: root,
        DO_TASK_ID: taskId,
        DO_FEATURE_REQUEST: requestPath,
      },
    });
  }
  function request() {
    const prior = state();
    return {
      authorized: true,
      request: "Add diagnostics without changing upload behavior.",
      classification: "distinct_feature",
      outside_prior_acceptance: true,
      distinction: "The prior acceptance only promised upload.",
      prior_epoch: prior.revision_epochs.current.number,
      prior_revision: prior.revision,
      prior_contract_sha256: digest(
        fs.readFileSync(path.join(directory, "task.md")),
      ),
      task_contract:
        "# Diagnostics\n\n## Goal\n\nAdd diagnostics.\n\n## Acceptance criteria\n\n- Persist diagnostics.\n\n## Non-goals\n\n- External delivery.\n\n## Test intent\n\n- Verify diagnostics and preserve upload.\n",
      added_acceptance: ["Persist diagnostics."],
      preserved_acceptance: ["Upload remains reliable."],
    };
  }
  function approve(kind) {
    const pending = consumeReview({ cwd: root, taskId, kind }).state.reviews
      .pending_adjudication;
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
      ordinal: pending.ordinal,
      attemptId: attempt.id,
      fence: attempt.fence,
      response: JSON.stringify({
        verdict: kind === "plan" ? "pass" : "approved",
        findings: [],
      }),
    });
    recordReviewAdjudication({
      cwd: root,
      taskId,
      kind,
      ordinal: pending.ordinal,
      inputScope: "Current feature acceptance.",
      blockers: [],
    });
  }
  beforeEach(() => {
    container = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "do-feature-")),
    );
    const integration = path.join(container, "repo");
    fs.mkdirSync(integration);
    git(integration, "init", "-b", "main");
    git(integration, "config", "user.name", "Test");
    git(integration, "config", "user.email", "test@example.com");
    fs.writeFileSync(path.join(integration, ".gitignore"), ".do/tasks/\n");
    fs.writeFileSync(path.join(integration, "upload.txt"), "reliable\n");
    git(integration, "add", ".");
    git(integration, "commit", "-m", "test: baseline");
    taskId = "feature-budget";
    const created = createTaskWorktree({
      baseRef: "HEAD",
      integrationRoot: integration,
      taskId,
      branch: "feat/feature-budget",
      initialize(taskRoot, lifecycle) {
        const task = makeManagedReady(taskRoot, taskId, { exhausted: true });
        persistTaskState(readTask({ cwd: taskRoot, taskId }), {
          ...readTask({ cwd: taskRoot, taskId }).state,
          workspace: captureWorkspaceBaseline({ cwd: taskRoot, taskId }),
          lifecycle,
        });
        return readTask({ cwd: taskRoot, taskId });
      },
    });
    root = created.task_root;
    directory = created.task.directory;
    fs.writeFileSync(
      path.join(root, "prior.txt"),
      "undelivered prior behavior\n",
    );
    const prior = state();
    persistTaskState(readTask({ cwd: root, taskId }), {
      ...prior,
      status: "verifying",
      reviews: {
        ...prior.reviews,
        code_review: { ...prior.reviews.code_review, used: 2 },
      },
    });
    approve("code");
    transitionTask({
      cwd: root,
      taskId,
      expectedStatus: "verifying",
      nextStatus: "ready",
    });
  });
  afterEach(() => fs.rmSync(container, { recursive: true, force: true }));

  for (const handedOff of [false, true]) {
    test(`opens exhausted ${
      handedOff ? "handed-off" : "ready"
    } scope with fresh gates and retained ownership`, () => {
      if (handedOff) {
        recordUat({
          cwd: root,
          taskId,
          outcome: "passed",
          evidence: "Prior behavior accepted.",
        });
        authorizeHandoff({
          cwd: root,
          taskId,
          authorized: true,
          summary: "Prior scope handed off.",
        });
      }
      const initialDocuments = Object.fromEntries(
        ["task.md", "plan.md", "result.md"].map((name) => [
          name,
          fs.readFileSync(path.join(directory, name), "utf8"),
        ]),
      );
      const prior = state();
      const priorReview = fs.readFileSync(
        path.join(directory, "reviews", "code-3.md"),
        "utf8",
      );
      const priorRef = git(
        root,
        "rev-parse",
        prior.reviews.latest_approved_scope.final_ref,
      );
      const head = git(root, "rev-parse", "HEAD");
      const indexPath = git(
        root,
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "index",
      );
      const index = fs.readFileSync(indexPath);
      const input = request();
      input.request =
        "Add user's diagnostics with `literal` and $(literal) text.";
      const requestPath = path.join(container, "feature request ' data.json");
      fs.writeFileSync(requestPath, JSON.stringify(input));
      const result = runFeatureExample(
        handedOff ? "claude" : "codex",
        "task",
        requestPath,
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      const [opened, resumed] = result.stdout
        .trim()
        .split(/(?<=\n\})\n(?=\{)/)
        .map((value) => JSON.parse(value));
      assert.equal(resumed.directive.action, "invoke_planner");
      assert.deepEqual(
        JSON.parse(
          fs.readFileSync(
            path.join(
              directory,
              opened.state.revision_epochs.current.opening_feature.request_path,
            ),
            "utf8",
          ),
        ),
        input,
      );
      assert.equal(opened.task_root, root);
      assert.equal(opened.state.status, "scoped");
      assert.equal(opened.state.revision_epochs.current.number, 2);
      for (const key of ["plan_review", "replan", "code_review", "repair"])
        assert.deepEqual(opened.state.reviews[key], {
          limit: prior.revision_epochs.base_limits[key],
          used: 0,
        });
      for (const key of [
        "workspace",
        "lifecycle",
        "attempts",
        "evidence_attempts",
        "coordination",
        "project_context",
      ])
        assert.deepEqual(opened.state[key], prior[key]);
      assert.deepEqual(
        opened.state.reviews.provider_retry,
        prior.reviews.provider_retry,
      );
      const closed = opened.state.revision_epochs.history[0];
      assert.equal(closed.closed_status, handedOff ? "handed_off" : "ready");
      for (const key of [
        "reviews",
        "verification",
        "uat",
        "handoff",
        "delivery",
      ])
        assert.deepEqual(closed[key], prior[key]);
      for (const [name, content] of Object.entries(initialDocuments))
        assert.equal(
          fs.readFileSync(
            path.join(directory, closed.scope_artifacts[name].path),
            "utf8",
          ),
          content,
        );
      assert.equal(git(root, "rev-parse", "HEAD"), head);
      assert.deepEqual(fs.readFileSync(indexPath), index);
      assert.equal(
        fs.readFileSync(path.join(directory, "reviews", "code-3.md"), "utf8"),
        priorReview,
      );
      assert.equal(
        git(root, "rev-parse", prior.reviews.latest_approved_scope.final_ref),
        priorRef,
      );
      assert.equal(opened.state.delivery.receipt, null);
      assert.equal(opened.state.verification.current, null);
      assert.equal(
        deriveTaskResume({ cwd: root, taskId }).directive.action,
        "invoke_planner",
      );
      assert.throws(
        () =>
          transitionTask({
            cwd: root,
            taskId,
            expectedStatus: "scoped",
            nextStatus: "planned",
          }),
        { code: "PLAN_REVIEW_REQUIRED" },
      );
      if (!handedOff) return;
      const planner = claimAttempt({
        cwd: root,
        taskId,
        role: "planning",
        provider: "codex",
        access: "write",
      }).attempt;
      const brief = buildContextPack({
        cwd: root,
        request: {
          role: "planning",
          task_id: taskId,
          attempt_id: planner.id,
          attempt_fence: planner.fence,
        },
      });
      assert.match(brief, /Upload remains reliable/);
      assert.doesNotMatch(brief, /Implement and verify the bounded change/);
      fs.writeFileSync(
        path.join(directory, "plan.md"),
        "# Plan\n\nAdd and test diagnostics while retaining upload.\n",
      );
      completeAttempt({
        cwd: root,
        taskId,
        attemptId: planner.id,
        fence: planner.fence,
      });
      approve("plan");
      transitionTask({
        cwd: root,
        taskId,
        expectedStatus: "scoped",
        nextStatus: "planned",
      });
      assert.equal(
        deriveTaskResume({ cwd: root, taskId }).directive.action,
        "await_approval",
      );
      transitionTask({
        cwd: root,
        taskId,
        expectedStatus: "planned",
        nextStatus: "executing",
      });
      const writer = claimAttempt({
        cwd: root,
        taskId,
        role: "execution",
        provider: "codex",
        access: "write",
      }).attempt;
      fs.writeFileSync(
        path.join(root, "diagnostics.txt"),
        "redacted diagnostics\n",
      );
      completeAttempt({
        cwd: root,
        taskId,
        attemptId: writer.id,
        fence: writer.fence,
      });
      transitionTask({
        cwd: root,
        taskId,
        expectedStatus: "executing",
        nextStatus: "verifying",
      });
      approve("code");
      assert.match(
        state().reviews.latest_approved_scope.final_ref,
        /epochs\/2\/reviews\/code-1$/,
      );
      assert.deepEqual(state().reviews.latest_approved_scope.changed_files, [
        "diagnostics.txt",
        "prior.txt",
      ]);
      fs.writeFileSync(
        path.join(directory, "result.md"),
        "# Result\n\nDiagnostics implemented and upload preserved.\n",
      );
      beginVerification({
        cwd: root,
        taskId,
        checks: [
          {
            id: "behavior",
            command: [
              process.execPath,
              "-e",
              "const fs=require('fs');if(fs.readFileSync('upload.txt','utf8')!=='reliable\\n'||!fs.readFileSync('diagnostics.txt','utf8').includes('redacted'))process.exit(1)",
            ],
            protects: "diagnostics output and prior upload behavior",
          },
        ],
      });
      runVerificationCheck({ cwd: root, taskId, checkId: "behavior" });
      finishVerification({ cwd: root, taskId });
      recordUat({
        cwd: root,
        taskId,
        outcome: "passed",
        evidence: "Feature acceptance verified.",
      });
      authorizeHandoff({
        cwd: root,
        taskId,
        authorized: true,
        summary: "New feature locally handed off.",
      });
      const delivered = deliverTask({
        cwd: root,
        taskId,
        authorized: true,
        applicableActions: [],
      });
      assert.equal(delivered.receipt.kind, "local_only");
      assert.equal(delivered.receipt.epoch, 2);
      const correction = reopenManagedForCorrection({
        cwd: root,
        taskId,
        source: "user",
        feedback: "A concrete diagnostics regression needs repair.",
      });
      assert.equal(correction.state.revision_epochs.current.number, 3);
      assert.equal(correction.state.reviews.repair.used, 1);
      assert.equal(
        correction.state.revision_epochs.history[0].delivery.status,
        "pending",
      );
      assert.equal(correction.state.delivery.previous_receipts.length, 1);
    });
  }

  test("refuses a feature commit missing the approved removal of an undelivered round's file", () => {
    const task = { cwd: root, taskId };
    const transition = (expectedStatus, nextStatus) =>
      transitionTask({ ...task, expectedStatus, nextStatus });
    git(root, "add", "prior.txt");
    git(root, "commit", "-m", "test: commit prior work without delivery");
    startManagedFeature({ ...task, request: request() });
    fs.writeFileSync(
      path.join(directory, "plan.md"),
      "# Plan\n\nMove diagnostics.\n",
    );
    approve("plan");
    transition("scoped", "planned");
    transition("planned", "executing");
    fs.unlinkSync(path.join(root, "prior.txt"));
    fs.writeFileSync(path.join(root, "diagnostics.txt"), "diagnostics\n");
    transition("executing", "verifying");
    approve("code");
    transition("verifying", "ready");
    recordUat({ ...task, outcome: "passed", evidence: "Diagnostics verified." });
    authorizeHandoff({ ...task, authorized: true, summary: "Feature ready." });

    git(root, "add", "diagnostics.txt");
    git(root, "commit", "-m", "test: omit the removal");
    assert.throws(
      () =>
        deliverTask({
          ...task,
          authorized: true,
          applicableActions: ["commit"],
          target: {
            branch: "feat/feature-budget",
            commit: git(root, "rev-parse", "HEAD"),
          },
        }),
      (error) => {
        assert.equal(error.code, "DELIVERY_TASK_CONTENT_UNPROVEN");
        assert.equal(error.details.mismatches[0].file, "prior.txt");
        return true;
      },
    );
    assert.equal(state().delivery.receipt, null);
  });

  test("refuses stale scope, corrections, retained blockers, pending review and active writers without replacing artifacts", () => {
    const input = request();
    const before = fs.readFileSync(path.join(directory, "state.json"), "utf8");
    const documents = ["task.md", "plan.md", "result.md"].map((name) =>
      fs.readFileSync(path.join(directory, name), "utf8"),
    );
    for (const changed of [
      { prior_revision: input.prior_revision - 1 },
      { prior_contract_sha256: "0".repeat(64) },
      { classification: "repair" },
      { outside_prior_acceptance: false },
    ]) {
      assert.throws(() =>
        startManagedFeature({
          cwd: root,
          taskId,
          request: { ...input, ...changed },
        }),
      );
      assert.equal(
        fs.readFileSync(path.join(directory, "state.json"), "utf8"),
        before,
      );
    }
    reopenManagedForCorrection({
      cwd: root,
      taskId,
      source: "user",
      feedback: "Upload violates prior acceptance.",
    });
    const blocked = fs.readFileSync(path.join(directory, "state.json"), "utf8");
    assert.throws(
      () => startManagedFeature({ cwd: root, taskId, request: request() }),
      { code: "FEATURE_NOT_AVAILABLE" },
    );
    assert.equal(
      fs.readFileSync(path.join(directory, "state.json"), "utf8"),
      blocked,
    );
    fs.writeFileSync(path.join(directory, "state.json"), before);
    const preparing = { ...state(), status: "scoped" };
    preparing.reviews.plan_review.used = 0;
    persistTaskState(readTask({ cwd: root, taskId }), preparing);
    const active = claimAttempt({
      cwd: root,
      taskId,
      role: "planning",
      provider: "codex",
      access: "write",
    }).attempt;
    assert.throws(
      () => startManagedFeature({ cwd: root, taskId, request: request() }),
      { code: "ATTEMPT_ACTIVE" },
    );
    completeAttempt({
      cwd: root,
      taskId,
      attemptId: active.id,
      fence: active.fence,
    });
    consumeReview({ cwd: root, taskId, kind: "plan" });
    const pending = fs.readFileSync(path.join(directory, "state.json"), "utf8");
    assert.throws(
      () => startManagedFeature({ cwd: root, taskId, request: request() }),
      { code: "FEATURE_NOT_AVAILABLE" },
    );
    assert.equal(
      fs.readFileSync(path.join(directory, "state.json"), "utf8"),
      pending,
    );
    assert.equal(
      fs.readFileSync(path.join(directory, "task.md"), "utf8"),
      documents[0],
    );
    assert.equal(
      fs.readFileSync(path.join(directory, "plan.md"), "utf8"),
      documents[1],
    );
  });

  test("recovers unpublished feature artifacts after UAT makes the original request stale", () => {
    const input = request();
    const before = state();
    const priorReviewPath = path.join(directory, "reviews", "code-3.md");
    const priorReview = fs.readFileSync(priorReviewPath, "utf8");
    const originalRename = fs.renameSync;
    fs.renameSync = function (source, target) {
      if (target === path.join(directory, "state.json"))
        throw new Error("simulated pre-publication interruption");
      return originalRename.call(this, source, target);
    };
    try {
      assert.throws(
        () => startManagedFeature({ cwd: root, taskId, request: input }),
        /simulated pre-publication interruption/,
      );
    } finally {
      fs.renameSync = originalRename;
    }
    assert.deepEqual(state(), before);
    assert.equal(
      deriveTaskResume({ cwd: root, taskId }).directive.action,
      "await_uat",
    );
    const snapshotPath = path.join(
      directory,
      "reviews",
      "epoch-1-scope-result.md",
    );
    const oldResult = fs.readFileSync(snapshotPath, "utf8");
    recordUat({
      cwd: root,
      taskId,
      outcome: "passed",
      evidence: "Prior behavior accepted after interrupted feature opening.",
    });
    const prior = state();
    const result = fs.readFileSync(path.join(directory, "result.md"), "utf8");
    assert.notEqual(result, oldResult);
    assert.throws(
      () => startManagedFeature({ cwd: root, taskId, request: input }),
      { code: "FEATURE_SCOPE_CONFLICT" },
    );
    const fresh = request();
    const opened = startManagedFeature({
      cwd: root,
      taskId,
      request: fresh,
    }).state;
    assert.equal(opened.revision_epochs.current.number, 2);
    assert.equal(
      opened.revision_epochs.current.opening_feature.installation,
      "installed",
    );
    assert.deepEqual(
      opened.revision_epochs.current.opening_feature.request,
      fresh,
    );
    assert.equal(opened.revision_epochs.history.length, 1);
    const closed = opened.revision_epochs.history[0];
    assert.deepEqual(closed.uat, prior.uat);
    assert.deepEqual(closed.reviews, prior.reviews);
    assert.equal(fs.readFileSync(snapshotPath, "utf8"), result);
    assert.equal(fs.readFileSync(priorReviewPath, "utf8"), priorReview);
    assert.equal(
      deriveTaskResume({ cwd: root, taskId }).directive.action,
      "invoke_planner",
    );
  });

  test("recovers interrupted installation in the same epoch and protects intervening document edits", () => {
    const input = request();
    const originalRename = fs.renameSync;
    fs.renameSync = function (source, target) {
      if (target === path.join(directory, "plan.md"))
        throw new Error("simulated installation interruption");
      return originalRename.call(this, source, target);
    };
    try {
      assert.throws(
        () => startManagedFeature({ cwd: root, taskId, request: input }),
        /simulated installation interruption/,
      );
    } finally {
      fs.renameSync = originalRename;
    }
    const pending = state();
    assert.equal(pending.revision_epochs.current.number, 2);
    const requestFile = path.join(
      directory,
      pending.revision_epochs.current.opening_feature.request_path,
    );
    const persistedRequest = fs.readFileSync(requestFile, "utf8");
    assert.throws(
      () => startManagedFeature({ cwd: root, taskId, request: request() }),
      { code: "FEATURE_SCOPE_INSTALLATION_PENDING" },
    );
    assert.equal(fs.readFileSync(requestFile, "utf8"), persistedRequest);
    assert.deepEqual(state(), pending);
    assert.equal(
      deriveTaskResume({ cwd: root, taskId }).directive.action,
      "finish_feature_scope_installation",
    );
    assert.throws(
      () =>
        claimAttempt({
          cwd: root,
          taskId,
          role: "planning",
          provider: "codex",
          access: "write",
        }),
      { code: "FEATURE_SCOPE_INSTALLATION_PENDING" },
    );
    const oldPlan = fs.readFileSync(path.join(directory, "plan.md"), "utf8");
    fs.writeFileSync(
      path.join(directory, "plan.md"),
      "# Plan\n\nIntervening user edit.\n",
    );
    assert.throws(
      () => startManagedFeature({ cwd: root, taskId, request: input }),
      { code: "FEATURE_SCOPE_CONFLICT" },
    );
    assert.match(
      fs.readFileSync(path.join(directory, "plan.md"), "utf8"),
      /Intervening user edit/,
    );
    fs.writeFileSync(path.join(directory, "plan.md"), oldPlan);
    const requestPath = deriveTaskResume({ cwd: root, taskId }).directive
      .request_path;
    for (const platform of ["claude", "codex"]) {
      const recovered = runFeatureExample(platform, "continue", requestPath);
      assert.equal(recovered.status, 0, recovered.stderr);
      assert.equal(recovered.stderr, "");
    }
    const finished = readTask({ cwd: root, taskId });
    assert.equal(finished.state.revision_epochs.current.number, 2);
    assert.equal(finished.state.revision_epochs.history.length, 1);
    assert.equal(
      deriveTaskResume({ cwd: root, taskId }).directive.action,
      "invoke_planner",
    );
    assert.deepEqual(
      startManagedFeature({ cwd: root, taskId, request: input }).state,
      finished.state,
    );
  });
});

describe("vNext UAT and handoff", () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "do-vnext-completion-"));
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test("requires an explicit UAT decision and separate handoff authority", () => {
    const created = createReadyTask(root, "visible-change");

    assert.match(
      fs.readFileSync(path.join(created.directory, "result.md"), "utf8"),
      /## UAT[\s\S]*Status: `pending`[\s\S]*## Handoff[\s\S]*Status: `pending`/,
    );
    assert.equal(
      deriveTaskResume({ cwd: root, taskId: "visible-change" }).directive
        .action,
      "await_uat",
    );
    assert.throws(
      () =>
        transitionTask({
          cwd: root,
          taskId: "visible-change",
          expectedStatus: "ready",
          nextStatus: "delivered",
        }),
      { code: "HANDOFF_REQUIRED" },
    );
    assert.throws(
      () =>
        authorizeHandoff({
          cwd: root,
          taskId: "visible-change",
          authorized: true,
          summary: "Local handoff approved.",
        }),
      { code: "UAT_REQUIRED" },
    );

    const uat = recordUat({
      cwd: root,
      taskId: "visible-change",
      outcome: "passed",
      evidence: "User completed the visible acceptance flow.",
      now: () => "2026-09-02T12:00:00.000Z",
    });
    assert.equal(uat.state.status, "ready");
    assert.equal(
      deriveTaskResume({ cwd: root, taskId: "visible-change" }).directive
        .action,
      "await_handoff",
    );
    assert.throws(
      () =>
        authorizeHandoff({
          cwd: root,
          taskId: "visible-change",
          authorized: false,
          summary: "Do not hand off.",
        }),
      { code: "HANDOFF_AUTHORITY_REQUIRED" },
    );

    const sibling = createTask({
      cwd: root,
      taskId: "sibling-task",
      title: "Sibling task",
      goal: "Remain unchanged.",
      mode: "direct",
    });
    const siblingBefore = fs.readFileSync(
      path.join(sibling.directory, "state.json"),
      "utf8",
    );
    const projectStatePath = path.join(
      root,
      ".do",
      "projects",
      "unrelated-project",
      "state.json",
    );
    fs.mkdirSync(path.dirname(projectStatePath), { recursive: true });
    fs.writeFileSync(projectStatePath, '{"status":"active"}\n');
    const projectBefore = fs.readFileSync(projectStatePath, "utf8");
    const handedOff = authorizeHandoff({
      cwd: root,
      taskId: "visible-change",
      authorized: true,
      summary: "User authorized local handoff only.",
      now: () => "2026-09-02T12:01:00.000Z",
    });

    assert.equal(handedOff.state.status, "handed_off");
    assert.equal(handedOff.state.handoff.authorization, "explicit_user");
    assert.equal(
      deriveTaskResume({ cwd: root, taskId: "visible-change" }).directive
        .action,
      "await_delivery_authority",
    );
    assert.equal(
      fs.readFileSync(path.join(sibling.directory, "state.json"), "utf8"),
      siblingBefore,
    );
    assert.equal(fs.readFileSync(projectStatePath, "utf8"), projectBefore);
    assert.throws(
      () =>
        deliverTask({
          cwd: root,
          taskId: "visible-change",
          authorized: false,
          applicableActions: [],
        }),
      { code: "DELIVERY_AUTHORITY_REQUIRED" },
    );
    const delivered = deliverTask({
      cwd: root,
      taskId: "visible-change",
      authorized: true,
      applicableActions: [],
      now: () => "2026-09-02T12:02:00.000Z",
    });
    assert.equal(delivered.state.status, "delivered");
    assert.equal(delivered.receipt.kind, "local_only");
    assert.deepEqual(delivered.receipt.applicable_actions, []);
    assert.deepEqual(delivered.receipt.completed_actions, []);
    assert.deepEqual(delivered.receipt.evidence, {
      external_actions: "not_applicable",
    });
    assert.equal(fs.readFileSync(projectStatePath, "utf8"), projectBefore);
    const result = fs.readFileSync(
      path.join(created.directory, "result.md"),
      "utf8",
    );
    assert.match(result, /## UAT[\s\S]*Status: `passed`/);
    assert.match(result, /## Handoff[\s\S]*Authority: `explicit_user`/);
    assert.match(
      result,
      /## Delivery[\s\S]*Receipt: `local_only`[\s\S]*Completed external actions: none/,
    );
  });

  test("supports deliberate non-applicability and records failed UAT", () => {
    createReadyTask(root, "no-uat");
    const decided = recordUat({
      cwd: root,
      taskId: "no-uat",
      outcome: "not_applicable",
      evidence: "This task changes only internal command validation.",
    });
    assert.equal(decided.state.uat.status, "not_applicable");

    createReadyTask(root, "uat-failure");
    const failed = recordUat({
      cwd: root,
      taskId: "uat-failure",
      outcome: "failed",
      evidence: "The save button remains disabled after editing.",
    });
    assert.equal(failed.state.status, "executing");
    assert.equal(failed.state.uat.status, "failed");
    assert.equal(
      deriveTaskResume({ cwd: root, taskId: "uat-failure" }).directive.action,
      "resume_direct_execution",
    );
  });

  test("does not render delivery evidence when revision-fenced persistence loses a race", () => {
    const created = createReadyTask(root, "stale-delivery");
    recordUat({
      cwd: root,
      taskId: "stale-delivery",
      outcome: "not_applicable",
      evidence: "No visible acceptance flow applies.",
    });
    authorizeHandoff({
      cwd: root,
      taskId: "stale-delivery",
      authorized: true,
      summary: "Local handoff recorded.",
    });
    const stale = readTask({ cwd: root, taskId: "stale-delivery" });
    const resultPath = path.join(created.directory, "result.md");
    const resultBefore = fs.readFileSync(resultPath, "utf8");
    persistTaskState(stale, {
      ...stale.state,
      updated_at: "2026-09-03T14:00:00.000Z",
    });
    const recordedAt = "2026-09-03T14:01:00.000Z";
    const receipt = {
      schema: "do.delivery-receipt.vnext.v1",
      epoch: 1,
      kind: "local_only",
      applicable_actions: [],
      completed_actions: [],
      evidence: { external_actions: "not_applicable" },
      recorded_at: recordedAt,
    };
    const unpersistedDelivery = {
      ...stale.state,
      status: "delivered",
      delivery: {
        epoch: 1,
        status: "recorded",
        authority: {
          type: "explicit_user",
          applicable_actions: [],
          recorded_at: recordedAt,
        },
        receipt,
        previous_receipts: [],
      },
      updated_at: recordedAt,
    };

    assert.throws(() => persistCompletionState(stale, unpersistedDelivery), {
      code: "TASK_STATE_REVISION_CONFLICT",
    });
    assert.equal(fs.readFileSync(resultPath, "utf8"), resultBefore);
    assert.doesNotMatch(resultBefore, /Receipt: `local_only`/);
    assert.equal(
      readTask({ cwd: root, taskId: "stale-delivery" }).state.status,
      "handed_off",
    );
  });

  test("rejects a newly delivered state that has no kernel receipt", () => {
    const task = createReadyTask(root, "receiptless-delivery");
    recordUat({
      cwd: root,
      taskId: "receiptless-delivery",
      outcome: "not_applicable",
      evidence: "No visible acceptance flow applies.",
    });
    authorizeHandoff({
      cwd: root,
      taskId: "receiptless-delivery",
      authorized: true,
      summary: "Local handoff recorded.",
    });
    const statePath = path.join(task.directory, "state.json");
    const receiptless = JSON.parse(fs.readFileSync(statePath, "utf8"));
    receiptless.status = "delivered";
    fs.writeFileSync(statePath, `${JSON.stringify(receiptless, null, 2)}\n`);

    assert.throws(
      () => readTask({ cwd: root, taskId: "receiptless-delivery" }),
      { code: "DELIVERY_RECEIPT_REQUIRED" },
    );
  });

  test("abandoning after failed UAT persists a readable terminal state", () => {
    const task = createReadyTask(root, "abandon-after-uat");
    recordUat({
      cwd: root,
      taskId: "abandon-after-uat",
      outcome: "failed",
      evidence: "The acceptance flow still fails.",
    });

    abandonTask({
      cwd: root,
      taskId: "abandon-after-uat",
      authorized: true,
      reason: "User cancelled this task after the failed acceptance check.",
    });

    const read = readTask({ cwd: root, taskId: "abandon-after-uat" });
    assert.equal(read.state.status, "abandoned");
    assert.equal(read.state.uat.status, "failed");
    assert.equal(read.state.abandonment.authorization, "explicit_user");
    assert.match(
      fs.readFileSync(path.join(task.directory, "result.md"), "utf8"),
      /## Abandonment[\s\S]*User cancelled this task/,
    );
    assert.deepEqual(discover({ cwd: root, kind: "task" }), {
      selection: "none",
      candidates: [],
    });
  });

  test("accepts UAT and handoff user text only as JSON data through the kernel", () => {
    createReadyTask(root, "safe-completion-input");
    const marker = path.join(root, "must-not-exist");
    const evidence = `Don't execute $(touch ${marker}) or \`commands\`.`;
    const uat = spawnSync(
      process.execPath,
      [
        KERNEL,
        "record-uat",
        "--id",
        "safe-completion-input",
        "--request-json",
        "-",
        "--cwd",
        root,
      ],
      {
        encoding: "utf8",
        input: JSON.stringify({ outcome: "passed", evidence }),
      },
    );
    assert.equal(uat.status, 0, uat.stderr);
    assert.equal(fs.existsSync(marker), false);

    const handoff = spawnSync(
      process.execPath,
      [
        KERNEL,
        "handoff",
        "--id",
        "safe-completion-input",
        "--request-json",
        "-",
        "--cwd",
        root,
      ],
      {
        encoding: "utf8",
        input: JSON.stringify({ authorized: true, summary: evidence }),
      },
    );
    assert.equal(handoff.status, 0, handoff.stderr);
    assert.equal(JSON.parse(handoff.stdout).state.status, "handed_off");
    const delivery = spawnSync(
      process.execPath,
      [
        KERNEL,
        "deliver",
        "--id",
        "safe-completion-input",
        "--request-json",
        "-",
        "--cwd",
        root,
      ],
      {
        encoding: "utf8",
        input: JSON.stringify({
          authorized: true,
          applicable_actions: [],
        }),
      },
    );
    assert.equal(delivery.status, 0, delivery.stderr);
    assert.equal(JSON.parse(delivery.stdout).state.status, "delivered");
    assert.equal(fs.existsSync(marker), false);
  });

  test("reopens delivered Managed work through bounded repair and retains its superseded receipt", () => {
    const task = makeManagedReady(root, "delivered-revision");
    recordUat({
      cwd: root,
      taskId: "delivered-revision",
      outcome: "passed",
      evidence: "The user accepted the original result.",
    });
    authorizeHandoff({
      cwd: root,
      taskId: "delivered-revision",
      authorized: true,
      summary: "Original result handed off.",
    });
    deliverTask({
      cwd: root,
      taskId: "delivered-revision",
      authorized: true,
      applicableActions: [],
    });

    const reopened = reopenManagedForCorrection({
      cwd: root,
      taskId: "delivered-revision",
      source: "pull_request",
      feedback: "The PR review found a reachable save-flow regression.",
      now: () => "2026-09-03T13:00:00.000Z",
    });

    assert.equal(reopened.state.status, "executing");
    assert.equal(reopened.state.reviews.repair.used, 1);
    assert.equal(reopened.state.reviews.code_review.used, 0);
    assert.equal(reopened.state.reviews.minimum_adjudication.code, 1);
    assert.equal(reopened.state.revision_epochs.current.number, 2);
    assert.equal(
      reopened.state.revision_epochs.current.artifact_namespace,
      "epoch-2",
    );
    assert.equal(reopened.state.revision_epochs.history.length, 1);
    assert.equal(
      reopened.state.revision_epochs.history[0].reviews.code_review.used,
      1,
    );
    assert.equal(
      reopened.state.revision_epochs.history[0].delivery.receipt.kind,
      "local_only",
    );
    assert.equal(reopened.state.delivery.status, "pending");
    assert.equal(reopened.state.delivery.authority, null);
    assert.equal(reopened.state.delivery.previous_receipts.length, 1);
    assert.equal(
      reopened.state.delivery.previous_receipts[0].receipt.kind,
      "local_only",
    );
    assert.equal(reopened.state.revision_request.source, "pull_request");
    const resumed = deriveTaskResume({
      cwd: root,
      taskId: "delivered-revision",
    });
    assert.equal(resumed.directive.action, "resume_consumed_repair");
    assert.equal(resumed.revision_epoch.number, 2);
    assert.equal(resumed.revision_epochs.history.length, 1);
    assert.match(
      fs.readFileSync(path.join(task.directory, "result.md"), "utf8"),
      /## Revision[\s\S]*Status: `pending`[\s\S]*pull_request/,
    );

    finishCorrection({
      cwd: root,
      taskId: "delivered-revision",
      kind: "repair",
    });
    consumeReview({ cwd: root, taskId: "delivered-revision", kind: "code" });
    const failedAttempt = claimAttempt({
      cwd: root,
      taskId: "delivered-revision",
      role: "code_review",
      provider: "claude",
      access: "read",
    }).attempt;
    const providerFailure = recordReviewProviderResult({
      cwd: root,
      taskId: "delivered-revision",
      kind: "code",
      ordinal: 1,
      attemptId: failedAttempt.id,
      fence: failedAttempt.fence,
      failure: {
        errorCode: "PROVIDER_FAILED",
        message: "The reviewer process exited before returning JSON.",
      },
    });
    assert.equal(providerFailure.state.reviews.code_review.used, 0);
    assert.equal(providerFailure.state.reviews.repair.used, 1);
    assert.equal(
      fs.existsSync(
        path.join(task.directory, "reviews", "epoch-2-code-1-provider-1.md"),
      ),
      true,
    );
    const attempt = claimAttempt({
      cwd: root,
      taskId: "delivered-revision",
      role: "code_review",
      provider: "claude",
      access: "read",
    }).attempt;
    recordReviewProviderResult({
      cwd: root,
      taskId: "delivered-revision",
      kind: "code",
      ordinal: 1,
      attemptId: attempt.id,
      fence: attempt.fence,
      response: JSON.stringify({ verdict: "approved", findings: [] }),
    });
    recordReviewAdjudication({
      cwd: root,
      taskId: "delivered-revision",
      kind: "code",
      ordinal: 1,
      inputScope: "The corrected implementation after delivered-task feedback.",
      blockers: [],
    });
    transitionTask({
      cwd: root,
      taskId: "delivered-revision",
      expectedStatus: "verifying",
      nextStatus: "ready",
    });
    recordUat({
      cwd: root,
      taskId: "delivered-revision",
      outcome: "passed",
      evidence: "The revised flow now passes.",
    });
    authorizeHandoff({
      cwd: root,
      taskId: "delivered-revision",
      authorized: true,
      summary: "Revised result handed off.",
    });
    const redelivered = deliverTask({
      cwd: root,
      taskId: "delivered-revision",
      authorized: true,
      applicableActions: [],
    });
    assert.equal(redelivered.state.revision_request, null);
    assert.equal(redelivered.state.delivery.previous_receipts.length, 1);
    assert.equal(redelivered.receipt.epoch, 2);

    const reopenedAgain = reopenManagedForCorrection({
      cwd: root,
      taskId: "delivered-revision",
      source: "user",
      feedback: "The user found another concrete save-flow regression.",
      now: () => "2026-09-03T14:00:00.000Z",
    });
    assert.equal(reopenedAgain.state.revision_epochs.current.number, 3);
    assert.equal(reopenedAgain.state.revision_epochs.history.length, 2);
    assert.deepEqual(
      reopenedAgain.state.revision_epochs.history.map((epoch) => epoch.number),
      [1, 2],
    );
    assert.equal(
      reopenedAgain.state.revision_epochs.history[1].reviews.code_review.used,
      1,
    );
    assert.equal(
      reopenedAgain.state.revision_epochs.history[1].reviews
        .provider_failures[0].failures.length,
      1,
    );
    assert.equal(reopenedAgain.state.reviews.code_review.used, 0);
    assert.equal(reopenedAgain.state.reviews.repair.used, 1);
  });

  test("opens an exhausted delivered task with fresh limits and preserves old accounting", () => {
    const task = makeManagedReady(root, "exhausted-revision", {
      exhausted: true,
    });
    const statePath = path.join(task.directory, "state.json");
    const oldState = JSON.parse(fs.readFileSync(statePath, "utf8"));
    oldState.reviews.code_review.limit = 4;
    oldState.reviews.overrides.code_review = {
      limit: 4,
      reason: "Finish the original delivery epoch.",
      recorded_at: "2026-09-03T12:00:00.000Z",
    };
    fs.writeFileSync(statePath, `${JSON.stringify(oldState, null, 2)}\n`);
    recordUat({
      cwd: root,
      taskId: "exhausted-revision",
      outcome: "not_applicable",
      evidence: "No visible acceptance flow applies.",
    });
    authorizeHandoff({
      cwd: root,
      taskId: "exhausted-revision",
      authorized: true,
      summary: "Result handed off.",
    });
    deliverTask({
      cwd: root,
      taskId: "exhausted-revision",
      authorized: true,
      applicableActions: [],
    });
    const reopened = reopenManagedForCorrection({
      cwd: root,
      taskId: "exhausted-revision",
      source: "user",
      feedback: "The user found a concrete regression.",
    });
    assert.equal(reopened.state.status, "executing");
    assert.deepEqual(reopened.state.revision_epochs.history[0].reviews.repair, {
      limit: 3,
      used: 3,
    });
    assert.deepEqual(
      reopened.state.revision_epochs.history[0].reviews.code_review,
      { limit: 4, used: 3 },
    );
    assert.equal(
      reopened.state.revision_epochs.history[0].reviews.overrides.code_review
        .limit,
      4,
    );
    assert.deepEqual(reopened.state.reviews.repair, { limit: 3, used: 1 });
    assert.deepEqual(reopened.state.reviews.code_review, { limit: 3, used: 0 });
    assert.equal(reopened.state.reviews.overrides.code_review, null);
    assert.equal(reopened.state.reviews.pending_adjudication, null);
    assert.equal(reopened.state.reviews.latest_repair_anchor, null);
    assert.equal(reopened.state.reviews.latest_approved_scope, null);

    reopened.state.revision_epochs.history[0].reviews.accounting_version = 1;
    fs.writeFileSync(statePath, JSON.stringify(reopened.state));
    assert.throws(() => readTask({ cwd: root, taskId: "exhausted-revision" }), {
      code: "INVALID_REVIEW_STATE",
    });
  });

  test("refuses delivered replanning before delivery without resetting spent budgets", () => {
    const options = { cwd: root, taskId: "undelivered-replan" };
    makeManagedReady(root, options.taskId, { exhausted: true });
    function refuseReplan() {
      const before = readTask(options).state;
      assert.throws(
        () =>
          reopenManagedForCorrection({
            ...options,
            source: "user",
            feedback: "Revise the approved design.",
            kind: "replan",
          }),
        { code: "MANAGED_REOPEN_NOT_AVAILABLE" },
      );
      assert.deepEqual(readTask(options).state, before);
    }
    refuseReplan();
    recordUat({ ...options, outcome: "passed", evidence: "Accepted." });
    authorizeHandoff({ ...options, authorized: true, summary: "Ready." });
    refuseReplan();
  });

  test("refuses a non-delivered fresh-epoch reset without mutating state", () => {
    makeManagedReady(root, "invalid-epoch-reset");
    const statePath = path.join(
      root,
      ".do",
      "tasks",
      "invalid-epoch-reset",
      "state.json",
    );
    const verifying = JSON.parse(fs.readFileSync(statePath, "utf8"));
    verifying.status = "verifying";
    fs.writeFileSync(statePath, `${JSON.stringify(verifying, null, 2)}\n`);
    const before = fs.readFileSync(statePath, "utf8");
    assert.throws(
      () =>
        reopenManagedForCorrection({
          cwd: root,
          taskId: "invalid-epoch-reset",
          source: "user",
          feedback: "Attempt to manufacture a new epoch before delivery.",
        }),
      { code: "MANAGED_REOPEN_NOT_AVAILABLE" },
    );
    assert.equal(fs.readFileSync(statePath, "utf8"), before);
  });
});
