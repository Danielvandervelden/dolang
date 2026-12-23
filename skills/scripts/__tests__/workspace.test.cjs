"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("node:child_process");
const { afterEach, beforeEach, describe, test } = require("node:test");
const {
  authorizeHandoff,
  deliverTask,
  recordUat,
} = require("../completion.cjs");
const { deriveTaskResume, discover } = require("../resume.cjs");
const { buildContextPack } = require("../context-pack.cjs");
const { addItem, claimItem, completeItem } = require("../backlog.cjs");
const { PROJECT_STATE_SCHEMA, readProject } = require("../project-state.cjs");
const {
  beginVerification,
  finishVerification,
  runVerificationCheck,
} = require("../verification.cjs");

const {
  beginCorrection,
  abandonTask,
  acquireTaskStateLock,
  cancelAttempt,
  claimAttempt,
  completeAttempt,
  consumeReview,
  createTask,
  finishCorrection,
  readTask,
  recordReviewAdjudication,
  recordReviewProviderResult,
  reopenManagedForCorrection,
  transitionTask,
  validateState,
  TASK_WORKTREE_LIFECYCLE_SCHEMA,
} = require("../task-state.cjs");
const {
  captureRepairAnchor,
  captureReviewScope,
  captureWorkspaceBaseline,
  cleanupTaskWorktree,
  createTaskWorktree,
  inspectWorkspace,
  readReviewScope,
  recoverTaskWorktreeCreate,
  relocateTaskPaths,
  reopenArchivedTaskWorktree,
  resolveProjectConfigRoot,
  resolveRepositoryTask,
  resolveWorkspaceIdentity,
  runGitRaw,
  verifyDeliveryEvidence,
  VNextWorkspaceError,
} = require("../workspace.cjs");

const COORDINATION = {
  host: "codex",
  review_providers: {
    plan_review: {
      role: "plan_review",
      host: "codex",
      provider: "claude",
      model: null,
      deadline_ms: 900_000,
    },
    code_review: {
      role: "code_review",
      host: "codex",
      provider: "claude",
      model: null,
      deadline_ms: 900_000,
    },
  },
};
const NO_CONTEXT = {
  status: "none_configured",
  database_index: null,
  project_document: null,
  documents: [],
  backend_verification: null,
  contract_sources: [],
};

describe("vNext immutable Git workspace", () => {
  let root;
  let remoteRoot;

  function git(...args) {
    const result = spawnSync("git", ["-C", root, ...args], {
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }

  function initializeRepository() {
    git("init", "-b", "main");
    git("config", "user.name", "Test User");
    git("config", "user.email", "test@example.com");
    for (const [name, content] of [
      ["dirty.txt", "committed\n"],
      ["staged.txt", "committed\n"],
      ["deleted.txt", "committed\n"],
      ["rename-old.txt", "committed\n"],
    ]) {
      fs.writeFileSync(path.join(root, name), content);
    }
    git("add", ".");
    git("commit", "-m", "test: initial");
  }

  function advanceToExecution(taskId, cwd) {
    consumeReview({ cwd, taskId, kind: "plan" });
    const attempt = claimAttempt({
      cwd,
      taskId,
      role: "plan_review",
      provider: "claude",
      access: "read",
    }).attempt;
    recordReviewProviderResult({
      cwd,
      taskId,
      kind: "plan",
      ordinal: 1,
      attemptId: attempt.id,
      fence: attempt.fence,
      response: JSON.stringify({ verdict: "pass", findings: [] }),
    });
    recordReviewAdjudication({
      cwd,
      taskId,
      kind: "plan",
      ordinal: 1,
      inputScope: "current plan.md",
      blockers: [],
    });
    transitionTask({
      cwd,
      taskId,
      expectedStatus: "scoped",
      nextStatus: "planned",
    });
    transitionTask({
      cwd,
      taskId,
      expectedStatus: "planned",
      nextStatus: "executing",
    });
  }

  function advanceToVerification(taskId, cwd = root) {
    advanceToExecution(taskId, cwd);
    transitionTask({
      cwd,
      taskId,
      expectedStatus: "executing",
      nextStatus: "verifying",
    });
  }

  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "do-vnext-workspace-")),
    );
    initializeRepository();
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    if (remoteRoot) fs.rmSync(remoteRoot, { recursive: true, force: true });
  });

  test("config resolution refuses contradictory and ambiguous matching ownership", () => {
    const taskId = "config-owner";
    const created = createTaskWorktree({
      baseRef: "HEAD",
      integrationRoot: root,
      taskId,
      branch: "feat/config-owner",
      initialize(cwd, lifecycle) {
        return createTask({
          cwd,
          taskId,
          title: taskId,
          goal: "Resolve the owning project.",
          mode: "managed",
          workspace: captureWorkspaceBaseline({ cwd, taskId }),
          lifecycle,
          coordination: COORDINATION,
          projectContext: NO_CONTEXT,
        });
      },
    });
    const cwd = created.task_root;
    const statePath = path.join(created.task.directory, "state.json");
    const original = fs.readFileSync(statePath, "utf8");
    assert.equal(resolveProjectConfigRoot(cwd), root);
    const invalid = JSON.parse(original);
    invalid.lifecycle.task_root = root;
    fs.writeFileSync(statePath, JSON.stringify(invalid));
    assert.throws(() => resolveProjectConfigRoot(cwd), {
      code: "INVALID_TASK_WORKTREE_LIFECYCLE",
    });
    invalid.lifecycle = null;
    invalid.status = "invalid";
    fs.writeFileSync(statePath, JSON.stringify(invalid));
    assert.throws(() => resolveProjectConfigRoot(cwd));
    fs.writeFileSync(statePath, original);

    createTask({
      cwd,
      taskId: "owner",
      title: "Conflicting owner",
      goal: "Refuse ambiguous ownership.",
      mode: "managed",
      workspace: created.task.state.workspace,
      lifecycle: {
        ...created.task.state.lifecycle,
        integration_root: path.join(root, ".do", "worktrees", "config"),
      },
      coordination: COORDINATION,
      projectContext: NO_CONTEXT,
    });
    assert.throws(() => resolveProjectConfigRoot(cwd), {
      code: "WORKSPACE_AMBIGUOUS",
    });
  });

  test("config resolution validates registered same-repository integration ownership for recorded sibling tasks", () => {
    const integration = path.join(root, "integration");
    const taskRoot = path.join(root, "integration-config-owner");
    git("worktree", "add", "-b", "integration", integration);
    git("worktree", "add", "-b", "feat/config-owner", taskRoot);
    const workspace = captureWorkspaceBaseline({
      cwd: taskRoot,
      taskId: "config-owner",
    });
    createTask({
      cwd: taskRoot,
      taskId: "config-owner",
      title: "Sibling owner",
      goal: "Use the recorded integration.",
      mode: "managed",
      workspace,
      lifecycle: {
        schema: TASK_WORKTREE_LIFECYCLE_SCHEMA,
        integration_root: integration,
        task_root: taskRoot,
        repository: workspace.repository,
        git_dir: workspace.git_dir,
        branch_ref: workspace.branch_ref,
        created_at: new Date().toISOString(),
      },
      coordination: COORDINATION,
      projectContext: NO_CONTEXT,
    });
    assert.equal(resolveProjectConfigRoot(taskRoot), integration);
    abandonTask({
      cwd: taskRoot,
      taskId: "config-owner",
      authorized: true,
      reason: "Terminal but still owns the checkout.",
    });
    assert.equal(resolveProjectConfigRoot(taskRoot), integration);
    git("worktree", "remove", integration);
    fs.mkdirSync(integration);
    fs.writeFileSync(
      path.join(integration, ".git"),
      `gitdir: ${path.join(root, ".git")}\n`,
    );
    assert.throws(() => resolveProjectConfigRoot(taskRoot), {
      code: "WORKSPACE_NOT_REGISTERED",
    });
    fs.unlinkSync(path.join(integration, ".git"));
    const foreign = spawnSync(
      "git",
      ["-C", integration, "init", "-b", "main"],
      { encoding: "utf8" },
    );
    assert.equal(foreign.status, 0, foreign.stderr);
    assert.throws(() => resolveProjectConfigRoot(taskRoot), {
      code: "WORKSPACE_FOREIGN",
    });
  });

  test("config resolution stays local without a lifecycle owner despite parent settings and unrelated history", () => {
    const ordinary = path.join(root, "ordinary");
    fs.mkdirSync(path.join(ordinary, ".do", "tasks", "invalid-history"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(root, ".do"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".do", "config.json"),
      '{"models":{"execution":{"model":"parent-model"}}}',
    );
    fs.writeFileSync(
      path.join(ordinary, ".do", "tasks", "invalid-history", "state.json"),
      JSON.stringify({ lifecycle: { task_root: root } }),
    );
    createTask({
      cwd: ordinary,
      taskId: "old-task",
      title: "Old task",
      goal: "Keep pre-lifecycle config local.",
      mode: "direct",
    });
    assert.equal(resolveProjectConfigRoot(ordinary), ordinary);
    assert.equal(resolveProjectConfigRoot(root), root);
    const outsideGit = fs.mkdtempSync(
      path.join(os.tmpdir(), "do-local-config-"),
    );
    try {
      assert.equal(resolveProjectConfigRoot(outsideGit), outsideGit);
    } finally {
      fs.rmSync(outsideGit, { recursive: true, force: true });
    }
  });

  test("derives review scope from changes after a mixed dirty baseline without touching the real index", () => {
    fs.writeFileSync(path.join(root, "prebaseline-commit.txt"), "present\n");
    git("add", "prebaseline-commit.txt");
    git("commit", "-m", "test: prebaseline commit");
    fs.writeFileSync(path.join(root, "staged.txt"), "preexisting staged\n");
    git("add", "staged.txt");
    fs.writeFileSync(path.join(root, "dirty.txt"), "preexisting dirty\n");
    fs.unlinkSync(path.join(root, "deleted.txt"));
    fs.renameSync(
      path.join(root, "rename-old.txt"),
      path.join(root, "rename-new.txt"),
    );
    fs.writeFileSync(
      path.join(root, "preexisting-untracked.txt"),
      "preexisting\n",
    );

    const workspace = captureWorkspaceBaseline({
      cwd: root,
      taskId: "mixed-boundary",
    });
    createTask({
      cwd: root,
      taskId: "mixed-boundary",
      title: "Mixed boundary",
      goal: "Review only task-owned changes.",
      mode: "managed",
      workspace,
      coordination: COORDINATION,
      projectContext: NO_CONTEXT,
    });
    advanceToVerification("mixed-boundary");

    fs.writeFileSync(
      path.join(root, "dirty.txt"),
      "task-owned dirty revision\n",
    );
    fs.writeFileSync(path.join(root, "task-owned.txt"), "new task file\n");
    consumeReview({ cwd: root, taskId: "mixed-boundary", kind: "code" });
    const indexBefore = git("diff", "--cached", "--raw");
    const captured = captureReviewScope({
      cwd: root,
      taskId: "mixed-boundary",
    });

    assert.equal(git("diff", "--cached", "--raw"), indexBefore);
    assert.deepEqual(captured.scope.changed_files.sort(), [
      "dirty.txt",
      "task-owned.txt",
    ]);
    const patch = fs.readFileSync(captured.scope.patch_path, "utf8");
    assert.match(patch, /task-owned dirty revision/);
    assert.match(patch, /task-owned\.txt/);
    assert.doesNotMatch(patch, /preexisting staged/);
    assert.doesNotMatch(patch, /preexisting-untracked/);
    assert.doesNotMatch(patch, /rename-new/);
    assert.doesNotMatch(patch, /deleted\.txt/);
    assert.doesNotMatch(patch, /\.do\/tasks\/mixed-boundary/);

    const attempt = claimAttempt({
      cwd: root,
      taskId: "mixed-boundary",
      role: "code_review",
      provider: "claude",
      access: "read",
    }).attempt;
    recordReviewProviderResult({
      cwd: root,
      taskId: "mixed-boundary",
      kind: "code",
      ordinal: 1,
      attemptId: attempt.id,
      fence: attempt.fence,
      response: JSON.stringify({
        verdict: "findings",
        findings: [
          {
            proposed_severity: "blocking",
            failure_kind: "runtime_contract",
            location: "dirty.txt:1",
            acceptance_criterion: "Review only task-owned changes.",
            evidence: "The task revision still needs correction.",
            reachable_state: "The changed file is consumed.",
            observable_outcome: "The task-owned value is wrong.",
            correction: "Write the repaired value.",
          },
        ],
      }),
    });
    recordReviewAdjudication({
      cwd: root,
      taskId: "mixed-boundary",
      kind: "code",
      ordinal: 1,
      blockers: ["The task-owned value is wrong."],
    });
    beginCorrection({ cwd: root, taskId: "mixed-boundary", kind: "repair" });
    captureRepairAnchor({ cwd: root, taskId: "mixed-boundary" });
    fs.writeFileSync(path.join(root, "dirty.txt"), "repaired task value\n");
    finishCorrection({ cwd: root, taskId: "mixed-boundary", kind: "repair" });
    consumeReview({ cwd: root, taskId: "mixed-boundary", kind: "code" });
    const repairScope = captureReviewScope({
      cwd: root,
      taskId: "mixed-boundary",
    }).scope;
    assert.equal(repairScope.base_kind, "repair");
    assert.deepEqual(repairScope.changed_files, ["dirty.txt"]);
    const repairPatch = fs.readFileSync(repairScope.patch_path, "utf8");
    assert.match(repairPatch, /repaired task value/);
    assert.doesNotMatch(repairPatch, /task-owned\.txt/);
  });

  function reserveCodeScope() {
    const options = { cwd: root, taskId: "review-patch" };
    createTask({
      ...options,
      title: "Review patch",
      goal: "Review the exact Git output.",
      mode: "managed",
      workspace: captureWorkspaceBaseline(options),
    });
    advanceToVerification(options.taskId);
    consumeReview({ ...options, kind: "code" });
    return options;
  }

  test("captures, briefs and adjudicates a patch above 64 MiB", async () => {
    const options = reserveCodeScope();
    const block = `${"x".repeat(1023)}\n`.repeat(1024);
    for (let i = 0; i < 64; i++) {
      fs.writeFileSync(path.join(root, `generated-${i}.txt`), block);
    }
    const { scope } = captureReviewScope(options);
    const expected = path.join(root, ".git", "expected.patch");
    const fd = fs.openSync(expected, "wx");
    try {
      const diff = spawnSync(
        "git",
        [
          "-C",
          root,
          "diff",
          "--binary",
          "--full-index",
          "--find-renames",
          scope.base_tree,
          scope.final_tree,
          "--",
        ],
        { stdio: ["ignore", fd, "pipe"] },
      );
      assert.equal(diff.status, 0, diff.stderr.toString());
    } finally {
      fs.closeSync(fd);
    }
    const size = fs.statSync(expected).size;
    assert.ok(size > 64 * 1024 * 1024);
    assert.equal(fs.statSync(scope.patch_path).size, size);
    for (const file of [expected, scope.patch_path]) {
      const hash = crypto.createHash("sha256");
      for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
      assert.equal(hash.digest("hex"), scope.patch_digest);
    }
    const { attempt } = claimAttempt({
      ...options,
      role: "code_review",
      provider: "claude",
      access: "read",
    });
    const brief = spawnSync(
      process.execPath,
      [path.join(__dirname, "../kernel.cjs"), "brief", "--request-json", "-"],
      {
        cwd: root,
        encoding: "utf8",
        input: JSON.stringify({
          role: "code_review",
          task_id: options.taskId,
          ordinal: scope.ordinal,
          attempt_id: attempt.id,
          attempt_fence: attempt.fence,
        }),
      },
    );
    assert.equal(brief.status, 0, brief.stderr);
    assert.match(brief.stdout, /Patch elided/);
    const review = { kind: "code", ordinal: scope.ordinal };
    recordReviewProviderResult({
      ...options,
      ...review,
      attemptId: attempt.id,
      fence: attempt.fence,
      response: '{"verdict":"approved","findings":[]}',
    });
    const { state } = refreshKernel(options, "adjudicate-review", {
      ...review,
      blockers: [],
    });
    assert.equal(
      state.reviews.latest_approved_scope.patch_digest,
      scope.patch_digest,
    );
  });

  test("bounds Git failures and retries a partial or conflicting capture without deleting existing evidence", () => {
    const options = reserveCodeScope();
    fs.writeFileSync(path.join(root, "dirty.txt"), "review me\n");
    const reviews = path.join(readTask(options).directory, "reviews");
    const original = fs.readdirSync(reviews);
    const refs = git("for-each-ref");
    const pending = readTask(options).state.reviews.pending_adjudication;
    function assertRetryable() {
      assert.deepEqual(
        readTask(options).state.reviews.pending_adjudication,
        pending,
      );
      assert.equal(git("for-each-ref"), refs);
      assert.deepEqual(fs.readdirSync(reviews), original);
    }

    const bin = fs.mkdtempSync(path.join(root, ".git", "capture-git-"));
    const realGit = spawnSync("sh", ["-c", "command -v git"], {
      encoding: "utf8",
    }).stdout.trim();
    fs.writeFileSync(
      path.join(bin, "git"),
      `#!${process.execPath}
const args = process.argv.slice(2);
if (args[2] === "noisy" || (args[2] === "diff" && args[3] === "--binary")) {
  process.stdout.write("partial".repeat(4096) + "stdout end");
  if (args[2] === "diff") process.stderr.write("\\x01".repeat(10000) + "stderr end");
  process.exitCode = 23;
} else {
  process.exit(require("node:child_process").spawnSync(
    ${JSON.stringify(realGit)}, args, { stdio: "inherit" },
  ).status ?? 1);
}
`,
      { mode: 0o700 },
    );
    const env = { PATH: `${bin}${path.delimiter}${process.env.PATH}` };
    const failure = refreshKernel(
      options,
      "capture-review-scope",
      null,
      "WORKSPACE_GIT_FAILED",
      env,
    );
    assert.ok(Buffer.byteLength(JSON.stringify(failure, null, 2)) < 8000);
    assert.equal(failure.details.status, 23);
    assert.match(failure.details.cause, /stderr end$/);
    assertRetryable();
    assert.throws(
      () => runGitRaw(root, ["noisy"], { env, encoding: null }),
      (error) =>
        error.code === "WORKSPACE_GIT_FAILED" &&
        error.details.status === 23 &&
        error.details.cause.length <= 512 &&
        error.details.cause.endsWith("stdout end"),
    );
    assert.throws(
      () => runGitRaw(root, ["noisy"], { env, maxBuffer: 128 }),
      (error) =>
        error.code === "WORKSPACE_GIT_FAILED" &&
        error.details.error_code === "ENOBUFS",
    );

    const conflict = path.join(reviews, "code-1.files.json");
    fs.writeFileSync(conflict, "pre-existing evidence");
    assert.throws(() => captureReviewScope(options), { code: "EEXIST" });
    assert.equal(fs.readFileSync(conflict, "utf8"), "pre-existing evidence");
    fs.unlinkSync(conflict);
    assertRetryable();
    assert.equal(captureReviewScope(options).scope.ordinal, pending.ordinal);
  });

  test("rejects a patch byte change even when both bytes decode identically", () => {
    const options = reserveCodeScope();
    fs.writeFileSync(path.join(root, "dirty.txt"), "café\n", "latin1");
    const { scope } = captureReviewScope(options);
    const raw = runGitRaw(
      root,
      [
        "diff",
        "--binary",
        "--full-index",
        "--find-renames",
        scope.base_tree,
        scope.final_tree,
        "--",
      ],
      { encoding: null },
    ).stdout;
    assert.deepEqual(fs.readFileSync(scope.patch_path), raw);
    const request = { ...options, ordinal: scope.ordinal };
    const { patch } = readReviewScope(request);
    assert.match(patch, /caf\uFFFD/);
    raw[raw.indexOf(0xe9)] = 0xe8;
    assert.equal(raw.toString("utf8"), patch);
    fs.writeFileSync(scope.patch_path, raw);
    assert.throws(() => readReviewScope(request), {
      code: "REVIEW_SCOPE_INVALID",
    });
  });

  function createDirectWorktree(taskId) {
    return createTaskWorktree({
      baseRef: "HEAD",
      integrationRoot: root,
      taskId,
      branch: `fix/${taskId}`,
      initialize(cwd, lifecycle) {
        return createTask({
          cwd,
          taskId,
          title: taskId,
          goal: "Keep task state out of Git status.",
          mode: "direct",
          workspace: captureWorkspaceBaseline({ cwd, taskId }),
          lifecycle,
          coordination: COORDINATION,
          projectContext: NO_CONTEXT,
        });
      },
    });
  }

  test("excludes only task state from status and preserves shared exclusions across creation and safe cleanup", () => {
    const exclude = path.join(root, ".git", "info", "exclude");
    const existing = "/local.txt\n/.do/worktrees/\n/.do/task-archives/";
    fs.writeFileSync(exclude, existing);
    const taskId = "clean-status";
    const { task_root: cwd } = createDirectWorktree(taskId);
    assert.equal(git("-C", cwd, "status", "--porcelain"), "");
    const unrelated = path.join(cwd, ".do", "notes.txt");
    fs.writeFileSync(unrelated, "visible\n");
    assert.equal(
      git("-C", cwd, "status", "--porcelain", "--untracked-files=all"),
      "?? .do/notes.txt",
    );
    fs.unlinkSync(unrelated);
    const exclusions = fs.readFileSync(exclude, "utf8");
    assert.equal(exclusions, `${existing}\n/.do/tasks/\n`);
    createDirectWorktree("another-task");
    assert.equal(fs.readFileSync(exclude, "utf8"), exclusions);
    abandonTask({ cwd, taskId, authorized: true, reason: "Fixture complete." });
    cleanupTaskWorktree({ cwd: root, taskId, destructive: false });
    assert.equal(fs.existsSync(cwd), false);
  });

  test("adding the task exclusion preserves a sibling's frozen verification digest", () => {
    const taskId = "older-task";
    const { task_root: cwd } = createDirectWorktree(taskId);
    const exclude = path.join(root, ".git", "info", "exclude");
    fs.writeFileSync(
      exclude,
      fs.readFileSync(exclude, "utf8").replace("/.do/tasks/\n", ""),
    );
    assert.equal(git("-C", cwd, "status", "--porcelain"), "?? .do/");
    const options = { cwd, taskId };
    transitionTask({
      ...options,
      expectedStatus: "scoped",
      nextStatus: "executing",
    });
    transitionTask({
      ...options,
      expectedStatus: "executing",
      nextStatus: "verifying",
    });
    beginVerification({
      ...options,
      checks: [
        {
          id: "diff",
          command: ["git", "diff", "--check"],
          protects: "Check tracked edits for whitespace errors.",
        },
      ],
    });
    createDirectWorktree("newer-task");
    assert.equal(git("-C", cwd, "status", "--porcelain"), "");
    const checked = runVerificationCheck({ ...options, checkId: "diff" });
    assert.equal(checked.outcome.status, "passed");
  });

  test("creates a deterministic isolated task and preserves dirty work until explicit cleanup authority", () => {
    fs.writeFileSync(
      path.join(root, ".gitignore"),
      ".env\nnode_modules/\ndist/\n.do/tasks/\n",
    );
    git("add", ".gitignore");
    git("commit", "-m", "test: ignore local and generated files");
    const integrationStatus = git("status", "--porcelain=v2", "-z");
    const integrationBranch = git("symbolic-ref", "HEAD");
    const integrationHead = git("rev-parse", "HEAD");
    const integrationIndex = fs.readFileSync(path.join(root, ".git", "index"));
    const created = createTaskWorktree({
      baseRef: "HEAD",
      integrationRoot: root,
      taskId: "isolated-lifecycle",
      branch: "feat/isolated-lifecycle",
      initialize(taskRoot, lifecycle) {
        const workspace = captureWorkspaceBaseline({
          cwd: taskRoot,
          taskId: "isolated-lifecycle",
        });
        return createTask({
          cwd: taskRoot,
          taskId: "isolated-lifecycle",
          title: "Isolated lifecycle",
          goal: "Create and clean only one task worktree.",
          mode: "direct",
          workspace,
          lifecycle,
          coordination: COORDINATION,
          projectContext: NO_CONTEXT,
        });
      },
    });
    const expectedRoot = path.join(
      root,
      ".do",
      "worktrees",
      "isolated-lifecycle",
    );
    assert.equal(created.task_root, expectedRoot);
    assert.equal(fs.existsSync(path.join(expectedRoot, "node_modules")), false);
    assert.equal(git("symbolic-ref", "HEAD"), integrationBranch);
    assert.equal(git("status", "--porcelain=v2", "-z"), integrationStatus);
    assert.equal(git("rev-parse", "HEAD"), integrationHead);
    assert.deepEqual(
      fs.readFileSync(path.join(root, ".git", "index")),
      integrationIndex,
    );
    assert.equal(
      git("check-ignore", ".do/worktrees/isolated-lifecycle/dirty.txt"),
      ".do/worktrees/isolated-lifecycle/dirty.txt",
    );
    for (const cwd of [root, expectedRoot]) {
      assert.equal(
        resolveRepositoryTask({ cwd, taskId: "isolated-lifecycle" }).root,
        expectedRoot,
      );
    }
    assert.equal(
      inspectWorkspace({ cwd: expectedRoot, taskId: "isolated-lifecycle" })
        .verified,
      true,
    );
    fs.writeFileSync(path.join(created.task.directory, "Z-entry.txt"), "Z\n");
    fs.writeFileSync(path.join(created.task.directory, "a-entry.txt"), "a\n");

    abandonTask({
      cwd: expectedRoot,
      taskId: "isolated-lifecycle",
      authorized: true,
      reason: "The caller explicitly abandoned this test task.",
    });
    const dirtyPath = path.join(expectedRoot, "preserve-me.txt");
    fs.writeFileSync(dirtyPath, "uncommitted\n");
    assert.throws(
      () =>
        cleanupTaskWorktree({
          cwd: root,
          taskId: "isolated-lifecycle",
          destructive: false,
        }),
      (error) => error.code === "TASK_WORKTREE_PRESERVATION_REQUIRED",
    );
    assert.equal(fs.existsSync(dirtyPath), true);
    fs.unlinkSync(dirtyPath);

    const ignoredUserFile = path.join(expectedRoot, ".env");
    fs.writeFileSync(ignoredUserFile, "SECRET=preserve-me\n");
    fs.mkdirSync(path.join(expectedRoot, "node_modules", "generated"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(expectedRoot, "node_modules", "generated", "index.js"),
      "generated\n",
    );
    fs.mkdirSync(path.join(expectedRoot, "dist"), { recursive: true });
    fs.writeFileSync(path.join(expectedRoot, "dist", "bundle.js"), "built\n");
    assert.throws(
      () =>
        cleanupTaskWorktree({
          cwd: root,
          taskId: "isolated-lifecycle",
          destructive: true,
        }),
      (error) =>
        error.code === "TASK_WORKTREE_IGNORED_CONTENT" &&
        error.details.paths.includes(".env"),
    );
    assert.equal(
      fs.readFileSync(ignoredUserFile, "utf8"),
      "SECRET=preserve-me\n",
    );
    fs.unlinkSync(ignoredUserFile);

    const cleaned = cleanupTaskWorktree({
      cwd: root,
      taskId: "isolated-lifecycle",
      destructive: false,
    });
    assert.equal(fs.existsSync(expectedRoot), false);
    assert.equal(fs.existsSync(cleaned.archive), true);
    assert.equal(
      git("show-ref", "--verify", "refs/heads/feat/isolated-lifecycle").length >
        0,
      true,
    );
    const archived = resolveRepositoryTask({
      cwd: root,
      taskId: "isolated-lifecycle",
    });
    assert.equal(archived.location, "archive");
    assert.equal(archived.state.cleanup.status, "completed");
    const manifestPaths = archived.state.cleanup.manifest.entries.map(
      (entry) => entry.path,
    );
    assert.ok(
      manifestPaths.indexOf("Z-entry.txt") <
        manifestPaths.indexOf("a-entry.txt"),
    );
    assert.equal(
      git(
        "check-ignore",
        "--no-index",
        ".do/task-archives/isolated-lifecycle/state.json",
      ),
      ".do/task-archives/isolated-lifecycle/state.json",
    );

    git("add", "-f", ".do/task-archives/isolated-lifecycle");
    git("commit", "-m", "test: reproduce a committed archive");
    const replicaRoot = path.join(
      path.dirname(root),
      `${path.basename(root)}-archive-replica`,
    );
    git("worktree", "add", "-b", "feat/archive-replica", replicaRoot);
    try {
      const resolvedFromReplica = resolveRepositoryTask({
        cwd: replicaRoot,
        taskId: "isolated-lifecycle",
      });
      assert.equal(resolvedFromReplica.root, root);
      assert.equal(resolvedFromReplica.location, "archive");
      assert.deepEqual(
        resolvedFromReplica.inventory.artifacts
          .filter((artifact) => artifact.id === "isolated-lifecycle")
          .map((artifact) => artifact.directory),
        [cleaned.archive],
      );
      const holding = `${cleaned.archive}.holding`;
      fs.renameSync(cleaned.archive, holding);
      try {
        assert.throws(
          () =>
            resolveRepositoryTask({
              cwd: replicaRoot,
              taskId: "isolated-lifecycle",
            }),
          (error) => error.code === "TASK_ARCHIVE_NON_AUTHORITATIVE",
        );
      } finally {
        fs.renameSync(holding, cleaned.archive);
      }
    } finally {
      git("worktree", "remove", "--force", replicaRoot);
    }
  });

  function ignoredEvidenceFixture(taskId) {
    fs.writeFileSync(path.join(root, ".gitignore"), ".do/\n.env\n");
    git("add", ".gitignore");
    git("commit", "-m", "test: ignore durable evidence");
    const created = createTaskWorktree({
      baseRef: "HEAD",
      integrationRoot: root,
      taskId,
      branch: `fix/${taskId}`,
      initialize(cwd, lifecycle) {
        return createTask({
          cwd,
          taskId,
          title: taskId,
          goal: "Preserve selected ignored evidence.",
          mode: "direct",
          workspace: captureWorkspaceBaseline({ cwd, taskId }),
          lifecycle,
          coordination: COORDINATION,
          projectContext: NO_CONTEXT,
        });
      },
    });
    abandonTask({
      cwd: created.task_root,
      taskId,
      authorized: true,
      reason: "Explicitly abandoned disposable fixture.",
    });
    const relative = ".do/skill-creator/context/acceptance `$(literal)'.json";
    const source = path.join(created.task_root, relative);
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, "original evidence\n");
    return {
      ...created,
      relative,
      source,
      options: { cwd: root, taskId, preserveIgnored: [relative] },
    };
  }

  test("preserves only approved exact ignored files and refuses unselected ignored siblings even with destructive authority", () => {
    const fixture = ignoredEvidenceFixture("preserve-evidence");
    const { task_root: taskRoot, relative, source, options } = fixture;
    assert.throws(
      () => cleanupTaskWorktree({ cwd: root, taskId: options.taskId }),
      { code: "TASK_WORKTREE_IGNORED_CONTENT" },
    );
    const sibling = path.join(path.dirname(source), ".env");
    fs.writeFileSync(sibling, "SECRET=keep\n");
    for (const destructive of [false, true]) {
      assert.throws(
        () => cleanupTaskWorktree({ ...options, destructive }),
        (error) =>
          error.code === "TASK_WORKTREE_IGNORED_CONTENT" &&
          error.details.paths.includes(
            path.posix.join(path.posix.dirname(relative), ".env"),
          ),
      );
      assert.equal(fs.readFileSync(source, "utf8"), "original evidence\n");
      assert.equal(fs.readFileSync(sibling, "utf8"), "SECRET=keep\n");
    }
    fs.unlinkSync(sibling);
    const cleaned = cleanupTaskWorktree({
      ...options,
      preserveIgnored: [relative, relative],
    });
    assert.equal(fs.existsSync(taskRoot), false);
    const entries = [
      {
        path: relative,
        sha256: crypto
          .createHash("sha256")
          .update("original evidence\n")
          .digest("hex"),
        size: Buffer.byteLength("original evidence\n"),
      },
    ];
    assert.deepEqual(cleaned.preserved_ignored.entries, entries);
    assert.equal(
      fs.readFileSync(
        path.join(cleaned.preserved_ignored.directory, "files", relative),
        "utf8",
      ),
      "original evidence\n",
    );
    assert.deepEqual(
      JSON.parse(
        fs.readFileSync(
          path.join(cleaned.preserved_ignored.directory, "manifest.json"),
          "utf8",
        ),
      ),
      { entries },
    );
    assert.ok(
      cleaned.state.cleanup.manifest.entries.some((entry) =>
        entry.path.endsWith(`/files/${relative}`),
      ),
    );
    assert.equal(
      cleanupTaskWorktree({ cwd: root, taskId: options.taskId }).unchanged,
      true,
    );
    assert.throws(
      () => cleanupTaskWorktree({ ...options, preserveIgnored: [] }),
      { code: "TASK_WORKTREE_CLEANUP_CONFLICT" },
    );
    const invalid = structuredClone(cleaned.state);
    invalid.cleanup.preserved_ignored[0].path = "other.json";
    assert.throws(() => validateState(invalid, options.taskId), {
      code: "INVALID_TASK_WORKTREE_CLEANUP",
    });
    fs.appendFileSync(
      path.join(cleaned.preserved_ignored.directory, "files", relative),
      "tampered",
    );
    assert.throws(() => cleanupTaskWorktree(options), {
      code: "ARCHIVE_MANIFEST_INVALID",
    });
  });

  test("refuses unsafe or non-ignored preservation selections through the library boundary", () => {
    const {
      task_root: taskRoot,
      relative,
      source,
      options,
    } = ignoredEvidenceFixture("invalid-evidence");
    fs.symlinkSync(source, path.join(taskRoot, ".do", "linked-file"));
    fs.symlinkSync(
      path.dirname(source),
      path.join(taskRoot, ".do", "linked-parent"),
    );
    for (const preserveIgnored of [
      null,
      "file",
      ["../outside"],
      [source],
      [".git"],
      [".do/tasks/invalid-evidence/task.md"],
      [".do/linked-file"],
      [`.do/linked-parent/${path.basename(source)}`],
      [path.posix.dirname(relative)],
      ["missing"],
      ["dirty.txt"],
      [".do/skill-creator/context/*.json"],
    ]) {
      assert.throws(
        () => cleanupTaskWorktree({ ...options, preserveIgnored }),
        { code: "TASK_WORKTREE_INVALID_PRESERVATION" },
      );
    }
    assert.equal(fs.readFileSync(source, "utf8"), "original evidence\n");
    assert.equal(
      readTask({ cwd: taskRoot, taskId: options.taskId }).state.cleanup,
      null,
    );
  });

  test("retries unpublished preservation after a real staging obstruction and a legitimate source edit", () => {
    const {
      task_root: taskRoot,
      task,
      source,
      options,
    } = ignoredEvidenceFixture("retry-unpublished-evidence");
    const obstruction = path.join(task.directory, "cleanup-evidence");
    fs.writeFileSync(
      obstruction,
      "existing artifact blocks bundle publication\n",
    );
    assert.throws(() => cleanupTaskWorktree(options), {
      code: "TASK_WORKTREE_CLEANUP_CONFLICT",
    });
    const pending = readTask({ cwd: taskRoot, taskId: options.taskId }).state;
    assert.equal(pending.cleanup.status, "pending");
    assert.equal(Object.hasOwn(pending.cleanup, "preserved_ignored"), false);
    assert.equal(fs.existsSync(pending.cleanup.archive_path), false);
    assert.equal(fs.readFileSync(source, "utf8"), "original evidence\n");
    assert.ok(git("worktree", "list", "--porcelain").includes(taskRoot));
    const invalid = structuredClone(pending);
    invalid.cleanup.preserved_ignored = [];
    assert.throws(() => validateState(invalid, options.taskId), {
      code: "INVALID_TASK_WORKTREE_CLEANUP",
    });
    fs.unlinkSync(obstruction);
    fs.writeFileSync(source, "edited after unpublished failure\n");
    const cleaned = cleanupTaskWorktree(options);
    assert.equal(fs.existsSync(taskRoot), false);
    assert.equal(cleaned.state.cleanup.revision, pending.cleanup.revision);
    assert.equal(
      fs.readFileSync(
        path.join(
          cleaned.preserved_ignored.directory,
          "files",
          options.preserveIgnored[0],
        ),
        "utf8",
      ),
      "edited after unpublished failure\n",
    );
    assert.equal(
      cleaned.preserved_ignored.entries[0].sha256,
      crypto
        .createHash("sha256")
        .update("edited after unpublished failure\n")
        .digest("hex"),
    );
  });

  test("a published evidence archive fixes the retry snapshot when removal fails", () => {
    const {
      task_root: taskRoot,
      relative,
      source,
      options,
    } = ignoredEvidenceFixture("retry-published-evidence");
    git("worktree", "lock", taskRoot);
    assert.throws(() => cleanupTaskWorktree(options), {
      code: "WORKSPACE_GIT_FAILED",
    });
    const pending = readTask({ cwd: taskRoot, taskId: options.taskId }).state;
    const archive = pending.cleanup.archive_path;
    const archivedStateBytes = fs.readFileSync(
      path.join(archive, "state.json"),
    );
    const archivedState = JSON.parse(archivedStateBytes);
    const bundle = path.join(
      archive,
      "cleanup-evidence",
      String(pending.cleanup.revision),
    );
    fs.writeFileSync(source, "changed after publication\n");
    assert.throws(() => cleanupTaskWorktree(options), {
      code: "TASK_WORKTREE_EVIDENCE_CHANGED",
    });
    assert.equal(
      fs.readFileSync(source, "utf8"),
      "changed after publication\n",
    );
    assert.equal(
      fs.readFileSync(path.join(bundle, "files", relative), "utf8"),
      "original evidence\n",
    );
    assert.deepEqual(
      fs.readFileSync(path.join(archive, "state.json")),
      archivedStateBytes,
    );
    fs.appendFileSync(path.join(bundle, "files", relative), "tampered");
    assert.throws(() => cleanupTaskWorktree(options), {
      code: "ARCHIVE_MANIFEST_INVALID",
    });
    fs.writeFileSync(
      path.join(bundle, "files", relative),
      "original evidence\n",
    );
    fs.writeFileSync(source, "original evidence\n");
    git("worktree", "unlock", taskRoot);
    const cleaned = cleanupTaskWorktree(options);
    assert.equal(fs.existsSync(taskRoot), false);
    assert.deepEqual(cleaned.state, archivedState);
  });

  test("captures and archives a 2 GiB verification log with validated digests", () => {
    const taskId = "large-verification-log";
    const created = createTaskWorktree({
      baseRef: "HEAD",
      integrationRoot: root,
      taskId,
      branch: "fix/large-verification-log",
      initialize(cwd, lifecycle) {
        return createTask({
          cwd,
          taskId,
          title: "Large verification log",
          goal: "Preserve large output through cleanup and archive validation.",
          mode: "direct",
          workspace: captureWorkspaceBaseline({ cwd, taskId }),
          lifecycle,
          coordination: COORDINATION,
          projectContext: NO_CONTEXT,
        });
      },
    });
    const options = { cwd: created.task_root, taskId };
    transitionTask({
      ...options,
      expectedStatus: "scoped",
      nextStatus: "executing",
    });
    transitionTask({
      ...options,
      expectedStatus: "executing",
      nextStatus: "verifying",
    });
    const size = 2 ** 31;
    const tail = Buffer.from("late failure\nfinal summary\n");
    const stderr = "verification failed\n";
    const begun = beginVerification({
      ...options,
      checks: [
        {
          id: "large-log",
          command: [
            process.execPath,
            "-e",
            `const fs = require('node:fs');
             fs.ftruncateSync(1, ${size});
             const tail = Buffer.from(${JSON.stringify(tail.toString())});
             fs.writeSync(1, tail, 0, tail.length, ${size} - tail.length);
             fs.writeSync(2, ${JSON.stringify(stderr)});
             process.exitCode = 1;`,
          ],
          protects: "large verification evidence survives task cleanup",
        },
      ],
    });
    const checked = runVerificationCheck({ ...options, checkId: "large-log" });
    const artifacts = checked.outcome.output_artifacts;
    // Extending the capture leaves a sparse zero-filled hole where supported.
    // Compute its expected digest without allocating or reading a 2 GiB buffer.
    const hash = crypto.createHash("sha256");
    const zeros = Buffer.alloc(64 * 1024);
    for (let remaining = size - tail.length; remaining > 0;) {
      const count = Math.min(remaining, zeros.length);
      hash.update(zeros.subarray(0, count));
      remaining -= count;
    }
    const expectedDigest = hash.update(tail).digest("hex");
    assert.equal(checked.outcome.status, "failed");
    assert.equal(checked.outcome.exit_code, 1);
    assert.match(checked.outcome.evidence, /late failure\nfinal summary/);
    assert.equal(artifacts.epoch_id, begun.verification.id);
    assert.equal(artifacts.stdout.byte_length, size);
    assert.equal(artifacts.stdout.sha256, expectedDigest);
    assert.equal(
      fs.statSync(path.join(created.task.directory, artifacts.stdout.path))
        .size,
      size,
    );
    abandonTask({
      ...options,
      authorized: true,
      reason: "The caller explicitly abandoned this disposable test task.",
    });
    const cleaned = cleanupTaskWorktree({ cwd: root, taskId });
    assert.equal(cleaned.state.cleanup.status, "completed");
    assert.equal(fs.existsSync(created.task_root), false);
    const archived = resolveRepositoryTask({ cwd: root, taskId });
    assert.equal(archived.location, "archive");
    assert.deepEqual(
      archived.state.verification.current.outcomes["large-log"]
        .output_artifacts,
      artifacts,
    );
    for (const descriptor of [artifacts.stdout, artifacts.stderr]) {
      assert.deepEqual(
        archived.state.cleanup.manifest.entries.find(
          (entry) => entry.path === descriptor.path,
        ),
        {
          path: descriptor.path,
          sha256: descriptor.sha256,
          size: descriptor.byte_length,
        },
      );
    }
    assert.equal(
      fs.readFileSync(
        path.join(cleaned.archive, artifacts.stderr.path),
        "utf8",
      ),
      stderr,
    );
    assert.equal(cleanupTaskWorktree({ cwd: root, taskId }).unchanged, true);
    const archivedOutput = fs.openSync(
      path.join(cleaned.archive, artifacts.stdout.path),
      "r+",
    );
    try {
      fs.writeSync(archivedOutput, Buffer.from("!"), 0, 1, size - 1);
    } finally {
      fs.closeSync(archivedOutput);
    }
    assert.throws(() => cleanupTaskWorktree({ cwd: root, taskId }), {
      code: "ARCHIVE_MANIFEST_INVALID",
    });
  });

  test("refuses an ignored regular file named like a disposable directory", () => {
    fs.writeFileSync(path.join(root, ".gitignore"), "dist\n.do/tasks/\n");
    git("add", ".gitignore");
    git("commit", "-m", "test: ignore a disposable basename");
    const taskId = "ignored-disposable-file";
    const created = createTaskWorktree({
      baseRef: "HEAD",
      integrationRoot: root,
      taskId,
      branch: `feat/${taskId}`,
      initialize(taskRoot, lifecycle) {
        return createTask({
          cwd: taskRoot,
          taskId,
          title: "Preserve ignored regular file",
          goal: "Refuse cleanup when an ignored file only looks disposable.",
          mode: "direct",
          workspace: captureWorkspaceBaseline({ cwd: taskRoot, taskId }),
          lifecycle,
          coordination: COORDINATION,
          projectContext: NO_CONTEXT,
        });
      },
    });
    abandonTask({
      cwd: created.task_root,
      taskId,
      authorized: true,
      reason: "The caller explicitly abandoned this test task.",
    });
    const ignoredFile = path.join(created.task_root, "dist");
    fs.writeFileSync(ignoredFile, "preserve me\n");

    assert.throws(
      () => cleanupTaskWorktree({ cwd: root, taskId, destructive: false }),
      (error) =>
        error.code === "TASK_WORKTREE_IGNORED_CONTENT" &&
        error.details.paths.includes("dist"),
    );
    assert.equal(fs.readFileSync(ignoredFile, "utf8"), "preserve me\n");

    fs.unlinkSync(ignoredFile);
    cleanupTaskWorktree({ cwd: root, taskId, destructive: false });
  });

  test("safe cleanup accepts ignored Python cache directories but refuses files and symlinks", () => {
    fs.mkdirSync(path.join(root, "pkg", "sub"), { recursive: true });
    fs.writeFileSync(path.join(root, "pkg", "__init__.py"), "");
    fs.writeFileSync(path.join(root, "pkg", "sub", "__init__.py"), "");
    fs.writeFileSync(
      path.join(root, ".gitignore"),
      "__pycache__\n.pytest_cache\n.ruff_cache\n.mypy_cache\n.env\n",
    );
    git("add", ".gitignore", "pkg");
    git("commit", "-m", "test: track nested Python packages and ignore caches");
    const taskId = "python-caches";
    const { task_root: cwd } = createDirectWorktree(taskId);
    abandonTask({ cwd, taskId, authorized: true, reason: "Fixture complete." });
    const options = { cwd: root, taskId, destructive: false };
    const env = path.join(cwd, ".env");
    const file = path.join(cwd, ".pytest_cache");
    const link = path.join(cwd, ".ruff_cache");
    fs.writeFileSync(env, "MODE=test\n");
    fs.writeFileSync(file, "preserve me\n");
    fs.symlinkSync("pkg", link);

    assert.throws(() => cleanupTaskWorktree(options), {
      code: "TASK_WORKTREE_IGNORED_CONTENT",
      details: { paths: [".env", ".pytest_cache", ".ruff_cache"] },
    });
    assert.equal(fs.readFileSync(env, "utf8"), "MODE=test\n");
    assert.equal(fs.readFileSync(file, "utf8"), "preserve me\n");
    assert.equal(fs.readlinkSync(link), "pkg");

    for (const blocker of [env, file, link]) fs.unlinkSync(blocker);
    for (const cache of [
      "pkg/__pycache__",
      "pkg/sub/__pycache__",
      ".pytest_cache",
      ".ruff_cache",
      ".mypy_cache",
    ]) {
      fs.mkdirSync(path.join(cwd, cache));
      fs.writeFileSync(path.join(cwd, cache, "entry"), "generated\n");
    }
    assert.equal(cleanupTaskWorktree(options).cleaned, true);
    assert.equal(fs.existsSync(cwd), false);
  });

  test("safe cleanup protects ignored files beside tracked build files but accepts untracked caches", () => {
    fs.writeFileSync(path.join(root, ".gitignore"), "build/\n");
    fs.mkdirSync(path.join(root, "build"));
    fs.writeFileSync(path.join(root, "build/keep.txt"), "tracked\n");
    git("add", "-f", ".gitignore", "build/keep.txt");
    git("commit", "-m", "test: track a file inside ignored build output");
    const taskId = "tracked-build";
    const { cwd } = deliveredTask(taskId);
    const options = { cwd: root, taskId, destructive: false };
    const config = path.join(cwd, "build/.npmrc");
    fs.writeFileSync(config, "save-exact=true\n");
    fs.mkdirSync(path.join(cwd, "build/node_modules"));
    fs.writeFileSync(path.join(cwd, "build/node_modules/entry"), "generated\n");

    assert.throws(() => cleanupTaskWorktree(options), {
      code: "TASK_WORKTREE_IGNORED_CONTENT",
      details: { paths: ["build/.npmrc"] },
    });
    assert.equal(fs.readFileSync(config, "utf8"), "save-exact=true\n");

    fs.unlinkSync(config);
    const cache = path.join(cwd, ".pytest_cache");
    fs.mkdirSync(cache);
    fs.writeFileSync(path.join(cache, ".gitignore"), "*\n");
    fs.writeFileSync(path.join(cache, "entry"), "generated\n");
    assert.equal(cleanupTaskWorktree(options).cleaned, true);
  });

  test("safe cleanup removes ignored CDK and Docusaurus directories but protects other output", () => {
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src/app.ts"), "export const app = 1;\n");
    fs.writeFileSync(
      path.join(root, ".gitignore"),
      "cdk.out\n.docusaurus\ntest-results/\nsrc/app.js\nsrc/app.d.ts\n",
    );
    git("add", ".gitignore", "src/app.ts");
    git("commit", "-m", "test: track TypeScript source and ignore output");
    const taskId = "build-output";
    const { cwd } = deliveredTask(taskId);
    const options = { cwd: root, taskId, destructive: false };
    const link = path.join(cwd, ".docusaurus");
    const files = [
      "cdk.out",
      "src/app.js",
      "src/app.d.ts",
      "test-results/report",
    ];
    fs.symlinkSync("src", link);
    fs.mkdirSync(path.join(cwd, "test-results"));
    for (const file of files) fs.writeFileSync(path.join(cwd, file), file);

    assert.throws(() => cleanupTaskWorktree(options), {
      code: "TASK_WORKTREE_IGNORED_CONTENT",
      details: {
        paths: [
          ".docusaurus",
          "cdk.out",
          "src/app.d.ts",
          "src/app.js",
          "test-results",
        ],
      },
    });
    assert.equal(fs.readlinkSync(link), "src");
    for (const file of files) {
      assert.equal(fs.readFileSync(path.join(cwd, file), "utf8"), file);
      fs.unlinkSync(path.join(cwd, file));
    }
    fs.unlinkSync(link);
    fs.rmdirSync(path.join(cwd, "test-results"));

    for (const output of ["cdk.out", "src/.docusaurus"]) {
      fs.mkdirSync(path.join(cwd, output));
      fs.writeFileSync(path.join(cwd, output, "entry"), "generated\n");
    }
    assert.equal(cleanupTaskWorktree(options).cleaned, true);
    assert.equal(fs.existsSync(cwd), false);
  });

  for (const scenario of [
    "do-symlink",
    "container-symlink",
    "container-file",
    "exclude-symlink",
    "tracked-container",
    "occupied-target",
    "ineffective-ignore",
    "untracked-container",
  ]) {
    test(`refuses ${scenario} without changing Git state or unrelated content`, () => {
      const taskId = "refused-create";
      const target = path.join(root, ".do", "worktrees", taskId);
      const sentinel = path.join(root, ".git", "sentinel");
      fs.writeFileSync(sentinel, "preserve\n");
      const exclude = path.join(root, ".git", "info", "exclude");
      fs.appendFileSync(exclude, "\n# user exclusion\n/.do/worktrees/\n");
      let code;
      if (scenario === "do-symlink") {
        fs.symlinkSync(path.join(root, ".git"), path.join(root, ".do"));
        code = "TASK_WORKTREE_PARENT_INVALID";
      } else if (
        scenario === "container-symlink" ||
        scenario === "container-file"
      ) {
        fs.mkdirSync(path.join(root, ".do"));
        if (scenario === "container-symlink")
          fs.symlinkSync(path.join(root, ".git"), path.dirname(target));
        else fs.writeFileSync(path.dirname(target), "preserve\n");
        code = "TASK_WORKTREE_PARENT_INVALID";
      } else if (scenario === "exclude-symlink") {
        fs.unlinkSync(exclude);
        fs.symlinkSync(sentinel, exclude);
        code = "TASK_WORKTREE_EXCLUDE_INVALID";
      } else if (scenario === "ineffective-ignore") {
        fs.writeFileSync(path.join(root, ".gitignore"), "!.do/worktrees/\n");
        git("add", ".gitignore");
        git("commit", "-m", "test: higher priority ignore override");
        code = "TASK_WORKTREE_EXCLUDE_FAILED";
      } else {
        const contentPath =
          scenario === "occupied-target"
            ? path.join(target, "sentinel")
            : path.join(path.dirname(target), "sentinel");
        fs.mkdirSync(path.dirname(contentPath), { recursive: true });
        fs.writeFileSync(contentPath, "preserve\n");
        if (scenario === "tracked-container") {
          git("add", "-f", contentPath);
          git("commit", "-m", "test: tracked container content");
          code = "TASK_WORKTREE_CONTAINER_TRACKED";
        } else if (scenario === "untracked-container") {
          fs.writeFileSync(exclude, "# preserve this existing exclusion\n");
          code = "INTEGRATION_WORKTREE_DIRTY";
        } else code = "TASK_WORKTREE_COLLISION";
      }
      const status = git("status", "--porcelain=v2", "-z");
      const head = git("rev-parse", "HEAD");
      const index = fs.readFileSync(path.join(root, ".git", "index"));
      const exclusions = fs.readFileSync(exclude, "utf8");
      assert.throws(
        () =>
          createTaskWorktree({
            baseRef: "HEAD",
            integrationRoot: root,
            taskId,
            branch: `feat/${taskId}`,
            initialize() {
              assert.fail("must not initialize");
            },
          }),
        (error) => error.code === code,
      );
      assert.equal(git("status", "--porcelain=v2", "-z"), status);
      assert.equal(git("rev-parse", "HEAD"), head);
      assert.deepEqual(
        fs.readFileSync(path.join(root, ".git", "index")),
        index,
      );
      assert.equal(git("branch", "--list", `feat/${taskId}`), "");
      assert.equal(fs.readFileSync(sentinel, "utf8"), "preserve\n");
      assert.equal(fs.readFileSync(exclude, "utf8"), exclusions);
    });
  }

  test("initialization rollback preserves the shared container and neighboring content", () => {
    const baseHead = git("rev-parse", "HEAD");
    git("commit", "--allow-empty", "-m", "test: unrelated integration commit");
    const integrationHead = git("rev-parse", "HEAD");
    assert.throws(
      () =>
        createTaskWorktree({
          baseRef: baseHead,
          integrationRoot: root,
          taskId: "failed-create",
          branch: "feat/failed-create",
          initialize(taskRoot) {
            fs.writeFileSync(
              path.join(path.dirname(taskRoot), "neighbor"),
              "keep\n",
            );
            throw new Error("initialization failed");
          },
        }),
      /initialization failed/,
    );
    assert.equal(
      fs.existsSync(path.join(root, ".do", "worktrees", "failed-create")),
      false,
    );
    assert.equal(
      fs.readFileSync(path.join(root, ".do", "worktrees", "neighbor"), "utf8"),
      "keep\n",
    );
    assert.equal(git("branch", "--list", "feat/failed-create"), "");
    assert.equal(git("rev-parse", "HEAD"), integrationHead);
    assert.equal(git("status", "--porcelain"), "");
  });

  test("snapshots exclude nested worktrees and destructive cleanup preserves registered children", () => {
    fs.writeFileSync(path.join(root, ".gitignore"), ".do/tasks/\n");
    git("add", ".gitignore");
    git("commit", "-m", "test: ignore task artifacts");
    const taskId = "parent-task";
    const created = createTaskWorktree({
      baseRef: "HEAD",
      integrationRoot: root,
      taskId,
      branch: `feat/${taskId}`,
      initialize(taskRoot, lifecycle) {
        return createTask({
          cwd: taskRoot,
          taskId,
          title: "Parent",
          goal: "Preserve children",
          mode: "managed",
          workspace: captureWorkspaceBaseline({ cwd: taskRoot, taskId }),
          lifecycle,
          coordination: COORDINATION,
          projectContext: NO_CONTEXT,
        });
      },
    });
    const parent = created.task_root;
    const child = path.join(parent, ".do", "worktrees", "child");
    git("worktree", "add", "-b", "feat/child", child);
    fs.writeFileSync(path.join(child, "sentinel"), "child work\n");
    const baseline = captureWorkspaceBaseline({
      cwd: parent,
      taskId: "snapshot-probe",
    });
    assert.doesNotMatch(
      git("ls-tree", "-r", "--name-only", baseline.baseline_tree),
      /worktrees/,
    );
    advanceToVerification(taskId, parent);
    fs.writeFileSync(path.join(parent, "parent.txt"), "parent change\n");
    consumeReview({ cwd: parent, taskId, kind: "code" });
    const scope = captureReviewScope({ cwd: parent, taskId }).scope;
    assert.deepEqual(scope.changed_files, ["parent.txt"]);
    abandonTask({
      cwd: parent,
      taskId,
      authorized: true,
      reason: "Explicit test abandonment",
    });
    assert.throws(
      () => cleanupTaskWorktree({ cwd: root, taskId, destructive: true }),
      (error) => error.code === "TASK_WORKTREE_NESTED_WORKTREES",
    );
    assert.equal(
      fs.readFileSync(path.join(child, "sentinel"), "utf8"),
      "child work\n",
    );
    assert.equal(fs.existsSync(path.join(parent, "parent.txt")), true);
  });

  test("recovers only an unchanged partial worktree created by the lifecycle", () => {
    const baseHead = git("rev-parse", "HEAD");
    git("commit", "--allow-empty", "-m", "test: unrelated integration commit");
    const integrationHead = git("rev-parse", "HEAD");
    const taskId = "recover-partial-create";
    const branch = `feat/${taskId}`;
    let taskRoot;
    let receipt;
    assert.throws(
      () =>
        createTaskWorktree({
          baseRef: baseHead,
          integrationRoot: root,
          taskId,
          branch,
          initialize(createdRoot) {
            taskRoot = createdRoot;
            git("worktree", "lock", createdRoot);
            throw new Error("simulated initialization failure");
          },
        }),
      (error) => {
        receipt = error.details?.recovery?.receipt;
        return Boolean(receipt);
      },
    );
    assert.equal(fs.existsSync(taskRoot), true);
    assert.equal(fs.existsSync(receipt), true);
    assert.equal(JSON.parse(fs.readFileSync(receipt, "utf8")).head, baseHead);
    const neighbor = path.join(root, ".do", "worktrees", "neighbor.txt");
    fs.writeFileSync(neighbor, "preserve neighboring content\n");
    git("worktree", "unlock", taskRoot);

    const recovered = recoverTaskWorktreeCreate({
      cwd: root,
      integrationRoot: root,
      taskId,
    });
    assert.equal(recovered.recovered, true);
    assert.equal(fs.existsSync(taskRoot), false);
    assert.equal(git("branch", "--list", branch), "");
    assert.equal(fs.existsSync(receipt), false);
    assert.equal(git("rev-parse", "HEAD"), integrationHead);
    assert.equal(
      fs.readFileSync(neighbor, "utf8"),
      "preserve neighboring content\n",
    );
  });

  test("refuses partial-create recovery after the recorded worktree identity changes", () => {
    const taskId = "changed-partial-create";
    const branch = `feat/${taskId}`;
    let taskRoot;
    let receipt;
    assert.throws(
      () =>
        createTaskWorktree({
          baseRef: "HEAD",
          integrationRoot: root,
          taskId,
          branch,
          initialize(createdRoot) {
            taskRoot = createdRoot;
            git("worktree", "lock", createdRoot);
            throw new Error("simulated initialization failure");
          },
        }),
      (error) => {
        receipt = error.details?.recovery?.receipt;
        return Boolean(receipt);
      },
    );
    git("worktree", "unlock", taskRoot);
    fs.writeFileSync(path.join(taskRoot, "changed.txt"), "changed identity\n");
    const commit = spawnSync("git", ["-C", taskRoot, "add", "changed.txt"], {
      encoding: "utf8",
    });
    assert.equal(commit.status, 0, commit.stderr);
    const committed = spawnSync(
      "git",
      ["-C", taskRoot, "commit", "-m", "test: change partial identity"],
      { encoding: "utf8" },
    );
    assert.equal(committed.status, 0, committed.stderr);

    assert.throws(
      () =>
        recoverTaskWorktreeCreate({
          cwd: root,
          integrationRoot: root,
          taskId,
        }),
      (error) => error.code === "CREATE_RECOVERY_UNPROVEN",
    );
    assert.equal(fs.existsSync(taskRoot), true);
    assert.equal(fs.existsSync(receipt), true);

    git("worktree", "remove", "--force", taskRoot);
    git("branch", "-D", branch);
  });

  for (const placement of ["nested", "nested-override", "historical-sibling"]) {
    test(`restores a cleaned delivered Managed ${placement} task at its receipt-bound path before reopening`, () => {
      const taskId = "restore-delivered";
      const branch = "feat/restore-delivered";
      const createOptions = {
        baseRef: "HEAD",
        integrationRoot: root,
        taskId,
        branch,
        initialize(taskRoot, lifecycle) {
          return createTask({
            cwd: taskRoot,
            taskId,
            title: "Restore delivered",
            goal: "Restore only the archived task identity.",
            mode: "managed",
            workspace: captureWorkspaceBaseline({ cwd: taskRoot, taskId }),
            lifecycle,
            coordination: COORDINATION,
            projectContext: NO_CONTEXT,
          });
        },
      };
      let created;
      if (placement !== "historical-sibling") {
        created = createTaskWorktree(createOptions);
      } else {
        const taskRoot = path.join(
          path.dirname(root),
          `${path.basename(root)}-${taskId}`,
        );
        git("worktree", "add", "-b", branch, taskRoot);
        const workspace = resolveWorkspaceIdentity(root, taskRoot);
        const lifecycle = {
          schema: TASK_WORKTREE_LIFECYCLE_SCHEMA,
          integration_root: root,
          task_root: taskRoot,
          repository: workspace.repository,
          git_dir: workspace.git_dir,
          branch_ref: workspace.branch_ref,
          created_at: new Date().toISOString(),
        };
        created = {
          task_root: taskRoot,
          task: createOptions.initialize(taskRoot, lifecycle),
        };
      }
      const taskRoot = created.task_root;
      for (const cwd of [root, taskRoot]) {
        assert.equal(resolveRepositoryTask({ cwd, taskId }).root, taskRoot);
      }
      assert.equal(inspectWorkspace({ cwd: taskRoot, taskId }).verified, true);
      const arbitrary = structuredClone(created.task.state);
      arbitrary.lifecycle.task_root = path.join(root, "arbitrary-task");
      arbitrary.workspace.path = arbitrary.lifecycle.task_root;
      assert.throws(
        () => validateState(arbitrary, taskId),
        (error) => error.code === "INVALID_TASK_WORKTREE_LIFECYCLE",
      );
      advanceToVerification(taskId, taskRoot);
      fs.writeFileSync(path.join(taskRoot, "restored.txt"), "reviewed\n");
      if (placement === "nested-override") {
        fs.writeFileSync(path.join(taskRoot, ".gitignore"), "!/.do/tasks/\n");
        git("-C", taskRoot, "add", ".gitignore");
      }
      consumeReview({ cwd: taskRoot, taskId, kind: "code" });
      captureReviewScope({ cwd: taskRoot, taskId });
      const attempt = claimAttempt({
        cwd: taskRoot,
        taskId,
        role: "code_review",
        provider: "claude",
        access: "read",
      }).attempt;
      recordReviewProviderResult({
        cwd: taskRoot,
        taskId,
        kind: "code",
        ordinal: 1,
        attemptId: attempt.id,
        fence: attempt.fence,
        response: JSON.stringify({ verdict: "approved", findings: [] }),
      });
      recordReviewAdjudication({
        cwd: taskRoot,
        taskId,
        kind: "code",
        ordinal: 1,
        blockers: [],
      });
      transitionTask({
        cwd: taskRoot,
        taskId,
        expectedStatus: "verifying",
        nextStatus: "ready",
      });
      recordUat({
        cwd: taskRoot,
        taskId,
        outcome: "not_applicable",
        evidence: "Lifecycle-only behavior is covered by automation.",
      });
      authorizeHandoff({
        cwd: taskRoot,
        taskId,
        authorized: true,
        summary: "Reviewed task is ready for delivery evidence.",
      });
      const gitAt = (...args) => {
        const result = spawnSync("git", ["-C", taskRoot, ...args], {
          encoding: "utf8",
        });
        assert.equal(result.status, 0, result.stderr);
        return result.stdout.trim();
      };
      gitAt("add", "restored.txt");
      gitAt("commit", "-m", "test: record delivered lifecycle work");
      const deliveredHead = gitAt("rev-parse", "HEAD");
      deliverTask({
        cwd: taskRoot,
        taskId,
        authorized: true,
        applicableActions: ["commit"],
        target: { branch, commit: deliveredHead },
      });

      const evidence = ".do/skill-creator/context/production-acceptance.json";
      const preserveIgnored = placement === "nested" ? [evidence] : [];
      if (preserveIgnored.length > 0) {
        fs.appendFileSync(
          path.join(root, ".git", "info", "exclude"),
          "\n.do/skill-creator/\n",
        );
        fs.mkdirSync(path.dirname(path.join(taskRoot, evidence)), {
          recursive: true,
        });
        fs.writeFileSync(
          path.join(taskRoot, evidence),
          "production evidence\n",
        );
        assert.throws(() => cleanupTaskWorktree({ cwd: root, taskId }), {
          code: "TASK_WORKTREE_IGNORED_CONTENT",
        });
      }
      const cleaned = cleanupTaskWorktree({
        cwd: root,
        taskId,
        preserveIgnored,
      });
      assert.equal(fs.existsSync(taskRoot), false);
      if (placement === "nested-override") {
        const statePath = `.do/tasks/${taskId}/state.json`;
        assert.equal(git("check-ignore", statePath), statePath);
        const result = refreshKernel({ cwd: root, taskId }, "reopen-managed", {
          source: "user",
          feedback: "Correct a delivered defect.",
        });
        assert.equal(result.restored, true);
        assert.equal(result.state.revision_epochs.current.number, 2);
        assert.equal(result.diagnostics[0].code, "TASK_STATE_NOT_IGNORED");
        assert.equal(
          result.diagnostics[0].path,
          path.join(taskRoot, statePath),
        );
        assert.equal(
          gitAt("status", "--porcelain", "--", statePath),
          `?? ${statePath}`,
        );
        return;
      }
      if (placement === "nested") {
        const container = path.dirname(taskRoot);
        fs.rmdirSync(container);
        const unrelated = path.join(root, "unrelated");
        fs.mkdirSync(unrelated);
        fs.writeFileSync(path.join(unrelated, "sentinel"), "preserve\n");
        fs.symlinkSync(unrelated, container);
        assert.throws(
          () => reopenArchivedTaskWorktree({ cwd: root, taskId }),
          (error) => error.code === "TASK_WORKTREE_PARENT_INVALID",
        );
        assert.equal(fs.existsSync(cleaned.archive), true);
        assert.equal(
          fs.readFileSync(path.join(unrelated, "sentinel"), "utf8"),
          "preserve\n",
        );
        fs.unlinkSync(container);
        const ignoreFile = path.join(root, ".gitignore");
        fs.writeFileSync(ignoreFile, "!.do/worktrees/\n");
        assert.throws(
          () => reopenArchivedTaskWorktree({ cwd: root, taskId }),
          (error) => error.code === "TASK_WORKTREE_EXCLUDE_FAILED",
        );
        assert.equal(fs.existsSync(cleaned.archive), true);
        fs.unlinkSync(ignoreFile);
        const exclude = path.join(root, ".git", "info", "exclude");
        fs.writeFileSync(
          exclude,
          fs
            .readFileSync(exclude, "utf8")
            .replace("/.do/worktrees/\n", "")
            .replace("/.do/tasks/\n", ""),
        );
      }
      const reopened = reopenArchivedTaskWorktree({
        cwd: root,
        taskId,
        reopen(restoredRoot) {
          return reopenManagedForCorrection({
            cwd: restoredRoot,
            taskId,
            source: "pull_request",
            feedback: "A concrete delivered defect requires correction.",
          });
        },
      });
      assert.equal(reopened.restored, true);
      assert.equal(reopened.task_root, taskRoot);
      assert.equal(reopened.reopened.state.revision_epochs.current.number, 2);
      assert.equal(reopened.reopened.state.cleanup, null);
      assert.equal(fs.existsSync(cleaned.archive), false);
      assert.equal(gitAt("rev-parse", "HEAD"), deliveredHead);
      if (placement === "nested") {
        assert.equal(gitAt("status", "--porcelain"), "");
        assert.equal(
          git("check-ignore", ".do/worktrees/restore-delivered/restored.txt"),
          ".do/worktrees/restore-delivered/restored.txt",
        );
      }
      if (preserveIgnored.length > 0) {
        const bundleRelative = path.relative(
          cleaned.archive,
          cleaned.preserved_ignored.directory,
        );
        const restoredBundle = path.join(
          reopened.task.directory,
          bundleRelative,
        );
        assert.equal(fs.existsSync(path.join(taskRoot, evidence)), false);
        assert.equal(
          fs.readFileSync(path.join(restoredBundle, "files", evidence), "utf8"),
          "production evidence\n",
        );
        assert.deepEqual(
          JSON.parse(
            fs.readFileSync(path.join(restoredBundle, "manifest.json"), "utf8"),
          ).entries,
          cleaned.preserved_ignored.entries,
        );
        abandonTask({
          cwd: taskRoot,
          taskId,
          authorized: true,
          reason: "Explicitly abandon reopened disposable task.",
        });
        const nextEvidence = ".do/skill-creator/context/maintenance.json";
        fs.mkdirSync(path.dirname(path.join(taskRoot, nextEvidence)), {
          recursive: true,
        });
        fs.writeFileSync(
          path.join(taskRoot, nextEvidence),
          "maintenance evidence\n",
        );
        const cleanedAgain = cleanupTaskWorktree({
          cwd: root,
          taskId,
          preserveIgnored: [nextEvidence],
          destructive: true,
        });
        assert.notEqual(
          cleanedAgain.state.cleanup.revision,
          cleaned.state.cleanup.revision,
        );
        assert.equal(
          fs.readFileSync(
            path.join(cleanedAgain.archive, bundleRelative, "files", evidence),
            "utf8",
          ),
          "production evidence\n",
        );
        assert.equal(
          fs.readFileSync(
            path.join(
              cleanedAgain.preserved_ignored.directory,
              "files",
              nextEvidence,
            ),
            "utf8",
          ),
          "maintenance evidence\n",
        );
        assert.equal(
          cleanupTaskWorktree({ cwd: root, taskId }).unchanged,
          true,
        );
      } else {
        git("worktree", "remove", "--force", taskRoot);
      }
    });
  }

  test("permits terminal pre-lifecycle history and unrelated unreadable evidence but blocks the requested invalid id", () => {
    fs.writeFileSync(path.join(root, ".gitignore"), ".do/tasks/\n");
    git("add", ".gitignore");
    git("commit", "-m", "test: ignore task coordination state");
    const historicalId = "historical-terminal";
    const historicalWorkspace = captureWorkspaceBaseline({
      cwd: root,
      taskId: historicalId,
    });
    createTask({
      cwd: root,
      taskId: historicalId,
      title: "Historical terminal",
      goal: "Remain readable without owning future lifecycle creation.",
      mode: "direct",
      workspace: historicalWorkspace,
      coordination: COORDINATION,
      projectContext: NO_CONTEXT,
    });
    abandonTask({
      cwd: root,
      taskId: historicalId,
      authorized: true,
      reason: "This pre-lifecycle task is terminal history.",
    });
    const unrelated = path.join(root, ".do", "tasks", "legacy-unreadable");
    fs.mkdirSync(unrelated, { recursive: true });
    fs.writeFileSync(path.join(unrelated, "state.json"), "{broken json\n");

    const created = createTaskWorktree({
      baseRef: "HEAD",
      integrationRoot: root,
      taskId: "compatible-create",
      branch: "feat/compatible-create",
      initialize(taskRoot, lifecycle) {
        return createTask({
          cwd: taskRoot,
          taskId: "compatible-create",
          title: "Compatible create",
          goal: "Ignore only unrelated invalid history.",
          mode: "direct",
          workspace: captureWorkspaceBaseline({
            cwd: taskRoot,
            taskId: "compatible-create",
          }),
          lifecycle,
          coordination: COORDINATION,
          projectContext: NO_CONTEXT,
        });
      },
    });
    assert.equal(
      created.diagnostics.some(
        (diagnostic) =>
          diagnostic.id === "legacy-unreadable" &&
          diagnostic.code === "INVALID_TASK_STATE",
      ),
      true,
    );

    const requestedId = "material-invalid";
    const requested = path.join(root, ".do", "tasks", requestedId);
    fs.mkdirSync(requested, { recursive: true });
    fs.writeFileSync(path.join(requested, "state.json"), "{broken json\n");
    const target = path.join(root, ".do", "worktrees", requestedId);
    assert.throws(
      () =>
        createTaskWorktree({
          baseRef: "HEAD",
          integrationRoot: root,
          taskId: requestedId,
          branch: `feat/${requestedId}`,
          initialize() {
            throw new Error("initializer must not run");
          },
        }),
      (error) =>
        error.code === "TASK_WORKTREE_COLLISION" &&
        error.details.collisions[0].blockers.some(
          (blocker) => blocker.artifact === path.join(requested, "state.json"),
        ),
    );
    assert.equal(fs.existsSync(target), false);
    assert.equal(git("branch", "--list", `feat/${requestedId}`), "");
  });

  test("refuses unsafe Git state and later branch identity changes", () => {
    git("checkout", "--detach");
    assert.throws(
      () => captureWorkspaceBaseline({ cwd: root, taskId: "unsafe-head" }),
      (error) =>
        error instanceof VNextWorkspaceError &&
        error.code === "UNSAFE_DETACHED_HEAD",
    );
    git("checkout", "main");
    const workspace = captureWorkspaceBaseline({
      cwd: root,
      taskId: "branch-boundary",
    });
    createTask({
      cwd: root,
      taskId: "branch-boundary",
      title: "Branch boundary",
      goal: "Refuse a changed branch.",
      mode: "direct",
      workspace,
      coordination: COORDINATION,
      projectContext: NO_CONTEXT,
    });
    git("switch", "-c", "other");
    assert.throws(
      () => inspectWorkspace({ cwd: root, taskId: "branch-boundary" }),
      (error) => error.code === "WORKSPACE_IDENTITY_CHANGED",
    );
  });

  test("selects only current work while retaining unsupported identities", () => {
    const current = createTask({
      cwd: root,
      taskId: "current",
      title: "Current",
      goal: "Resume current work.",
      mode: "direct",
    });
    const projectId = "foreign-project";
    const projectRoot = path.join(root, ".do", "projects", projectId);
    fs.mkdirSync(projectRoot, { recursive: true });
    const projectPath = path.join(projectRoot, "state.json");
    const project = {
      schema: PROJECT_STATE_SCHEMA,
      generation: "other",
      project_id: projectId,
      status: "active",
    };
    fs.writeFileSync(projectPath, JSON.stringify(project));
    const exactProject = () => discover({ cwd: root, id: projectId });
    const directProject = () => readProject({ cwd: root, projectId });
    assert.throws(directProject, { code: "LEGACY_PROJECT_REFUSED" });
    assert.throws(exactProject, { code: "LEGACY_PROJECT_REFUSED" });

    for (const [container, taskId] of [
      ["tasks", "unsupported"],
      ["task-archives", "archived"],
      ["tasks", "foreign"],
    ]) {
      const directory = path.join(root, ".do", container, taskId);
      fs.mkdirSync(directory, { recursive: true });
      const state = structuredClone(current.state);
      state.task_id = taskId;
      delete state.verification.compatibility_default;
      if (taskId === "foreign") state.generation = "other";
      fs.writeFileSync(
        path.join(directory, "state.json"),
        JSON.stringify(state),
      );
      assert.throws(() => discover({ cwd: root, id: taskId }), {
        code:
          taskId === "foreign"
            ? "LEGACY_TASK_REFUSED"
            : "UNSUPPORTED_TASK_STATE",
      });
    }
    git("add", "-f", ".do/tasks/unsupported", ".do/tasks/foreign");
    git("commit", "-m", "test: share refused records across worktrees");
    const copy = path.join(root, ".do", "worktrees", "copy");
    git("worktree", "add", "--detach", copy);
    assert.throws(() => discover({ cwd: root, id: "unsupported" }), {
      code: "TASK_ID_AMBIGUOUS",
    });
    const discovery = discover({ cwd: root });
    assert.equal(discovery.selection, "selected");
    assert.equal(discovery.selected.id, "current");
    assert.throws(
      () =>
        createTaskWorktree({
          integrationRoot: root,
          taskId: "unsupported",
          branch: "feat/unsupported",
          baseRef: "HEAD",
          initialize: () => assert.fail("Cannot reuse an unsupported task id"),
        }),
      (error) =>
        error.code === "TASK_WORKTREE_COLLISION" &&
        error.details.collisions[0].blockers.some(
          (blocker) => blocker.code === "UNSUPPORTED_TASK_STATE",
        ),
    );

    fs.writeFileSync(
      path.join(copy, ".do", "tasks", "unsupported", "state.json"),
      JSON.stringify({ ...current.state, task_id: "unsupported" }),
    );
    const mixed = discover({ cwd: root });
    assert.equal(mixed.selection, "ambiguous");
    assert.equal(
      mixed.candidates.find((entry) => entry.id === "unsupported").unreadable.code,
      "TASK_ID_AMBIGUOUS",
    );

    project.generation = "vnext";
    fs.writeFileSync(projectPath, JSON.stringify(project));
    assert.throws(directProject, { code: "PROJECT_NOT_FOUND" });
    assert.throws(exactProject, { code: "MISSING_PROJECT_ARTIFACT" });
  });

  test("delivers Managed work only when HEAD contains its latest approved review snapshot", () => {
    const workspace = captureWorkspaceBaseline({
      cwd: root,
      taskId: "managed-delivery",
    });
    createTask({
      cwd: root,
      taskId: "managed-delivery",
      title: "Managed delivery",
      goal: "Commit the reviewed task-owned change.",
      mode: "managed",
      workspace,
      coordination: COORDINATION,
      projectContext: NO_CONTEXT,
    });
    advanceToVerification("managed-delivery");
    fs.writeFileSync(path.join(root, "managed.txt"), "approved content\n");
    consumeReview({ cwd: root, taskId: "managed-delivery", kind: "code" });
    const scope = captureReviewScope({
      cwd: root,
      taskId: "managed-delivery",
    }).scope;
    const reviewAttempt = claimAttempt({
      cwd: root,
      taskId: "managed-delivery",
      role: "code_review",
      provider: "claude",
      access: "read",
    }).attempt;
    recordReviewProviderResult({
      cwd: root,
      taskId: "managed-delivery",
      kind: "code",
      ordinal: 1,
      attemptId: reviewAttempt.id,
      fence: reviewAttempt.fence,
      response: JSON.stringify({ verdict: "approved", findings: [] }),
    });
    const adjudicated = recordReviewAdjudication({
      cwd: root,
      taskId: "managed-delivery",
      kind: "code",
      ordinal: 1,
      blockers: [],
    });
    assert.equal(
      adjudicated.state.reviews.latest_approved_scope.final_ref,
      scope.final_ref,
    );
    transitionTask({
      cwd: root,
      taskId: "managed-delivery",
      expectedStatus: "verifying",
      nextStatus: "ready",
    });
    recordUat({
      cwd: root,
      taskId: "managed-delivery",
      outcome: "not_applicable",
      evidence: "This test changes no user-visible behavior.",
    });
    authorizeHandoff({
      cwd: root,
      taskId: "managed-delivery",
      authorized: true,
      summary: "Reviewed work handed off.",
    });

    const oldHead = git("rev-parse", "HEAD");
    assert.throws(
      () =>
        deliverTask({
          cwd: root,
          taskId: "managed-delivery",
          authorized: true,
          applicableActions: ["commit"],
          target: { branch: "main", commit: oldHead },
        }),
      { code: "DELIVERY_TASK_CONTENT_UNPROVEN" },
    );

    git("add", "managed.txt");
    git("commit", "-m", "test: commit approved Managed result");
    const head = git("rev-parse", "HEAD");
    const delivered = deliverTask({
      cwd: root,
      taskId: "managed-delivery",
      authorized: true,
      applicableActions: ["commit"],
      target: { branch: "main", commit: head },
    });
    assert.equal(
      delivered.receipt.evidence.task_content.source,
      "approved_review_scope",
    );
    assert.deepEqual(delivered.receipt.evidence.task_content.changed_files, [
      "managed.txt",
    ]);

    const reopened = reopenManagedForCorrection({
      cwd: root,
      taskId: "managed-delivery",
      source: "pull_request",
      feedback: "The delivered commit has a concrete follow-up defect.",
    });
    assert.equal(reopened.state.revision_epochs.current.number, 2);
    const anchor = captureRepairAnchor({
      cwd: root,
      taskId: "managed-delivery",
    }).anchor;
    assert.equal(anchor.epoch, 2);
    assert.equal(
      anchor.ref,
      "refs/do/tasks/managed-delivery/epochs/2/repairs/1",
    );
    fs.writeFileSync(path.join(root, "managed.txt"), "revised content\n");
    finishCorrection({
      cwd: root,
      taskId: "managed-delivery",
      kind: "repair",
    });
    consumeReview({ cwd: root, taskId: "managed-delivery", kind: "code" });
    const revisionScope = captureReviewScope({
      cwd: root,
      taskId: "managed-delivery",
    }).scope;
    assert.equal(revisionScope.epoch, 2);
    assert.equal(revisionScope.ordinal, 1);
    assert.equal(
      revisionScope.final_ref,
      "refs/do/tasks/managed-delivery/epochs/2/reviews/code-1",
    );
    const revisionAttempt = claimAttempt({
      cwd: root,
      taskId: "managed-delivery",
      role: "code_review",
      provider: "claude",
      access: "read",
    }).attempt;
    recordReviewProviderResult({
      cwd: root,
      taskId: "managed-delivery",
      kind: "code",
      ordinal: 1,
      attemptId: revisionAttempt.id,
      fence: revisionAttempt.fence,
      response: JSON.stringify({ verdict: "approved", findings: [] }),
    });
    recordReviewAdjudication({
      cwd: root,
      taskId: "managed-delivery",
      kind: "code",
      ordinal: 1,
      blockers: [],
    });
    transitionTask({
      cwd: root,
      taskId: "managed-delivery",
      expectedStatus: "verifying",
      nextStatus: "ready",
    });
    recordUat({
      cwd: root,
      taskId: "managed-delivery",
      outcome: "not_applicable",
      evidence: "The revision changes no visible acceptance flow.",
    });
    authorizeHandoff({
      cwd: root,
      taskId: "managed-delivery",
      authorized: true,
      summary: "The reviewed revision is ready for delivery.",
    });
    git("add", "managed.txt");
    git("commit", "-m", "test: commit approved Managed revision");
    const revisionHead = git("rev-parse", "HEAD");
    const redelivered = deliverTask({
      cwd: root,
      taskId: "managed-delivery",
      authorized: true,
      applicableActions: ["commit"],
      target: { branch: "main", commit: revisionHead },
    });
    assert.equal(redelivered.state.status, "delivered");
    assert.equal(redelivered.receipt.epoch, 2);
    assert.equal(
      redelivered.receipt.evidence.task_content.snapshot_tree,
      revisionScope.final_tree,
    );
    assert.equal(
      fs.existsSync(
        path.join(
          root,
          ".do",
          "tasks",
          "managed-delivery",
          "reviews",
          "epoch-2-code-1.md",
        ),
      ),
      true,
    );
  });

  const refreshId = "refresh-base-fixture";
  const branch = "feat/refresh-base-fixture";
  const original = "first\nkeep one\nkeep two\nkeep three\nlast\n";
  const edit = original.replace("first", "task first");
  const upstreamEdit = original.replace("last", "upstream last");
  const combined = edit.replace("last", "upstream last");

  function moveCheckout() {
    const from = root;
    root = `${root}-moved`;
    fs.renameSync(from, root);
    return { from, to: root };
  }

  function relocate(request, failure) {
    const result = spawnSync(
      process.execPath,
      [
        path.join(__dirname, "..", "kernel.cjs"),
        "relocate-task-paths",
        "--cwd",
        root,
        "--request-json",
        "-",
      ],
      { input: JSON.stringify(request), encoding: "utf8" },
    );
    assert.equal(result.status, failure ? 1 : 0, result.stderr);
    const output = JSON.parse(failure ? result.stderr : result.stdout);
    if (failure) assert.equal(output.error, failure, result.stderr);
    return output;
  }

  function relocatedTaskRoot(id) {
    return path.join(root, ".do", "worktrees", id);
  }

  function movedTask(taskId, mode = "managed") {
    const created = createTaskWorktree({
      integrationRoot: root,
      taskId,
      branch: `fix/${taskId}`,
      baseRef: "HEAD",
      initialize(cwd, lifecycle) {
        return createTask({
          cwd,
          taskId,
          title: "Move checkout",
          goal: "Keep task identity.",
          mode,
          lifecycle,
          workspace: captureWorkspaceBaseline({ cwd, taskId }),
          coordination: COORDINATION,
          projectContext: {
            ...NO_CONTEXT,
            status: "configured",
            documents: [path.join(cwd, "dirty.txt"), `${root}-other/notes.md`],
          },
          verification:
            mode === "direct"
              ? {
                  clean_consumer: {
                    workspace: cwd,
                    command: [
                      process.execPath,
                      "-e",
                      "require('fs').accessSync('dirty.txt')",
                      root,
                    ],
                  },
                }
              : undefined,
        });
      },
    });
    const cwd = created.task_root;
    const directory = created.task.directory;
    fs.writeFileSync(
      path.join(directory, "task.md"),
      "# Move\n\n## Goal\n\nMove.\n\n## Acceptance criteria\n\nResume.\n\n## Non-goals\n\nDelivery.\n\n## Test intent\n\nRead.\n",
    );
    fs.writeFileSync(
      path.join(directory, "plan.md"),
      "# Plan\n\nMove safely.\n",
    );
    fs.writeFileSync(
      path.join(directory, "result.md"),
      "# Result\n\nFixture ready.\n",
    );
    return { cwd, taskId, directory };
  }

  function deliveredTask(taskId, { localOnly = false } = {}) {
    const fixture = movedTask(taskId);
    advanceToVerification(taskId, fixture.cwd);
    fs.writeFileSync(path.join(fixture.cwd, "dirty.txt"), "reviewed\n");
    refreshApproval(fixture);
    transitionTask({
      ...fixture,
      expectedStatus: "verifying",
      nextStatus: "ready",
    });
    recordUat({
      ...fixture,
      outcome: "not_applicable",
      evidence: "Automated.",
    });
    authorizeHandoff({ ...fixture, authorized: true, summary: "Ready." });
    if (localOnly) {
      deliverTask({ ...fixture, authorized: true, applicableActions: [] });
      return fixture;
    }
    git("-C", fixture.cwd, "commit", "-am", "test: record fixture");
    deliverTask({
      ...fixture,
      authorized: true,
      applicableActions: ["commit"],
      target: {
        branch: `fix/${taskId}`,
        commit: git("-C", fixture.cwd, "rev-parse", "HEAD"),
      },
    });
    return fixture;
  }

  function deliveredArchive(taskId) {
    deliveredTask(taskId);
    return cleanupTaskWorktree({ cwd: root, taskId });
  }

  test("proves restored files across delivered repair and replan rounds", () => {
    fs.writeFileSync(path.join(root, "overlap.txt"), original);
    git("add", "overlap.txt");
    git("commit", "-m", "test: second tracked file");
    const taskId = "restore-delivery";
    const fixture = deliveredTask(taskId);
    const { cwd, directory } = fixture;
    const gitAt = (...args) => git("-C", cwd, ...args);
    const deliver = () =>
      deliverTask({
        ...fixture,
        authorized: true,
        applicableActions: ["commit"],
        target: { branch: `fix/${taskId}`, commit: gitAt("rev-parse", "HEAD") },
      });
    const first = readTask(fixture).state.reviews.latest_approved_scope;
    reopenManagedForCorrection({
      ...fixture,
      source: "user",
      feedback: "Move the edit to overlap.txt.",
    });
    captureRepairAnchor(fixture);
    fs.writeFileSync(path.join(cwd, "dirty.txt"), "committed\n");
    fs.writeFileSync(path.join(cwd, "overlap.txt"), edit);
    finishCorrection({ ...fixture, kind: "repair" });
    refreshApproval(fixture);
    refreshHandoff(fixture);

    gitAt("commit", "-m", "test: omit the restore", "--", "overlap.txt");
    assert.throws(deliver, (error) => {
      assert.equal(error.code, "DELIVERY_TASK_CONTENT_UNPROVEN");
      assert.equal(error.details.mismatches[0].file, "dirty.txt");
      return true;
    });
    const { delivery } = readTask(fixture).state;
    assert.equal(delivery.status, "pending");
    assert.equal(delivery.receipt, null);
    gitAt("commit", "-m", "test: restore the first file", "--", "dirty.txt");
    assert.equal(deliver().receipt.epoch, 2);

    reopenManagedForCorrection({
      ...fixture,
      source: "user",
      kind: "replan",
      feedback: "Remove the edit entirely.",
    });
    fs.writeFileSync(
      path.join(directory, "plan.md"),
      "# Plan\n\nRestore overlap.txt.\n",
    );
    finishCorrection({ ...fixture, kind: "replan" });
    advanceToExecution(taskId, cwd);
    const { attempt } = claimAttempt({
      ...fixture,
      role: "execution",
      provider: "codex",
      access: "write",
    });
    fs.writeFileSync(path.join(cwd, "overlap.txt"), original);
    completeAttempt({ ...fixture, attemptId: attempt.id, fence: attempt.fence });
    transitionTask({
      ...fixture,
      expectedStatus: "executing",
      nextStatus: "verifying",
    });
    const scope = refreshApproval(fixture);
    assert.equal(
      scope.final_tree,
      readTask(fixture).state.workspace.baseline_tree,
    );
    refreshHandoff(fixture);
    fs.writeFileSync(path.join(cwd, "staged.txt"), "unrelated\n");
    gitAt("commit", "-am", "test: full revert with unrelated later work");

    gitAt("update-ref", "-d", first.final_ref, first.final_snapshot_commit);
    assert.throws(deliver, {
      code: "DELIVERY_TASK_CONTENT_UNPROVEN",
      message: /round 1\b/i,
    });
    gitAt("update-ref", first.final_ref, first.final_snapshot_commit, "");
    const { receipt } = deliver();
    assert.equal(receipt.kind, "verified_external");
    assert.equal(receipt.epoch, 3);
    assert.deepEqual(receipt.evidence.task_content.changed_files.sort(), [
      "dirty.txt",
      "overlap.txt",
    ]);
    assert.equal(receipt.evidence.task_content.matched_entries, 2);
  });

  test("replans delivered work before execution and reviews the entire epoch across retries", () => {
    const taskId = "revise-delivery";
    const fixture = deliveredTask(taskId, { localOnly: true });
    const { cwd, directory } = fixture;
    remoteRoot = `${root}-other`;
    fs.mkdirSync(remoteRoot);
    fs.writeFileSync(path.join(remoteRoot, "notes.md"), "Source guidance.\n");
    const plan = path.join(directory, "plan.md");
    const before = readTask(fixture).state;
    const request = {
      source: "pull_request",
      kind: "replan",
      feedback: "Keep the original file and store changes separately.",
    };
    const reopened = refreshKernel(fixture, "reopen-managed", request);
    assert.equal(reopened.task_root, cwd);
    assert.equal(reopened.state.status, "scoped");
    const opening = reopened.state.revision_epochs.current.opening_feedback;
    assert.equal(opening.kind, "replan");
    const { reviews } = reopened.state;
    for (const [key, limit] of Object.entries(
      before.revision_epochs.base_limits,
    )) {
      assert.deepEqual(reviews[key], { limit, used: key === "replan" ? 1 : 0 });
    }
    assert.deepEqual(reviews.provider_retry, before.reviews.provider_retry);
    assert.deepEqual(reviews.unresolved_plan_blockers, [request.feedback]);
    assert.deepEqual(reviews.unresolved_code_blockers, []);
    assert.deepEqual(reviews.correction, {
      kind: "replan",
      ordinal: 1,
      source_review_ordinal: 0,
    });
    function resume(action, ordinal) {
      const { directive } = deriveTaskResume(fixture);
      assert.equal(directive.action, action);
      if (ordinal) assert.equal(directive.ordinal, ordinal);
    }
    function claim(role, ordinal) {
      const { attempt } = claimAttempt({
        ...fixture,
        role,
        provider: ordinal ? "claude" : "codex",
        access: ordinal ? "read" : "write",
      });
      const brief = buildContextPack({
        cwd,
        request: {
          task_id: taskId,
          role,
          ordinal,
          attempt_id: attempt.id,
          attempt_fence: attempt.fence,
        },
      });
      return { attemptId: attempt.id, fence: attempt.fence, brief };
    }
    function interrupt(writer) {
      cancelAttempt({
        ...fixture,
        ...writer,
        confirmedStopped: true,
        reason: "Writer stopped.",
      });
    }
    const transition = (expectedStatus, nextStatus) =>
      transitionTask({ ...fixture, expectedStatus, nextStatus });
    resume("resume_consumed_replan", 1);
    assert.throws(() => claim("execution"), { code: "ATTEMPT_ROLE_CONFLICT" });
    assert.throws(() => consumeReview({ ...fixture, kind: "plan" }), {
      code: "CORRECTION_IN_PROGRESS",
    });
    const first = claim("replan");
    assert.match(first.brief, /Superseded delivered plan/);
    assert.ok(first.brief.includes(request.feedback));
    fs.unlinkSync(plan);
    resume("resume_active_attempt");
    interrupt(first);
    resume("resume_consumed_replan", 1);
    fs.writeFileSync(plan, "# Plan\n\nCurrent plan pending.\n");
    resume("resume_consumed_replan", 1);
    const retry = claim("replan");
    assert.ok(retry.brief.includes(request.feedback));
    assert.doesNotMatch(retry.brief, /Current plan pending/);
    const replacement = "# Plan\n\nWrite changes to a separate file.\n";
    fs.writeFileSync(plan, replacement);
    completeAttempt({ ...fixture, ...retry });
    resume("resume_consumed_replan", 1);
    finishCorrection({ ...fixture, kind: "replan" });
    fs.writeFileSync(plan, "# Plan\n");
    assert.throws(() => deriveTaskResume(fixture), {
      code: "INVALID_TASK_ARTIFACT",
    });
    fs.writeFileSync(plan, replacement);
    resume("invoke_review", 1);
    assert.throws(() => transition("scoped", "planned"), {
      code: "PLAN_REVIEW_REQUIRED",
    });
    function approve(kind) {
      consumeReview({ ...fixture, kind });
      resume("invoke_consumed_review", 1);
      if (kind === "code") captureReviewScope(fixture);
      const reviewer = claim(`${kind}_review`, 1);
      recordReviewProviderResult({
        ...fixture,
        ...reviewer,
        kind,
        ordinal: 1,
        response: JSON.stringify({
          verdict: kind === "plan" ? "pass" : "approved",
          findings: [],
        }),
      });
      resume("adjudicate_review", 1);
      recordReviewAdjudication({
        ...fixture,
        kind,
        ordinal: 1,
        inputScope: "Revised plan",
        blockers: [],
      });
      return reviewer.brief;
    }
    const planBrief = approve("plan");
    assert.ok(planBrief.includes(request.feedback));
    assert.ok(planBrief.includes(replacement.trim()));
    assert.doesNotMatch(planBrief, /Move safely/);
    resume("finalize_planning");
    transition("scoped", "planned");
    resume("await_approval");
    assert.throws(() => claim("execution"), { code: "ATTEMPT_ROLE_CONFLICT" });
    transition("planned", "executing");
    resume("resume_execution");
    const unmarked = readTask(fixture).state;
    delete unmarked.revision_epochs.current.opening_feedback.kind;
    assert.throws(() => validateState(unmarked, taskId), {
      code: "INVALID_REVISION_EPOCH_STATE",
    });
    const writer = claim("execution");
    assert.ok(writer.brief.includes(request.feedback));
    assert.ok(writer.brief.includes(replacement.trim()));
    assert.doesNotMatch(writer.brief, /Move safely/);
    fs.writeFileSync(path.join(cwd, "dirty.txt"), "committed\n");
    interrupt(writer);
    resume("resume_execution");
    completeAttempt({ ...fixture, ...claim("execution") });
    transition("executing", "verifying");
    resume("invoke_review", 1);
    beginRefreshRepair(fixture, "Add the missing separate file.");
    fs.writeFileSync(path.join(cwd, "overlap.txt"), "separate\n");
    finishCorrection({ ...fixture, kind: "repair" });
    const codeBrief = approve("code");
    assert.match(codeBrief, /-reviewed\n\+committed/);
    assert.match(codeBrief, /\+separate/);
    resume("begin_verification");
    refreshHandoff(fixture);
    resume("await_delivery_authority");
    const { state } = refreshKernel(fixture, "deliver", {
      authorized: true,
      applicable_actions: [],
    });
    assert.equal(state.delivery.receipt.epoch, 2);
    assert.equal(state.reviews.replan.used, 1);
    assert.equal(state.reviews.plan_review.used, 1);
    assert.equal(state.reviews.code_review.used, 1);
    assert.equal(state.reviews.repair.used, 1);
    const closed = state.revision_epochs.history[0];
    for (const key of [
      "reviews",
      "verification",
      "uat",
      "handoff",
      "delivery",
    ]) {
      assert.deepEqual(closed[key], before[key]);
    }
    const again = refreshKernel(fixture, "reopen-managed", {
      source: "user",
      feedback: "Correct the separate file.",
    });
    const { current, history } = again.state.revision_epochs;
    assert.deepEqual(history[1].opening_feedback, opening);
    assert.equal(Object.hasOwn(current.opening_feedback, "kind"), false);
    assert.deepEqual(
      again.state.revision_epochs.history[1].execution_anchor,
      state.revision_epochs.current.execution_anchor,
    );
    resume("resume_consumed_repair", 1);
  });

  test("restores a delivered archive into the consumed replan only for a valid choice", () => {
    const taskId = "restore-design";
    const { state } = deliveredArchive(taskId);
    const fixture = { cwd: root, taskId };
    const feedback = { source: "user", feedback: "Change the storage design." };
    refreshKernel(
      fixture,
      "reopen-managed",
      { ...feedback, kind: "repair" },
      "VNEXT_ERROR",
    );
    assert.equal(fs.existsSync(state.workspace.path), false);
    const result = refreshKernel(fixture, "reopen-managed", {
      ...feedback,
      kind: "replan",
    });
    assert.equal(result.restored, true);
    assert.equal(result.task_root, state.workspace.path);
    const { directive } = refreshKernel(fixture, "resume");
    assert.equal(directive.action, "resume_consumed_replan");
    assert.equal(directive.ordinal, 1);
  });

  function abandonedArchive(taskId) {
    const { task_root: cwd } = createDirectWorktree(taskId);
    abandonTask({ cwd, taskId, authorized: true, reason: "Done." });
    return cleanupTaskWorktree({ cwd: root, taskId });
  }

  function skippedRecord(report, id) {
    return report.skipped.find((item) => item.id === id);
  }

  test("relocates repaired worktrees, refresh history and a delivered archive for cold consumers", () => {
    const fixture = refreshFixture(
      { "overlap.txt": upstreamEdit },
      { "overlap.txt": edit },
    );
    refreshApproval(fixture);
    refresh(fixture);
    const { ordinal } = consumeReview({ ...fixture, kind: "code" });
    const { scope } = captureReviewScope(fixture);
    const terminal = "clean-live";
    const live = createDirectWorktree(terminal);
    abandonTask({
      cwd: live.task_root,
      taskId: terminal,
      authorized: true,
      reason: "Done.",
    });
    const taskId = "delivered-move";
    const link = { id: "move-item", task_id: taskId };
    addItem(
      { cwd: root },
      {
        id: link.id,
        title: "Move",
        problem: "Missing archive",
        desired_outcome: "Resume",
        priority: "high",
        severity: "medium",
        type: "bug",
        resolution: { action: "create_distinct" },
        occurrence: {
          source: { project: "fixture", session: "move" },
          observed_outcome: "Missing",
          actual_impact: "Cannot resume",
          observed_at: "2026-09-04T10:00:00.000Z",
        },
      },
    );
    claimItem({ cwd: root }, link);
    const archived = deliveredArchive(taskId);
    const request = moveCheckout();
    const broken = relocate(request);
    assert.deepEqual(broken.blockers, []);
    for (const id of [refreshId, terminal]) {
      const skipped = skippedRecord(broken, id);
      assert.equal(skipped.code, "TASK_RELOCATION_REGISTRATION");
      assert.match(skipped.hint, /git worktree repair/);
    }
    const cwd = relocatedTaskRoot(refreshId);
    git("worktree", "repair", cwd, relocatedTaskRoot(terminal));
    assert.throws(() => cleanupTaskWorktree({ cwd: root, taskId: terminal }), {
      code: "PRIMARY_WORKSPACE_MISSING",
    });
    assert.throws(() => discover({ cwd: root, kind: "task", id: taskId }), {
      code: "TASK_ARCHIVE_NON_AUTHORITATIVE",
    });
    const before = readTask({ cwd, taskId: refreshId }).state;
    const preview = relocate(request);
    assert.deepEqual(preview.blockers, []);
    assert.equal(preview.files.length, 3);
    assert.deepEqual(readTask({ cwd, taskId: refreshId }).state, before);
    const file = preview.files.find((entry) => entry.id === refreshId);
    assert.deepEqual(
      file.changes.find(({ field }) => field === "revision"),
      {
        field: "revision",
        old: before.revision,
        new: before.revision + 1,
      },
    );
    assert.ok(
      file.changes.some(
        (change) =>
          change.field ===
          "base_refreshes[0].invalidated.approved_scope.patch_path",
      ),
    );
    const apply = { ...request, apply: preview.apply };
    assert.equal(relocate(apply).completed.length, 3);
    assert.deepEqual(relocate(apply).completed, []);
    const after = readTask({ cwd, taskId: refreshId }).state;
    assert.equal(after.revision, before.revision + 1);
    assert.equal(after.base_refreshes[0].old_workspace.path, cwd);
    assert.equal(after.base_refreshes[0].new_workspace.path, cwd);
    assert.equal(
      discover({ cwd: root, kind: "task", id: refreshId }).selected.resume
        .workspace.verified,
      true,
    );
    assert.equal(
      readReviewScope({ cwd, taskId: refreshId, ordinal }).scope.patch_digest,
      scope.patch_digest,
    );
    assert.equal(
      cleanupTaskWorktree({ cwd: root, taskId: terminal }).cleaned,
      true,
    );
    const restored = resolveRepositoryTask({ cwd: root, taskId }).state;
    assert.equal(restored.revision, archived.state.revision);
    assert.deepEqual(restored.delivery, archived.state.delivery);
    assert.deepEqual(
      restored.cleanup.manifest,
      archived.state.cleanup.manifest,
    );
    assert.equal(completeItem({ cwd: root }, link).action, "completed");
    const reopened = refreshKernel({ cwd: root, taskId }, "reopen-managed", {
      source: "pull_request",
      feedback: "Fix the delivered behavior.",
    });
    assert.equal(reopened.task_root, relocatedTaskRoot(taskId));
    assert.equal(reopened.state.revision_epochs.current.number, 2);
  });

  test("relocation skips a deleted archive branch while moving the live task", () => {
    const taskId = "deleted-branch";
    const { workspace, cleanup } = deliveredArchive(taskId).state;
    const live = "still-live";
    createDirectWorktree(live);
    git("update-ref", "-d", workspace.branch_ref);
    const request = moveCheckout();
    const cwd = relocatedTaskRoot(live);
    git("worktree", "repair", cwd);
    const archive = path.join(
      root,
      ".do",
      "task-archives",
      taskId,
      "state.json",
    );
    const original = fs.readFileSync(archive);
    const preview = relocate(request);
    assert.deepEqual(preview.blockers, []);
    assert.equal(preview.skipped[0].id, taskId);
    assert.deepEqual(preview.skipped[0].missing_refs, [workspace.branch_ref]);
    assert.match(preview.skipped[0].hint, /restore/i);
    assert.deepEqual(
      preview.files.find((file) => file.id === taskId).changes,
      [],
    );
    const apply = { ...request, apply: preview.apply };

    // Missing refs must neither mask a mismatch nor weaken preview freshness.
    git("update-ref", workspace.baseline_ref, "HEAD");
    relocate(apply, "TASK_RELOCATION_STALE");
    git("update-ref", "-d", workspace.baseline_ref);
    const missingBoth = relocate(request);
    git("update-ref", workspace.branch_ref, cleanup.cleanup_head);
    relocate({ ...request, apply: missingBoth.apply }, "TASK_RELOCATION_STALE");
    git("update-ref", "-d", workspace.branch_ref);
    git("update-ref", workspace.baseline_ref, workspace.baseline_snapshot_commit);

    const result = relocate(apply);
    assert.deepEqual(result.skipped, preview.skipped);
    assert.equal(result.completed.length, 1);
    assert.equal(readTask({ cwd, taskId: live }).state.workspace.path, cwd);
    assert.deepEqual(relocate(apply).completed, []);
    assert.deepEqual(fs.readFileSync(archive), original);
  });

  test("relocates an active verification workspace only if the frozen source still matches", () => {
    const taskId = "move-active";
    const fixture = movedTask(taskId, "direct");
    for (const [expectedStatus, nextStatus] of [
      ["scoped", "executing"],
      ["executing", "verifying"],
    ])
      transitionTask({ ...fixture, expectedStatus, nextStatus });
    fs.writeFileSync(path.join(fixture.cwd, "dirty.txt"), "frozen\n");
    const frozen = beginVerification({ ...fixture, checks: [] }).state;
    const peer = "drift-peer";
    movedTask(peer);
    const request = moveCheckout();
    const cwd = relocatedTaskRoot(taskId);
    git("worktree", "repair", cwd, relocatedTaskRoot(peer));
    const preview = relocate(request);
    assert.deepEqual(preview.blockers, []);
    const file = preview.files.find((entry) => entry.id === taskId);
    assert.ok(
      file.unchanged.some(
        (entry) => entry.value === `${request.from}-other/notes.md`,
      ),
    );
    const apply = { ...request, apply: preview.apply };
    fs.writeFileSync(path.join(cwd, "dirty.txt"), "drift\n");
    relocate(apply, "TASK_RELOCATION_STALE");
    // Preview and apply see the same drift, so the mixed batch moves the peer
    // and a replay of the same request changes nothing.
    const drifted = relocate(request);
    assert.equal(
      skippedRecord(drifted, taskId).code,
      "VERIFICATION_SOURCE_DRIFT",
    );
    const skip = { ...request, apply: drifted.apply };
    assert.equal(relocate(skip).completed.length, 1);
    assert.deepEqual(relocate(skip).completed, []);
    assert.deepEqual(readTask({ cwd, taskId }).state, frozen);
    fs.writeFileSync(path.join(cwd, "dirty.txt"), "frozen\n");
    relocate({ ...request, apply: relocate(request).apply });
    const next = readTask({ cwd, taskId }).state;
    assert.deepEqual(next.project_context.documents, [
      path.join(cwd, "dirty.txt"),
      `${request.from}-other/notes.md`,
    ]);
    assert.deepEqual(
      next.verification.current.checks[0].command,
      frozen.verification.current.checks[0].command,
    );
    const { outcome } = runVerificationCheck({
      cwd,
      taskId,
      checkId: "clean-consumer",
    });
    assert.equal(outcome.workspace, cwd);
    assert.equal(outcome.status, "passed");
    assert.equal(finishVerification({ cwd, taskId }).state.status, "ready");
  });

  test("relocation refuses stale or misplaced requests and skips unprovable records unchanged", () => {
    const taskId = "pending-move";
    movedTask(taskId);
    const archiveId = "archived-move";
    const other = createDirectWorktree(archiveId);
    abandonTask({
      cwd: other.task_root,
      taskId: archiveId,
      authorized: true,
      reason: "Done.",
    });
    cleanupTaskWorktree({ cwd: root, taskId: archiveId });
    const request = moveCheckout();
    const cwd = relocatedTaskRoot(taskId);
    git("worktree", "repair", cwd);
    const archive = path.join(root, ".do", "task-archives", archiveId);
    const statePath = path.join(cwd, ".do", "tasks", taskId, "state.json");
    const archivePath = path.join(archive, "state.json");
    const bytes = () =>
      [statePath, archivePath].map((file) => fs.readFileSync(file, "utf8"));
    const original = bytes();
    relocate({ ...request, apply: true }, "INVALID_TASK_RELOCATION");
    relocate(
      { ...request, to: path.join(request.to, "elsewhere") },
      "TASK_RELOCATION_UNPROVEN",
    );
    const preview = relocate(request);
    assert.deepEqual(preview.blockers, []);
    assert.deepEqual(bytes(), original);
    const apply = { ...request, apply: preview.apply };
    function refuses(code, blocker) {
      const before = bytes();
      assert.throws(
        () => relocateTaskPaths({ cwd: root, request: apply }),
        (error) =>
          error.code === code &&
          (!blocker ||
            error.details.blockers.some((item) => item.code === blocker)),
      );
      assert.deepEqual(bytes(), before);
    }
    // A record that cannot be proven is listed as skipped, so the earlier
    // preview no longer matches and nothing is written.
    function skips(id, code) {
      const fresh = relocate(request);
      assert.deepEqual(fresh.blockers, []);
      assert.equal(skippedRecord(fresh, id).code, code);
      assert.ok(skippedRecord(fresh, id).hint);
      refuses("TASK_RELOCATION_STALE");
    }
    const lock = acquireTaskStateLock(path.dirname(archive));
    try {
      refuses("TASK_STATE_BUSY");
    } finally {
      lock.release();
    }
    fs.appendFileSync(statePath, "\n");
    refuses("TASK_RELOCATION_STALE");
    const foreign = JSON.parse(original[0]);
    foreign.workspace.repository = foreign.lifecycle.repository = path.join(
      request.from,
      "other.git",
    );
    fs.writeFileSync(statePath, JSON.stringify(foreign));
    skips(taskId, "TASK_RELOCATION_UNPROVEN");
    fs.writeFileSync(statePath, original[0]);
    const artifact = path.join(archive, "result.md");
    const result = fs.readFileSync(artifact);
    fs.appendFileSync(artifact, "changed");
    skips(archiveId, "ARCHIVE_MANIFEST_INVALID");
    fs.writeFileSync(artifact, result);
    const head = git("-C", cwd, "rev-parse", "HEAD");
    const unrelated = git(
      "-C",
      cwd,
      "commit-tree",
      `${head}^{tree}`,
      "-m",
      "test: unrelated history",
    );
    git("-C", cwd, "reset", "--soft", unrelated);
    skips(taskId, "TASK_RELOCATION_UNPROVEN");
    git("-C", cwd, "reset", "--soft", head);
    consumeReview({ cwd, taskId, kind: "plan" });
    claimAttempt({
      cwd,
      taskId,
      role: "plan_review",
      access: "read",
      provider: "claude",
    });
    skips(taskId, "TASK_RELOCATION_BUSY");
  });

  test("relocation accepts delivered heads that the branch tip still contains", () => {
    const archivedId = "delivered-ahead";
    const { workspace, cleanup } = deliveredArchive(archivedId).state;
    const followUp = git(
      "commit-tree",
      `${cleanup.cleanup_head}^{tree}`,
      "-p",
      cleanup.cleanup_head,
      "-m",
      "test: archived follow-up",
    );
    git("update-ref", workspace.branch_ref, followUp);
    const liveId = "delivered-live";
    const live = deliveredTask(liveId);
    git("-C", live.cwd, "commit", "--allow-empty", "-m", "test: follow-up");
    const request = moveCheckout();
    const cwd = relocatedTaskRoot(liveId);
    git("worktree", "repair", cwd);
    const preview = relocate(request);
    assert.deepEqual(preview.blockers, []);
    assert.deepEqual(preview.skipped, []);
    const result = relocate({ ...request, apply: preview.apply });
    assert.equal(result.completed.length, 2);
    assert.equal(readTask({ cwd, taskId: liveId }).state.workspace.path, cwd);
    assert.equal(
      resolveRepositoryTask({ cwd: root, taskId: archivedId }).state.cleanup
        .archive_path,
      path.join(root, ".do", "task-archives", archivedId),
    );
  });

  test("relocation moves each former root in its own run and skips the others", () => {
    const first = "first-root";
    abandonedArchive(first);
    const earlier = moveCheckout();
    const second = "second-root";
    abandonedArchive(second);
    const later = moveCheckout();
    const fromFirst = { from: earlier.from, to: later.to };
    const firstPreview = relocate(fromFirst);
    assert.equal(
      skippedRecord(firstPreview, second).code,
      "TASK_RELOCATION_NOT_BOUND",
    );
    assert.match(skippedRecord(firstPreview, second).hint, /from prefix/);
    assert.equal(
      relocate({ ...fromFirst, apply: firstPreview.apply }).completed.length,
      1,
    );
    const fromSecond = { from: later.from, to: later.to };
    const secondPreview = relocate(fromSecond);
    assert.equal(
      skippedRecord(secondPreview, first).code,
      "TASK_RELOCATION_CURRENT",
    );
    assert.equal(
      relocate({ ...fromSecond, apply: secondPreview.apply }).completed.length,
      1,
    );
    for (const taskId of [first, second])
      assert.equal(
        resolveRepositoryTask({ cwd: root, taskId }).state.lifecycle
          .integration_root,
        root,
      );
  });

  test("relocation maps a sibling-layout archive to the moved sibling path", () => {
    const taskId = "sibling-move";
    const taskRoot = `${root}-${taskId}`;
    git("worktree", "add", "-b", `fix/${taskId}`, taskRoot);
    const workspace = resolveWorkspaceIdentity(root, taskRoot);
    createTask({
      cwd: taskRoot,
      taskId,
      title: taskId,
      goal: "Keep a sibling archive usable after a move.",
      mode: "direct",
      workspace: captureWorkspaceBaseline({ cwd: taskRoot, taskId }),
      lifecycle: {
        schema: TASK_WORKTREE_LIFECYCLE_SCHEMA,
        integration_root: root,
        task_root: taskRoot,
        repository: workspace.repository,
        git_dir: workspace.git_dir,
        branch_ref: workspace.branch_ref,
        created_at: new Date().toISOString(),
      },
      coordination: COORDINATION,
      projectContext: NO_CONTEXT,
    });
    abandonTask({ cwd: taskRoot, taskId, authorized: true, reason: "Done." });
    cleanupTaskWorktree({ cwd: root, taskId });
    const request = moveCheckout();
    const preview = relocate(request);
    assert.deepEqual(preview.skipped, []);
    relocate({ ...request, apply: preview.apply });
    const { lifecycle } = resolveRepositoryTask({ cwd: root, taskId }).state;
    assert.equal(lifecycle.task_root, `${request.to}-${taskId}`);
  });

  test("relocation skips pre-lifecycle and invalid records while the rest relocates", () => {
    const archivedId = "archived-rest";
    abandonedArchive(archivedId);
    const historical = "historical-move";
    createTask({
      cwd: root,
      taskId: historical,
      title: historical,
      goal: "Stay unchanged as pre-lifecycle history.",
      mode: "direct",
      workspace: captureWorkspaceBaseline({ cwd: root, taskId: historical }),
      coordination: COORDINATION,
      projectContext: NO_CONTEXT,
    });
    const invalid = path.join(root, ".do", "tasks", "invalid-move");
    fs.mkdirSync(invalid);
    fs.writeFileSync(path.join(invalid, "state.json"), "{}\n");
    const request = moveCheckout();
    const kept = [historical, "invalid-move"].map((id) =>
      path.join(root, ".do", "tasks", id, "state.json"),
    );
    const before = kept.map((file) => fs.readFileSync(file));
    const preview = relocate(request);
    assert.deepEqual(preview.blockers, []);
    assert.equal(
      skippedRecord(preview, historical).code,
      "TASK_RELOCATION_PRE_LIFECYCLE",
    );
    assert.ok(skippedRecord(preview, "invalid-move"));
    const apply = { ...request, apply: preview.apply };
    assert.equal(relocate(apply).completed.length, 1);
    assert.deepEqual(relocate(apply).completed, []);
    assert.deepEqual(
      kept.map((file) => fs.readFileSync(file)),
      before,
    );
    assert.equal(
      resolveRepositoryTask({ cwd: root, taskId: archivedId }).state.lifecycle
        .integration_root,
      root,
    );
  });

  test("relocation blocks a committed pre-move archive replica added after preview", () => {
    const taskId = "replicated-move";
    createDirectWorktree("live-move");
    const { archive } = deliveredArchive(taskId);
    git("add", "-f", archive);
    git("commit", "-m", "test: retain a pre-move archive");
    const request = moveCheckout();
    const live = relocatedTaskRoot("live-move");
    git("worktree", "repair", live);
    const first = relocate(request);
    assert.deepEqual(first.blockers, []);
    const sibling = `${root}-sibling`;
    git("worktree", "add", "--detach", sibling, "HEAD");
    try {
      assert.throws(() => resolveRepositoryTask({ cwd: root, taskId }), {
        code: "TASK_ID_AMBIGUOUS",
      });
      const replica = path.join(sibling, ".do", "task-archives", taskId);
      const snapshot = () =>
        [
          ...first.files.map((file) => file.path),
          path.join(replica, "state.json"),
        ].map((file) => fs.readFileSync(file, "utf8"));
      const before = snapshot();
      const refused = relocate(request);
      assert.equal(refused.apply, null);
      const conflict = refused.blockers.find((entry) => entry.id === taskId);
      assert.equal(conflict.replica, replica);
      assert.equal(conflict.recorded_authority, archive);
      assert.equal(
        conflict.expected_authority,
        path.join(root, ".do", "task-archives", taskId),
      );
      relocate({ ...request, apply: first.apply }, "TASK_RELOCATION_BLOCKED");
      assert.deepEqual(snapshot(), before);
      // An invalid copy can never be proven suppressible, so it blocks too.
      const copy = path.join(".do", "task-archives", taskId, "state.json");
      fs.writeFileSync(path.join(sibling, copy), "{}\n");
      const invalid = relocate(request);
      assert.equal(invalid.apply, null);
      assert.ok(
        invalid.blockers.some(
          (entry) =>
            entry.code === "TASK_ID_AMBIGUOUS" && entry.replica === replica,
        ),
      );
      git("-C", sibling, "checkout", "--", copy);
    } finally {
      git("worktree", "remove", sibling);
    }
  });

  test("relocation keeps a nested task's external path that matches its sibling form", () => {
    const taskId = "other";
    movedTask(taskId);
    const request = moveCheckout();
    git("worktree", "repair", relocatedTaskRoot(taskId));
    const file = relocate(request).files.find((entry) => entry.id === taskId);
    const external = `${request.from}-other/notes.md`;
    assert.ok(file.unchanged.some((entry) => entry.value === external));
    assert.ok(!file.changes.some((entry) => entry.old === external));
  });

  test("relocation skips an archive whose cleanup head does not contain its baseline", () => {
    const taskId = "orphan-cleanup";
    const { task_root: cwd } = createDirectWorktree(taskId);
    abandonTask({ cwd, taskId, authorized: true, reason: "Done." });
    const orphan = git(
      "-C",
      cwd,
      "commit-tree",
      "HEAD^{tree}",
      "-m",
      "test: unrelated history",
    );
    git("-C", cwd, "reset", "--hard", orphan);
    cleanupTaskWorktree({ cwd: root, taskId, destructive: true });
    const preview = relocate(moveCheckout());
    assert.deepEqual(preview.blockers, []);
    const skipped = skippedRecord(preview, taskId);
    assert.equal(skipped.code, "TASK_RELOCATION_UNPROVEN");
    assert.equal(skipped.actual, orphan);
    assert.match(skipped.hint, /descendant/);
  });

  test("relocation reports a live sibling task left at its former sibling path", () => {
    const taskId = "sibling-live";
    const taskRoot = `${root}-${taskId}`;
    git("worktree", "add", "-b", `fix/${taskId}`, taskRoot);
    const workspace = resolveWorkspaceIdentity(root, taskRoot);
    createTask({
      cwd: taskRoot,
      taskId,
      title: taskId,
      goal: "Report a sibling task that was not moved.",
      mode: "direct",
      workspace: captureWorkspaceBaseline({ cwd: taskRoot, taskId }),
      lifecycle: {
        schema: TASK_WORKTREE_LIFECYCLE_SCHEMA,
        integration_root: root,
        task_root: taskRoot,
        repository: workspace.repository,
        git_dir: workspace.git_dir,
        branch_ref: workspace.branch_ref,
        created_at: new Date().toISOString(),
      },
      coordination: COORDINATION,
      projectContext: NO_CONTEXT,
    });
    const statePath = path.join(taskRoot, ".do", "tasks", taskId, "state.json");
    const before = fs.readFileSync(statePath);
    const request = moveCheckout();
    const skipped = skippedRecord(relocate(request), taskId);
    assert.equal(skipped.code, "TASK_RELOCATION_REGISTRATION");
    assert.match(skipped.hint, /git worktree repair/);
    assert.deepEqual(fs.readFileSync(statePath), before);
    const moved = `${request.to}-${taskId}`;
    fs.renameSync(taskRoot, moved);
    git("worktree", "repair", moved);
    const preview = relocate(request);
    assert.equal(skippedRecord(preview, taskId), undefined);
    relocate({ ...request, apply: preview.apply });
    assert.equal(readTask({ cwd: moved, taskId }).state.workspace.path, moved);
  });

  function refreshFixture(upstream, taskEdits, configure) {
    fs.writeFileSync(path.join(root, "overlap.txt"), original);
    fs.writeFileSync(
      path.join(root, ".gitignore"),
      ".do/tasks/\nlocal-only.txt\n",
    );
    configure?.();
    git("add", "--", ".");
    git("commit", "-m", "test: refresh base");
    const old = git("rev-parse", "HEAD");
    const created = createTaskWorktree({
      integrationRoot: root,
      baseRef: old,
      branch,
      taskId: refreshId,
      initialize(cwd, lifecycle) {
        return createTask({
          cwd,
          taskId: refreshId,
          mode: "managed",
          title: "Refresh base fixture",
          goal: "Keep task edits when upstream advances.",
          lifecycle,
          workspace: captureWorkspaceBaseline({ cwd, taskId: refreshId }),
          coordination: COORDINATION,
          projectContext: NO_CONTEXT,
        });
      },
    });
    const cwd = created.task_root;
    const directory = created.task.directory;
    const workspace = created.task.state.workspace;
    fs.writeFileSync(
      path.join(directory, "task.md"),
      "# Refresh base\n\n## Goal\n\nRefresh.\n\n## Acceptance criteria\n\n- Carry the delta.\n\n## Non-goals\n\n- Rebasing commits.\n\n## Test intent\n\n- Keep Git evidence.\n",
    );
    fs.writeFileSync(
      path.join(directory, "plan.md"),
      "# Plan\n\n1. Refresh safely.\n",
    );
    fs.writeFileSync(
      path.join(directory, "result.md"),
      "# Result\n\nReviewed fixture.\n",
    );
    advanceToVerification(refreshId, cwd);
    for (const [file, bytes] of Object.entries(taskEdits)) {
      fs.writeFileSync(path.join(cwd, file), bytes);
    }
    for (const [file, bytes] of Object.entries(upstream)) {
      const location = path.join(root, file);
      if (bytes === null) {
        fs.unlinkSync(location);
      } else {
        fs.mkdirSync(path.dirname(location), { recursive: true });
        fs.writeFileSync(location, bytes);
      }
      git("add", "-f", "--", file);
    }
    git("commit", "-m", "test: upstream advances");
    return {
      cwd,
      taskId: refreshId,
      directory,
      workspace,
      old,
      base: git("rev-parse", "HEAD"),
    };
  }

  function refreshKernel(fixture, command, request, code, env) {
    const args = [
      path.join(__dirname, "..", "kernel.cjs"),
      command,
      "--cwd",
      fixture.cwd,
      "--id",
      fixture.taskId,
    ];
    if (request) args.push("--request-json", "-");
    const result = spawnSync(process.execPath, args, {
      encoding: "utf8",
      input: request ? JSON.stringify(request) : undefined,
      timeout: 30_000,
      env: env ? { ...process.env, ...env } : process.env,
    });
    assert.equal(
      result.status,
      code ? 1 : 0,
      result.stderr || result.error?.message,
    );
    const output = JSON.parse(code ? result.stderr : result.stdout);
    if (code) assert.equal(output.error, code, result.stderr);
    return output;
  }

  function refresh(fixture, failure) {
    return refreshKernel(
      fixture,
      "refresh-base",
      { base_ref: fixture.base, authorized: true },
      failure,
    );
  }

  function refreshApproval(options) {
    const { ordinal } = consumeReview({ ...options, kind: "code" });
    const { scope } = captureReviewScope(options);
    const { attempt } = claimAttempt({
      ...options,
      role: "code_review",
      access: "read",
      provider: "claude",
    });
    recordReviewProviderResult({
      ...options,
      kind: "code",
      ordinal,
      attemptId: attempt.id,
      fence: attempt.fence,
      response: JSON.stringify({ verdict: "approved", findings: [] }),
    });
    recordReviewAdjudication({
      ...options,
      kind: "code",
      ordinal,
      blockers: [],
    });
    return scope;
  }

  const refreshChecks = {
    checks: [
      {
        id: "read-source",
        command: [
          process.execPath,
          "-e",
          "require('node:fs').accessSync('overlap.txt')",
        ],
        protects: "The refreshed source is readable.",
      },
    ],
  };

  function refreshHandoff(fixture) {
    refreshKernel(fixture, "begin-verification", refreshChecks);
    refreshKernel(fixture, "run-verification-check", {
      check_id: "read-source",
    });
    refreshKernel(fixture, "finish-verification");
    refreshKernel(fixture, "record-uat", {
      outcome: "not_applicable",
      evidence: "CLI fixture.",
    });
    return refreshKernel(fixture, "handoff", {
      authorized: true,
      summary: "Reviewed Git refresh.",
    }).state;
  }

  function beginRefreshRepair(fixture, feedback) {
    refreshKernel(fixture, "record-correction-failure", {
      source: "user",
      feedback,
    });
    beginCorrection({ ...fixture, kind: "repair" });
    captureRepairAnchor(fixture);
  }

  test("refreshes handed-off overlapping edits and proves exact reviewed and verified external delivery", () => {
    const fixture = refreshFixture(
      { "overlap.txt": upstreamEdit },
      { "overlap.txt": edit, "included.txt": "unstaged new file\n" },
    );
    const firstScope = refreshApproval(fixture);
    const oldState = refreshHandoff(fixture);
    const result = refresh(fixture);
    assert.equal(git("-C", fixture.cwd, "rev-parse", "HEAD"), fixture.base);
    assert.equal(git("-C", fixture.cwd, "diff", "--cached", "--name-only"), "");
    assert.equal(
      fs.readFileSync(path.join(fixture.cwd, "overlap.txt"), "utf8"),
      combined,
    );
    assert.equal(
      fs.readFileSync(path.join(fixture.cwd, "included.txt"), "utf8"),
      "unstaged new file\n",
    );
    assert.equal(result.refresh.old_workspace.baseline_head, fixture.old);
    assert.equal(result.state.workspace.baseline_head, fixture.base);
    for (const snapshot of [result.refresh.old_source, result.refresh.result]) {
      assert.equal(git("rev-parse", snapshot.ref), snapshot.commit);
    }
    assert.equal(
      git("rev-parse", fixture.workspace.baseline_ref),
      fixture.workspace.baseline_snapshot_commit,
    );
    assert.equal(
      git("rev-parse", firstScope.final_ref),
      firstScope.final_snapshot_commit,
    );
    assert.equal(
      result.refresh.invalidated.verification.id,
      oldState.verification.current.id,
    );
    assert.deepEqual(
      result.state.reviews.code_review,
      oldState.reviews.code_review,
    );
    assert.deepEqual(result.state.reviews.repair, oldState.reviews.repair);
    assert.deepEqual(result.state.revision_epochs, oldState.revision_epochs);
    assert.equal(result.state.verification.current, null);
    assert.equal(result.state.uat.status, "pending");
    assert.equal(result.state.handoff.status, "pending");
    const markdown = fs.readFileSync(
      path.join(fixture.directory, "result.md"),
      "utf8",
    );
    assert.match(markdown, /^# Result\n\nReviewed fixture\./);
    assert.match(markdown, /## Verification\n\n- Status: `not_current`/);
    assert.match(markdown, /## UAT\n\n- Status: `pending`/);
    assert.match(markdown, /## Handoff\n\n- Status: `pending`/);
    assert.doesNotMatch(markdown, /Reviewed Git refresh\.|Source tree:/);
    assert.equal(refreshKernel(fixture, "resume").directive.ordinal, 2);
    refreshKernel(
      fixture,
      "begin-verification",
      refreshChecks,
      "BASE_REFRESH_REVIEW_REQUIRED",
    );

    const freshScope = refreshApproval(fixture);
    assert.equal(freshScope.base_tree, result.state.workspace.baseline_tree);
    assert.equal(freshScope.final_tree, result.refresh.result.tree);
    const sourcePath = path.join(fixture.cwd, "overlap.txt");
    const changedSource = `${combined}unreviewed drift\n`;
    fs.writeFileSync(sourcePath, changedSource);
    const drift = refreshKernel(
      fixture,
      "begin-verification",
      refreshChecks,
      "BASE_REFRESH_REVIEW_REQUIRED",
    );
    assert.match(
      drift.message,
      /set them aside.*restore the exact approved tree.*Reapply.*authorized repair.*after its anchor is captured.*code review/,
    );
    fs.writeFileSync(sourcePath, combined);
    beginRefreshRepair(fixture, "Keep the additional edit in overlap.txt.");
    fs.writeFileSync(sourcePath, changedSource);
    finishCorrection({ ...fixture, kind: "repair" });
    const repairScope = refreshApproval(fixture);
    assert.equal(repairScope.base_tree, freshScope.final_tree);
    assert.match(
      fs.readFileSync(repairScope.patch_path, "utf8"),
      /^\+unreviewed drift$/m,
    );
    const handoff = refreshHandoff(fixture);
    assert.notEqual(
      handoff.verification.current.id,
      oldState.verification.current.id,
    );
    remoteRoot = fs.mkdtempSync(path.join(os.tmpdir(), "do-refresh-remote-"));
    git("init", "--bare", remoteRoot);
    git("remote", "add", "origin", remoteRoot);
    git("-C", fixture.cwd, "add", "overlap.txt", "included.txt");
    git("-C", fixture.cwd, "commit", "-m", "test: approved refreshed task");
    const reviewed = git("-C", fixture.cwd, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(fixture.cwd, "unreviewed.txt"), "extra\n");
    git("-C", fixture.cwd, "add", "unreviewed.txt");
    git("-C", fixture.cwd, "commit", "-m", "test: extra unreviewed content");
    const extra = git("-C", fixture.cwd, "rev-parse", "HEAD");
    const delivery = (commit) => ({
      authorized: true,
      applicable_actions: ["commit", "push"],
      target: { branch, commit, remote: "origin" },
    });
    const refused = refreshKernel(
      fixture,
      "deliver",
      delivery(extra),
      "DELIVERY_TASK_CONTENT_UNPROVEN",
    );
    assert.deepEqual(refused.details.mismatches, [{ file: "unreviewed.txt" }]);
    assert.equal(readTask(fixture).state.delivery.receipt, null);
    git("-C", fixture.cwd, "revert", "--no-edit", extra);
    const exact = git("-C", fixture.cwd, "rev-parse", "HEAD");
    assert.equal(
      git("rev-parse", `${exact}^{tree}`),
      git("rev-parse", `${reviewed}^{tree}`),
    );
    git("-C", fixture.cwd, "push", "origin", branch);
    const delivered = refreshKernel(fixture, "deliver", delivery(exact));
    assert.equal(delivered.receipt.evidence.head_commit, exact);
    assert.equal(
      delivered.receipt.evidence.task_content.committed_tree,
      repairScope.final_tree,
    );
    assert.equal(git("rev-parse", "HEAD"), fixture.base);
  });

  test("reviews the cumulative refreshed delta after a repair before its first approval", () => {
    const fixture = refreshFixture(
      { "overlap.txt": upstreamEdit },
      { "overlap.txt": edit, "included.txt": "unchanged carried edit\n" },
    );
    refreshApproval(fixture);
    const { state } = refresh(fixture);

    beginRefreshRepair(fixture, "Correct the carried edit in overlap.txt.");
    fs.writeFileSync(
      path.join(fixture.cwd, "overlap.txt"),
      combined.replace("task first", "corrected first"),
    );
    finishCorrection({ ...fixture, kind: "repair" });

    const scope = refreshApproval(fixture);
    assert.deepEqual(scope.changed_files, ["included.txt", "overlap.txt"]);
    assert.equal(scope.base_tree, state.workspace.baseline_tree);
    refreshHandoff(fixture);
  });

  test("refuses the active base as a commit for a full revert after local-only delivery", () => {
    const fixture = refreshFixture(
      { "overlap.txt": upstreamEdit },
      { "overlap.txt": edit },
    );
    refresh(fixture);
    refreshApproval(fixture);
    refreshHandoff(fixture);
    deliverTask({ ...fixture, authorized: true, applicableActions: [] });

    reopenManagedForCorrection({
      ...fixture,
      source: "user",
      feedback: "Remove the local edit.",
    });
    captureRepairAnchor(fixture);
    fs.writeFileSync(path.join(fixture.cwd, "overlap.txt"), upstreamEdit);
    finishCorrection({ ...fixture, kind: "repair" });
    refreshApproval(fixture);
    refreshHandoff(fixture);
    refreshKernel(
      fixture,
      "deliver",
      {
        authorized: true,
        applicable_actions: ["commit"],
        target: { branch, commit: fixture.base },
      },
      "DELIVERY_TASK_CONTENT_UNPROVEN",
    );
    assert.equal(readTask(fixture).state.delivery.receipt, null);
  });

  test("refuses external delivery when an approved repair removes all refreshed task changes", () => {
    const fixture = refreshFixture(
      { "overlap.txt": upstreamEdit },
      { "overlap.txt": edit },
    );
    const { state } = refresh(fixture);
    refreshApproval(fixture);

    beginRefreshRepair(fixture, "Remove the carried edit from overlap.txt.");
    fs.writeFileSync(path.join(fixture.cwd, "overlap.txt"), upstreamEdit);
    finishCorrection({ ...fixture, kind: "repair" });
    const scope = refreshApproval(fixture);
    assert.equal(scope.final_tree, state.workspace.baseline_tree);
    refreshHandoff(fixture);

    git(
      "-C",
      fixture.cwd,
      "commit",
      "--allow-empty",
      "-m",
      "test: no task delta",
    );
    const commit = git("-C", fixture.cwd, "rev-parse", "HEAD");
    refreshKernel(
      fixture,
      "deliver",
      {
        authorized: true,
        applicable_actions: ["commit"],
        target: { branch, commit },
      },
      "DELIVERY_TASK_CONTENT_UNPROVEN",
    );
    assert.equal(readTask(fixture).state.delivery.receipt, null);
  });

  test("refreshes unchanged task edits at their review limit without resetting budgets", () => {
    const fixture = refreshFixture(
      { "upstream-only.txt": "new upstream file\n" },
      { "overlap.txt": edit },
    );
    const approvals = [];
    for (let i = 0; i < 3; i++) approvals.push(refreshApproval(fixture));
    const old = refreshHandoff(fixture);
    const result = refresh(fixture);
    assert.equal(result.state.workspace.baseline_head, fixture.base);
    assert.equal(result.state.status, "blocked");
    for (const key of [
      "code_review",
      "plan_review",
      "replan",
      "repair",
      "provider_retry",
      "overrides",
    ]) {
      assert.deepEqual(result.state.reviews[key], old.reviews[key]);
    }
    assert.equal(
      result.refresh.invalidated.approved_scope.final_ref,
      approvals.at(-1).final_ref,
    );
    assert.equal(
      refreshKernel(fixture, "resume").directive.action,
      "await_limit_override",
    );
    refreshKernel(fixture, "raise-review-limit", {
      budget: "code_review",
      limit: 4,
      reason: "Review refreshed code.",
    });
    const resumed = refreshKernel(fixture, "resume");
    assert.deepEqual(resumed.directive, {
      action: "invoke_review",
      boundary: "code_review",
      kind: "code",
      ordinal: 4,
    });
    refreshKernel(
      fixture,
      "begin-verification",
      refreshChecks,
      "BASE_REFRESH_REVIEW_REQUIRED",
    );
    refreshApproval(fixture);
    refreshHandoff(fixture);
  });

  const nestedIgnore = "local/nested/.gitignore";
  const nestedCarried = "local/nested/carried.txt";
  const localIgnore = "local/.gitignore";
  function configureLocalIgnore() {
    fs.appendFileSync(path.join(root, ".gitignore"), `${localIgnore}\n`);
    fs.mkdirSync(path.join(root, "local", "nested"), { recursive: true });
    fs.writeFileSync(path.join(root, nestedIgnore), "!carried.txt\n");
  }

  const refusalCases = [
    {
      name: "conflicts",
      upstream: { "overlap.txt": original.replace("first", "different first") },
      edits: { "overlap.txt": edit },
      code: "BASE_REFRESH_CONFLICT",
      paths: ["overlap.txt"],
    },
    {
      name: "full upstream absorption",
      upstream: { "overlap.txt": edit },
      edits: { "overlap.txt": edit },
      code: "BASE_REFRESH_ABSORBED",
    },
    {
      name: "carried untracked source newly ignored upstream",
      upstream: { ".gitignore": ".do/tasks/\nlocal-only.txt\ncarried.txt\n" },
      edits: { "overlap.txt": edit, "carried.txt": "must stay visible\n" },
      code: "BASE_REFRESH_VISIBILITY_UNPROVEN",
      paths: ["carried.txt"],
    },
    {
      name: "carried untracked source hidden by an ignored local .gitignore",
      upstream: { [nestedIgnore]: null },
      edits: { [localIgnore]: "carried.txt\n", [nestedCarried]: "keep me\n" },
      configure: configureLocalIgnore,
      code: "BASE_REFRESH_VISIBILITY_UNPROVEN",
      paths: [nestedCarried],
    },
    {
      name: "an ignored checkout collision",
      upstream: { "local-only.txt": "upstream\n" },
      edits: {
        "overlap.txt": edit,
        "local-only.txt": "unrelated ignored bytes\n",
      },
      code: "BASE_REFRESH_CHECKOUT_COLLISION",
      paths: ["local-only.txt"],
    },
    {
      name: "a selected base that tracks the task artifact path",
      upstream: { [`.do/tasks/${refreshId}/plan.md`]: "upstream file\n" },
      edits: { "overlap.txt": edit },
      code: "BASE_REFRESH_CHECKOUT_COLLISION",
      paths: [`.do/tasks/${refreshId}/plan.md`],
      fetchedOnly: true,
    },
    {
      name: "committed task work",
      upstream: { "overlap.txt": upstreamEdit },
      edits: { "overlap.txt": edit },
      code: "BASE_REFRESH_COMMITTED_WORK",
    },
    {
      name: "staged task work",
      upstream: { "overlap.txt": upstreamEdit },
      edits: { "overlap.txt": edit },
      code: "BASE_REFRESH_STAGED_WORK",
    },
    {
      name: "explicit union, custom and unset attributes on either side",
      upstream: {
        "union.txt": original.replace("first", "upstream first"),
        "custom-old.txt": null,
        "custom.txt": original.replace("first", "upstream first"),
        "task-only.txt": upstreamEdit,
        "unset.txt": upstreamEdit,
      },
      edits: {
        ".gitattributes":
          "union.txt merge=union\nunset.txt -merge\ntask-only.txt -merge\n",
        "union.txt": edit,
        "custom-old.txt": edit,
        "task-only.txt": edit,
        "unset.txt": edit,
      },
      code: "BASE_REFRESH_ATTRIBUTE_OVERLAP",
      paths: ["custom.txt", "task-only.txt", "union.txt", "unset.txt"],
      configure() {
        for (const file of [
          "union.txt",
          "custom-old.txt",
          "task-only.txt",
          "unset.txt",
        ])
          fs.writeFileSync(path.join(root, file), original);
        fs.writeFileSync(
          path.join(root, ".gitattributes"),
          "union.txt merge=union\nunset.txt -merge\n",
        );
        fs.writeFileSync(
          path.join(root, ".git", "info", "attributes"),
          "custom.txt merge=successful\n",
        );
        git("config", "merge.successful.driver", "touch driver-was-run");
      },
    },
  ];

  for (const scenario of refusalCases) {
    test(`refresh refuses ${scenario.name} without writing live Git or task state`, () => {
      const fixture = refreshFixture(
        scenario.upstream,
        scenario.edits,
        scenario.configure,
      );
      if (scenario.fetchedOnly) {
        // A fetched commit does not materialize its task artifact in integration.
        fs.unlinkSync(path.join(root, scenario.paths[0]));
        fs.rmdirSync(path.join(root, ".do", "tasks", refreshId));
      }
      refreshApproval(fixture);
      if (["committed task work", "staged task work"].includes(scenario.name)) {
        git("-C", fixture.cwd, "add", "overlap.txt");
        if (scenario.name === "committed task work")
          git("-C", fixture.cwd, "commit", "-m", "test: preexisting commit");
      }
      const boundIndex = path.join(fixture.workspace.git_dir, "index");
      const statePath = path.join(fixture.directory, "state.json");
      const refs = git("for-each-ref");
      const index = fs.readFileSync(boundIndex);
      const state = fs.readFileSync(statePath);
      const outcome = refresh(fixture, scenario.code);
      if (scenario.paths)
        assert.deepEqual(outcome.details.paths, scenario.paths);
      if (scenario.code === "BASE_REFRESH_ABSORBED") {
        assert.equal(outcome.details.old_base, fixture.old);
        assert.equal(outcome.details.new_base, fixture.base);
        assert.equal(outcome.details.base_tree, outcome.details.merged_tree);
      }
      if (scenario.code === "BASE_REFRESH_COMMITTED_WORK") {
        assert.equal(
          outcome.details.head,
          git("-C", fixture.cwd, "rev-parse", "HEAD"),
        );
        assert.equal(outcome.details.base, fixture.old);
      }
      assert.equal(git("for-each-ref"), refs);
      assert.deepEqual(fs.readFileSync(boundIndex), index);
      assert.deepEqual(fs.readFileSync(statePath), state);
      for (const [file, bytes] of Object.entries(scenario.edits)) {
        assert.equal(
          fs.readFileSync(path.join(fixture.cwd, file), "utf8"),
          bytes,
        );
      }
      assert.equal(
        fs.existsSync(path.join(fixture.cwd, "driver-was-run")),
        false,
      );
      assert.equal(
        refreshKernel(fixture, "resume").directive.action,
        "begin_verification",
      );
    });
  }

  test("refuses an unpinnable refresh without leaving a pending publication", () => {
    const fixture = refreshFixture(
      { "overlap.txt": upstreamEdit },
      { "overlap.txt": edit },
    );
    refreshApproval(fixture);
    const parentRef = `refs/do/tasks/${fixture.taskId}/base-refresh`;
    git("update-ref", parentRef, fixture.old);
    const statePath = path.join(fixture.directory, "state.json");
    const state = fs.readFileSync(statePath, "utf8");
    const refs = git("for-each-ref");

    refresh(fixture, "WORKSPACE_GIT_FAILED");
    assert.equal(fs.readFileSync(statePath, "utf8"), state);
    assert.equal(git("for-each-ref"), refs);
    assert.equal(
      fs.readFileSync(path.join(fixture.cwd, "overlap.txt"), "utf8"),
      edit,
    );
    assert.equal(
      refreshKernel(fixture, "resume").directive.action,
      "begin_verification",
    );

    git("update-ref", "-d", parentRef, fixture.old);
    assert.equal(refresh(fixture).state.workspace.baseline_head, fixture.base);
  });

  test("recovers a pending base refresh after an index lock without overwriting an intervening edit", () => {
    const fixture = refreshFixture(
      { "overlap.txt": upstreamEdit },
      { "overlap.txt": edit },
    );
    const sourcePath = path.join(fixture.cwd, "overlap.txt");
    const lock = path.join(fixture.workspace.git_dir, "index.lock");
    fs.writeFileSync(lock, "");
    refresh(fixture, "WORKSPACE_GIT_FAILED");
    assert.equal(git("-C", fixture.cwd, "rev-parse", "HEAD"), fixture.old);
    assert.equal(fs.readFileSync(sourcePath, "utf8"), combined);
    const { directive } = refreshKernel(fixture, "resume");
    assert.equal(directive.action, "finish_base_refresh");
    assert.equal(directive.request.base_ref, fixture.base);
    refreshKernel(
      fixture,
      "begin-verification",
      refreshChecks,
      "BASE_REFRESH_PENDING",
    );
    refreshKernel(
      fixture,
      "refresh-base",
      { base_ref: "main", authorized: true },
      "BASE_REFRESH_PENDING",
    );
    fs.unlinkSync(lock);
    fs.writeFileSync(sourcePath, "new intervening bytes\n");
    const refused = refresh(fixture, "BASE_REFRESH_RECOVERY_UNPROVEN");
    assert.deepEqual(refused.details.paths, ["overlap.txt"]);
    assert.equal(
      fs.readFileSync(sourcePath, "utf8"),
      "new intervening bytes\n",
    );
    fs.writeFileSync(sourcePath, combined);
    assert.equal(refresh(fixture).state.workspace.baseline_head, fixture.base);
    assert.equal(
      refreshKernel(fixture, "resume").directive.action,
      "invoke_review",
    );
  });

  test("recovers a refresh when checkout stops after unlinking a replacement", () => {
    const fixture = refreshFixture(
      {
        "a-upstream.txt": "new\n",
        "overlap.txt": upstreamEdit,
        "z-upstream.txt": "new\n",
      },
      { "overlap.txt": edit },
    );
    const bin = fs.mkdtempSync(path.join(root, ".git", "refresh-git-"));
    const realGit = spawnSync("sh", ["-c", "command -v git"], {
      encoding: "utf8",
    }).stdout.trim();
    fs.writeFileSync(
      path.join(bin, "git"),
      `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const { unlinkSync } = require("node:fs");
const args = process.argv.slice(2);
const real = ${JSON.stringify(realGit)};
const run = (argv) => spawnSync(real, argv, { stdio: "inherit" }).status;
if (args[1] === ${JSON.stringify(fixture.cwd)} &&
    args.slice(2, 5).join(" ") === "read-tree -m -u" &&
    !args.includes("--dry-run")) {
  const prefix = args.slice(0, 2);
  if (run([...prefix, "read-tree", args.at(-1)]) ||
      run([...prefix, "checkout-index", "-f", "--", "a-upstream.txt"])) {
    process.exit(2);
  }
  unlinkSync(${JSON.stringify(path.join(fixture.cwd, "overlap.txt"))});
  process.exit(1);
}
process.exit(run(args) ?? 1);
`,
      { mode: 0o700 },
    );
    refreshKernel(
      fixture,
      "refresh-base",
      { base_ref: fixture.base, authorized: true },
      "WORKSPACE_GIT_FAILED",
      { PATH: `${bin}${path.delimiter}${process.env.PATH}` },
    );
    assert.equal(
      fs.readFileSync(path.join(fixture.cwd, "a-upstream.txt"), "utf8"),
      "new\n",
    );
    assert.equal(fs.existsSync(path.join(fixture.cwd, "z-upstream.txt")), false);
    assert.equal(fs.existsSync(path.join(fixture.cwd, "overlap.txt")), false);
    assert.equal(git("-C", fixture.cwd, "rev-parse", "HEAD"), fixture.old);
    assert.equal(refresh(fixture).state.workspace.baseline_head, fixture.base);
    assert.equal(
      fs.readFileSync(path.join(fixture.cwd, "z-upstream.txt"), "utf8"),
      "new\n",
    );
    assert.equal(
      fs.readFileSync(path.join(fixture.cwd, "overlap.txt"), "utf8"),
      combined,
    );
  });

  test("refuses an unrenderable result before starting base refresh publication", () => {
    const fixture = refreshFixture(
      { "overlap.txt": upstreamEdit },
      { "overlap.txt": edit },
    );
    refreshApproval(fixture);
    const resultPath = path.join(fixture.directory, "result.md");
    const statePath = path.join(fixture.directory, "state.json");
    const indexPath = path.join(fixture.workspace.git_dir, "index");
    const sourcePath = path.join(fixture.cwd, "overlap.txt");
    const originalResult = fs.readFileSync(resultPath, "utf8");
    const malformedResult = "# Result\n\n<!-- do:uat:start -->\n";
    fs.writeFileSync(resultPath, malformedResult);
    const state = fs.readFileSync(statePath);
    const index = fs.readFileSync(indexPath);
    const refs = git("for-each-ref");

    refresh(fixture, "INVALID_RESULT_DOCUMENT");
    assert.equal(git("for-each-ref"), refs);
    assert.deepEqual(fs.readFileSync(statePath), state);
    assert.deepEqual(fs.readFileSync(indexPath), index);
    assert.equal(fs.readFileSync(sourcePath, "utf8"), edit);
    assert.equal(fs.readFileSync(resultPath, "utf8"), malformedResult);
    assert.equal(
      refreshKernel(fixture, "resume").directive.action,
      "begin_verification",
    );

    fs.writeFileSync(resultPath, originalResult);
    assert.equal(refresh(fixture).state.workspace.baseline_head, fixture.base);
    assert.match(fs.readFileSync(resultPath, "utf8"), /Task base refreshed/);
  });

  test("rolls back a pending refresh when the live ignore inputs hide carried source", () => {
    const fixture = refreshFixture(
      { [nestedIgnore]: null, "overlap.txt": upstreamEdit },
      { [nestedCarried]: "keep me\n", "overlap.txt": edit },
      configureLocalIgnore,
    );
    const { revision: beforeRevision, ...before } = readTask(fixture).state;
    const lock = path.join(fixture.workspace.git_dir, "index.lock");
    fs.writeFileSync(lock, "");
    refresh(fixture, "WORKSPACE_GIT_FAILED");
    fs.unlinkSync(lock);
    assert.equal(fs.existsSync(path.join(fixture.cwd, nestedIgnore)), false);
    fs.writeFileSync(path.join(fixture.cwd, localIgnore), "carried.txt\n");
    const outcome = refresh(fixture, "BASE_REFRESH_VISIBILITY_UNPROVEN");
    assert.deepEqual(outcome.details.paths, [nestedCarried]);
    for (const [file, text] of [
      ["overlap.txt", edit],
      [nestedIgnore, "!carried.txt\n"],
      [nestedCarried, "keep me\n"],
      [localIgnore, "carried.txt\n"],
    ]) {
      assert.equal(fs.readFileSync(path.join(fixture.cwd, file), "utf8"), text);
    }
    assert.equal(git("-C", fixture.cwd, "rev-parse", "HEAD"), fixture.old);
    assert.equal(git("-C", fixture.cwd, "diff", "--cached", "--name-only"), "");
    const { revision, ...restored } = readTask(fixture).state;
    assert.deepEqual(restored, before);
    assert.ok(revision > beforeRevision);
  });

  test("refreshes an upstream case-only rename without treating its tracked source as a collision", () => {
    const fixture = refreshFixture(
      { "upstream-only.txt": "new\n" },
      { "overlap.txt": edit },
      () => fs.writeFileSync(path.join(root, "Readme.md"), "rename me\n"),
    );
    git("mv", "Readme.md", "README.md");
    git("commit", "-m", "test: rename only the path case");
    fixture.base = git("rev-parse", "HEAD");
    assert.equal(refresh(fixture).state.workspace.baseline_head, fixture.base);
    const files = fs.readdirSync(fixture.cwd);
    assert.ok(files.includes("README.md"));
    assert.ok(!files.includes("Readme.md"));
    assert.equal(
      fs.readFileSync(path.join(fixture.cwd, "README.md"), "utf8"),
      "rename me\n",
    );
  });

  test("requires a delivered commit to contain both sides of a task-owned rename", () => {
    const workspace = captureWorkspaceBaseline({
      cwd: root,
      taskId: "rename-delivery",
    });
    const task = createTask({
      cwd: root,
      taskId: "rename-delivery",
      title: "Rename delivery",
      goal: "Commit the complete task-owned rename.",
      mode: "direct",
      workspace,
      coordination: COORDINATION,
      projectContext: NO_CONTEXT,
    });
    fs.renameSync(
      path.join(root, "rename-old.txt"),
      path.join(root, "rename-new.txt"),
    );

    git("add", "rename-new.txt");
    git("commit", "-m", "test: commit only rename destination");
    const partialHead = git("rev-parse", "HEAD");
    assert.deepEqual(
      git(
        "ls-tree",
        "--name-only",
        "HEAD",
        "--",
        "rename-new.txt",
        "rename-old.txt",
      )
        .split("\n")
        .sort(),
      ["rename-new.txt", "rename-old.txt"],
    );
    assert.throws(
      () =>
        verifyDeliveryEvidence({
          cwd: root,
          task,
          applicableActions: ["commit"],
          target: { branch: "main", commit: partialHead },
        }),
      { code: "DELIVERY_TASK_CONTENT_UNPROVEN" },
    );

    git("add", "-u", "--", "rename-old.txt");
    git("commit", "-m", "test: commit rename source deletion");
    const completeHead = git("rev-parse", "HEAD");
    const evidence = verifyDeliveryEvidence({
      cwd: root,
      task,
      applicableActions: ["commit"],
      target: { branch: "main", commit: completeHead },
    });
    assert.deepEqual(evidence.task_content.changed_files.sort(), [
      "rename-new.txt",
      "rename-old.txt",
    ]);
    assert.equal(evidence.task_content.matched_entries, 2);
  });

  test("records a distinct remote destination while preserving local delivery identity", () => {
    remoteRoot = fs.mkdtempSync(path.join(os.tmpdir(), "do-vnext-remote-"));
    const bare = path.join(remoteRoot, "origin.git");
    const initialized = spawnSync("git", ["init", "--bare", bare], {
      encoding: "utf8",
    });
    assert.equal(initialized.status, 0, initialized.stderr);
    git("remote", "add", "origin", bare);
    git("push", "origin", "main");
    const oldHead = git("rev-parse", "HEAD");
    const taskId = "remote-destination";
    const workspace = captureWorkspaceBaseline({ cwd: root, taskId });
    const task = createTask({
      cwd: root,
      taskId,
      title: "Remote destination",
      goal: "Record a push to an existing branch with a different name.",
      mode: "direct",
      workspace,
      coordination: COORDINATION,
      projectContext: NO_CONTEXT,
    });
    fs.writeFileSync(path.join(root, "delivered.txt"), "task-owned result\n");
    git("add", "delivered.txt");
    git("commit", "-m", "test: commit task-owned result");
    const head = git("rev-parse", "HEAD");
    git("push", "origin", "HEAD:refs/heads/renovate/example");
    const target = {
      branch: "main",
      commit: head,
      remote: "origin",
      remote_branch: "renovate/example",
      pull_request_number: 42,
    };
    const observedPullRequest = {
      number: 42,
      html_url: "https://github.example.test/owner/repo/pull/42",
      state: "open",
      base: { ref: "main" },
      head: { ref: "renovate/example", sha: head },
    };
    const evidence = verifyDeliveryEvidence({
      cwd: root,
      task,
      applicableActions: ["commit", "push", "pull_request"],
      target,
      queryPullRequest: () => observedPullRequest,
    });
    assert.equal(evidence.branch_ref, "refs/heads/main");
    assert.equal(evidence.commit.branch_ref, "refs/heads/main");
    assert.equal(evidence.head_commit, head);
    assert.equal(evidence.push.branch_ref, "refs/heads/renovate/example");
    assert.equal(evidence.push.commit, head);
    assert.equal(evidence.pull_request.head_ref, "renovate/example");
    assert.equal(evidence.pull_request.head_commit, head);

    const prOnly = verifyDeliveryEvidence({
      cwd: root,
      task,
      applicableActions: ["pull_request"],
      target,
      queryPullRequest: () => observedPullRequest,
    });
    assert.equal(prOnly.pull_request.head_ref, "renovate/example");
    for (const prHead of [
      { ref: "main", sha: head },
      { ref: "renovate/example", sha: oldHead },
    ]) {
      assert.throws(
        () =>
          verifyDeliveryEvidence({
            cwd: root,
            task,
            applicableActions: ["pull_request"],
            target,
            queryPullRequest: () => ({ ...observedPullRequest, head: prHead }),
          }),
        { code: "DELIVERY_PULL_REQUEST_MISMATCH" },
      );
    }
    for (const invalidBranch of [null, "", "renovate/*", "refs/heads/main"]) {
      assert.throws(
        () =>
          verifyDeliveryEvidence({
            cwd: root,
            task,
            applicableActions: ["push"],
            target: { ...target, remote_branch: invalidBranch },
          }),
        { code: "INVALID_DELIVERY_TARGET" },
      );
    }
    for (const wrongIdentity of [
      { branch: "renovate/example" },
      { commit: oldHead },
    ]) {
      assert.throws(
        () =>
          verifyDeliveryEvidence({
            cwd: root,
            task,
            applicableActions: ["push"],
            target: { ...target, ...wrongIdentity },
          }),
        { code: "DELIVERY_TARGET_MISMATCH" },
      );
    }
    for (const [remoteBranch, code] of [
      ["missing", "DELIVERY_PUSH_UNPROVEN"],
      ["main", "DELIVERY_PUSH_MISMATCH"],
    ]) {
      assert.throws(
        () =>
          verifyDeliveryEvidence({
            cwd: root,
            task,
            applicableActions: ["push"],
            target: { ...target, remote_branch: remoteBranch },
          }),
        { code },
      );
    }

    fs.writeFileSync(
      path.join(task.directory, "task.md"),
      "# Remote destination\n\n## Goal\n\nVerify it.\n\n## Acceptance criteria\n\n- Destination matches.\n\n## Non-goals\n\n- Creating delivery actions.\n\n## Test intent\n\n- Protect evidence.\n",
    );
    fs.writeFileSync(
      path.join(task.directory, "result.md"),
      "# Result\n\nVerified locally.\n",
    );
    for (const [expectedStatus, nextStatus] of [
      ["scoped", "executing"],
      ["executing", "verifying"],
      ["verifying", "ready"],
    ]) {
      transitionTask({ cwd: root, taskId, expectedStatus, nextStatus });
    }
    recordUat({
      cwd: root,
      taskId,
      outcome: "not_applicable",
      evidence: "This runtime-only test has no visible acceptance flow.",
    });
    authorizeHandoff({
      cwd: root,
      taskId,
      authorized: true,
      summary: "The verified local result was handed off.",
    });
    assert.throws(
      () =>
        deliverTask({
          cwd: root,
          taskId,
          authorized: true,
          applicableActions: ["push"],
          target: { ...target, remote_branch: "missing" },
        }),
      { code: "DELIVERY_PUSH_UNPROVEN" },
    );
    const rejected = readTask({ cwd: root, taskId });
    assert.equal(rejected.state.status, "handed_off");
    assert.equal(rejected.state.delivery.status, "pending");
    assert.equal(rejected.state.delivery.receipt, null);

    const delivered = deliverTask({
      cwd: root,
      taskId,
      authorized: true,
      applicableActions: ["commit", "push"],
      target,
    });
    assert.equal(delivered.receipt.kind, "verified_external");
    assert.equal(delivered.receipt.evidence.branch_ref, "refs/heads/main");
    assert.equal(
      delivered.receipt.evidence.push.branch_ref,
      "refs/heads/renovate/example",
    );
    assert.equal(delivered.receipt.evidence.push.commit, head);
    assert.deepEqual(
      readTask({ cwd: root, taskId }).state.delivery.receipt,
      delivered.receipt,
    );
    assert.equal(
      deriveTaskResume({ cwd: root, taskId }).directive.action,
      "delivered_external",
    );
  });

  test("proves external delivery from the bound branch, live remote ref, and open pull request", () => {
    remoteRoot = fs.mkdtempSync(path.join(os.tmpdir(), "do-vnext-remote-"));
    const bare = path.join(remoteRoot, "origin.git");
    const initialized = spawnSync("git", ["init", "--bare", bare], {
      encoding: "utf8",
    });
    assert.equal(initialized.status, 0, initialized.stderr);
    git("remote", "add", "origin", bare);
    git("push", "origin", "main");
    const workspace = captureWorkspaceBaseline({
      cwd: root,
      taskId: "external-delivery",
    });
    const task = createTask({
      cwd: root,
      taskId: "external-delivery",
      title: "External delivery",
      goal: "Verify actual Git and GitHub state.",
      mode: "direct",
      workspace,
      coordination: COORDINATION,
      projectContext: NO_CONTEXT,
    });
    fs.writeFileSync(path.join(root, "delivered.txt"), "task-owned result\n");
    const preexistingHead = git("rev-parse", "HEAD");
    assert.throws(
      () =>
        verifyDeliveryEvidence({
          cwd: root,
          task,
          applicableActions: ["commit"],
          target: { branch: "main", commit: preexistingHead },
        }),
      { code: "DELIVERY_TASK_CONTENT_UNPROVEN" },
    );

    git("add", "delivered.txt");
    git("commit", "-m", "test: commit task-owned result");
    git("push", "origin", "main");
    const head = git("rev-parse", "HEAD");
    const observedPullRequest = {
      number: 42,
      html_url: "https://github.example.test/owner/repo/pull/42",
      state: "open",
      base: { ref: "main" },
      head: { ref: "main", sha: head },
    };

    const evidence = verifyDeliveryEvidence({
      cwd: root,
      task,
      applicableActions: ["commit", "push", "pull_request"],
      target: {
        branch: "main",
        commit: head,
        remote: "origin",
        pull_request_number: 42,
      },
      queryPullRequest: () => observedPullRequest,
    });

    assert.equal(evidence.commit.commit, head);
    assert.equal(evidence.push.commit, head);
    assert.equal(evidence.push.remote_url, bare);
    assert.equal(evidence.pull_request.url, observedPullRequest.html_url);

    fs.chmodSync(path.join(root, "delivered.txt"), 0o755);
    assert.throws(
      () =>
        verifyDeliveryEvidence({
          cwd: root,
          task,
          applicableActions: ["commit"],
          target: { branch: "main", commit: head },
        }),
      { code: "DELIVERY_TASK_CONTENT_UNPROVEN" },
    );
    fs.chmodSync(path.join(root, "delivered.txt"), 0o644);
    fs.unlinkSync(path.join(root, "delivered.txt"));
    assert.throws(
      () =>
        verifyDeliveryEvidence({
          cwd: root,
          task,
          applicableActions: ["commit"],
          target: { branch: "main", commit: head },
        }),
      { code: "DELIVERY_TASK_CONTENT_UNPROVEN" },
    );
    fs.writeFileSync(path.join(root, "delivered.txt"), "task-owned result\n");

    assert.throws(
      () =>
        verifyDeliveryEvidence({
          cwd: root,
          task,
          applicableActions: ["pull_request"],
          target: {
            branch: "main",
            commit: head,
            pull_request_number: 42,
          },
          queryPullRequest: () => ({
            ...observedPullRequest,
            head: { ref: "main", sha: "0".repeat(40) },
          }),
        }),
      { code: "DELIVERY_PULL_REQUEST_MISMATCH" },
    );

    fs.writeFileSync(
      path.join(task.directory, "task.md"),
      "# External delivery\n\n## Goal\n\nVerify it.\n\n## Acceptance criteria\n\n- Evidence matches.\n\n## Non-goals\n\n- Creating delivery actions.\n\n## Test intent\n\n- Protect evidence.\n",
    );
    fs.writeFileSync(
      path.join(task.directory, "result.md"),
      "# Result\n\nVerified locally.\n",
    );
    transitionTask({
      cwd: root,
      taskId: "external-delivery",
      expectedStatus: "scoped",
      nextStatus: "executing",
    });
    transitionTask({
      cwd: root,
      taskId: "external-delivery",
      expectedStatus: "executing",
      nextStatus: "verifying",
    });
    transitionTask({
      cwd: root,
      taskId: "external-delivery",
      expectedStatus: "verifying",
      nextStatus: "ready",
    });
    recordUat({
      cwd: root,
      taskId: "external-delivery",
      outcome: "not_applicable",
      evidence: "This runtime-only test has no visible acceptance flow.",
    });
    authorizeHandoff({
      cwd: root,
      taskId: "external-delivery",
      authorized: true,
      summary: "The verified local result was handed off.",
    });
    const delivered = deliverTask({
      cwd: root,
      taskId: "external-delivery",
      authorized: true,
      applicableActions: ["commit", "push"],
      target: { branch: "main", commit: head, remote: "origin" },
    });
    assert.equal(delivered.receipt.kind, "verified_external");
    assert.deepEqual(delivered.receipt.completed_actions, ["commit", "push"]);
    assert.equal(
      deriveTaskResume({ cwd: root, taskId: "external-delivery" }).directive
        .action,
      "delivered_external",
    );
  });
});
