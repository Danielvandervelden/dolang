"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("node:child_process");
const { isDeepStrictEqual } = require("node:util");
const { isResultSummaryComplete } = require("./result-state.cjs");
const {
  MANAGED_REPAIR_INVALIDATION,
  persistTaskState,
  readCodeCorrectionEvidence,
  readTask,
  transitionTask,
  VNextTaskStateError,
  writeReviewArtifact,
} = require("./task-state.cjs");
const {
  changedFiles,
  snapshotVisibleTree,
  statusDigest,
  verifyApprovedReviewTree,
  verifyBaseRefreshReviewTree,
  verifyBoundWorkspace,
  verifyNoOpRepairTree,
} = require("./workspace.cjs");

const OUTPUT_LIMIT = 8_000;

function fail(code, message, details = {}) {
  throw new VNextTaskStateError(code, message, details);
}

function normalizeChecks(checks, cleanConsumer) {
  if (!Array.isArray(checks)) {
    fail("INVALID_VERIFICATION_CHECKS", "checks must be an array");
  }
  const normalized = checks.map((check) => {
    if (
      !check ||
      typeof check !== "object" ||
      Array.isArray(check) ||
      Object.keys(check).some(
        (key) =>
          !["id", "command", "protects", "distinct_justification"].includes(
            key,
          ),
      ) ||
      typeof check.id !== "string" ||
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(check.id) ||
      !Array.isArray(check.command) ||
      check.command.length === 0 ||
      check.command.length > 64 ||
      check.command.some(
        (value) => typeof value !== "string" || !value || value.includes("\0"),
      ) ||
      typeof check.protects !== "string" ||
      !check.protects.trim() ||
      (check.distinct_justification !== undefined &&
        (typeof check.distinct_justification !== "string" ||
          !check.distinct_justification.trim()))
    ) {
      fail(
        "INVALID_VERIFICATION_CHECKS",
        "Each check requires a kebab-case id, shell-free command, and protected behavior",
      );
    }
    return {
      id: check.id,
      command: [...check.command],
      protects: check.protects.trim(),
      distinct_justification: check.distinct_justification?.trim() || null,
    };
  });
  if (cleanConsumer) {
    normalized.push({
      id: "clean-consumer",
      command: [...cleanConsumer.command],
      protects: "the requested clean-consumer package/runtime contract",
      distinct_justification: null,
      workspace: cleanConsumer.workspace,
    });
  }
  if (new Set(normalized.map((check) => check.id)).size !== normalized.length) {
    fail(
      "DUPLICATE_VERIFICATION_CHECK",
      "Verification check ids must be unique",
    );
  }
  const claims = new Map();
  for (const check of normalized) {
    const prior = claims.get(check.protects);
    if (prior && !check.distinct_justification) {
      fail(
        "DUPLICATE_VERIFICATION_PROTECTION",
        `Checks ${prior} and ${check.id} protect the same behavior without a distinct justification`,
      );
    }
    claims.set(check.protects, check.id);
  }
  return normalized;
}

function sourceIdentity(task) {
  const binding = verifyBoundWorkspace(
    path.resolve(task.directory, "..", "..", ".."),
    task.state.workspace,
  );
  const tree = snapshotVisibleTree(binding.path, task.state.task_id);
  const digest = statusDigest(binding.path, task.state.task_id, tree);
  return { binding, tree, digest };
}

function assertCanFreeze(task) {
  if (task.state.status !== "verifying") {
    fail(
      "VERIFICATION_STATUS_CONFLICT",
      "Verification can begin only while the task is verifying",
    );
  }
  if (task.state.attempts.active || task.state.evidence_attempts.active) {
    fail(
      "ATTEMPT_ACTIVE",
      "Finish active attempts before freezing verification",
    );
  }
}

function assertRefreshReviewSettled(state) {
  const reviews = state.reviews;
  if (
    state.base_refreshes?.length &&
    (reviews.pending_adjudication ||
      reviews.correction ||
      reviews.unresolved_code_blockers.length ||
      reviews.code_review.used < reviews.minimum_adjudication.code)
  ) {
    fail(
      "BASE_REFRESH_REVIEW_REQUIRED",
      "Complete required post-refresh review or repair before verification",
    );
  }
}

function prepareVerification(task, options) {
  const checks = normalizeChecks(
    options.checks,
    task.state.verification.clean_consumer,
  );
  const source = sourceIdentity(task);
  verifyBaseRefreshReviewTree(source.binding, task.state, source.tree);
  const files = changedFiles(
    source.binding.path,
    task.state.workspace.baseline_tree,
    source.tree,
  );
  if (files.length > 0 && checks.length === 0) {
    fail(
      "EMPTY_CHANGED_SOURCE_VERIFICATION",
      "Changed source requires at least one relevant verification check",
      { changed_files: files },
    );
  }
  const epoch = {
    number: task.state.verification.epoch_counter + 1,
    id: crypto.randomUUID(),
    source_tree: source.tree,
    source_digest: source.digest,
    status: "active",
    checks,
    outcomes: {},
    changed_files: files,
    started_at: (options.now || (() => new Date().toISOString()))(),
    finished_at: null,
  };
  return { epoch, binding: source.binding };
}

function persistVerification(task, epoch, reviews = task.state.reviews) {
  const state = persistTaskState(task, {
    ...task.state,
    reviews,
    verification: {
      ...task.state.verification,
      compatibility_default: false,
      epoch_counter: epoch.number,
      candidates: epoch.checks,
      current: epoch,
      invalidated_reason: null,
    },
    updated_at: epoch.started_at,
  });
  return { directory: task.directory, verification: epoch, state };
}

function failedCheckIds(epoch) {
  return Object.entries(epoch.outcomes)
    .filter(([, outcome]) => outcome.status === "failed")
    .map(([id]) => id);
}

function beginVerification(options) {
  const task = readTask(options);
  assertCanFreeze(task);
  assertRefreshReviewSettled(task.state);
  const current = task.state.verification.current;
  if (
    task.state.mode === "managed" &&
    current &&
    failedCheckIds(current).length
  ) {
    fail(
      "MANAGED_VERIFICATION_RESTART_REQUIRED",
      "Use restart-verification for an explicit no-source-change decision, or record the verified failure and begin a real repair",
    );
  }
  const { epoch } = prepareVerification(task, options);
  if (task.state.mode === "managed" && current?.restart_evidence) {
    if (epoch.source_tree !== current.source_tree) {
      fail(
        "VERIFICATION_SOURCE_DRIFT",
        "Source changed after verification recovery; record the source correction and use real repair followed by code review",
      );
    }
    if (!isDeepStrictEqual(epoch.checks, current.checks)) {
      fail(
        "VERIFICATION_RESTART_CHECKS_MISMATCH",
        "Re-freezing recovered verification requires the same checks selected by the user decision",
      );
    }
    epoch.restart_evidence = current.restart_evidence;
  }
  return persistVerification(task, epoch);
}

function exactFields(value, fields) {
  return (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === fields.length &&
    fields.every((field) => Object.hasOwn(value, field))
  );
}

function uniqueMatches(values, pattern) {
  return (
    Array.isArray(values) &&
    new Set(values).size === values.length &&
    values.every(
      (value) => typeof value === "string" && value.match(pattern)?.[0] === value,
    )
  );
}

function sameSet(requested, actual) {
  const observed = new Set(actual);
  return (
    requested.length === actual.length &&
    requested.every((id) => observed.has(id))
  );
}

function validateRestartRequest(request) {
  const selected = request?.current_verification;
  const checkId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
  if (
    !exactFields(request, [
      "reason",
      "superseded_correction_digests",
      "current_verification",
      "checks",
    ]) ||
    typeof request.reason !== "string" ||
    !request.reason.trim() ||
    /[\0\r\n\u2028\u2029]/.test(request.reason) ||
    !uniqueMatches(request.superseded_correction_digests, /^[a-f0-9]{64}$/) ||
    (selected !== null &&
      (!exactFields(selected, [
        "verification_epoch_id",
        "failed_check_ids",
        "pending_check_ids",
      ]) ||
        typeof selected.verification_epoch_id !== "string" ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(
          selected.verification_epoch_id,
        ) ||
        !uniqueMatches(selected.failed_check_ids, checkId) ||
        !uniqueMatches(selected.pending_check_ids, checkId)))
  ) {
    fail(
      "INVALID_VERIFICATION_RESTART",
      "Provide a single-line user decision, unique correction SHA-256 digests, the exact current run UUID and failed and pending IDs (or null), and corrected checks",
    );
  }
}

function bindRestartRun(current, selected) {
  const live = current && {
    verification_epoch_id: current.id,
    failed_check_ids: failedCheckIds(current),
    pending_check_ids: current.checks
      .filter(({ id }) => !Object.hasOwn(current.outcomes, id))
      .map(({ id }) => id),
  };
  if (
    live === null
      ? selected !== null
      : !selected ||
        selected.verification_epoch_id !== live.verification_epoch_id ||
        !sameSet(selected.failed_check_ids, live.failed_check_ids) ||
        !sameSet(selected.pending_check_ids, live.pending_check_ids)
  ) {
    fail(
      "VERIFICATION_RESTART_RUN_MISMATCH",
      "The decision must name the exact current verification epoch and all failed and pending checks, or null if no run is live",
      { current_verification: live },
    );
  }
  return live;
}

function restartVerification(options) {
  const task = readTask(options);
  assertCanFreeze(task);
  const state = task.state;
  const reviews = state.reviews;
  const request = options.request;
  validateRestartRequest(request);
  const direct = state.mode === "direct";
  if (
    state.provider_blocker ||
    state.workflow_blocker ||
    (direct
      ? state.direct_review.status === "pending"
      : reviews.correction || reviews.unresolved_plan_blockers.length)
  ) {
    fail(
      "VERIFICATION_RESTART_NOT_AVAILABLE",
      direct
        ? "Finish the pending Direct review and resolve provider/workflow blockers before restart"
        : "Restart requires Managed verification without a live correction, unresolved plan blocker, or provider/workflow blocker",
    );
  }
  const current = state.verification.current;
  const live = bindRestartRun(current, request.current_verification);
  const approved = direct ? null : reviews.latest_approved_scope;
  const anchor = reviews.latest_repair_anchor;
  const pending = reviews.pending_adjudication;
  const used = reviews.code_review.used;
  const minimum = reviews.minimum_adjudication.code;
  const legacyRepair = !direct && used < minimum;
  const epochNumber = state.revision_epochs.current.number;
  if (direct) {
    if (!live?.failed_check_ids.length || live.pending_check_ids.length) {
      fail(
        "VERIFICATION_RESTART_NOT_AVAILABLE",
        "Direct restart requires a fully accounted current run with at least one failed check",
      );
    }
  } else if (
    legacyRepair
      ? minimum !== used + 1 ||
        !anchor ||
        anchor.ordinal !== reviews.repair.used ||
        anchor.epoch !== epochNumber ||
        !reviews.unresolved_code_blockers.length ||
        (!current &&
          state.verification.invalidated_reason !==
            MANAGED_REPAIR_INVALIDATION) ||
        (pending &&
          (pending.kind !== "code" ||
            pending.ordinal !== minimum ||
            pending.scope !== undefined ||
            pending.provider_result !== null ||
            pending.provider_failures.length ||
            pending.format_recovery !== undefined ||
            pending.raw_response_provenance !== undefined))
      : pending || !live?.failed_check_ids.length
  ) {
    fail(
      "VERIFICATION_RESTART_NOT_AVAILABLE",
      "Restart requires a failed run after review, or a finished no-op repair with carried evidence and no review activity beyond its optional unused reservation",
    );
  } else if (
    !approved ||
    approved.ordinal !== used ||
    approved.epoch !== epochNumber
  ) {
    fail(
      "VERIFICATION_RESTART_SOURCE_UNPROVEN",
      "Restart requires an approved scope from the latest adjudicated code review in this revision epoch; resolve code review first",
    );
  }
  if (
    !fs.lstatSync(path.join(task.directory, "reviews"), {
      throwIfNoEntry: false,
    })?.isDirectory()
  ) {
    fail(
      "INVALID_VERIFICATION_ARTIFACT",
      "Verification reviews must be a real directory",
    );
  }
  const corrections = direct
    ? []
    : reviews.unresolved_code_blockers.map((blocker) =>
        readCodeCorrectionEvidence(task, blocker),
      );
  if (
    !sameSet(
      request.superseded_correction_digests,
      corrections.map(({ sha256 }) => sha256),
    )
  ) {
    fail(
      "VERIFICATION_RESTART_CORRECTION_MISMATCH",
      direct
        ? "Direct restart requires an empty superseded_correction_digests list"
        : "The user decision must name every carried verification-related correction digest exactly",
    );
  }
  const { epoch, binding } = prepareVerification(task, {
    ...options,
    checks: request.checks,
  });
  const proofError = "VERIFICATION_RESTART_SOURCE_UNPROVEN";
  if (
    (!direct &&
      epoch.source_tree !==
        verifyApprovedReviewTree(binding, state, proofError)) ||
    (current && epoch.source_tree !== current.source_tree) ||
    (legacyRepair &&
      epoch.source_tree !==
        verifyNoOpRepairTree(binding, task, minimum, proofError))
  ) {
    fail(
      proofError,
      direct
        ? "Source differs from the failed Direct run. Return to execution for source corrections and begin fresh verification."
        : "Source differs from the approved review, the current verification run, or the required repair anchor; use real repair and code review for changed source",
    );
  }
  const evidence = {
    task_id: state.task_id,
    revision_epoch: epochNumber,
    reason: request.reason.trim(),
    superseded_corrections: corrections,
    superseded_verification: current,
    pending_check_ids: live?.pending_check_ids ?? [],
    approved_scope: approved,
    ...(legacyRepair && {
      repair_anchor: anchor,
      retired_reservation: pending,
      prior_minimum_code_adjudication: minimum,
    }),
    new_verification_epoch_id: epoch.id,
    new_verification_checks: epoch.checks,
    recorded_at: epoch.started_at,
  };
  const content = `${JSON.stringify(evidence, null, 2)}\n`;
  const digest = crypto.createHash("sha256").update(content).digest("hex");
  epoch.restart_evidence = `reviews/verification-restart-${digest}.json`;
  const artifact = path.join(task.directory, epoch.restart_evidence);
  writeReviewArtifact(artifact, content);
  const restarted = persistVerification(task, epoch, {
    ...reviews,
    ...(!direct && { unresolved_code_blockers: [] }),
    ...(legacyRepair && {
      pending_adjudication: null,
      minimum_adjudication: { ...reviews.minimum_adjudication, code: used },
    }),
  });
  return { ...restarted, artifact };
}

function currentCheck(task, checkId) {
  const epoch = task.state.verification.current;
  if (!epoch || epoch.status !== "active") {
    fail("VERIFICATION_NOT_ACTIVE", "Begin a current verification epoch first");
  }
  const check = epoch.checks.find((candidate) => candidate.id === checkId);
  if (!check)
    fail(
      "UNKNOWN_VERIFICATION_CHECK",
      `Unknown verification check: ${checkId}`,
    );
  if (epoch.outcomes[checkId]) {
    fail(
      "VERIFICATION_CHECK_ACCOUNTED",
      `Verification check ${checkId} already has an outcome`,
    );
  }
  const source = sourceIdentity(task);
  if (
    source.tree !== epoch.source_tree ||
    source.digest !== epoch.source_digest
  ) {
    fail(
      "VERIFICATION_SOURCE_DRIFT",
      "Source changed after the verification epoch was frozen",
    );
  }
  return { epoch, check };
}

function readOutputArtifact(directory, relativePath) {
  const fd = fs.openSync(path.join(directory, relativePath), "r");
  try {
    const hash = crypto.createHash("sha256");
    const buffer = Buffer.alloc(64 * 1024);
    let byteLength = 0;
    let count;
    while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, count));
      byteLength += count;
    }
    const tailLength = Math.min(byteLength, OUTPUT_LIMIT * 4);
    const tail = Buffer.alloc(tailLength);
    let offset = 0;
    while (offset < tailLength) {
      const read = fs.readSync(
        fd,
        tail,
        offset,
        tailLength - offset,
        byteLength - tailLength + offset,
      );
      if (read === 0)
        throw new Error("Verification output changed while reading");
      offset += read;
    }
    return {
      descriptor: {
        path: relativePath,
        sha256: hash.digest("hex"),
        byte_length: byteLength,
      },
      text: tail.toString("utf8"),
      truncated: byteLength > tailLength,
    };
  } finally {
    fs.closeSync(fd);
  }
}

function outputExcerpt(stdout, stderr, error) {
  const sections = [
    { label: "stdout", ...stdout },
    { label: "stderr", ...stderr },
    { label: "error", text: error?.message || "", truncated: false },
  ].filter((section) => section.text);
  let remaining = OUTPUT_LIMIT - Math.max(0, sections.length - 1) * 2;
  const excerpts = new Map();
  const marker = "[... truncated ...]\n";
  const ordered = [...sections].sort((a, b) => a.text.length - b.text.length);
  for (const [index, section] of ordered.entries()) {
    const budget = Math.floor(remaining / (ordered.length - index));
    const label = `[${section.label}]\n`;
    const truncated =
      section.truncated || label.length + section.text.length > budget;
    const text = truncated
      ? marker + section.text.slice(-(budget - label.length - marker.length))
      : section.text;
    const excerpt = label + text;
    excerpts.set(section.label, excerpt);
    remaining -= excerpt.length;
  }
  return sections.map((section) => excerpts.get(section.label)).join("\n\n");
}

function runVerificationCheck(options) {
  const task = readTask(options);
  const { epoch, check } = currentCheck(task, options.checkId);
  const cwd = check.workspace || task.state.workspace.path;
  const reviews = path.join(task.directory, "reviews");
  try {
    fs.mkdirSync(reviews);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  if (!fs.lstatSync(reviews).isDirectory()) {
    fail(
      "INVALID_VERIFICATION_ARTIFACT",
      "Verification reviews must be a real directory",
    );
  }
  const prefix = `reviews/verification-${epoch.number}-${check.id}-${crypto.randomUUID()}`;
  const stdoutPath = `${prefix}.stdout.raw.txt`;
  const stderrPath = `${prefix}.stderr.raw.txt`;
  const captureDirectory = fs.mkdtempSync(
    path.join(reviews, ".verification-capture-"),
  );
  const descriptors = [];
  let result;
  try {
    for (const relativePath of [stdoutPath, stderrPath]) {
      descriptors.push(
        fs.openSync(
          path.join(captureDirectory, path.basename(relativePath)),
          "wx",
          0o600,
        ),
      );
    }
    result = (options.spawn || spawnSync)(
      check.command[0],
      check.command.slice(1),
      {
        cwd,
        env: process.env,
        input: "",
        stdio: ["pipe", ...descriptors],
        timeout: options.timeoutMs || 900_000,
      },
    );
    // Descendants can retain capture descriptors after the wrapper times out.
    // Copy to independent files before hashing or publishing their references.
    for (const relativePath of [stdoutPath, stderrPath]) {
      fs.copyFileSync(
        path.join(captureDirectory, path.basename(relativePath)),
        path.join(task.directory, relativePath),
        fs.constants.COPYFILE_EXCL,
      );
    }
  } finally {
    for (const fd of descriptors) fs.closeSync(fd);
    fs.rmSync(captureDirectory, { recursive: true, force: true });
  }
  const stdout = readOutputArtifact(task.directory, stdoutPath);
  const stderr = readOutputArtifact(task.directory, stderrPath);
  const now = (options.now || (() => new Date().toISOString()))();
  const outcome = {
    status: !result.error && result.status === 0 ? "passed" : "failed",
    command: check.command,
    workspace: cwd,
    exit_code: result.status ?? null,
    signal: result.signal || null,
    evidence: outputExcerpt(stdout, stderr, result.error),
    output_artifacts: {
      epoch_id: epoch.id,
      check_id: check.id,
      stdout: stdout.descriptor,
      stderr: stderr.descriptor,
    },
    recorded_at: now,
  };
  const state = persistTaskState(task, {
    ...task.state,
    verification: {
      ...task.state.verification,
      current: {
        ...epoch,
        outcomes: { ...epoch.outcomes, [check.id]: outcome },
      },
    },
    updated_at: now,
  });
  return { directory: task.directory, check_id: check.id, outcome, state };
}

function markVerificationNotApplicable(options) {
  const task = readTask(options);
  const { epoch, check } = currentCheck(task, options.checkId);
  if (typeof options.reason !== "string" || !options.reason.trim()) {
    fail(
      "INVALID_NOT_APPLICABLE_REASON",
      "A non-empty not-applicable reason is required",
    );
  }
  const now = (options.now || (() => new Date().toISOString()))();
  const outcome = {
    status: "not_applicable",
    command: check.command,
    workspace: check.workspace || task.state.workspace.path,
    reason: options.reason.replace(/\s+/g, " ").trim(),
    recorded_at: now,
  };
  const state = persistTaskState(task, {
    ...task.state,
    verification: {
      ...task.state.verification,
      current: {
        ...epoch,
        outcomes: { ...epoch.outcomes, [check.id]: outcome },
      },
    },
    updated_at: now,
  });
  return { directory: task.directory, check_id: check.id, outcome, state };
}

function finishVerification(options) {
  let task = readTask(options);
  assertRefreshReviewSettled(task.state);
  if (task.state.direct_review?.status === "pending") {
    fail(
      "DIRECT_REVIEW_PENDING",
      "Finish the pending Direct review before readiness",
    );
  }
  const epoch = task.state.verification.current;
  if (!epoch || !["active", "completed"].includes(epoch.status)) {
    fail("VERIFICATION_NOT_ACTIVE", "A current verification epoch is required");
  }
  if (Object.keys(epoch.outcomes).length !== epoch.checks.length) {
    fail(
      "VERIFICATION_INCOMPLETE",
      "Every selected verification check needs an outcome",
    );
  }
  const failed = failedCheckIds(epoch);
  if (failed.length > 0) {
    fail(
      "VERIFICATION_FAILED",
      "Failed verification checks prevent readiness",
      {
        check_ids: failed,
      },
    );
  }
  const source = sourceIdentity(task);
  verifyBaseRefreshReviewTree(source.binding, task.state, source.tree);
  if (
    source.tree !== epoch.source_tree ||
    source.digest !== epoch.source_digest
  ) {
    fail(
      "VERIFICATION_SOURCE_DRIFT",
      "Source changed after verification outcomes were recorded",
    );
  }
  if (epoch.status === "active") {
    const now = (options.now || (() => new Date().toISOString()))();
    persistTaskState(task, {
      ...task.state,
      verification: {
        ...task.state.verification,
        current: { ...epoch, status: "completed", finished_at: now },
      },
      updated_at: now,
    });
  }
  const resultDocument = fs.readFileSync(
    path.join(task.directory, "result.md"),
    "utf8",
  );
  if (!isResultSummaryComplete(resultDocument)) {
    fail(
      "RESULT_SUMMARY_REQUIRED",
      "Complete result.md before finishing verification",
    );
  }
  return transitionTask({
    cwd: options.cwd,
    taskId: options.taskId,
    expectedStatus: "verifying",
    nextStatus: "ready",
    verificationGate: true,
  });
}

module.exports = {
  beginVerification,
  finishVerification,
  markVerificationNotApplicable,
  normalizeChecks,
  restartVerification,
  runVerificationCheck,
};
