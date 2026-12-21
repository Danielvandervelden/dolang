"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { afterEach, beforeEach, describe, test } = require("node:test");
const { buildContextPack, VNextContextError } = require("../context-pack.cjs");
const { resolveProjectContext } = require("../config.cjs");
const { beginDirectReview } = require("../direct-review.cjs");
const {
  beginCorrection,
  claimAttempt,
  completeAttempt,
  finishCorrection,
  consumeReview,
  createTask,
  readTask,
  recordReviewAdjudication,
  recordReviewProviderResult,
  transitionTask,
} = require("../task-state.cjs");
const {
  captureRepairAnchor,
  captureReviewScope,
  captureWorkspaceBaseline,
  recordBackendEvidence,
} = require("../workspace.cjs");
const { deriveTaskResume } = require("../resume.cjs");
const {
  beginVerification,
  finishVerification,
  runVerificationCheck,
} = require("../verification.cjs");

const kernel = path.join(__dirname, "../kernel.cjs");
const reviewBudget = 262_144;

function runKernel(cwd, command, options, request) {
  return spawnSync(
    process.execPath,
    [kernel, command, "--cwd", cwd, ...options, "--request-json", "-"],
    { input: JSON.stringify(request), encoding: "utf8" },
  );
}

function setupReviewRepository(t, mode) {
  const cwd = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), `do-large-${mode}-`)),
  );
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  function gitAt(dir, ...args) {
    const result = spawnSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  function init(dir) {
    gitAt(dir, "init", "-b", "main");
    gitAt(dir, "config", "user.name", "Review Test");
    gitAt(dir, "config", "user.email", "review@example.com");
  }
  const git = (...args) => gitAt(cwd, ...args);
  init(cwd);
  return { cwd, git, gitAt, init };
}

function setupLargeReview(t, mode) {
  const { cwd, git, gitAt, init } = setupReviewRepository(t, mode);
  const ordinaryPath =
    mode === "direct" ? ":(exclude)ordinary.cjs" : "basic.cjs";
  const submodule = path.join(cwd, "z-submodule");
  function submoduleCommit(value) {
    fs.writeFileSync(path.join(submodule, "value.txt"), value);
    gitAt(submodule, "add", ".");
    gitAt(submodule, "commit", "-m", value);
  }
  if (mode === "managed") {
    fs.mkdirSync(submodule);
    init(submodule);
    submoduleCommit("initial gitlink");
  }
  const largePrefix = `{"value":"${"x".repeat(231)}😀${"x".repeat(2_255_280)}`;
  fs.writeFileSync(path.join(cwd, "generated.json"), `${largePrefix}before"}\n`);
  fs.writeFileSync(path.join(cwd, ordinaryPath), "module.exports = 1;\n");
  git("add", ".");
  git("commit", "-m", "test: baseline");

  const review = captureTestReview(cwd, mode, () => {
    fs.writeFileSync(path.join(cwd, "generated.json"), `${largePrefix}after"}\n`);
    fs.writeFileSync(path.join(cwd, ordinaryPath), "module.exports = 2;\n");
    if (mode === "managed") {
      fs.appendFileSync(path.join(cwd, ordinaryPath), "// café\n", "latin1");
      submoduleCommit("updated gitlink");
      git("config", "color.ui", "always");
      git("config", "diff.submodule", "log");
    }
  });
  return { ...review, git, ordinaryPath };
}

function captureTestReview(cwd, mode, change, projectContext) {
  const taskId = "large-review";
  const options = { cwd, taskId };
  createTask({
    ...options,
    title: "Large generated patch",
    goal: "Review both changes.",
    mode,
    projectContext: projectContext
      ? resolveProjectContext({ project_context: projectContext }, cwd)
      : undefined,
    workspace: captureWorkspaceBaseline(options),
  });
  const { directory } = readTask(options);
  fs.writeFileSync(
    path.join(directory, "task.md"),
    "# Large generated patch\n\n## Goal\n\nReview both changes.\n\n" +
      "## Acceptance criteria\n\n- Review the frozen generated JSON and ordinary change.\n\n" +
      "## Non-goals\n\n- Change the review scope.\n\n" +
      "## Test intent\n\n- Confirm paged inspection of the full diff.\n",
  );
  const transition = (expectedStatus, nextStatus) =>
    transitionTask({ ...options, expectedStatus, nextStatus });
  const claim = (role) =>
    claimAttempt({ ...options, role, provider: "claude", access: "read" }).attempt;
  if (mode === "managed") {
    fs.writeFileSync(
      path.join(directory, "plan.md"),
      "# Plan\n\n## Project pattern evidence\n\nFollow the existing export format.\n",
    );
    consumeReview({ ...options, kind: "plan" });
    const plan = claim("plan_review");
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
    transition("scoped", "planned");
  }
  transition(mode === "managed" ? "planned" : "scoped", "executing");
  change();
  transition("executing", "verifying");

  let scope;
  if (mode === "managed") {
    consumeReview({ ...options, kind: "code" });
    ({ scope } = captureReviewScope(options));
  } else {
    ({ scope } = beginDirectReview(options));
  }
  const reviews = path.join(directory, "reviews");
  const claimReview = () => {
    const attempt = claim("code_review");
    return {
      role: "code_review",
      task_id: taskId,
      ordinal: 1,
      attempt_id: attempt.id,
      attempt_fence: attempt.fence,
    };
  };
  return { options, reviews, scope, claimReview };
}

function assertElidedPatch(brief, original) {
  assert.ok(Buffer.byteLength(brief) <= reviewBudget);
  const header = original.slice(0, original.indexOf("\n"));
  const digest = createHash("sha256").update(original).digest("hex");
  assert.ok(
    brief.includes(
      `${header}\n[Patch elided: ${Buffer.byteLength(original)} UTF-8 bytes, SHA-256 ${digest}.`,
    ),
  );
  const displayPath = brief.match(/Read-only review display: (.+)/)[1];
  const [, first, last] = brief.match(
    /Inspect review display lines +(\d+) through +(\d+)/,
  );
  const display = fs.readFileSync(displayPath, "utf8");
  const lines = display.split("\n").slice(Number(first), Number(last));
  let recovered = "";
  for (const [index, line] of lines.entries()) {
    if (line.startsWith("| ") && index > 0) recovered += "\n";
    recovered += line.slice(2);
  }
  assert.ok(recovered === original, "the paged display round-trips the original section");
  assert.equal(fs.statSync(displayPath).mode & 0o777, 0o600);
  return displayPath;
}

function recordMissingLocation(t, mode) {
  const { cwd, git } = setupReviewRepository(t, mode);
  git("commit", "--allow-empty", "-m", "test: baseline");
  const review = captureTestReview(cwd, mode, () => {
    fs.writeFileSync(path.join(cwd, "export.cjs"), "module.exports = 1;\n");
  });
  const attempt = review.claimReview();
  const response = JSON.stringify({
    verdict: "findings",
    findings: [
      {
        proposed_severity: "blocking",
        failure_kind: "runtime_contract",
        acceptance_criterion: "Export the current count.",
        evidence: "The export is constant.",
        reachable_state: "The count changes.",
        observable_outcome: "The export stays at one.",
        correction: "Read the current count.",
      },
    ],
  }) + "\n";
  const recorded = recordReviewProviderResult({
    ...review.options,
    kind: mode === "direct" ? "direct_code" : "code",
    ordinal: attempt.ordinal,
    attemptId: attempt.attempt_id,
    fence: attempt.attempt_fence,
    response,
  });
  return { ...review, recorded, response };
}

test("retries a Managed finding missing location on the frozen scope and retains the original", (t) => {
  const { options, reviews, scope, claimReview, recorded, response } =
    recordMissingLocation(t, "managed");
  assert.equal(recorded.provider_failure.error_code, "INVALID_REVIEW_OUTPUT");
  const { directive, reviews: budgets } = deriveTaskResume(options);
  assert.equal(directive.action, "invoke_consumed_review");
  assert.match(directive.guidance, /fresh read-only attempt/);
  assert.equal(directive.ordinal, 1);
  assert.equal(directive.provider_failures.length, 1);
  assert.equal(budgets.pending_adjudication.format_recovery, undefined);
  assert.equal(budgets.code_review.used, 0);
  assert.equal(budgets.repair.used, 0);

  const retry = claimReview();
  const brief = runKernel(options.cwd, "brief", [], retry);
  assert.equal(brief.status, 0, brief.stderr);
  assert.ok(brief.stdout.includes(fs.readFileSync(scope.patch_path, "utf8")));
  const review = { ...options, kind: "code", ordinal: retry.ordinal };
  recordReviewProviderResult({
    ...review,
    attemptId: retry.attempt_id,
    fence: retry.attempt_fence,
    response: '```json\n{"verdict":"approved","findings":[]}\n```',
  });
  assert.equal(deriveTaskResume(options).directive.action, "adjudicate_review");
  const { state } = recordReviewAdjudication({ ...review, blockers: [] });
  assert.equal(state.reviews.code_review.used, 1);
  assert.deepEqual(state.reviews.latest_approved_scope, scope);
  const [archive] = state.reviews.provider_failures;
  assert.deepEqual(archive.failures, [recorded.provider_failure]);
  const raw = archive.failures[0].raw_response_provenance;
  const bytes = fs.readFileSync(path.join(reviews, raw.artifact));
  assert.deepEqual(bytes, Buffer.from(response));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), raw.sha256);
});

test("Direct keeps a format target for a finding missing location", (t) => {
  const { recorded } = recordMissingLocation(t, "direct");
  assert.deepEqual(
    recorded.state.direct_review.format_recovery.original,
    recorded.provider_failure.raw_response_provenance,
  );
});

test("elides patches before copying only the largest required project document", (t) => {
  const { cwd, git } = setupReviewRepository(t, "managed");
  const database = path.join(cwd, "database.md");
  const project = path.join(cwd, "project.md");
  const guide = path.join(cwd, "guide.md");
  const original = Buffer.from(`  # Design\n${"界\n".repeat(38_000)}\n`);
  fs.writeFileSync(project, original);
  fs.writeFileSync(database, `# Database\n${"d".repeat(44_000)}\n`);
  fs.writeFileSync(guide, `# Guide\n${"g".repeat(9_000)}\n`);
  fs.writeFileSync(path.join(cwd, "AGENTS.md"), "# Repository rules\n");
  git("add", ".");
  git("commit", "-m", "test: project context");

  const files = Array.from(
    { length: 200 },
    (_, i) =>
      `generated-export-of-the-current-catalog-for-region-${String(i).padStart(3, "0")}.txt`,
  );
  const { reviews, claimReview } = captureTestReview(
    cwd,
    "managed",
    () => {
      for (const file of files) {
        fs.writeFileSync(path.join(cwd, file), "export row\n".repeat(150));
      }
    },
    {
      database_index: database,
      project_document: project,
      documents: [guide],
      backend_verification: null,
    },
  );
  const request = claimReview();
  const brief = runKernel(cwd, "brief", [], request);
  assert.equal(brief.status, 0, brief.stderr);
  assert.ok(Buffer.byteLength(brief.stdout) <= reviewBudget);
  assert.ok(brief.stdout.includes(files.map((file) => `- ${file}`).join("\n")));
  assert.match(brief.stdout, /# Repository rules/);
  assert.match(brief.stdout, /# Large generated patch/);
  assert.match(brief.stdout, /Follow the existing export format/);
  assert.equal(brief.stdout.match(/\[Patch elided:/g).length, files.length);
  assert.match(brief.stdout, /# Database/);
  assert.match(brief.stdout, /# Guide/);
  assert.doesNotMatch(brief.stdout, /# Design/);
  const digest = createHash("sha256").update(original).digest("hex");
  const copy = path.join(reviews, `code-1-document-${digest}.txt`);
  assert.ok(
    brief.stdout.includes(
      `Project document (${project}):\n[Document elided: ${original.length} bytes, SHA-256 ${digest}.]\n` +
        `Current read-only context copy: ${copy}\n`,
    ),
  );
  assert.deepEqual(fs.readFileSync(copy), original);
  const inode = fs.statSync(copy).ino;
  assert.equal(runKernel(cwd, "brief", [], request).stdout, brief.stdout);
  assert.equal(fs.statSync(copy).ino, inode);

  fs.appendFileSync(copy, "unexpected alteration\n");
  const conflict = runKernel(cwd, "brief", [], request);
  assert.equal(conflict.status, 1);
  assert.equal(conflict.stdout, "");
  assert.equal(JSON.parse(conflict.stderr).error, "CODE_REVIEW_DISPLAY_CONFLICT");
});

test("keeps instructions inline when the same file is a configured document", (t) => {
  const { cwd, git } = setupReviewRepository(t, "managed");
  const rules = path.join(cwd, "AGENTS.md");
  const text = "# Rules\n" + "Project rule.\n".repeat(10_000);
  fs.writeFileSync(rules, text);
  git("add", ".");
  git("commit", "-m", "test: shared instructions");
  const { reviews, scope, claimReview } = captureTestReview(
    cwd,
    "managed",
    () => fs.writeFileSync(path.join(cwd, "small.txt"), "small change\n"),
    {
      database_index: null,
      project_document: rules,
      documents: [],
      backend_verification: null,
    },
  );
  const request = claimReview();
  const brief = runKernel(cwd, "brief", [], request);
  assert.equal(brief.status, 0, brief.stderr);
  assert.ok(Buffer.byteLength(brief.stdout) <= reviewBudget);
  assert.ok(
    brief.stdout.includes(`Repository instructions (${rules}):\n---\n${text}---`),
  );
  assert.ok(
    brief.stdout.includes(`Project document (${rules}):\n[Document elided:`),
  );
  assert.ok(
    brief.stdout.includes(fs.readFileSync(scope.patch_path, "utf8").trim()),
  );
  assert.doesNotMatch(brief.stdout, /Read-only review display/);

  const before = fs.readdirSync(reviews);
  fs.appendFileSync(rules, text);
  const overflow = runKernel(cwd, "brief", [], request);
  assert.equal(overflow.status, 1);
  assert.equal(overflow.stdout, "");
  const diagnostic = JSON.parse(overflow.stderr);
  assert.equal(diagnostic.error, "CODE_REVIEW_BRIEF_TOO_LARGE");
  assert.match(
    diagnostic.message,
    /omit optional test_evidence.*approval to split the work/,
  );
  assert.deepEqual(fs.readdirSync(reviews), before);
});

test("bounds a retried Managed CLI brief while retaining colored patch and submodule evidence", (t) => {
  const { options, reviews, scope, git, claimReview } = setupLargeReview(
    t,
    "managed",
  );
  const { cwd, taskId } = options;
  const originalPatch = fs.readFileSync(scope.patch_path, "utf8");
  const originalFiles = fs.readFileSync(scope.changed_files_path);
  const originalRefs = [scope.base_ref, scope.final_ref].map((ref) =>
    git("rev-parse", ref),
  );
  const submoduleBoundary = originalPatch.search(
    /^(?:\x1b\[[0-9;]*m)*Submodule z-submodule /m,
  );
  assert.ok(
    submoduleBoundary > 4_500_000,
    "the real-size patch ends in a headerless submodule log",
  );
  const generatedBoundary = originalPatch.search(
    /^(?:\x1b\[[0-9;]*m)*diff --git a\/generated\.json /m,
  );
  assert.ok(generatedBoundary > 0 && generatedBoundary < submoduleBoundary);
  const generated = originalPatch.slice(generatedBoundary, submoduleBoundary);
  assert.match(generated, /^\x1b\[[0-9;]*mdiff --git /);

  const previous = claimReview();
  recordReviewProviderResult({
    ...options,
    kind: "code",
    ordinal: previous.ordinal,
    attemptId: previous.attempt_id,
    fence: previous.attempt_fence,
    failure: {
      errorCode: "input_too_large",
      message: "Pre-upgrade provider input limit",
    },
  });
  const request = claimReview();
  const initial = readTask(options).state;
  const overflow = runKernel(cwd, "brief", [], {
    ...request,
    test_evidence: "界".repeat(90_000),
  });
  assert.equal(overflow.status, 1);
  assert.equal(overflow.stdout, "");
  const diagnostic = JSON.parse(overflow.stderr);
  assert.equal(diagnostic.error, "CODE_REVIEW_BRIEF_TOO_LARGE");
  assert.equal(diagnostic.details.budget_bytes, reviewBudget);
  assert.ok(diagnostic.details.measured_bytes > 270_000);
  assert.match(
    diagnostic.message,
    /omit optional test_evidence and rebuild the same ordinal/,
  );
  assert.equal(
    fs.readdirSync(reviews).some((name) => name.includes("-display-")),
    false,
  );

  const cancellation = {
    attempt_id: request.attempt_id,
    attempt_fence: request.attempt_fence,
    reason: diagnostic.error,
    confirmed_not_launched: true,
  };
  const stale = runKernel(cwd, "cancel-attempt", ["--id", taskId], {
    ...cancellation,
    attempt_fence: request.attempt_fence - 1,
  });
  assert.equal(JSON.parse(stale.stderr).error, "ATTEMPT_CONFLICT");
  const release = runKernel(cwd, "cancel-attempt", ["--id", taskId], cancellation);
  assert.equal(release.status, 0, release.stderr);
  const released = readTask(options).state;
  assert.equal(released.attempts.active, null);
  assert.deepEqual(released.reviews, initial.reviews);
  const resume = deriveTaskResume(options).directive;
  assert.equal(resume.ordinal, 1);
  assert.equal(resume.action, "invoke_consumed_review");

  const retry = claimReview();
  const brief = runKernel(cwd, "brief", [], retry);
  assert.equal(brief.status, 0, brief.stderr);
  assert.match(
    brief.stdout,
    /Changed files in review scope:\n- basic\.cjs\n- generated\.json\n- z-submodule/,
  );
  assert.ok(brief.stdout.includes(originalPatch.slice(0, generatedBoundary)));
  assert.match(brief.stdout, /caf\uFFFD/);
  assert.ok(brief.stdout.includes(originalPatch.slice(submoduleBoundary)));
  assert.ok(brief.stdout.includes("updated gitlink"));
  const display = assertElidedPatch(brief.stdout, generated);
  assert.ok(display.startsWith(`${reviews}${path.sep}`));
  assert.equal(runKernel(cwd, "brief", [], retry).stdout, brief.stdout);
  assert.equal(fs.readFileSync(scope.patch_path, "utf8"), originalPatch);
  assert.deepEqual(fs.readFileSync(scope.changed_files_path), originalFiles);
  assert.deepEqual(
    [scope.base_ref, scope.final_ref].map((ref) => git("rev-parse", ref)),
    originalRefs,
  );
  assert.deepEqual(readTask(options).state.reviews, initial.reviews);
});

test("bounds the Direct CLI brief from frozen trees with literal changed paths", (t) => {
  const { options, scope, git, ordinaryPath, claimReview } = setupLargeReview(
    t,
    "direct",
  );
  const original = git(
    "diff",
    "--binary",
    scope.base_tree,
    scope.final_tree,
    "--",
    "generated.json",
  );
  fs.writeFileSync(path.join(options.cwd, ordinaryPath), "module.exports = 3;\n");
  const request = claimReview();
  const brief = runKernel(options.cwd, "brief", [], request);
  assert.equal(brief.status, 0, brief.stderr);
  assert.ok(
    brief.stdout.includes(
      `Changed files in review scope:\n- ${ordinaryPath}\n- generated.json`,
    ),
  );
  assert.match(brief.stdout, /\+module.exports = 2;/);
  assert.doesNotMatch(brief.stdout, /module.exports = 3;/);
  const display = assertElidedPatch(brief.stdout, original);

  const evidencePrefix = "\n\nFocused test evidence:\n";
  const boundary = runKernel(options.cwd, "brief", [], {
    ...request,
    test_evidence: "x".repeat(
      reviewBudget -
        Buffer.byteLength(brief.stdout) -
        Buffer.byteLength(evidencePrefix),
    ),
  });
  assert.equal(boundary.status, 0, boundary.stderr);
  assert.equal(Buffer.byteLength(boundary.stdout), reviewBudget);

  fs.appendFileSync(display, "unexpected alteration\n");
  const conflicting = runKernel(options.cwd, "brief", [], request);
  assert.equal(conflicting.stdout, "");
  assert.equal(
    JSON.parse(conflicting.stderr).error,
    "CODE_REVIEW_DISPLAY_CONFLICT",
  );
});

test("finishes Direct verification after cancelling an oversized unlaunched review", (t) => {
  const { options, scope, ordinaryPath, claimReview } = setupLargeReview(
    t,
    "direct",
  );
  const { cwd, taskId } = options;
  const { directory } = readTask(options);
  fs.appendFileSync(
    path.join(directory, "task.md"),
    `\n${"界".repeat(90_000)}\n`,
  );

  const request = claimReview();
  const originalReviews = readTask(options).state.reviews;
  const brief = runKernel(cwd, "brief", [], request);
  assert.equal(brief.status, 1);
  assert.equal(brief.stdout, "");
  const diagnostic = JSON.parse(brief.stderr);
  assert.equal(diagnostic.error, "CODE_REVIEW_BRIEF_TOO_LARGE");
  assert.match(diagnostic.message, /continue verification without it/);

  const cancelled = runKernel(cwd, "cancel-attempt", ["--id", taskId], {
    attempt_id: request.attempt_id,
    attempt_fence: request.attempt_fence,
    reason: diagnostic.error,
    confirmed_not_launched: true,
  });
  assert.equal(cancelled.status, 0, cancelled.stderr);

  const checkId = "ordinary-change";
  beginVerification({
    ...options,
    checks: [
      {
        id: checkId,
        command: [
          process.execPath,
          "-e",
          "if (require(process.argv[1]) !== 2) process.exit(1)",
          path.join(cwd, ordinaryPath),
        ],
        protects: "The updated ordinary module exports its new value.",
      },
    ],
  });
  runVerificationCheck({ ...options, checkId });
  fs.writeFileSync(
    path.join(directory, "result.md"),
    "# Result\n\nVerified the ordinary module exports its new value.\n",
  );
  const { state } = finishVerification(options);
  assert.equal(state.status, "ready");
  assert.equal(state.attempts.active, null);
  assert.equal(state.direct_review.status, "provider_unavailable");
  assert.equal(state.direct_review.provider_result, null);
  assert.deepEqual(state.direct_review.provider_failures, []);
  assert.deepEqual(state.direct_review.scope, scope);
  assert.deepEqual(state.reviews, originalReviews);
});

describe("vNext fresh context packs", () => {
  let root;
  let reviewAttempt;
  let projectContext;
  let backend;
  let backendCommit;
  let executionBrief;
  let planningBrief;
  let planReviewBrief;
  const patternPlan = [
    "# Plan",
    "Unrelated approach sentinel.",
    "## Project pattern evidence",
    "Follow project.md and src/options.cjs, called by src/screen.cjs.",
    "### Justified deviation",
    "Keep retry state for the documented save transaction.",
    "```md",
    "## Example inside a fence",
    "```",
    "Nested evidence retained.",
    "## Verification",
    "Unrelated verification sentinel.",
  ].join("\n");

  function git(...args) {
    const result = spawnSync("git", ["-C", root, ...args], {
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "do-vnext-context-"));
    backend = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "do-vnext-backend-")),
    );
    for (const args of [
      ["init", "-b", "main"],
      ["config", "user.name", "Test User"],
      ["config", "user.email", "test@example.com"],
    ]) {
      const result = spawnSync("git", ["-C", backend, ...args], {
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
    }
    fs.writeFileSync(path.join(backend, "api.txt"), "contract\n");
    spawnSync("git", ["-C", backend, "add", "."]);
    const backendCommitResult = spawnSync(
      "git",
      ["-C", backend, "commit", "-m", "test: backend"],
      { encoding: "utf8" },
    );
    assert.equal(backendCommitResult.status, 0, backendCommitResult.stderr);
    backendCommit = spawnSync("git", ["-C", backend, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).stdout.trim();
    spawnSync("git", ["-C", backend, "remote", "add", "origin", backend]);
    spawnSync("git", [
      "-C",
      backend,
      "update-ref",
      "refs/remotes/origin/main",
      backendCommit,
    ]);
    fs.writeFileSync(path.join(root, "AGENTS.md"), "# Project rules\n", "utf8");
    fs.writeFileSync(
      path.join(root, "project.md"),
      "# Project context\n\nUse verified contracts.\n",
      "utf8",
    );
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(
      path.join(root, "src", "example.cjs"),
      "module.exports = 1;\n",
      "utf8",
    );
    git("init", "-b", "main");
    git("config", "user.name", "Test User");
    git("config", "user.email", "test@example.com");
    git("add", ".");
    git("commit", "-m", "test: baseline");
    projectContext = {
      status: "configured",
      database_index: null,
      project_document: fs.realpathSync(path.join(root, "project.md")),
      documents: [],
      contract_sources: [],
      backend_verification: {
        protocol: "git-fetch+gh-open-prs-v1",
        repository: backend,
        remote: "origin",
        main_branch: "main",
      },
    };
    const workspace = captureWorkspaceBaseline({
      cwd: root,
      taskId: "fresh-review",
    });
    createTask({
      cwd: root,
      taskId: "fresh-review",
      title: "Fresh review",
      goal: "Review only bounded task context.",
      mode: "managed",
      workspace,
      projectContext,
    });
    const planningAttempt = claimAttempt({
      cwd: root,
      taskId: "fresh-review",
      role: "planning",
      provider: "codex",
      access: "write",
    }).attempt;
    fs.writeFileSync(
      path.join(root, ".do/tasks/fresh-review/plan.md"),
      patternPlan,
    );
    planningBrief = buildContextPack({
      cwd: root,
      request: {
        role: "planning",
        task_id: "fresh-review",
        attempt_id: planningAttempt.id,
        attempt_fence: planningAttempt.fence,
      },
    });
    completeAttempt({
      cwd: root,
      taskId: "fresh-review",
      attemptId: planningAttempt.id,
      fence: planningAttempt.fence,
    });
    consumeReview({ cwd: root, taskId: "fresh-review", kind: "plan" });
    const planAttempt = claimAttempt({
      cwd: root,
      taskId: "fresh-review",
      role: "plan_review",
      provider: "claude",
      access: "read",
    }).attempt;
    planReviewBrief = buildContextPack({
      cwd: root,
      request: {
        role: "plan_review",
        task_id: "fresh-review",
        attempt_id: planAttempt.id,
        attempt_fence: planAttempt.fence,
        ordinal: 1,
      },
    });
    recordReviewProviderResult({
      cwd: root,
      taskId: "fresh-review",
      kind: "plan",
      ordinal: 1,
      attemptId: planAttempt.id,
      fence: planAttempt.fence,
      response: JSON.stringify({ verdict: "pass", findings: [] }),
    });
    recordReviewAdjudication({
      cwd: root,
      taskId: "fresh-review",
      kind: "plan",
      ordinal: 1,
      inputScope: "current plan",
      blockers: [],
    });
    transitionTask({
      cwd: root,
      taskId: "fresh-review",
      expectedStatus: "scoped",
      nextStatus: "planned",
    });
    transitionTask({
      cwd: root,
      taskId: "fresh-review",
      expectedStatus: "planned",
      nextStatus: "executing",
    });
    const executionAttempt = claimAttempt({
      cwd: root,
      taskId: "fresh-review",
      role: "execution",
      provider: "codex",
      access: "write",
    }).attempt;
    executionBrief = buildContextPack({
      cwd: root,
      request: {
        role: "execution",
        task_id: "fresh-review",
        attempt_id: executionAttempt.id,
        attempt_fence: executionAttempt.fence,
      },
    });
    completeAttempt({
      cwd: root,
      taskId: "fresh-review",
      attemptId: executionAttempt.id,
      fence: executionAttempt.fence,
    });
    fs.writeFileSync(
      path.join(root, "src", "example.cjs"),
      "module.exports = 2;\n",
      "utf8",
    );
    transitionTask({
      cwd: root,
      taskId: "fresh-review",
      expectedStatus: "executing",
      nextStatus: "verifying",
    });
    consumeReview({ cwd: root, taskId: "fresh-review", kind: "code" });
    captureReviewScope({ cwd: root, taskId: "fresh-review" });
    reviewAttempt = claimAttempt({
      cwd: root,
      taskId: "fresh-review",
      role: "code_review",
      provider: "claude",
      access: "read",
    }).attempt;
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(backend, { recursive: true, force: true });
  });

  test("builds a role-specific brief from canonical files", () => {
    const brief = buildContextPack({
      cwd: root,
      request: {
        role: "code_review",
        task_id: "fresh-review",
        attempt_id: reviewAttempt.id,
        attempt_fence: reviewAttempt.fence,
        ordinal: 1,
        test_evidence: "focused test passed",
      },
    });

    assert.match(brief, /complete task context/);
    assert.match(brief, /Revision epoch: 1 \(legacy\)/);
    assert.match(brief, /src\/example\.cjs/);
    assert.match(brief, /focused test passed/);
    assert.match(brief, /Scoped review diff/);
    assert.match(brief, /diff --git a\/src\/example\.cjs/);
    assert.match(brief, /Project context/);
    assert.match(brief, /# Project rules/);
    assert.match(brief, /Tests are risk-based/);
    assert.match(executionBrief, /observed defects.*changed runtime contracts/);
    assert.match(
      executionBrief,
      /reuse existing coverage.*otherwise add a small distinct regression check/,
    );
    for (const authorBrief of [planningBrief, executionBrief]) {
      assert.match(
        authorBrief,
        /verified reuse and the smallest sufficient solution/,
      );
    }
    for (const reviewerBrief of [planReviewBrief, brief]) {
      assert.match(
        reviewerBrief,
        /Reproducibility alone creates no requirement/,
      );
      assert.match(reviewerBrief, /violations need no production incident/);
    }
    assert.match(brief, /Default to no reviewer-proposed extra test unless/);
    assert.match(brief, /Return JSON only/);
    assert.match(brief, /failure_kind/);
    assert.match(
      brief,
      /proposed_severity must be exactly blocking or advisory/,
    );
    assert.match(brief, /Every finding must contain exactly these keys/);
    assert.match(
      planReviewBrief,
      /proposed_severity must be exactly blocking or advisory/,
    );
    assert.match(
      planReviewBrief,
      /Every finding must contain exactly these keys: proposed_severity, failure_kind, acceptance_criterion/,
    );
    assert.doesNotMatch(brief, /Canonical current plan/);
    for (const context of [executionBrief, planReviewBrief, brief]) {
      assert.match(context, /src\/options\.cjs, called by src\/screen\.cjs/);
      assert.match(context, /Keep retry state/);
      assert.match(context, /Nested evidence retained/);
    }
    assert.match(brief, /fresh-review\/plan\.md/);
    assert.doesNotMatch(brief, /Unrelated (approach|verification) sentinel/);
  });

  test("delivers proportional review guidance to Direct consumers without repository instructions", () => {
    fs.unlinkSync(path.join(root, "AGENTS.md"));
    const taskId = "direct-proportion";
    createTask({
      cwd: root,
      taskId,
      title: "Direct consumer",
      goal: "Update the displayed value.",
      mode: "direct",
      workspace: captureWorkspaceBaseline({ cwd: root, taskId }),
    });
    transitionTask({
      cwd: root,
      taskId,
      expectedStatus: "scoped",
      nextStatus: "executing",
    });
    fs.writeFileSync(
      path.join(root, "src/example.cjs"),
      "module.exports = 3;\n",
    );
    transitionTask({
      cwd: root,
      taskId,
      expectedStatus: "executing",
      nextStatus: "verifying",
    });
    beginDirectReview({ cwd: root, taskId });
    const attempt = claimAttempt({
      cwd: root,
      taskId,
      role: "code_review",
      provider: "claude",
      access: "read",
    }).attempt;
    const brief = buildContextPack({
      cwd: root,
      request: {
        role: "code_review",
        task_id: taskId,
        attempt_id: attempt.id,
        attempt_fence: attempt.fence,
        ordinal: 1,
      },
    });
    assert.match(brief, /Repository instructions: none found/);
    assert.match(brief, /Reproducibility alone creates no requirement/);
    assert.match(brief, /Default to no reviewer-proposed extra test unless/);
    assert.match(brief, /violations need no production incident/);
  });

  test("reports unavailable evidence in an older plan without failing the review", () => {
    fs.writeFileSync(
      path.join(root, ".do/tasks/fresh-review/plan.md"),
      "# Plan\n\nImplement the approved export.\n",
    );
    const brief = buildContextPack({
      cwd: root,
      request: {
        role: "code_review",
        task_id: "fresh-review",
        attempt_id: reviewAttempt.id,
        attempt_fence: reviewAttempt.fence,
        ordinal: 1,
      },
    });
    assert.match(brief, /Pattern evidence unavailable/);
    assert.match(brief, /Scoped review diff/);
    assert.doesNotMatch(brief, /Implement the approved export/);
  });

  test("refuses substantive source context while a saved review needs format recovery", () => {
    recordReviewProviderResult({
      cwd: root,
      taskId: "fresh-review",
      kind: "code",
      ordinal: 1,
      attemptId: reviewAttempt.id,
      fence: reviewAttempt.fence,
      response: '{"verdict":"approved","findings":[],}',
    });
    const attempt = claimAttempt({
      cwd: root,
      taskId: "fresh-review",
      role: "code_review",
      provider: "claude",
      access: "read",
    }).attempt;
    assert.throws(
      () =>
        buildContextPack({
          cwd: root,
          request: {
            role: "code_review",
            task_id: "fresh-review",
            ordinal: 1,
            attempt_id: attempt.id,
            attempt_fence: attempt.fence,
          },
        }),
      { code: "REVIEW_FORMAT_RECOVERY_REQUIRED" },
    );
  });

  test("carries one bounded author final pass in all Managed write-role briefs", () => {
    assert.match(
      planningBrief,
      /^Role contract: .*Use # Plan as the first content line\./m,
    );
    assert.match(planningBrief, /exactly one bounded final pass/);
    assert.match(planningBrief, /reread task\.md and the final plan\.md/);
    assert.match(planningBrief, /missing or contradictory acceptance coverage/);
    assert.match(planningBrief, /return BLOCKED with the exact evidence gap/);

    assert.match(executionBrief, /exactly one bounded final pass/);
    assert.match(
      executionBrief,
      /final changes, meaningful check results, preserved unrelated edits, and declared deviations/,
    );
    assert.match(executionBrief, /rerun only affected checks/);

    const replanTaskId = "fresh-replan";
    createTask({
      cwd: root,
      taskId: replanTaskId,
      title: "Fresh replan",
      goal: "Keep replanning bounded.",
      mode: "managed",
      workspace: captureWorkspaceBaseline({ cwd: root, taskId: replanTaskId }),
      projectContext,
    });
    consumeReview({ cwd: root, taskId: replanTaskId, kind: "plan" });
    const replanReviewAttempt = claimAttempt({
      cwd: root,
      taskId: replanTaskId,
      role: "plan_review",
      provider: "claude",
      access: "read",
    }).attempt;
    recordReviewProviderResult({
      cwd: root,
      taskId: replanTaskId,
      kind: "plan",
      ordinal: 1,
      attemptId: replanReviewAttempt.id,
      fence: replanReviewAttempt.fence,
      response: JSON.stringify({
        verdict: "findings",
        findings: [
          {
            proposed_severity: "blocking",
            failure_kind: "acceptance",
            acceptance_criterion: "The plan covers the required failure path.",
            evidence: "The current plan omits that path.",
            reachable_state: "The planned failure input is provided.",
            observable_outcome: "No executable handling is planned.",
            correction: "Add the bounded failure-path step.",
          },
        ],
      }),
    });
    recordReviewAdjudication({
      cwd: root,
      taskId: replanTaskId,
      kind: "plan",
      ordinal: 1,
      inputScope: "current plan",
      blockers: ["Add the bounded failure-path step."],
    });
    beginCorrection({ cwd: root, taskId: replanTaskId, kind: "replan" });
    const replanAttempt = claimAttempt({
      cwd: root,
      taskId: replanTaskId,
      role: "replan",
      provider: "codex",
      access: "write",
    }).attempt;
    const replanBrief = buildContextPack({
      cwd: root,
      request: {
        role: "replan",
        task_id: replanTaskId,
        attempt_id: replanAttempt.id,
        attempt_fence: replanAttempt.fence,
      },
    });
    assert.match(
      replanBrief,
      /^Role contract: .*Use # Plan as the first content line\./m,
    );
    assert.match(replanBrief, /exactly one bounded final pass/);
    assert.match(
      replanBrief,
      /reconsider the original outcome within carried scope and budgets/,
    );
    assert.match(
      replanBrief,
      /final pass remains restricted to the carried blockers/,
    );

    const repairTaskId = "fresh-repair";
    createTask({
      cwd: root,
      taskId: repairTaskId,
      title: "Fresh repair",
      goal: "Keep repair bounded.",
      mode: "managed",
      workspace: captureWorkspaceBaseline({ cwd: root, taskId: repairTaskId }),
      projectContext,
    });
    consumeReview({ cwd: root, taskId: repairTaskId, kind: "plan" });
    const repairPlanReviewAttempt = claimAttempt({
      cwd: root,
      taskId: repairTaskId,
      role: "plan_review",
      provider: "claude",
      access: "read",
    }).attempt;
    recordReviewProviderResult({
      cwd: root,
      taskId: repairTaskId,
      kind: "plan",
      ordinal: 1,
      attemptId: repairPlanReviewAttempt.id,
      fence: repairPlanReviewAttempt.fence,
      response: JSON.stringify({ verdict: "pass", findings: [] }),
    });
    recordReviewAdjudication({
      cwd: root,
      taskId: repairTaskId,
      kind: "plan",
      ordinal: 1,
      inputScope: "current plan",
      blockers: [],
    });
    transitionTask({
      cwd: root,
      taskId: repairTaskId,
      expectedStatus: "scoped",
      nextStatus: "planned",
    });
    transitionTask({
      cwd: root,
      taskId: repairTaskId,
      expectedStatus: "planned",
      nextStatus: "executing",
    });
    fs.writeFileSync(
      path.join(root, "src", "repair-example.cjs"),
      "module.exports = 'broken';\n",
      "utf8",
    );
    transitionTask({
      cwd: root,
      taskId: repairTaskId,
      expectedStatus: "executing",
      nextStatus: "verifying",
    });
    consumeReview({ cwd: root, taskId: repairTaskId, kind: "code" });
    captureReviewScope({ cwd: root, taskId: repairTaskId });
    const repairReviewAttempt = claimAttempt({
      cwd: root,
      taskId: repairTaskId,
      role: "code_review",
      provider: "claude",
      access: "read",
    }).attempt;
    recordReviewProviderResult({
      cwd: root,
      taskId: repairTaskId,
      kind: "code",
      ordinal: 1,
      attemptId: repairReviewAttempt.id,
      fence: repairReviewAttempt.fence,
      response: JSON.stringify({
        verdict: "findings",
        findings: [
          {
            proposed_severity: "blocking",
            failure_kind: "wrong_product",
            location: "src/repair-example.cjs:1",
            acceptance_criterion: "The repaired export is correct.",
            evidence: "The changed export is 'broken'.",
            reachable_state: "The module is imported.",
            observable_outcome: "Consumers receive the wrong value.",
            correction: "Repair only the changed export.",
          },
        ],
      }),
    });
    recordReviewAdjudication({
      cwd: root,
      taskId: repairTaskId,
      kind: "code",
      ordinal: 1,
      inputScope: "captured code scope",
      blockers: ["Repair only the changed export."],
    });
    beginCorrection({ cwd: root, taskId: repairTaskId, kind: "repair" });
    captureRepairAnchor({ cwd: root, taskId: repairTaskId });
    const repairAttempt = claimAttempt({
      cwd: root,
      taskId: repairTaskId,
      role: "repair",
      provider: "codex",
      access: "write",
    }).attempt;
    fs.writeFileSync(
      path.join(root, ".do/tasks", repairTaskId, "plan.md"),
      patternPlan,
    );
    const repairBrief = buildContextPack({
      cwd: root,
      request: {
        role: "repair",
        task_id: repairTaskId,
        attempt_id: repairAttempt.id,
        attempt_fence: repairAttempt.fence,
      },
    });
    assert.match(repairBrief, /exactly one bounded final pass/);
    assert.match(repairBrief, /repair tests stay within carried blockers/);
    assert.match(
      repairBrief,
      /final pass remains restricted to the carried blockers/,
    );
    assert.match(repairBrief, /src\/options\.cjs, called by src\/screen\.cjs/);
    assert.match(repairBrief, /Keep retry state/);
    assert.doesNotMatch(
      repairBrief,
      /Unrelated (approach|verification) sentinel/,
    );
    fs.writeFileSync(
      path.join(root, "src/repair-example.cjs"),
      "module.exports = 'fixed';\n",
    );
    completeAttempt({
      cwd: root,
      taskId: repairTaskId,
      attemptId: repairAttempt.id,
      fence: repairAttempt.fence,
    });
    finishCorrection({ cwd: root, taskId: repairTaskId, kind: "repair" });
    consumeReview({ cwd: root, taskId: repairTaskId, kind: "code" });
    captureReviewScope({ cwd: root, taskId: repairTaskId });
    const correctionAttempt = claimAttempt({
      cwd: root,
      taskId: repairTaskId,
      role: "code_review",
      provider: "claude",
      access: "read",
    }).attempt;
    const correctionBrief = buildContextPack({
      cwd: root,
      request: {
        role: "code_review",
        task_id: repairTaskId,
        attempt_id: correctionAttempt.id,
        attempt_fence: correctionAttempt.fence,
        ordinal: 2,
      },
    });
    assert.match(
      correctionBrief,
      /src\/options\.cjs, called by src\/screen\.cjs/,
    );
    assert.match(correctionBrief, /-module.exports = 'broken'/);
    assert.match(correctionBrief, /\+module.exports = 'fixed'/);
    assert.doesNotMatch(
      correctionBrief,
      /diff --git a\/src\/example\.cjs|Unrelated (approach|verification) sentinel/,
    );

    for (const reviewerBrief of [
      planReviewBrief,
      buildContextPack({
        cwd: root,
        request: {
          role: "code_review",
          task_id: "fresh-review",
          attempt_id: reviewAttempt.id,
          attempt_fence: reviewAttempt.fence,
          ordinal: 1,
        },
      }),
    ]) {
      assert.doesNotMatch(reviewerBrief, /bounded final pass|final-pass notes/);
    }
  });

  test("refuses a role brief for an unbound Managed task", () => {
    createTask({
      cwd: root,
      taskId: "unbound-brief",
      title: "Unbound brief",
      goal: "Do not cross the workspace boundary.",
      mode: "managed",
    });
    const attempt = claimAttempt({
      cwd: root,
      taskId: "unbound-brief",
      role: "planning",
      provider: "codex",
      access: "write",
    }).attempt;
    assert.throws(
      () =>
        buildContextPack({
          cwd: root,
          request: {
            role: "planning",
            task_id: "unbound-brief",
            attempt_id: attempt.id,
            attempt_fence: attempt.fence,
          },
        }),
      (error) => error.code === "WORKSPACE_ADOPTION_REQUIRED",
    );
  });

  test("follows repository instruction pointers but preserves strict project-context identity", () => {
    fs.symlinkSync("AGENTS.md", path.join(root, "CLAUDE.md"));
    const request = {
      role: "code_review",
      task_id: "fresh-review",
      attempt_id: reviewAttempt.id,
      attempt_fence: reviewAttempt.fence,
      ordinal: 1,
    };
    const brief = buildContextPack({ cwd: root, request });
    assert.match(brief, /Repository instructions \([^\n]+CLAUDE\.md\)/);
    assert.equal((brief.match(/# Project rules/g) || []).length, 2);

    const contextTarget = path.join(root, "project-target.md");
    fs.writeFileSync(contextTarget, "# Replacement context\n", "utf8");
    fs.unlinkSync(path.join(root, "project.md"));
    fs.symlinkSync("project-target.md", path.join(root, "project.md"));
    assert.throws(
      () => buildContextPack({ cwd: root, request }),
      (error) =>
        error.code === "PROJECT_CONTEXT_UNREADABLE" &&
        /non-symlinked/.test(error.message),
    );
  });

  test("uses only the persisted scope and exact consumed ordinal for code review", () => {
    assert.throws(
      () =>
        buildContextPack({
          cwd: root,
          request: {
            role: "code_review",
            task_id: "fresh-review",
            attempt_id: reviewAttempt.id,
            attempt_fence: reviewAttempt.fence,
            ordinal: 1,
            review_diff: "caller-authored diff",
          },
        }),
      (error) =>
        error instanceof VNextContextError &&
        error.code === "UNSAFE_CONTEXT_FIELD",
    );
    assert.throws(
      () =>
        buildContextPack({
          cwd: root,
          request: {
            role: "code_review",
            task_id: "fresh-review",
            attempt_id: reviewAttempt.id,
            attempt_fence: reviewAttempt.fence,
            ordinal: 2,
          },
        }),
      (error) => error.code === "INVALID_REVIEW_ORDINAL",
    );
  });

  test("fails closed when a persisted review scope artifact changes", () => {
    fs.appendFileSync(
      path.join(
        root,
        ".do",
        "tasks",
        "fresh-review",
        "reviews",
        "code-1.patch",
      ),
      "tampered\n",
    );

    assert.throws(
      () =>
        buildContextPack({
          cwd: root,
          request: {
            role: "code_review",
            task_id: "fresh-review",
            attempt_id: reviewAttempt.id,
            attempt_fence: reviewAttempt.fence,
            ordinal: 1,
          },
        }),
      (error) => error.code === "REVIEW_SCOPE_INVALID",
    );
  });

  test("admits backend absence evidence only for the exact active attempt", () => {
    const request = {
      role: "code_review",
      task_id: "fresh-review",
      attempt_id: reviewAttempt.id,
      attempt_fence: reviewAttempt.fence,
      ordinal: 1,
      requires_backend_evidence: true,
    };
    assert.throws(
      () => buildContextPack({ cwd: root, request }),
      (error) => error.code === "BACKEND_EVIDENCE_REQUIRED",
    );

    fs.writeFileSync(path.join(backend, "api.txt"), "current contract\n");
    spawnSync("git", ["-C", backend, "add", "api.txt"]);
    const advanced = spawnSync(
      "git",
      ["-C", backend, "commit", "-m", "test: current backend"],
      { encoding: "utf8" },
    );
    assert.equal(advanced.status, 0, advanced.stderr);
    const currentBackendCommit = spawnSync(
      "git",
      ["-C", backend, "rev-parse", "HEAD"],
      { encoding: "utf8" },
    ).stdout.trim();
    spawnSync("git", [
      "-C",
      backend,
      "update-ref",
      "refs/remotes/origin/main",
      backendCommit,
    ]);

    const recorded = recordBackendEvidence({
      cwd: root,
      taskId: "fresh-review",
      attemptId: reviewAttempt.id,
      fence: reviewAttempt.fence,
      role: "code_review",
      repository: backend,
      protocol: "git-fetch+gh-open-prs-v1",
      queryOpenPrs: () => [
        JSON.stringify({
          number: 42,
          url: "https://example.test/pull/42",
          base_ref: "main",
          head_ref: "feature/api",
          head_commit: "a".repeat(40),
        }),
      ],
    });
    assert.equal(recorded.evidence.main_commit, currentBackendCommit);
    assert.notEqual(recorded.evidence.main_commit, backendCommit);
    assert.equal(
      recorded.evidence.main_checked_at,
      recorded.evidence.recorded_at,
    );
    assert.equal(
      recorded.evidence.prs_checked_at,
      recorded.evidence.recorded_at,
    );
    assert.match(recorded.evidence.relevant_prs[0], /pull\/42/);

    const brief = buildContextPack({ cwd: root, request });
    assert.match(brief, /Attempt-scoped backend absence evidence/);
    assert.match(brief, new RegExp(currentBackendCommit));
    assert.match(
      brief,
      /Generated frontend types may prove backend presence, never absence/,
    );
  });

  test("fails closed when current open-PR evidence cannot be proven", () => {
    assert.throws(
      () =>
        recordBackendEvidence({
          cwd: root,
          taskId: "fresh-review",
          attemptId: reviewAttempt.id,
          fence: reviewAttempt.fence,
          role: "code_review",
          repository: backend,
          protocol: "git-fetch+gh-open-prs-v1",
          queryOpenPrs: () => {
            throw new Error("authoritative PR source unavailable");
          },
        }),
      (error) =>
        error.code === "BACKEND_OPEN_PRS_UNPROVEN" &&
        error.details.outcome === "failed" &&
        error.details.timeout_ms === 30_000,
    );
  });

  test("bounds and suppresses prompts for the complete paginated open-PR query", () => {
    let invocation;
    const recorded = recordBackendEvidence({
      cwd: root,
      taskId: "fresh-review",
      attemptId: reviewAttempt.id,
      fence: reviewAttempt.fence,
      role: "code_review",
      repository: backend,
      protocol: "git-fetch+gh-open-prs-v1",
      spawnGh: (command, args, options) => {
        invocation = { command, args, options };
        return {
          status: 0,
          stdout: JSON.stringify([
            [
              {
                number: 41,
                html_url: "https://example.test/pull/41",
                base: { ref: "main" },
                head: { ref: "feature/one", sha: "a".repeat(40) },
              },
            ],
            [
              {
                number: 42,
                html_url: "https://example.test/pull/42",
                base: { ref: "main" },
                head: { ref: "feature/two", sha: "b".repeat(40) },
              },
            ],
          ]),
        };
      },
    });

    assert.equal(recorded.evidence.relevant_prs.length, 2);
    assert.match(recorded.evidence.relevant_prs[0], /pull\/41/);
    assert.match(recorded.evidence.relevant_prs[1], /pull\/42/);
    assert.equal(invocation.command, "gh");
    assert.deepEqual(invocation.args, [
      "api",
      "--paginate",
      "--slurp",
      "repos/{owner}/{repo}/pulls?state=open&per_page=100",
    ]);
    assert.equal(invocation.options.cwd, backend);
    assert.equal(invocation.options.timeout, 30_000);
    assert.equal(invocation.options.killSignal, "SIGKILL");
    assert.equal(invocation.options.input, "");
    assert.equal(invocation.options.env.GH_PROMPT_DISABLED, "1");
    assert.equal(invocation.options.env.GH_PAGER, "");
    assert.equal(invocation.options.env.PAGER, "");
    assert.equal(invocation.options.env.NO_COLOR, "1");
  });

  test("types open-PR query timeouts separately from other failures", () => {
    const failures = [
      {
        result: {
          status: 0,
          error: Object.assign(new Error("query timed out"), {
            code: "ETIMEDOUT",
          }),
        },
        outcome: "timed_out",
      },
      {
        result: {
          status: 1,
          stderr: "authentication failed",
        },
        outcome: "failed",
      },
    ];

    for (const failure of failures) {
      assert.throws(
        () =>
          recordBackendEvidence({
            cwd: root,
            taskId: "fresh-review",
            attemptId: reviewAttempt.id,
            fence: reviewAttempt.fence,
            role: "code_review",
            repository: backend,
            protocol: "git-fetch+gh-open-prs-v1",
            spawnGh: () => failure.result,
          }),
        (error) =>
          error.code === "BACKEND_OPEN_PRS_UNPROVEN" &&
          error.details.outcome === failure.outcome &&
          error.details.timeout_ms === 30_000 &&
          error.details.status === failure.result.status,
      );
    }
  });

  test("bounds backend fetches, disables prompts, and types fetch failures", () => {
    const failures = [
      {
        result: {
          status: null,
          error: Object.assign(new Error("fetch timed out"), {
            code: "ETIMEDOUT",
          }),
        },
        outcome: "timed_out",
      },
      {
        result: {
          status: 128,
          stderr: "fatal: authentication failed",
        },
        outcome: "failed",
      },
    ];

    for (const failure of failures) {
      let invocation;
      assert.throws(
        () =>
          recordBackendEvidence({
            cwd: root,
            taskId: "fresh-review",
            attemptId: reviewAttempt.id,
            fence: reviewAttempt.fence,
            role: "code_review",
            repository: backend,
            protocol: "git-fetch+gh-open-prs-v1",
            spawnGit: (command, args, options) => {
              invocation = { command, args, options };
              return failure.result;
            },
          }),
        (error) =>
          error.code === "BACKEND_REMOTE_MAIN_UNPROVEN" &&
          error.details.outcome === failure.outcome &&
          error.details.timeout_ms === 30_000,
      );

      assert.equal(invocation.command, "git");
      assert.deepEqual(invocation.args.slice(0, 5), [
        "-C",
        backend,
        "-c",
        "credential.interactive=never",
        "fetch",
      ]);
      assert.equal(invocation.options.timeout, 30_000);
      assert.equal(invocation.options.killSignal, "SIGKILL");
      assert.equal(invocation.options.input, "");
      assert.equal(invocation.options.env.GIT_TERMINAL_PROMPT, "0");
      assert.equal(invocation.options.env.GIT_ASKPASS, "");
      assert.equal(invocation.options.env.GCM_INTERACTIVE, "Never");
      assert.equal(invocation.options.env.SSH_ASKPASS, "");
      assert.equal(invocation.options.env.SSH_ASKPASS_REQUIRE, "never");
    }
  });

  test("rejects parent transcript fields instead of leaking inherited context", () => {
    assert.throws(
      () =>
        buildContextPack({
          cwd: root,
          request: {
            role: "planning",
            task_id: "fresh-review",
            parent_transcript: "sentinel-only-known-to-parent",
          },
        }),
      (error) =>
        error instanceof VNextContextError &&
        error.code === "UNSAFE_CONTEXT_FIELD" &&
        error.details.fields.includes("parent_transcript"),
    );
  });
});
