"use strict";

const fs = require("fs");
const path = require("path");

const {
  parseProjectState,
  resumeProject: readProjectResume,
} = require("./project-state.cjs");
const { isResultSummaryComplete } = require("./result-state.cjs");
const {
  needsBaseRefreshReview,
  revisionArtifactIdentity,
} = require("./task-state.cjs");
const {
  inspectWorkspace,
  inventoryRepositoryTasks,
  resolveRepositoryTask,
} = require("./workspace.cjs");

const TERMINAL_TASK_STATUSES = new Set(["delivered", "abandoned"]);
const TERMINAL_PROJECT_STATUSES = new Set(["completed", "abandoned"]);

class VNextResumeError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "VNextResumeError";
    this.code = code;
    this.details = details;
  }
}

function artifactError(code, artifact, cause, details = {}) {
  return new VNextResumeError(code, `${artifact}: ${cause}`, {
    artifact,
    cause,
    ...details,
  });
}

function requireFile(
  filePath,
  missingCode = "MISSING_TASK_ARTIFACT",
  invalidCode = "INVALID_TASK_ARTIFACT",
) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (error) {
    if (error && error.code === "ENOENT") {
      throw artifactError(missingCode, filePath, "file is missing");
    }
    throw error;
  }
  if (!stat.isFile()) {
    throw artifactError(invalidCode, filePath, "expected a file");
  }
  return fs.readFileSync(filePath, "utf8");
}

function requireCanonicalMarkdown(filePath, options) {
  const content = requireFile(filePath);
  if (content.trim().length === 0) {
    throw artifactError("INVALID_TASK_ARTIFACT", filePath, "file is empty");
  }
  const lines = content.split(/\r?\n/);
  const firstContentIndex = lines.findIndex((line) => line.trim().length > 0);
  const firstContentLine = lines[firstContentIndex];
  if (!firstContentLine || !options.title.test(firstContentLine)) {
    throw artifactError(
      "INVALID_TASK_ARTIFACT",
      filePath,
      `expected ${options.titleDescription} as the first content line`,
    );
  }
  if (
    options.requireBody &&
    lines.slice(firstContentIndex + 1).every((line) => line.trim().length === 0)
  ) {
    throw artifactError(
      "INVALID_TASK_ARTIFACT",
      filePath,
      "document body is empty",
    );
  }
  for (const heading of options.sections || []) {
    const headingIndex = lines.findIndex((line) => line.trim() === heading);
    if (headingIndex === -1) {
      throw artifactError(
        "INVALID_TASK_ARTIFACT",
        filePath,
        `missing required ${heading} heading`,
      );
    }
    const nextHeadingIndex = lines.findIndex(
      (line, index) => index > headingIndex && /^#{1,6}\s+\S/.test(line.trim()),
    );
    const sectionEnd =
      nextHeadingIndex === -1 ? lines.length : nextHeadingIndex;
    if (
      lines
        .slice(headingIndex + 1, sectionEnd)
        .every((line) => line.trim().length === 0)
    ) {
      throw artifactError(
        "INVALID_TASK_ARTIFACT",
        filePath,
        `${heading} section is empty`,
      );
    }
  }
  return content;
}

function requireCanonicalPlan(filePath) {
  return requireCanonicalMarkdown(filePath, {
    title: /^# Plan\s*$/,
    titleDescription: "# Plan",
    requireBody: true,
  });
}

function hasReview(directory, filename) {
  const reviewPath = path.join(directory, "reviews", filename);
  try {
    if (!fs.statSync(reviewPath).isFile()) {
      throw artifactError(
        "INVALID_TASK_ARTIFACT",
        reviewPath,
        "expected a file",
      );
    }
    return true;
  } catch (error) {
    if (error && error.code === "ENOENT") return false;
    throw error;
  }
}

function hasOrdinalReview(directory, kind, ordinal, epoch) {
  const identity = revisionArtifactIdentity(
    path.basename(directory),
    epoch.number,
    epoch.artifact_namespace,
    kind,
    ordinal,
  );
  return hasReview(directory, identity.artifact);
}

function failContradiction(statePath, cause, details = {}) {
  throw new VNextResumeError(
    "CONTRADICTORY_TASK_STATE",
    `${statePath}: ${cause}`,
    { artifact: statePath, cause, ...details },
  );
}

function inspectTaskArtifacts(task) {
  const statePath = path.join(task.directory, "state.json");
  const taskDocument = requireCanonicalMarkdown(
    path.join(task.directory, "task.md"),
    {
      title: /^#\s+\S/,
      titleDescription: "a level-one task title",
      sections: [
        "## Goal",
        "## Acceptance criteria",
        "## Non-goals",
        "## Test intent",
      ],
    },
  );
  const planDocument = requireCanonicalPlan(
    path.join(task.directory, "plan.md"),
  );
  const resultDocument = requireCanonicalMarkdown(
    path.join(task.directory, "result.md"),
    {
      title: /^# Result\s*$/,
      titleDescription: "# Result",
      requireBody: true,
    },
  );
  const reviewsPath = path.join(task.directory, "reviews");
  try {
    if (!fs.statSync(reviewsPath).isDirectory()) {
      throw artifactError(
        "INVALID_TASK_ARTIFACT",
        reviewsPath,
        "expected a directory",
      );
    }
  } catch (error) {
    if (!error || error.code !== "ENOENT") {
      throw error;
    }
    throw artifactError(
      "MISSING_TASK_ARTIFACT",
      reviewsPath,
      "directory is missing",
    );
  }

  const evidence = {
    task_contract_ready: !/^- Pending\.$/m.test(taskDocument),
    plan_ready: !/^Current plan pending\.$/m.test(planDocument),
    result_ready: isResultSummaryComplete(resultDocument),
    plan_reviews: Array.from(
      { length: task.state.reviews.plan_review.used },
      (_, index) =>
        hasOrdinalReview(
          task.directory,
          "plan",
          index + 1,
          task.state.revision_epochs.current,
        ),
    ),
    code_reviews: Array.from(
      { length: task.state.reviews.code_review.used },
      (_, index) =>
        hasOrdinalReview(
          task.directory,
          "code",
          index + 1,
          task.state.revision_epochs.current,
        ),
    ),
  };
  const { state } = task;

  if (
    !evidence.task_contract_ready &&
    !["scoped", "blocked"].includes(state.status)
  ) {
    failContradiction(
      statePath,
      "task.md still contains an unresolved contract placeholder",
    );
  }
  if (
    state.mode === "managed" &&
    [
      "planned",
      "executing",
      "verifying",
      "ready",
      "handed_off",
      "delivered",
    ].includes(state.status) &&
    !evidence.plan_ready
  ) {
    failContradiction(statePath, `${state.status} requires a current plan.md`);
  }
  if (
    ["ready", "handed_off", "delivered"].includes(state.status) &&
    !evidence.result_ready
  ) {
    failContradiction(
      statePath,
      `${state.status} requires a completed result.md`,
    );
  }
  if (
    state.mode === "direct" &&
    (state.status === "planned" ||
      ["plan_review", "replan", "code_review", "repair"].some(
        (key) => state.reviews[key].used > 0,
      ))
  ) {
    failContradiction(
      statePath,
      "Direct tasks cannot have Managed approval or review state",
    );
  }
  if (
    ["scoped", "planned"].includes(state.status) &&
    (state.reviews.code_review.used > 0 || state.reviews.repair.used > 0)
  ) {
    failContradiction(
      statePath,
      `${state.status} cannot contain execution review state`,
    );
  }

  return evidence;
}

function deriveTaskResume(options) {
  if (typeof options.taskId !== "string" || options.taskId.length === 0) {
    throw new VNextResumeError(
      "INVALID_TASK_ID",
      "resume requires --id task-id",
      { artifact: null, cause: "task id is missing" },
    );
  }
  let task;
  try {
    task = resolveRepositoryTask(options);
  } catch (error) {
    if (error && error.code) {
      const statePath =
        error.details?.artifacts?.[0] ||
        path.join(
          path.resolve(options.cwd || process.cwd()),
          ".do",
          "tasks",
          options.taskId,
          "state.json",
        );
      throw artifactError(error.code, statePath, error.message, error.details);
    }
    throw error;
  }
  const evidence = inspectTaskArtifacts(task);
  const { state } = task;
  let directive;

  if (state.pending_base_refresh) {
    directive = {
      boundary: "base_refresh",
      action: "finish_base_refresh",
      command: "refresh-base",
      request: {
        base_ref: state.pending_base_refresh.new_workspace.baseline_head,
        authorized: true,
      },
    };
  } else if (
    state.revision_epochs.current.opening_feature?.installation === "pending"
  ) {
    directive = {
      boundary: "scoping",
      action: "finish_feature_scope_installation",
      command: "start-feature",
      request_path: path.join(
        task.directory,
        state.revision_epochs.current.opening_feature.request_path,
      ),
    };
  } else if (state.attempts.active) {
    directive = {
      boundary: "attempt",
      action:
        state.attempts.active.status === "termination_unconfirmed"
          ? "confirm_writer_stopped"
          : "resume_active_attempt",
      replacement_allowed: false,
      attempt: state.attempts.active,
      ...(state.provider_blocker ? { blocker: state.provider_blocker } : {}),
    };
  } else if (state.status === "scoped") {
    if (!evidence.task_contract_ready) {
      directive = { boundary: "scoping", action: "complete_contract" };
    } else if (state.mode === "direct") {
      directive = { boundary: "execution", action: "execute_direct" };
    } else if (!evidence.plan_ready) {
      directive = { boundary: "planning", action: "invoke_planner" };
    } else if (state.reviews.correction?.kind === "replan") {
      directive = {
        boundary: "replan",
        action: "resume_consumed_replan",
        ordinal: state.reviews.correction.ordinal,
      };
    } else if (state.reviews.pending_adjudication?.kind === "plan") {
      const pending = state.reviews.pending_adjudication;
      const ordinal = pending.ordinal;
      directive = {
        boundary: "plan_review",
        action:
          pending.provider_result === null
            ? pending.format_recovery
              ? "correct_review_format"
              : "invoke_consumed_review"
            : "adjudicate_review",
        kind: "plan",
        ordinal,
        provider_result: pending.provider_result,
        provider_failures: pending.provider_failures,
        ...(pending.format_recovery
          ? { format_recovery: pending.format_recovery }
          : {}),
        blockers: state.reviews.unresolved_plan_blockers,
      };
    } else if (
      state.reviews.plan_review.used < state.reviews.minimum_adjudication.plan
    ) {
      directive = {
        boundary: "plan_review",
        action: "invoke_review",
        kind: "plan",
        ordinal: state.reviews.plan_review.used + 1,
      };
    } else if (state.reviews.unresolved_plan_blockers.length > 0) {
      directive = {
        boundary: "replan",
        action: "begin_correction_or_block",
        kind: "replan",
        blockers: state.reviews.unresolved_plan_blockers,
      };
    } else {
      directive = { boundary: "planning", action: "finalize_planning" };
    }
  } else if (state.status === "planned") {
    directive = {
      boundary: "approval",
      action: "await_approval",
      approval_required: true,
    };
  } else if (state.status === "executing") {
    if (state.reviews.correction?.kind === "repair") {
      directive = {
        boundary: "repair",
        action: "resume_consumed_repair",
        ordinal: state.reviews.correction.ordinal,
      };
    } else {
      directive = {
        boundary: "execution",
        action:
          state.mode === "direct"
            ? "resume_direct_execution"
            : "resume_execution",
      };
    }
  } else if (state.status === "verifying") {
    if (state.mode === "direct") {
      directive =
        state.direct_review.status === "pending"
          ? {
              boundary: "direct_review",
              action:
                state.direct_review.provider_result === null
                  ? state.direct_review.format_recovery
                    ? "correct_review_format"
                    : "invoke_direct_review"
                  : "adjudicate_direct_review",
              ordinal: 1,
              kind: "direct_code",
              ...(state.direct_review.format_recovery
                ? { format_recovery: state.direct_review.format_recovery }
                : {}),
            }
          : !(
                state.verification.current?.status === "completed" ||
                (state.verification.current?.status === "active" &&
                  Object.keys(state.verification.current.outcomes).length ===
                    state.verification.current.checks.length)
              )
            ? {
                boundary: "verification",
                action: state.verification.current
                  ? "account_verification_checks"
                  : "begin_verification",
              }
            : !evidence.result_ready
              ? {
                  boundary: "result",
                  action: "complete_result",
                  artifact: path.join(task.directory, "result.md"),
                }
              : { boundary: "verification", action: "finish_verification" };
    } else if (state.reviews.pending_adjudication?.kind === "code") {
      const pending = state.reviews.pending_adjudication;
      const ordinal = pending.ordinal;
      directive = {
        boundary: "code_review",
        action:
          pending.provider_result === null
            ? pending.format_recovery
              ? "correct_review_format"
              : "invoke_consumed_review"
            : "adjudicate_review",
        kind: "code",
        ordinal,
        provider_result: pending.provider_result,
        provider_failures: pending.provider_failures,
        ...(pending.format_recovery
          ? { format_recovery: pending.format_recovery }
          : {}),
        blockers: state.reviews.unresolved_code_blockers,
      };
      if (pending.provider_result === null && pending.provider_failures.length) {
        directive.guidance = pending.format_recovery
          ? "Run only correct-review-format with kind and ordinal for the saved original. Do not start a fresh review."
          : "Under provider_retry, claim a fresh read-only attempt and rebuild the brief on the same ordinal. Reuse any captured scope. Do not reserve again or recapture it.";
      }
    } else if (
      state.reviews.code_review.used < state.reviews.minimum_adjudication.code
    ) {
      directive = {
        boundary: "code_review",
        action: "invoke_review",
        kind: "code",
        ordinal: state.reviews.code_review.used + 1,
      };
    } else if (state.reviews.unresolved_code_blockers.length > 0) {
      directive = {
        boundary: "repair",
        action: "begin_correction_or_block",
        kind: "repair",
        blockers: state.reviews.unresolved_code_blockers,
      };
    } else if (needsBaseRefreshReview(state)) {
      directive = {
        boundary: "code_review",
        action: "invoke_review",
        kind: "code",
        ordinal: state.reviews.code_review.used + 1,
      };
    } else if (
      state.verification.current &&
      state.verification.current.checks.every(
        (check) => state.verification.current.outcomes[check.id],
      ) &&
      Object.values(state.verification.current.outcomes).some(
        (outcome) => outcome.status === "failed",
      )
    ) {
      directive = {
        boundary: "verification",
        action: "record_verified_failure_or_obtain_user_decision",
        verification_epoch_id: state.verification.current.id,
        failed_check_ids: Object.keys(state.verification.current.outcomes)
          .filter(
            (id) => state.verification.current.outcomes[id].status === "failed",
          )
          .sort(),
      };
    } else {
      directive =
        state.verification.current?.status === "completed" ||
        (state.verification.current?.status === "active" &&
          Object.keys(state.verification.current.outcomes).length ===
            state.verification.current.checks.length)
          ? !evidence.result_ready
            ? {
                boundary: "result",
                action: "complete_result",
                artifact: path.join(task.directory, "result.md"),
              }
            : { boundary: "verification", action: "finish_verification" }
          : {
              boundary: "verification",
              action: state.verification.current
                ? "account_verification_checks"
                : "begin_verification",
            };
    }
  } else if (state.status === "blocked") {
    directive = state.provider_blocker
      ? {
          boundary: "provider_recovery",
          action: "recover_provider",
          recovery_required: true,
          blocker: state.provider_blocker,
        }
      : state.workflow_blocker?.type === "planning_decision"
        ? {
            boundary: "planning_decision",
            action: "await_planning_decision",
            question: state.workflow_blocker.question,
            evidence_gap: state.workflow_blocker.evidence_gap,
            blocker: state.workflow_blocker,
          }
        : ["cycle_exhaustion", "provider_retry_exhaustion"].includes(
              state.workflow_blocker?.type,
            )
          ? {
              boundary: state.workflow_blocker.resume_status,
              action: "await_limit_override",
              blocker: state.workflow_blocker,
            }
          : {
              boundary: "blocked",
              action: "await_resolution",
              blocker: state.workflow_blocker,
            };
  } else if (state.status === "ready") {
    directive = state.uat_server.cleanup_required
      ? {
          boundary: "uat_cleanup",
          action: "stop_owned_uat_server",
          ownership_token: state.uat_server.ownership_token,
        }
      : state.uat.status === "pending"
        ? { boundary: "uat", action: "await_uat" }
        : { boundary: "handoff", action: "await_handoff" };
  } else if (state.status === "handed_off") {
    directive = {
      boundary: "delivery",
      action: "await_delivery_authority",
      applicable_actions_required: true,
    };
  } else if (state.status === "delivered") {
    directive = {
      boundary: "terminal",
      action:
        state.delivery.receipt.kind === "local_only"
          ? "delivered_local_only"
          : "delivered_external",
    };
  } else {
    directive = { boundary: "terminal", action: state.status };
  }

  return {
    kind: "task",
    id: state.task_id,
    task_root: task.root,
    directory: task.directory,
    mode: state.mode,
    status: state.status,
    revision_epoch: state.revision_epochs.current,
    revision_epochs: state.revision_epochs,
    reviews: state.reviews,
    routing: state.routing,
    contract_evidence: state.contract_evidence,
    direct_review: state.direct_review,
    verification: state.verification,
    uat_server: state.uat_server,
    uat: state.uat,
    handoff: state.handoff,
    delivery: state.delivery,
    revision_request: state.revision_request,
    abandonment: state.abandonment,
    workspace: state.pending_base_refresh
      ? {
          ...state.workspace,
          bound: true,
          verified: false,
          validation: "base_refresh_pending",
        }
      : TERMINAL_TASK_STATUSES.has(state.status)
        ? state.workspace === null
          ? {
              kind: "primary",
              path: path.resolve(options.cwd || process.cwd()),
              bound: false,
              verified: false,
              validation: "not_required_terminal",
            }
          : {
              ...state.workspace,
              bound: true,
              verified: false,
              validation: "not_required_terminal",
            }
        : inspectWorkspace({ cwd: task.root, taskId: options.taskId }),
    evidence,
    directive,
  };
}

function deriveProjectResume(options) {
  if (typeof options.projectId !== "string" || options.projectId.length === 0) {
    throw new VNextResumeError(
      "INVALID_PROJECT_ID",
      "project-resume requires --id project-id",
      { artifact: null, cause: "project id is missing" },
    );
  }
  const projectRoot = path.join(
    path.resolve(options.cwd || process.cwd()),
    ".do",
    "projects",
    options.projectId,
  );
  let project;
  try {
    const content = requireFile(
      path.join(projectRoot, "state.json"),
      "MISSING_PROJECT_ARTIFACT",
      "INVALID_PROJECT_ARTIFACT",
    );
    parseProjectState(content, options.projectId);
    requireFile(
      path.join(projectRoot, "project.md"),
      "MISSING_PROJECT_ARTIFACT",
      "INVALID_PROJECT_ARTIFACT",
    );
    project = readProjectResume(options);
  } catch (error) {
    if (error instanceof VNextResumeError) throw error;
    if (error && error.code) {
      const artifact = error.details?.task_id
        ? error.details.artifact ||
          path.join(
            path.resolve(options.cwd || process.cwd()),
            ".do",
            "tasks",
            error.details.task_id,
            "state.json",
          )
        : error.code === "INVALID_PROJECT_DOCUMENT"
          ? path.join(projectRoot, "project.md")
          : path.join(projectRoot, "state.json");
      throw artifactError(error.code, artifact, error.message, error.details);
    }
    throw error;
  }
  if (project.next?.task_id) {
    project.next.resume = deriveTaskResume({
      cwd: options.cwd,
      taskId: project.next.task_id,
      inventory: options.inventory,
    });
  }
  return { kind: "project", id: options.projectId, ...project };
}

function listStateArtifacts(cwd, kind) {
  const root = path.join(
    path.resolve(cwd),
    ".do",
    kind === "task" ? "tasks" : "projects",
  );
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => ({
        id: entry.name,
        artifact: path.join(root, entry.name, "state.json"),
      }))
      .filter((entry) => fs.existsSync(entry.artifact));
  } catch (error) {
    if (error && error.code === "ENOENT") return [];
    throw error;
  }
}

function discover(options = {}) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const kinds = options.kind ? [options.kind] : ["task", "project"];
  if (kinds.some((kind) => !["task", "project"].includes(kind))) {
    throw new VNextResumeError(
      "INVALID_DISCOVERY_KIND",
      "kind must be task or project",
    );
  }
  const inventory = inventoryRepositoryTasks({ cwd });
  const artifacts = kinds.flatMap((kind) => {
    if (kind === "project") {
      return listStateArtifacts(cwd, kind).map((entry) => ({ ...entry, kind }));
    }
    const tasks = new Map();
    for (const { id, state_path, error } of inventory.artifacts) {
      // Exact resolution reports duplicate IDs before individual refusals.
      const refused = ["UNSUPPORTED_TASK_STATE", "LEGACY_TASK_REFUSED"].includes(
        error?.code,
      );
      tasks.set(id, {
        id,
        artifact: state_path,
        kind,
        allRefused: refused && (tasks.get(id)?.allRefused ?? true),
      });
    }
    return [...tasks.values()].filter((entry) => options.id || !entry.allRefused);
  });
  const exact = options.id
    ? artifacts.filter((entry) => entry.id === options.id)
    : artifacts;
  if (options.id && exact.length === 0) {
    const expected = kinds.map((kind) =>
      path.join(
        cwd,
        ".do",
        kind === "task" ? "tasks" : "projects",
        options.id,
        "state.json",
      ),
    );
    throw new VNextResumeError(
      "RESUME_ITEM_NOT_FOUND",
      `No canonical state.json found for ${options.id}`,
      { artifacts: expected },
    );
  }
  const candidates = exact.map((entry) => {
    try {
      const value =
        entry.kind === "task"
          ? deriveTaskResume({ cwd, taskId: entry.id, inventory })
          : deriveProjectResume({ cwd, projectId: entry.id, inventory });
      return {
        kind: entry.kind,
        id: entry.id,
        status: value.status || value.state.status,
        artifact: entry.artifact,
        resume: value,
      };
    } catch (error) {
      if (options.id) throw error;
      return {
        kind: entry.kind,
        id: entry.id,
        status: "unreadable",
        artifact: entry.artifact,
        unreadable: {
          code: error.code || "RESUME_ITEM_UNREADABLE",
          message: error.message,
          details: error.details || {},
        },
      };
    }
  });
  const active = options.id
    ? candidates
    : candidates.filter((candidate) => {
        if (candidate.unreadable) {
          return candidate.unreadable.code !== "LEGACY_PROJECT_REFUSED";
        }
        return candidate.kind === "task"
          ? !TERMINAL_TASK_STATUSES.has(candidate.status)
          : !TERMINAL_PROJECT_STATUSES.has(candidate.status);
      });
  if (active.length === 0) return { selection: "none", candidates: [] };
  if (active.length === 1) {
    return { selection: "selected", selected: active[0], candidates: active };
  }
  return {
    selection: "ambiguous",
    candidates: active.map(({ kind, id, status, artifact, unreadable }) => ({
      kind,
      id,
      status,
      artifact,
      ...(unreadable ? { unreadable } : {}),
    })),
  };
}

module.exports = {
  VNextResumeError,
  deriveProjectResume,
  deriveTaskResume,
  discover,
  requireCanonicalPlan,
};
