"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { afterEach, beforeEach, describe, test } = require("node:test");

const KERNEL = path.join(__dirname, "..", "kernel.cjs");
const TEMPLATE_EXPANDER = path.join(
  __dirname,
  "..",
  "..",
  "..",
  "bin",
  "expand-templates.cjs",
);
const {
  createTask,
  abandonTask,
  transitionTask,
  consumeReview,
  claimAttempt,
  persistTaskState,
  readTask,
  recordReviewAdjudication,
  recordReviewProviderResult,
} = require("../task-state.cjs");
const {
  captureReviewScope,
  captureWorkspaceBaseline,
  createTaskWorktree,
  inspectWorkspace,
  readReviewScope,
} = require("../workspace.cjs");

describe("vNext kernel CLI", () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "do-vnext-kernel-"));
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test("provides side-effect-free top-level and subcommand help", () => {
    const processesForRoot = () =>
      spawnSync("ps", ["ax", "-o", "command="], { encoding: "utf8" })
        .stdout.split(/\r?\n/)
        .filter((line) => line.includes(root));
    const beforeProcesses = processesForRoot();
    for (const args of [
      ["--help"],
      ["init", "--help"],
      ["project-init", "--help"],
      ["project-next", "-h"],
      ["discover", "--help"],
      ["claim-attempt", "--help"],
      ["complete-attempt", "-h"],
      ["cancel-attempt", "--help"],
      ["block", "--help"],
      ["block-provider", "-h"],
      ["recover-provider", "--help"],
      ["block-planning-decision", "-h"],
      ["resolve-planning-decision", "--help"],
      ["record-uat", "--help"],
      ["handoff", "-h"],
      ["refresh-base", "--help"],
      ["relocate-task-paths", "--help"],
      ["relocate-task-paths", "-h"],
      ["deliver", "--help"],
      ["deliver", "-h"],
      ["abandon-task", "-h"],
      ["inspect-workspace", "-h"],
      ["capture-review-scope", "--help"],
      ["capture-repair-anchor", "-h"],
      ["record-backend-evidence", "--help"],
      ["begin-contract-evidence", "--help"],
      ["record-contract-evidence", "-h"],
      ["consume-contract-evidence", "--help"],
      ["begin-direct-review", "-h"],
      ["begin-verification", "--help"],
      ["restart-verification", "-h"],
      ["run-verification-check", "-h"],
      ["mark-verification-not-applicable", "--help"],
      ["finish-verification", "-h"],
      ["start-uat-server", "--help"],
      ["stop-uat-server", "-h"],
      ["verify-clean-consumer", "--help"],
      ["pilot-summary", "-h"],
      ["consume-review", "--help"],
      ["adjudicate-review", "-h"],
      ["record-review-result", "--help"],
      ["correct-review-format", "--help"],
      ["replay-review-format", "--help"],
      ["record-correction-failure", "--help"],
      ["record-correction-failure", "-h"],
      ["begin-correction", "--help"],
      ["finish-correction", "-h"],
      ["raise-review-limit", "--help"],
      ["reopen-managed", "-h"],
      ["start-feature", "--help"],
      ["cleanup-worktree", "--help"],
      ["recover-worktree-create", "-h"],
      ["-h"],
    ]) {
      const result = spawnSync(process.execPath, [KERNEL, ...args], {
        cwd: root,
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /do-lang vNext task kernel/);
      assert.match(result.stdout, /init --request-json json\|-/);
      assert.match(result.stdout, /--base-ref ref/);
      assert.match(
        result.stdout,
        /start-feature --id task-id --request-json json\|-/,
      );
      assert.match(result.stdout, /prior_contract_sha256/);
      assert.match(result.stdout, /project-resume --id project-id/);
      assert.match(result.stdout, /resume --id task-id/);
      assert.match(result.stdout, /block --id task-id/);
      assert.match(result.stdout, /block-provider --id task-id/);
      assert.match(result.stdout, /record-uat --id task-id/);
      assert.match(result.stdout, /handoff --id task-id/);
      assert.match(result.stdout, /deliver --id task-id/);
      assert.match(result.stdout, /abandon-task --id task-id/);
      assert.match(result.stdout, /applicable_actions/);
      assert.match(result.stdout, /inspect-workspace --id task-id/);
      assert.match(result.stdout, /raise-review-limit --id task-id/);
      assert.match(result.stdout, /cleanup-worktree --id task-id/);
      assert.match(result.stdout, /relocate-task-paths --request-json -/);
      assert.match(result.stdout, /recover-worktree-create --id task-id/);
      assert.match(result.stdout, /verify-clean-consumer --id task-id/);
      assert.match(result.stdout, /begin-contract-evidence --id task-id/);
      assert.match(result.stdout, /contract_action \(none\|consume\|change\)/);
      assert.match(result.stdout, /finish-verification --id task-id/);
      assert.match(
        result.stdout,
        /restart-verification --id task-id --request-json json\|-/,
      );
      assert.match(result.stdout, /ownership_token/);
      assert.match(result.stdout, /pilot-summary \[--cwd path\]/);
      assert.match(
        result.stdout,
        /opens the next epoch with fresh snapshotted logical/,
      );
      assert.match(
        result.stdout,
        /Provider failures remain same-ordinal provider_retry accounting/,
      );
      assert.match(result.stdout, /confirmed_stopped true for write attempts/);
      assert.match(result.stdout, /recover-provider precedes claim-attempt/);
      assert.match(result.stdout, /recovered_blocker returns failure data/);
      assert.match(
        result.stdout,
        /outcome \(timed_out\|launch_failed\|failed\)/,
      );
      assert.match(
        result.stdout,
        /restore that exact executing or verifying origin/,
      );
      assert.match(result.stdout, /response \(exact provider response text\)/);
      assert.match(result.stdout, /response is the complete raw transport/);
      assert.match(
        result.stdout,
        /If patch elision is insufficient, configured project documents .*largest first .*exact read-only copies .*reviews\//,
      );
      assert.match(
        result.stdout,
        /Managed code review .*only for recoverable originals/,
      );
      assert.match(result.stdout, /correct-review-format takes only/);
    }
    assert.equal(fs.existsSync(path.join(root, ".do")), false);
    assert.deepEqual(processesForRoot(), beforeProcesses);

    for (const flag of ["--help", "-h"]) {
      const result = spawnSync(process.execPath, [TEMPLATE_EXPANDER, flag], {
        cwd: root,
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /template expansion library/);
    }
    assert.equal(fs.existsSync(path.join(root, ".do")), false);
  });

  test("recovers ordinary required providers before a fresh CLI claim and records a failed retry truthfully", () => {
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
    for (const role of ["planning", "execution"]) {
      const taskId = `retry-${role}`;
      const options = { cwd: root, taskId };
      createTask({
        ...options,
        title: taskId,
        goal: "Retry the failed role before advancing.",
        mode: "managed",
        workspace: captureWorkspaceBaseline(options),
      });
      if (role === "execution") {
        consumeReview({ ...options, kind: "plan" });
        const review = claimAttempt({
          ...options,
          role: "plan_review",
          provider: "claude",
          access: "read",
        }).attempt;
        recordReviewProviderResult({
          ...options,
          kind: "plan",
          ordinal: 1,
          attemptId: review.id,
          fence: review.fence,
          response: '{"verdict":"pass","findings":[]}',
        });
        recordReviewAdjudication({
          ...options,
          kind: "plan",
          ordinal: 1,
          inputScope: "current plan",
          blockers: [],
        });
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
      }
      const run = (command, request, expectedCode) => {
        const result = spawnSync(
          process.execPath,
          [
            KERNEL,
            command,
            "--id",
            taskId,
            "--cwd",
            root,
            ...(request === undefined ? [] : ["--request-json", "-"]),
          ],
          {
            encoding: "utf8",
            input: request === undefined ? undefined : JSON.stringify(request),
          },
        );
        if (expectedCode) {
          assert.notEqual(result.status, 0);
          assert.match(result.stderr, new RegExp(expectedCode));
          return;
        }
        assert.equal(result.status, 0, result.stderr);
        return JSON.parse(result.stdout);
      };
      const claim = { role, provider: "codex", access: "write" };
      const original = run("claim-attempt", claim).attempt;
      const reviews = readTask(options).state.reviews;
      const failed = run("block-provider", {
        role,
        provider: "codex",
        outcome: "launch_failed",
        error_code: "INITIAL_LAUNCH",
        message: "Initial launch failed.",
        attempt_id: original.id,
        attempt_fence: original.fence,
      });
      run("claim-attempt", claim, "ATTEMPT_ROLE_CONFLICT");
      assert.equal(run("resume").directive.action, "recover_provider");
      const recovered = run("recover-provider");
      assert.equal(
        recovered.state.status,
        role === "planning" ? "scoped" : "executing",
      );
      assert.equal(recovered.state.provider_blocker, null);
      assert.deepEqual(
        recovered.recovered_blocker,
        failed.state.provider_blocker,
      );
      assert.deepEqual(recovered.state.reviews, reviews);
      const retry = run("claim-attempt", claim).attempt;
      assert.notEqual(retry.id, original.id);
      assert.equal(retry.fence, original.fence + 1);
      if (role === "planning") {
        run("complete-attempt", {
          attempt_id: retry.id,
          attempt_fence: retry.fence,
        });
        assert.equal(readTask(options).state.reviews.plan_review.used, 0);
      } else {
        const failedAgain = run("block-provider", {
          role,
          provider: "codex",
          outcome: "failed",
          error_code: "RETRY_EXIT_17",
          message: "Retry process exited with status 17",
          attempt_id: retry.id,
          attempt_fence: retry.fence,
        });
        assert.equal(failedAgain.state.status, "blocked");
        assert.equal(failedAgain.state.attempts.active, null);
        assert.equal(failedAgain.state.provider_blocker.outcome, "failed");
        assert.equal(
          failedAgain.state.provider_blocker.error_code,
          "RETRY_EXIT_17",
        );
        assert.equal(
          failedAgain.state.provider_blocker.message,
          "Retry process exited with status 17",
        );
        assert.deepEqual(failedAgain.state.reviews, reviews);
        assert.deepEqual(
          run("resume").directive.blocker,
          failedAgain.state.provider_blocker,
        );
        assert.equal(run("resume").directive.action, "recover_provider");
      }
    }
  });

  for (const writer of ["raw", "legacy UTF-8"]) {
    test(`briefs and adjudicates a Latin-1 change with a ${writer} patch`, () => {
      const cwd = fs.realpathSync(root);
      for (const args of [
        ["init", "-b", "main"],
        ["config", "user.name", "Test User"],
        ["config", "user.email", "test@example.com"],
        ["commit", "--allow-empty", "-m", "test: baseline"],
      ]) {
        const git = spawnSync("git", args, { cwd, encoding: "utf8" });
        assert.equal(git.status, 0, git.stderr);
      }
      const taskId = "review-bytes";
      const options = { cwd, taskId };
      createTask({
        ...options,
        title: "Review bytes",
        goal: "Review a Latin-1 change.",
        mode: "managed",
        workspace: captureWorkspaceBaseline(options),
      });
      function startReview(kind) {
        consumeReview({ ...options, kind });
        return claimAttempt({
          ...options,
          role: `${kind}_review`,
          provider: "claude",
          access: "read",
        }).attempt;
      }
      const plan = startReview("plan");
      recordReviewProviderResult({
        ...options,
        kind: "plan",
        ordinal: 1,
        attemptId: plan.id,
        fence: plan.fence,
        response: '{"verdict":"pass","findings":[]}',
      });
      recordReviewAdjudication({
        ...options,
        kind: "plan",
        ordinal: 1,
        inputScope: "current plan",
        blockers: [],
      });
      for (const [expectedStatus, nextStatus] of [
        ["scoped", "planned"],
        ["planned", "executing"],
        ["executing", "verifying"],
      ]) {
        transitionTask({ ...options, expectedStatus, nextStatus });
      }
      fs.writeFileSync(path.join(cwd, "text.txt"), "café\n", "latin1");
      const code = startReview("code");
      const { scope } = captureReviewScope(options);
      if (writer === "legacy UTF-8") {
        // The previous writer decoded Git stdout before both storing and hashing.
        const text = fs.readFileSync(scope.patch_path, "utf8");
        fs.writeFileSync(scope.patch_path, text, "utf8");
        const task = readTask(options);
        task.state.reviews.pending_adjudication.scope.patch_digest = createHash(
          "sha256",
        )
          .update(text)
          .digest("hex");
        persistTaskState(task, task.state);
      }
      const stored = readReviewScope({ ...options, ordinal: 1 });
      assert.match(stored.patch, /caf\uFFFD/);
      function invoke(command, args, request) {
        const result = spawnSync(
          process.execPath,
          [KERNEL, command, ...args, "--request-json", "-"],
          { cwd, encoding: "utf8", input: JSON.stringify(request) },
        );
        assert.equal(result.status, 0, result.stderr);
        return result.stdout;
      }
      const brief = invoke("brief", [], {
        role: "code_review",
        task_id: taskId,
        ordinal: 1,
        attempt_id: code.id,
        attempt_fence: code.fence,
      });
      assert.match(brief, /caf\uFFFD/);
      recordReviewProviderResult({
        ...options,
        kind: "code",
        ordinal: 1,
        attemptId: code.id,
        fence: code.fence,
        response: '{"verdict":"approved","findings":[]}',
      });
      const approved = invoke("adjudicate-review", ["--id", taskId], {
        kind: "code",
        ordinal: 1,
        blockers: [],
      });
      assert.deepEqual(
        JSON.parse(approved).state.reviews.latest_approved_scope,
        stored.scope,
      );
    });
  }

  test("records exact raw CLI input and corrects it through a schema-bound kernel-owned invocation", () => {
    for (const args of [
      ["init", "-b", "main"],
      ["config", "user.name", "Test User"],
      ["config", "user.email", "test@example.com"],
    ]) {
      assert.equal(spawnSync("git", ["-C", root, ...args]).status, 0);
    }
    fs.writeFileSync(path.join(root, "tracked.txt"), "baseline\n");
    assert.equal(spawnSync("git", ["-C", root, "add", "."]).status, 0);
    assert.equal(
      spawnSync("git", ["-C", root, "commit", "-m", "test: baseline"]).status,
      0,
    );
    const taskId = "cli-format";
    createTask({
      cwd: root,
      taskId,
      title: taskId,
      goal: "Format recovery",
      mode: "managed",
      workspace: captureWorkspaceBaseline({ cwd: root, taskId }),
    });
    consumeReview({ cwd: root, taskId, kind: "plan" });
    const attempt = claimAttempt({
      cwd: root,
      taskId,
      role: "plan_review",
      provider: "claude",
      access: "read",
    }).attempt;
    const raw = ' \n{"verdict":"pass","findings":[],}\n';
    const recorded = spawnSync(
      process.execPath,
      [
        KERNEL,
        "record-review-result",
        "--id",
        taskId,
        "--cwd",
        root,
        "--request-json",
        "-",
      ],
      {
        encoding: "utf8",
        input: JSON.stringify({
          kind: "plan",
          ordinal: 1,
          attempt_id: attempt.id,
          attempt_fence: attempt.fence,
          response: raw,
          transport: "text",
        }),
      },
    );
    assert.equal(recorded.status, 0, recorded.stderr);
    assert.equal(
      JSON.parse(recorded.stdout).state.reviews.pending_adjudication
        .provider_result,
      null,
    );
    const preload = path.join(root, "provider-stub.cjs");
    fs.writeFileSync(
      preload,
      `
      const cp = require('node:child_process');
      const original = cp.spawnSync;
      cp.spawnSync = (command, args, options) => {
        if (command !== 'claude') return original(command, args, options);
        require('node:assert/strict').equal(args[args.indexOf('--tools') + 1], '');
        require('node:assert/strict').ok(args.includes('--json-schema'));
        require('node:assert/strict').deepEqual(require('fs').readdirSync(options.cwd), []);
        const fs = require('fs');
        const rename = fs.renameSync;
        fs.renameSync = (source, target) => {
          if (require('path').basename(target) === 'state.json')
            throw Object.assign(new Error('interrupted correction publication'), {code: 'EIO'});
          return rename(source, target);
        };
        return {status: 0, stdout: JSON.stringify({structured_output: {verdict: 'pass', findings: []}})};
      };
    `,
    );
    const corrected = spawnSync(
      process.execPath,
      [
        "--require",
        preload,
        KERNEL,
        "correct-review-format",
        "--id",
        taskId,
        "--cwd",
        root,
        "--request-json",
        "-",
      ],
      { encoding: "utf8", input: JSON.stringify({ kind: "plan", ordinal: 1 }) },
    );
    assert.equal(corrected.status, 1);
    assert.match(corrected.stderr, /interrupted correction publication/);
    const active = readTask({ cwd: root, taskId }).state.attempts.active;
    fs.writeFileSync(
      preload,
      `
      const cp = require('node:child_process');
      const original = cp.spawnSync;
      cp.spawnSync = (command, ...args) => {
        if (command === 'claude' || command === 'codex') throw new Error('Replay must not invoke a provider');
        return original(command, ...args);
      };
    `,
    );
    const replayed = spawnSync(
      process.execPath,
      [
        "--require",
        preload,
        KERNEL,
        "replay-review-format",
        "--id",
        taskId,
        "--cwd",
        root,
        "--request-json",
        "-",
      ],
      {
        encoding: "utf8",
        input: JSON.stringify({
          kind: "plan",
          ordinal: 1,
          attempt_id: active.id,
          attempt_fence: active.fence,
        }),
      },
    );
    assert.equal(replayed.status, 0, replayed.stderr);
    const state = JSON.parse(replayed.stdout).state;
    assert.equal(
      state.reviews.pending_adjudication.provider_result.verdict,
      "pass",
    );
    assert.equal(state.reviews.plan_review.used, 0);
    assert.equal(state.attempts.active, null);
    assert.equal(
      fs.readFileSync(
        path.join(
          root,
          ".do/tasks",
          taskId,
          "reviews",
          state.reviews.pending_adjudication.format_recovery.original.artifact,
        ),
        "utf8",
      ),
      raw,
    );
  });

  test("cleanup JSON accepts exact-file preservation and rejects invalid request shapes", () => {
    const project = fs.realpathSync(root);
    const git = (...args) => {
      const result = spawnSync("git", ["-C", project, ...args], {
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
    };
    git("init", "-b", "main");
    git("config", "user.name", "Test User");
    git("config", "user.email", "test@example.com");
    fs.writeFileSync(path.join(project, ".gitignore"), ".do/\n");
    git("add", ".gitignore");
    git("commit", "-m", "test: baseline");
    const taskId = "cli-preservation";
    const created = createTaskWorktree({
      integrationRoot: project,
      taskId,
      branch: "fix/cli-preservation",
      baseRef: "HEAD",
      initialize(cwd, lifecycle) {
        return createTask({
          cwd,
          taskId,
          title: taskId,
          goal: "Preserve selected evidence through JSON.",
          mode: "direct",
          workspace: captureWorkspaceBaseline({ cwd, taskId }),
          lifecycle,
        });
      },
    });
    abandonTask({
      cwd: created.task_root,
      taskId,
      authorized: true,
      reason: "Explicit fixture abandonment.",
    });
    const relative = ".do/skill-creator/acceptance `$(literal)'.json";
    fs.mkdirSync(path.dirname(path.join(created.task_root, relative)), {
      recursive: true,
    });
    fs.writeFileSync(path.join(created.task_root, relative), "CLI evidence\n");
    const run = (request) =>
      spawnSync(
        process.execPath,
        [
          KERNEL,
          "cleanup-worktree",
          "--id",
          taskId,
          "--cwd",
          project,
          "--request-json",
          "-",
        ],
        { encoding: "utf8", input: JSON.stringify(request) },
      );
    for (const request of [
      { preserve_ignored: "file" },
      { preserve_ignored: [1] },
      { destructive: "yes" },
      { preserve_ignored: [], unexpected: true },
    ]) {
      const result = run(request);
      assert.notEqual(result.status, 0);
      assert.match(
        result.stderr,
        /optional destructive boolean and preserve_ignored string array/,
      );
      assert.equal(fs.existsSync(created.task_root), true);
    }
    const result = run({ preserve_ignored: [relative] });
    assert.equal(result.status, 0, result.stderr);
    const cleaned = JSON.parse(result.stdout);
    assert.equal(fs.existsSync(created.task_root), false);
    assert.equal(
      fs.readFileSync(
        path.join(cleaned.preserved_ignored.directory, "files", relative),
        "utf8",
      ),
      "CLI evidence\n",
    );
  });

  test("initializes from stdin JSON without interpreting request text as shell", () => {
    const project = path.join(root, "project");
    const home = path.join(root, "home");
    fs.mkdirSync(path.join(project, ".do"), { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    for (const args of [
      ["init", "-b", "main"],
      ["config", "user.name", "Test User"],
      ["config", "user.email", "test@example.com"],
    ]) {
      const git = spawnSync("git", ["-C", project, ...args], {
        encoding: "utf8",
      });
      assert.equal(git.status, 0, git.stderr);
    }
    fs.writeFileSync(
      path.join(project, ".do", "config.json"),
      JSON.stringify({
        schema: 1,
        review_limits: { repair: 4 },
        clean_consumer: { workspace: ".", command: ["node", "--version"] },
        project_context: {
          database_index: "../external-context.md",
          project_document: "project.md",
          documents: [],
          backend_verification: null,
        },
      }),
    );
    fs.writeFileSync(
      path.join(root, "external-context.md"),
      "# External context\n",
    );
    fs.writeFileSync(
      path.join(project, "project.md"),
      "# Internal project context\n",
    );
    fs.writeFileSync(path.join(project, ".gitignore"), "!/.do/tasks/\n");
    spawnSync("git", ["-C", project, "add", "."], { encoding: "utf8" });
    const commit = spawnSync(
      "git",
      ["-C", project, "commit", "-m", "test: baseline"],
      { encoding: "utf8" },
    );
    assert.equal(commit.status, 0, commit.stderr);
    const marker = path.join(root, "must-not-exist");
    const git = (...args) => {
      const result = spawnSync("git", ["-C", project, ...args], {
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    const mainHead = git("rev-parse", "HEAD");
    const mainTree = git("rev-parse", "HEAD^{tree}");
    git("clone", "--bare", project, path.join(root, "remote.git"));
    git("remote", "add", "origin", path.join(root, "remote.git"));
    git("fetch", "origin", "main");
    git("checkout", "-b", "feat/unrelated");
    git("rm", ".gitignore");
    fs.writeFileSync(path.join(project, "feature-only.txt"), "unrelated\n");
    git("add", "feature-only.txt");
    git("commit", "-m", "test: unrelated integration work");
    const integrationHead = git("rev-parse", "HEAD");
    const integrationStatus = git("status", "--porcelain=v2", "-z");
    const integrationIndex = fs.readFileSync(
      path.join(project, ".git", "index"),
    );
    const request = {
      id: "safe-input",
      title: `Don't execute $(touch ${marker})`,
      goal: "Keep `request text` literal and create a Direct task.",
      coordinating_host: "codex",
      integration_root: project,
      base_ref: "refs/remotes/origin/main",
      branch: "feat/safe-input",
      clean_consumer: true,
      facts: { clear: true, localized: true, low_risk: true },
    };

    const result = spawnSync(
      process.execPath,
      [KERNEL, "init", "--request-json", "-", "--cwd", project, "--home", home],
      { encoding: "utf8", input: JSON.stringify(request) },
    );

    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(marker), false);
    const output = JSON.parse(result.stdout);
    assert.equal(output.state.workspace.baseline_head, mainHead);
    const statePath = `.do/tasks/${request.id}/state.json`;
    assert.equal(git("check-ignore", statePath), statePath);
    assert.equal(output.diagnostics[0].code, "TASK_STATE_NOT_IGNORED");
    assert.equal(output.diagnostics[0].id, request.id);
    assert.equal(
      output.diagnostics[0].path,
      path.join(output.task_root, statePath),
    );
    assert.equal(
      git("-C", output.task_root, "status", "--porcelain", "--", statePath),
      `?? ${statePath}`,
    );
    assert.equal(output.state.workspace.baseline_tree, mainTree);
    assert.equal(git("-C", output.task_root, "rev-parse", "HEAD"), mainHead);
    assert.equal(
      fs.existsSync(path.join(output.task_root, "feature-only.txt")),
      false,
    );
    assert.equal(
      inspectWorkspace({ cwd: output.task_root, taskId: request.id }).verified,
      true,
    );
    assert.equal(git("rev-parse", "HEAD"), integrationHead);
    assert.equal(git("symbolic-ref", "HEAD"), "refs/heads/feat/unrelated");
    assert.equal(git("status", "--porcelain=v2", "-z"), integrationStatus);
    assert.deepEqual(
      fs.readFileSync(path.join(project, ".git", "index")),
      integrationIndex,
    );
    assert.equal(output.route.mode, "direct");
    assert.equal(
      output.state.workspace.branch_ref,
      "refs/heads/feat/safe-input",
    );
    assert.equal(output.integration_root, fs.realpathSync(project));
    assert.equal(
      output.task_root,
      path.join(fs.realpathSync(project), ".do", "worktrees", "safe-input"),
    );
    assert.equal(
      output.state.project_context.database_index,
      fs.realpathSync(path.join(root, "external-context.md")),
    );
    assert.equal(
      output.state.project_context.project_document,
      path.join(output.task_root, "project.md"),
    );
    assert.equal(
      fs.existsSync(path.join(output.task_root, "node_modules")),
      false,
    );
    assert.equal(
      output.state.verification.clean_consumer.workspace,
      output.task_root,
    );
    assert.equal(
      output.state.coordination.review_providers.code_review.provider,
      "claude",
    );
    assert.deepEqual(output.state.reviews.repair, { limit: 4, used: 0 });
    const resumed = spawnSync(
      process.execPath,
      [KERNEL, "resume", "--id", "safe-input", "--cwd", project],
      { encoding: "utf8" },
    );
    assert.equal(resumed.status, 0, resumed.stderr);
    assert.equal(JSON.parse(resumed.stdout).task_root, output.task_root);
    assert.match(
      fs.readFileSync(
        path.join(output.task_root, ".do", "tasks", "safe-input", "task.md"),
        "utf8",
      ),
      /Don't execute \$\(touch/,
    );
  });

  function initConfigFixture() {
    const project = path.join(root, "project");
    const home = path.join(root, "home");
    fs.mkdirSync(path.join(project, ".do"), { recursive: true });
    fs.mkdirSync(home);
    const git = (...args) => {
      const result = spawnSync("git", ["-C", project, ...args], {
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    git("init", "-b", "main");
    git("config", "user.name", "Test User");
    git("config", "user.email", "test@example.com");
    const writeConfig = (value) =>
      fs.writeFileSync(
        path.join(project, ".do/config.json"),
        typeof value === "string" ? value : JSON.stringify(value),
      );
    const context = (document) => ({
      database_index: null,
      project_document: document,
      documents: [],
      backend_verification: null,
    });
    const commit = () => {
      git("add", ".");
      git("commit", "-m", "test: config fixture");
      return git("rev-parse", "HEAD");
    };
    const snapshot = () => ({
      head: git("rev-parse", "HEAD"),
      branch: git("symbolic-ref", "HEAD"),
      status: git("status", "--porcelain=v2", "-z"),
      index: fs.readFileSync(path.join(project, ".git/index")),
    });
    const init = (base, extra = {}) =>
      spawnSync(
        process.execPath,
        [
          KERNEL,
          "init",
          "--request-json",
          "-",
          "--cwd",
          project,
          "--home",
          home,
        ],
        {
          encoding: "utf8",
          input: JSON.stringify({
            id: "base-config",
            title: "Base config",
            goal: "Consistent context",
            coordinating_host: "codex",
            integration_root: project,
            branch: "fix/base-config",
            base_ref: base,
            facts: { clear: true, localized: true, low_risk: true },
            ...extra,
          }),
        },
      );
    return { project, git, writeConfig, context, commit, snapshot, init };
  }

  test("init uses base context and consumer while retaining stale integration policy", () => {
    const f = initConfigFixture();
    fs.writeFileSync(path.join(f.project, "old.md"), "# Old\n");
    f.writeConfig({
      project_context: f.context("old.md"),
      clean_consumer: { workspace: ".", command: ["node", "old.cjs"] },
      models: {
        code_review: { provider: "claude", model: "integration-reviewer" },
      },
      review_limits: { repair: 4 },
    });
    const integration = f.commit();
    f.git("checkout", "-b", "upstream");
    f.git("rm", "old.md");
    fs.mkdirSync(path.join(f.project, "consumer"));
    fs.writeFileSync(
      path.join(f.project, "consumer/current.md"),
      "# Current\n",
    );
    f.writeConfig({
      project_context: f.context("consumer/current.md"),
      clean_consumer: { workspace: "consumer", command: ["node", "--version"] },
      models: { code_review: { provider: "codex", model: "base-reviewer" } },
      review_limits: { repair: 8 },
    });
    const base = f.commit();
    f.git("checkout", "main");
    const before = f.snapshot();
    assert.equal(before.head, integration);
    const result = f.init(base, { clean_consumer: true });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.state.workspace.baseline_head, base);
    assert.equal(f.git("-C", output.task_root, "rev-parse", "HEAD"), base);
    assert.equal(
      output.state.project_context.project_document,
      path.join(output.task_root, "consumer/current.md"),
    );
    assert.deepEqual(output.state.verification.clean_consumer, {
      workspace: path.join(output.task_root, "consumer"),
      command: ["node", "--version"],
    });
    assert.equal(
      output.state.coordination.review_providers.code_review.model,
      "integration-reviewer",
    );
    assert.equal(
      output.state.coordination.review_providers.code_review.provider,
      "claude",
    );
    assert.deepEqual(output.state.reviews.repair, { limit: 4, used: 0 });
    assert.deepEqual(f.snapshot(), before);
  });

  test("init retains ignored per-machine context and consumer when neither commit tracks config", () => {
    const f = initConfigFixture();
    fs.writeFileSync(path.join(f.project, ".gitignore"), ".do/config.json\n");
    fs.writeFileSync(path.join(f.project, "project.md"), "# Project\n");
    const base = f.commit();
    f.writeConfig({
      project_context: f.context("project.md"),
      clean_consumer: { workspace: ".", command: ["node", "--version"] },
    });
    const before = f.snapshot();
    const result = f.init(base, { clean_consumer: true });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(
      output.state.project_context.project_document,
      path.join(output.task_root, "project.md"),
    );
    assert.equal(
      output.state.verification.clean_consumer.workspace,
      output.task_root,
    );
    assert.deepEqual(f.snapshot(), before);
  });

  test("init drops integration context when base deletes tracked config", () => {
    const f = initConfigFixture();
    fs.writeFileSync(path.join(f.project, "old.md"), "# Old\n");
    f.writeConfig({ project_context: f.context("old.md") });
    f.commit();
    f.git("checkout", "-b", "upstream");
    f.git("rm", "old.md", ".do/config.json");
    const base = f.commit();
    f.git("checkout", "main");
    const before = f.snapshot();
    const result = f.init(base);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      JSON.parse(result.stdout).state.project_context.status,
      "none_configured",
    );
    assert.deepEqual(f.snapshot(), before);
  });

  test("invalid committed config reports the base and rolls initialization back without fallback", () => {
    const f = initConfigFixture();
    f.writeConfig({});
    f.commit();
    const invalid = [
      ["{", "INVALID_CONFIG_JSON"],
      [[], "INVALID_CONFIG_OBJECT"],
      [{ project_context: null }, "INVALID_PROJECT_CONTEXT"],
      [
        { clean_consumer: { workspace: ".", command: "node" } },
        "INVALID_CLEAN_CONSUMER",
      ],
      [{ review_limits: { repair: 2 } }, "INVALID_REVIEW_LIMIT"],
    ];
    for (const [value, code] of invalid) {
      f.git("checkout", "-B", "upstream");
      f.writeConfig(value);
      const base = f.commit();
      f.git("checkout", "main");
      const before = f.snapshot();
      const registrations = f.git("worktree", "list", "--porcelain");
      const refs = f.git("show-ref");
      const result = f.init(base);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, new RegExp(code));
      assert.ok(
        result.stderr.includes(`${base}:.do/config.json`),
        result.stderr,
      );
      assert.equal(
        fs.existsSync(path.join(f.project, ".do/worktrees/base-config")),
        false,
      );
      assert.equal(f.git("worktree", "list", "--porcelain"), registrations);
      assert.equal(f.git("show-ref"), refs);
      assert.deepEqual(f.snapshot(), before);
    }
  });

  test("rejects invalid bases before mutation and accepts an intentional non-main base through flags", () => {
    const project = path.join(root, "project");
    const home = path.join(root, "home");
    fs.mkdirSync(project);
    fs.mkdirSync(home);
    const git = (...args) => {
      const result = spawnSync("git", ["-C", project, ...args], {
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    git("init", "-b", "main");
    git("config", "user.name", "Test User");
    git("config", "user.email", "test@example.com");
    fs.writeFileSync(path.join(project, "main.txt"), "main\n");
    git("add", ".");
    git("commit", "-m", "test: main");
    git("checkout", "-b", "release/candidate");
    fs.writeFileSync(path.join(project, "release.txt"), "release\n");
    git("add", ".");
    git("commit", "-m", "test: release");
    const releaseHead = git("rev-parse", "HEAD");
    git("checkout", "main");
    const beforeHead = git("rev-parse", "HEAD");
    const beforeStatus = git("status", "--porcelain=v2", "-z");
    const index = fs.readFileSync(path.join(project, ".git", "index"));
    const refs = git("show-ref");
    const registrations = git("worktree", "list", "--porcelain");
    const exclude = fs.readFileSync(
      path.join(project, ".git", "info", "exclude"),
    );
    const request = {
      id: "selected-base",
      title: "Selected base",
      goal: "Use intentional ancestry",
      coordinating_host: "codex",
      integration_root: project,
      branch: "feat/selected-base",
      facts: { clear: true, localized: true, low_risk: true },
    };
    for (const base of [
      undefined,
      "  ",
      "missing-base",
      "HEAD^{tree}",
      "--help",
    ]) {
      const result = spawnSync(
        process.execPath,
        [
          KERNEL,
          "init",
          "--request-json",
          "-",
          "--cwd",
          project,
          "--home",
          home,
        ],
        {
          encoding: "utf8",
          input: JSON.stringify({ ...request, base_ref: base }),
        },
      );
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /TASK_BASE_(REQUIRED|INVALID)/);
      assert.equal(fs.existsSync(path.join(project, ".do")), false);
      assert.equal(
        fs.existsSync(
          path.join(
            project,
            ".git",
            "do-lang",
            "worktree-create",
            "v1",
            "selected-base.json",
          ),
        ),
        false,
      );
      assert.equal(git("show-ref"), refs);
      assert.equal(git("worktree", "list", "--porcelain"), registrations);
      assert.equal(git("rev-parse", "HEAD"), beforeHead);
      assert.equal(git("status", "--porcelain=v2", "-z"), beforeStatus);
      assert.deepEqual(
        fs.readFileSync(path.join(project, ".git", "index")),
        index,
      );
      assert.deepEqual(
        fs.readFileSync(path.join(project, ".git", "info", "exclude")),
        exclude,
      );
    }
    const result = spawnSync(
      process.execPath,
      [
        KERNEL,
        "init",
        "--cwd",
        project,
        "--home",
        home,
        "--id",
        request.id,
        "--title",
        request.title,
        "--goal",
        request.goal,
        "--host",
        "codex",
        "--integration-root",
        project,
        "--branch",
        request.branch,
        "--base-ref",
        "release/candidate",
        "--facts-json",
        JSON.stringify(request.facts),
      ],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.state.workspace.baseline_head, releaseHead);
    assert.equal(git("-C", output.task_root, "rev-parse", "HEAD"), releaseHead);
    assert.equal(
      fs.readFileSync(path.join(output.task_root, "release.txt"), "utf8"),
      "release\n",
    );
    assert.equal(git("rev-parse", "HEAD"), beforeHead);
    assert.equal(git("symbolic-ref", "HEAD"), "refs/heads/main");
    assert.equal(git("status", "--porcelain=v2", "-z"), beforeStatus);
    assert.deepEqual(
      fs.readFileSync(path.join(project, ".git", "index")),
      index,
    );
  });

  test("resolves live integration role config from an initialized task without rewriting snapshots", () => {
    root = fs.realpathSync(root);
    const project = path.join(root, "project");
    const home = path.join(root, "home");
    for (const directory of [project, home]) {
      fs.mkdirSync(path.join(directory, ".do"), { recursive: true });
    }
    const projectConfig = path.join(project, ".do", "config.json");
    const writeProject = (value) =>
      fs.writeFileSync(projectConfig, JSON.stringify(value));
    fs.writeFileSync(
      path.join(home, ".do", "config.json"),
      JSON.stringify({
        models: { research: { model: "global-research" } },
        effort: { research: "low" },
      }),
    );
    writeProject({
      models: {
        planning: { provider: "claude", model: "project-planner" },
        execution: { provider: "codex", model: "project-executor" },
        plan_review: { provider: "claude", model: "saved-plan-reviewer" },
        code_review: { provider: "claude", model: "saved-code-reviewer" },
      },
      effort: {
        planning: "high",
        execution: "medium",
        plan_review: "high",
        code_review: "max",
      },
      provider_deadline_ms: 120000,
      review_limits: { repair: 4, provider_retry: 5 },
    });
    fs.writeFileSync(path.join(project, ".gitignore"), ".do/config.json\n");
    for (const args of [
      ["init", "-b", "main"],
      ["config", "user.name", "Test User"],
      ["config", "user.email", "test@example.com"],
      ["add", ".gitignore"],
      ["commit", "-m", "test: baseline"],
    ]) {
      const result = spawnSync("git", ["-C", project, ...args], {
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
    }
    const invoke = (cwd, command, args = [], request) =>
      spawnSync(
        process.execPath,
        [KERNEL, command, "--cwd", cwd, "--home", home, ...args],
        {
          encoding: "utf8",
          input: request === undefined ? undefined : JSON.stringify(request),
        },
      );
    const run = (...args) => {
      const result = invoke(...args);
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    const initialized = run(project, "init", ["--request-json", "-"], {
      id: "configured-role",
      title: "Configured role",
      goal: "Preserve author selection in the task checkout.",
      coordinating_host: "codex",
      integration_root: project,
      base_ref: "HEAD",
      branch: "feat/configured-role",
      facts: { shared_contracts: true },
    });
    const taskRoot = initialized.task_root;
    const statePath = path.join(initialized.directory, "state.json");
    const originalState = fs.readFileSync(statePath, "utf8");
    const config = run(taskRoot, "config");
    assert.deepEqual(config, run(project, "config"));
    assert.equal(
      config.sources.project,
      path.join(fs.realpathSync(project), ".do", "config.json"),
    );
    assert.equal(config.config.models.research.model, "global-research");
    assert.equal(config.config.effort.research, "low");
    for (const [role, provider, model, effort] of [
      ["planning", "claude", "project-planner", "high"],
      ["replan", "claude", "project-planner", "high"],
      ["execution", "codex", "project-executor", "medium"],
      ["repair", "codex", "project-executor", "medium"],
    ]) {
      const args = ["--role", role, "--host", "codex"];
      const selected = run(taskRoot, "select", args);
      assert.deepEqual(selected, run(project, "select", args));
      assert.deepEqual(
        {
          provider: selected.provider,
          model: selected.model,
          effort: selected.effort,
        },
        { provider, model, effort },
      );
    }
    const override = run(taskRoot, "select", [
      "--role",
      "repair",
      "--host",
      "codex",
      "--overrides-json",
      JSON.stringify({ models: { execution: { model: "command-executor" } } }),
    ]);
    assert.equal(override.model, "command-executor");
    assert.equal(override.effort, "medium");
    const liveProjectConfig = {
      models: {
        planning: { provider: "codex", model: "live-planner" },
        execution: { provider: "claude", model: "live-executor" },
        plan_review: { provider: "codex", model: "new-plan-reviewer" },
        code_review: { provider: "codex", model: "new-reviewer" },
      },
      effort: { execution: "max", plan_review: "low", code_review: "medium" },
      provider_deadline_ms: 240000,
      review_limits: { repair: 8, provider_retry: 9 },
    };
    writeProject(liveProjectConfig);
    fs.writeFileSync(
      path.join(taskRoot, ".do", "config.json"),
      JSON.stringify({
        models: { execution: { model: "stale-task-model" } },
      }),
    );
    assert.deepEqual(run(taskRoot, "config"), run(project, "config"));
    for (const [role, model, provider] of [
      ["planning", "live-planner", "codex"],
      ["execution", "live-executor", "claude"],
    ]) {
      const selection = run(taskRoot, "select", [
        "--role",
        role,
        "--host",
        "codex",
      ]);
      assert.equal(selection.model, model);
      assert.equal(selection.provider, provider);
    }
    assert.equal(
      run(taskRoot, "select", ["--role", "repair", "--host", "codex"]).effort,
      "max",
    );
    for (const role of ["plan_review", "code_review"]) {
      const args = ["--role", role, "--host", "claude"];
      const saved = initialized.state.coordination.review_providers[role];
      assert.deepEqual(run(taskRoot, "select", args), saved);
      assert.deepEqual(
        run(taskRoot, "select", [
          ...args,
          "--overrides-json",
          JSON.stringify({
            models: {
              [role]: { provider: "codex", model: "override-reviewer" },
            },
            effort: { [role]: "low" },
            provider_deadline_ms: 360000,
          }),
        ]),
        saved,
      );
      assert.deepEqual(run(project, "select", args), {
        role,
        host: "claude",
        ...liveProjectConfig.models[role],
        effort: liveProjectConfig.effort[role],
        deadline_ms: liveProjectConfig.provider_deadline_ms,
      });
    }
    assert.equal(fs.readFileSync(statePath, "utf8"), originalState);
    const state = readTask({ cwd: taskRoot, taskId: "configured-role" }).state;
    assert.deepEqual(state.coordination, initialized.state.coordination);
    assert.deepEqual(state.reviews, initialized.state.reviews);
    assert.equal(
      state.coordination.review_providers.code_review.provider,
      "claude",
    );
    assert.equal(state.reviews.repair.limit, 4);
    assert.equal(state.reviews.provider_retry.limit, 5);

    const git = (...args) => {
      const result = spawnSync("git", ["-C", project, ...args], {
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    const assertIntegrationConfig = () => {
      assert.deepEqual(run(taskRoot, "config"), run(project, "config"));
      for (const [role, model] of [
        ["planning", "live-planner"],
        ["execution", "live-executor"],
      ]) {
        const args = ["--role", role, "--host", "codex"];
        const selected = run(taskRoot, "select", args);
        assert.deepEqual(selected, run(project, "select", args));
        assert.equal(selected.model, model);
      }
      assert.equal(fs.readFileSync(statePath, "utf8"), originalState);
    };
    git("checkout", "--detach");
    assertIntegrationConfig();
    assert.equal(git("rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
    git("checkout", "-b", "integration-update");
    fs.writeFileSync(
      path.join(project, "merge-only.txt"),
      "integration update\n",
    );
    git("add", "merge-only.txt");
    git("commit", "-m", "test: integration update");
    git("checkout", "main");
    git("merge", "--no-ff", "--no-commit", "integration-update");
    const mergeHead = git("rev-parse", "--verify", "MERGE_HEAD");
    assertIntegrationConfig();
    assert.equal(git("rev-parse", "--verify", "MERGE_HEAD"), mergeHead);

    fs.writeFileSync(projectConfig, "{invalid json");
    for (const [command, role] of [
      ["config", "planning"],
      ["select", "planning"],
      ["select", "plan_review"],
    ]) {
      const result = invoke(taskRoot, command, [
        "--role",
        role,
        "--host",
        "codex",
      ]);
      assert.equal(result.status, 1);
      assert.equal(JSON.parse(result.stderr).error, "INVALID_CONFIG_JSON");
    }
    writeProject({ providers: { codex: { enabled: false } } });
    const disabled = invoke(taskRoot, "select", [
      "--role",
      "execution",
      "--host",
      "codex",
    ]);
    assert.equal(disabled.status, 1);
    assert.equal(JSON.parse(disabled.stderr).error, "PROVIDER_DISABLED");
    writeProject({
      ...liveProjectConfig,
      providers: { claude: { enabled: false } },
    });
    const disabledReviewer = invoke(taskRoot, "select", [
      "--role",
      "plan_review",
      "--host",
      "codex",
    ]);
    assert.equal(disabledReviewer.status, 1);
    assert.equal(
      JSON.parse(disabledReviewer.stderr).error,
      "PROVIDER_DISABLED",
    );
    assert.equal(fs.readFileSync(statePath, "utf8"), originalState);

    writeProject(liveProjectConfig);
    const taskOptions = { cwd: taskRoot, taskId: "configured-role" };
    for (const kind of ["plan", "code"]) {
      const role = `${kind}_review`;
      const selected = run(taskRoot, "select", [
        "--role",
        role,
        "--host",
        "codex",
      ]);
      run(taskRoot, "consume-review", [
        "--id",
        taskOptions.taskId,
        "--kind",
        kind,
      ]);
      const { attempt } = run(
        taskRoot,
        "claim-attempt",
        ["--id", taskOptions.taskId, "--request-json", "-"],
        { role, provider: selected.provider, access: "read" },
      );
      assert.equal(attempt.provider, selected.provider);
      if (kind === "plan") {
        recordReviewProviderResult({
          ...taskOptions,
          kind,
          ordinal: 1,
          attemptId: attempt.id,
          fence: attempt.fence,
          response: '{"verdict":"pass","findings":[]}',
        });
        recordReviewAdjudication({
          ...taskOptions,
          kind,
          ordinal: 1,
          inputScope: "current plan",
          blockers: [],
        });
        for (const [from, to] of [
          ["scoped", "planned"],
          ["planned", "executing"],
          ["executing", "verifying"],
        ]) {
          run(taskRoot, "transition", [
            "--id",
            taskOptions.taskId,
            "--from",
            from,
            "--to",
            to,
          ]);
        }
      }
    }
    const finalState = readTask(taskOptions).state;
    assert.deepEqual(finalState.coordination, initialized.state.coordination);
    assert.equal(finalState.reviews.repair.limit, 4);
    assert.equal(finalState.reviews.provider_retry.limit, 5);
  });

  test("keeps reviewer selection live for an unbound task", () => {
    createTask({
      cwd: root,
      taskId: "unbound-selection",
      title: "Unbound selection",
      goal: "Preserve local role selection without a verified owner.",
      mode: "managed",
    });
    for (const role of ["plan_review", "code_review"]) {
      const result = spawnSync(
        process.execPath,
        [
          KERNEL,
          "select",
          "--cwd",
          root,
          "--home",
          root,
          "--role",
          role,
          "--host",
          "claude",
        ],
        { encoding: "utf8" },
      );
      assert.equal(result.status, 0, result.stderr);
      const selected = JSON.parse(result.stdout);
      assert.equal(selected.provider, "codex");
      assert.equal(selected.host, "claude");
    }
  });

  test("waits for delayed --request-json stdin instead of failing with EAGAIN", async () => {
    const project = path.join(root, "delayed-project");
    const home = path.join(root, "delayed-home");
    fs.mkdirSync(path.join(project, ".do"), { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    for (const args of [
      ["init", "-b", "main"],
      ["config", "user.name", "Test User"],
      ["config", "user.email", "test@example.com"],
    ]) {
      const git = spawnSync("git", ["-C", project, ...args], {
        encoding: "utf8",
      });
      assert.equal(git.status, 0, git.stderr);
    }
    fs.writeFileSync(path.join(project, "tracked.txt"), "baseline\n");
    spawnSync("git", ["-C", project, "add", "."]);
    const commit = spawnSync(
      "git",
      ["-C", project, "commit", "-m", "test: baseline"],
      { encoding: "utf8" },
    );
    assert.equal(commit.status, 0, commit.stderr);

    const child = spawn(
      process.execPath,
      [KERNEL, "init", "--request-json", "-", "--cwd", project, "--home", home],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    child.stdin.end(
      JSON.stringify({
        id: "delayed-input",
        title: "Delayed input",
        goal: "Wait for the complete pipe.",
        coordinating_host: "codex",
        integration_root: project,
        base_ref: "HEAD",
        branch: "feat/delayed-input",
        facts: { clear: true, localized: true, low_risk: true },
      }),
    );
    const exitCode = await new Promise((resolve) =>
      child.once("close", resolve),
    );

    assert.equal(exitCode, 0, stderr);
    assert.equal(JSON.parse(stdout).state.task_id, "delayed-input");
    assert.doesNotMatch(stderr, /EAGAIN/);
  });

  test("fails closed at Managed work, review, readiness, UAT, and handoff boundaries when unbound", () => {
    createTask({
      cwd: root,
      taskId: "unbound-managed",
      title: "Unbound Managed task",
      goal: "Refuse unsafe boundary mutations.",
      mode: "managed",
    });
    const commands = [
      [
        "claim-attempt",
        "--request-json",
        JSON.stringify({
          role: "planning",
          provider: "codex",
          access: "write",
        }),
      ],
      ["consume-review", "--kind", "plan"],
      ["begin-correction", "--kind", "repair"],
      ["transition", "--from", "scoped", "--to", "ready"],
      [
        "record-uat",
        "--request-json",
        JSON.stringify({ outcome: "passed", evidence: "unsafe" }),
      ],
      [
        "handoff",
        "--request-json",
        JSON.stringify({ authorized: true, summary: "unsafe" }),
      ],
    ];

    for (const args of commands) {
      const result = spawnSync(
        process.execPath,
        [
          KERNEL,
          args[0],
          "--id",
          "unbound-managed",
          ...args.slice(1),
          "--cwd",
          root,
        ],
        { encoding: "utf8" },
      );
      assert.equal(result.status, 1, `${args[0]} unexpectedly passed`);
      assert.equal(
        JSON.parse(result.stderr).error,
        "WORKSPACE_ADOPTION_REQUIRED",
      );
    }
  });

  test("records and returns a concrete workflow blocker through JSON", () => {
    createTask({
      cwd: root,
      taskId: "blocked-decision",
      title: "Blocked decision",
      goal: "Retain the exact decision needed for cold resume.",
      mode: "direct",
    });
    transitionTask({
      cwd: root,
      taskId: "blocked-decision",
      expectedStatus: "scoped",
      nextStatus: "executing",
    });
    const marker = path.join(root, "must-not-exist");
    const cause = `Choose literal $(touch ${marker}) behavior.`;
    const blocked = spawnSync(
      process.execPath,
      [
        KERNEL,
        "block",
        "--id",
        "blocked-decision",
        "--request-json",
        "-",
        "--cwd",
        root,
      ],
      {
        encoding: "utf8",
        input: JSON.stringify({ from: "executing", cause }),
      },
    );
    assert.equal(blocked.status, 0, blocked.stderr);
    assert.equal(fs.existsSync(marker), false);
    assert.equal(
      JSON.parse(blocked.stdout).state.workflow_blocker.cause,
      cause,
    );

    const resumed = spawnSync(
      process.execPath,
      [KERNEL, "resume", "--id", "blocked-decision", "--cwd", root],
      { encoding: "utf8" },
    );
    assert.equal(resumed.status, 0, resumed.stderr);
    assert.equal(JSON.parse(resumed.stdout).directive.blocker.cause, cause);
  });

  test("exposes the project coordinator lifecycle through JSON commands", () => {
    const project = path.join(root, "project");
    const taskRoot = path.join(root, "first-task-worktree");
    const home = path.join(root, "home");
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    for (const args of [
      ["init", "-b", "main"],
      ["config", "user.name", "Test User"],
      ["config", "user.email", "test@example.com"],
    ]) {
      const result = spawnSync("git", ["-C", project, ...args], {
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
    }
    fs.writeFileSync(path.join(project, "README.md"), "project\n");
    let gitResult = spawnSync("git", ["-C", project, "add", "README.md"], {
      encoding: "utf8",
    });
    assert.equal(gitResult.status, 0, gitResult.stderr);
    gitResult = spawnSync(
      "git",
      ["-C", project, "commit", "-m", "test: initial"],
      { encoding: "utf8" },
    );
    assert.equal(gitResult.status, 0, gitResult.stderr);
    gitResult = spawnSync(
      "git",
      ["-C", project, "worktree", "add", "-b", "feat/first-task", taskRoot],
      { encoding: "utf8" },
    );
    assert.equal(gitResult.status, 0, gitResult.stderr);
    fs.mkdirSync(path.join(project, ".do"), { recursive: true });
    fs.writeFileSync(
      path.join(project, ".do", "config.json"),
      '{"schema":1}\n',
    );
    createTask({
      cwd: taskRoot,
      taskId: "first-task",
      title: "First task",
      goal: "Deliver the first outcome.",
      mode: "managed",
    });

    const initialized = spawnSync(
      process.execPath,
      [
        KERNEL,
        "project-init",
        "--request-json",
        "-",
        "--cwd",
        project,
        "--home",
        home,
      ],
      {
        encoding: "utf8",
        input: JSON.stringify({
          id: "launch",
          title: "Launch",
          goal: "Launch safely.",
          phases: [
            {
              id: "foundation",
              outcome: "The foundation exists.",
              tasks: ["first-task"],
            },
          ],
        }),
      },
    );
    assert.equal(initialized.status, 0, initialized.stderr);
    assert.equal(JSON.parse(initialized.stdout).state.status, "active");

    const next = spawnSync(
      process.execPath,
      [KERNEL, "project-next", "--id", "launch", "--cwd", project],
      { encoding: "utf8" },
    );
    assert.equal(next.status, 0, next.stderr);
    const selected = JSON.parse(next.stdout);
    assert.equal(selected.task_id, "first-task");
    assert.equal(selected.task_root, fs.realpathSync(taskRoot));

    const abandoned = spawnSync(
      process.execPath,
      [KERNEL, "project-abandon", "--id", "launch", "--cwd", project],
      { encoding: "utf8" },
    );
    assert.equal(abandoned.status, 0, abandoned.stderr);
    assert.equal(JSON.parse(abandoned.stdout).state.status, "abandoned");
  });
});
