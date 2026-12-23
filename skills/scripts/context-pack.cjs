"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const {
  readTask,
  assertFeatureScopeInstalled,
  isDeliveredReplan,
} = require("./task-state.cjs");
const { readTaskPlan } = require("./resume.cjs");
const { readReviewScope, requireManagedWorkspace } = require("./workspace.cjs");

// Conservative shared application cap, not a per-model token guarantee.
const CODE_REVIEW_BRIEF_BUDGET = 256 * 1024;
const DISPLAY_LINE_WIDTH = 240;

const ROLES = new Set([
  "planning",
  "plan_review",
  "replan",
  "execution",
  "code_review",
  "repair",
  "research",
]);
const ALLOWED_FIELDS = new Set([
  "role",
  "task_id",
  "attempt_id",
  "attempt_fence",
  "ordinal",
  "test_evidence",
  "unresolved_blockers",
  "requires_backend_evidence",
]);

class VNextContextError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "VNextContextError";
    this.code = code;
    this.details = details;
  }
}

function stringArray(value, field) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new VNextContextError(
      "INVALID_CONTEXT_FIELD",
      `${field} must be an array of strings`,
    );
  }
  return value;
}

const proportionalTests =
  "Tests are risk-based: cover the main happy path and important realistic unhappy paths with small outcome checks. Protect observed defects being fixed and changed runtime contracts: reuse existing coverage that catches the failure; otherwise add a small distinct regression check. Default to no reviewer-proposed extra test unless concrete supported behavior has a meaningful consequence existing coverage misses; otherwise keep it advisory. Avoid far-fetched combinations and repeated variants. Source-backed serious security/data-loss defects may warrant synthetic regressions without an incident or formal blocker label. Prose/source structure, call counts and internal seams need a contractual reason. Never grow a subsystem for an optional example; repair tests stay within carried blockers.";
const proportionalReview =
  "Distinguish observed failures, reachable latent violations and optional robustness. Reproducibility alone creates no requirement; unknown likelihood is not proof of rarity. Assess supported use, trust boundaries, ordinary failures/concurrency and consequences. Genuine correctness, security, data-loss, runtime and explicit architectural/reuse violations need no production incident. Request the smallest sufficient correction: cost informs the remedy, never waiver of acceptance. Safe refusal or limitations must preserve promises; changing one uses the existing user-decision boundary.";

function roleContract(role) {
  const evidenceBoundary =
    "Never assume repository or product facts. Verify contracts, shapes, designs, schemas, routes, and symbol presence or absence from authoritative sources. A failed search does not prove absence. If a material fact cannot be verified, report what you checked and the missing source or decision instead of guessing.";
  const planningFinalPass =
    "Before a successful return, perform exactly one bounded final pass inside this same attempt: reread task.md and the final plan.md, correct only concrete missing or contradictory acceptance coverage, and return BLOCKED with the exact evidence gap when a material fact or decision remains unavailable. Do not use the pass for style, polish, speculative edge cases, or coverage expansion, and do not create a transcript, checklist, durable marker, review result, ordinal, state, budget, recursive pass, or request for another author invocation.";
  const executionFinalPass =
    "Before a successful return, perform exactly one bounded final pass inside this same attempt: reread task.md, the current plan.md, final changes, meaningful check results, preserved unrelated edits, and declared deviations; correct concrete in-scope defects and rerun only affected checks. Return BLOCKED with the exact evidence gap when a material fact or decision remains unavailable. Do not use the pass for style, polish, speculative edge cases, or coverage expansion, and do not create a transcript, checklist, durable marker, review result, ordinal, state, budget, recursive pass, or request for another author invocation.";
  const planningPatterns =
    "Include a concise ## Project pattern evidence section: affected concerns, applicable configured guidance, inspected implementation and caller paths, intended reuse, justified deviations, and material evidence gaps. Read those sources; the same library alone does not prove the same integration pattern. Surface material architectural alternatives and tradeoffs at the existing planning/approval boundary and return required user decisions to the coordinator for task.md before implementation.";
  const executionPatterns =
    "Read project pattern evidence and cited implementations, callers, and guidance before editing; reuse or follow them with justified deviations. Return new material architectural alternatives and tradeoffs to the coordinator before implementing affected work. Ordinary source-supported details remain yours. Missing evidence in older plans requires applicable source/guidance inspection and explicit material gaps, not a heading-only blocker. Evidence never widens repair scope.";
  const proportionalAuthor =
    "Prefer verified reuse and the smallest sufficient solution. Additional abstractions, configuration, parsing, fallback or recovery must serve authorized behavior or an applicable contract; reproducible examples alone create no requirement. When corrections accumulate exceptions or independent mechanisms, reconsider the original outcome within carried scope and budgets. Cost informs the remedy, not waiver of a promise. Safe refusal or limitations must preserve acceptance; otherwise return the required user decision through the existing boundary. Ordinary choices and rejecting invented scope need no new approval.";
  const contracts = {
    planning: `Replace plan.md with one concise executable current-truth plan. Use # Plan as the first content line. Inspect concrete interfaces, but do not edit product source or append planning history. ${planningPatterns} ${proportionalAuthor} ${proportionalTests} ${planningFinalPass} ${evidenceBoundary}`,
    plan_review: [
      "Read-only review of the current plan at the named consumed ordinal. Report only verified blockers that make an acceptance criterion unsafe or unexecutable; completeness preferences and extra test cases are advisory.",
      evidenceBoundary,
      patternReviewContract(),
      proportionalReview,
      proportionalTests,
      'Return JSON only as {"verdict":"pass|findings","findings":[]}. The first output character must be { and the final output character must be }; do not use Markdown fences or surrounding prose.',
      "Use pass only for an empty list; use findings for every nonempty list, including advisory-only findings. Never omit findings to obtain approval.",
      "Every finding must contain exactly these keys: proposed_severity, failure_kind, acceptance_criterion, evidence, reachable_state, observable_outcome, and correction. proposed_severity must be exactly blocking or advisory.",
      "failure_kind must be exactly one of acceptance, wrong_product, security, data_loss, runtime_contract, unexecutable, or advisory. Your severity is only a proposal.",
    ].join(" "),
    replan: `Replace plan.md in place to correct only the coordinator-adjudicated blockers listed below. Use # Plan as the first content line. Do not add review history or widen the accepted task. Apply pattern evidence requirements only within those blockers: ${planningPatterns} ${proportionalAuthor} ${proportionalTests} ${planningFinalPass} The final pass remains restricted to the carried blockers. ${evidenceBoundary}`,
    execution: `Implement the approved plan. Preserve unrelated changes, add only meaningful tests, format touched files, run focused checks, and do not perform delivery actions. ${executionPatterns} ${proportionalAuthor} ${proportionalTests} ${executionFinalPass} ${evidenceBoundary}`,
    code_review: reviewContract(
      "Read-only review of only the named changed files.",
    ),
    repair: `Repair only the coordinator-adjudicated blockers listed below, then run the focused checks they affect. Do not reopen the original plan or address advisory findings. ${executionPatterns} ${proportionalAuthor} ${proportionalTests} ${executionFinalPass} The final pass remains restricted to the carried blockers. ${evidenceBoundary}`,
    research: `Perform only the bounded research named by the current task and report verified evidence without editing product source. ${evidenceBoundary}`,
  };
  return contracts[role];
}

function patternReviewContract() {
  return "Inspect project pattern evidence and cited implementations and callers; compare the plan or scoped diff with applicable configured guidance. A verified, unjustified violation of an explicit architectural/reuse constraint is an acceptance finding: cite the rule and source comparison, concrete nonconforming behavior, and smallest correction; no hypothetical crash is required. Source examples alone are not mandatory rules; justified deviations, style preferences, and optional refactors remain distinct. For older plans without evidence, inspect applicable sources and report material gaps rather than blocking on the heading alone. Comparison context never widens correction-only scope or reopens accepted code.";
}

function reviewContract(scope, managed = true) {
  return [
    scope,
    "Never assume repository or product facts. Verify every factual finding from an authoritative source. A failed search does not prove absence; identify unverifiable material facts instead of reporting speculation as a defect.",
    "Report only reachable wrong outcomes, security/data-loss issues, violated acceptance/runtime contracts, or unexecutable behavior as blocking candidates.",
    ...(managed ? [patternReviewContract()] : []),
    proportionalReview,
    proportionalTests,
    'Return JSON only as {"verdict":"approved|findings","findings":[]}. The first output character must be { and the final output character must be }; do not use Markdown fences or surrounding prose.',
    "Use approved only for an empty list; use findings for every nonempty list, including advisory-only findings. Never omit findings to obtain approval.",
    "Every finding must contain exactly these keys: proposed_severity, failure_kind, location, acceptance_criterion, evidence, reachable_state, observable_outcome, and correction. proposed_severity must be exactly blocking or advisory.",
    "failure_kind must be exactly one of acceptance, wrong_product, security, data_loss, runtime_contract, unexecutable, or advisory. Your severity is only a proposal.",
  ].join(" ");
}

function projectPatternEvidence(plan) {
  const lines = plan.split(/\r?\n/);
  let start = -1;
  let level;
  let fence = null;
  for (let index = 0; index < lines.length; index += 1) {
    const marker = lines[index].match(/^ {0,3}(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (
        marker[1][0] === fence[0] &&
        marker[1].length >= fence.length &&
        lines[index].slice(marker[0].length).trim() === ""
      )
        fence = null;
      continue;
    }
    if (fence) continue;
    const heading = lines[index].match(/^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (!heading) continue;
    if (start >= 0 && heading[1].length <= level) {
      return lines.slice(start, index).join("\n").trim();
    }
    if (start < 0 && heading[2] === "Project pattern evidence") {
      start = index;
      level = heading[1].length;
    }
  }
  return start < 0 ? null : lines.slice(start).join("\n").trim();
}

function existingInstructionFiles(cwd) {
  return ["AGENTS.md", "CLAUDE.md", "GEMINI.md", "CURSOR.md"]
    .map((name) => path.join(cwd, name))
    .filter((filePath) =>
      fs.statSync(filePath, { throwIfNoEntry: false })?.isFile(),
    );
}

function readAuthoritativeFile(filePath, label) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    throw new VNextContextError(
      "PROJECT_CONTEXT_UNREADABLE",
      `${label} is missing or unreadable: ${filePath}`,
      { path: filePath, cause: error.message },
    );
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new VNextContextError(
      "PROJECT_CONTEXT_UNREADABLE",
      `${label} must remain a regular non-symlinked file: ${filePath}`,
      { path: filePath },
    );
  }
  const content = fs.readFileSync(filePath);
  const text = content.toString("utf8").trim();
  if (!text) {
    throw new VNextContextError(
      "PROJECT_CONTEXT_UNREADABLE",
      `${label} must remain non-empty: ${filePath}`,
      { path: filePath },
    );
  }
  if (fs.realpathSync(filePath) !== filePath) {
    throw new VNextContextError(
      "PROJECT_CONTEXT_UNREADABLE",
      `${label} no longer resolves to its snapshotted path: ${filePath}`,
      { path: filePath },
    );
  }
  return { content, text };
}

function readRepositoryInstruction(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (error) {
    throw new VNextContextError(
      "PROJECT_CONTEXT_UNREADABLE",
      `repository instructions are missing or unreadable: ${filePath}`,
      { path: filePath, cause: error.message },
    );
  }
  if (!stat.isFile()) {
    throw new VNextContextError(
      "PROJECT_CONTEXT_UNREADABLE",
      `repository instructions must resolve to a regular file: ${filePath}`,
      { path: filePath },
    );
  }
  const content = fs.readFileSync(filePath, "utf8");
  if (!content.trim()) {
    throw new VNextContextError(
      "PROJECT_CONTEXT_UNREADABLE",
      `repository instructions must remain non-empty: ${filePath}`,
      { path: filePath },
    );
  }
  return content.trim();
}

function appendProjectContext(sections, projectContext, reviewDocuments) {
  if (projectContext.status === "none_configured") {
    sections.push(
      "Authoritative project context: none configured by the workspace.",
    );
    return;
  }
  const sources = [
    ["Workspace database index", projectContext.database_index],
    ["Project document", projectContext.project_document],
    ...projectContext.documents.map((filePath, index) => [
      `Allowlisted project document ${index + 1}`,
      filePath,
    ]),
  ].filter(([, filePath]) => filePath !== null);
  for (const [label, filePath] of sources) {
    const { content, text } = readAuthoritativeFile(filePath, label);
    const heading = `${label} (${filePath}):`;
    reviewDocuments?.push({ index: sections.length, heading, content });
    sections.push(`${heading}\n---\n${text}\n---`);
  }
}

function backendEvidenceSection(task, request, activeAttempt) {
  if (request.requires_backend_evidence === undefined) {
    return null;
  }
  if (typeof request.requires_backend_evidence !== "boolean") {
    throw new VNextContextError(
      "INVALID_CONTEXT_FIELD",
      "requires_backend_evidence must be boolean",
    );
  }
  if (!request.requires_backend_evidence) return null;
  const protocol = task.state.project_context.backend_verification;
  const evidence = task.state.backend_evidence;
  if (!protocol) {
    throw new VNextContextError(
      "BACKEND_EVIDENCE_REQUIRED",
      "A material backend absence claim has no configured authoritative verification protocol",
    );
  }
  if (
    !evidence ||
    evidence.attempt_id !== activeAttempt.id ||
    evidence.attempt_fence !== activeAttempt.fence ||
    evidence.role !== activeAttempt.role ||
    evidence.repository !== protocol.repository ||
    evidence.protocol !== protocol.protocol ||
    evidence.main_ref !==
      `refs/remotes/${protocol.remote}/${protocol.main_branch}`
  ) {
    throw new VNextContextError(
      "BACKEND_EVIDENCE_REQUIRED",
      "Record current backend main and open-PR evidence for this exact role attempt before making an absence claim",
      { attempt_id: activeAttempt.id, attempt_fence: activeAttempt.fence },
    );
  }
  return [
    "Attempt-scoped backend absence evidence:",
    "```json",
    JSON.stringify(evidence, null, 2),
    "```",
  ].join("\n");
}

function patchSections(patch) {
  const sections = [];
  let section = null;
  for (let start = 0; start < patch.length; ) {
    const newline = patch.indexOf("\n", start);
    const end = newline === -1 ? patch.length : newline;
    const header = patch.slice(start, end);
    const plain = header.replace(/\x1b\[[0-9;]*m/g, "");
    const isDiff = plain.startsWith("diff --git ");
    if (isDiff || plain.startsWith("Submodule ")) {
      if (section) section.end = start;
      section = isDiff ? { start, end: patch.length, header } : null;
      if (section) sections.push(section);
    }
    start = end + 1;
  }
  return sections;
}

function displayLines(patchSection) {
  const lines = [];
  for (const line of patchSection.split("\n")) {
    let start = 0;
    do {
      let end = Math.min(start + DISPLAY_LINE_WIDTH, line.length);
      const last = line.charCodeAt(end - 1);
      if (end < line.length && last >= 0xd800 && last <= 0xdbff) end--;
      lines.push(`${start === 0 ? "| " : "> "}${line.slice(start, end)}`);
      start = end;
    } while (start < line.length);
  }
  return lines;
}

function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

function publishReviewDisplay(filePath, content) {
  function existingMatches() {
    const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat) return false;
    if (!stat.isFile() || !fs.readFileSync(filePath).equals(content)) {
      throw new VNextContextError(
        "CODE_REVIEW_DISPLAY_CONFLICT",
        `The derived code-review display already exists with different content or type: ${filePath}`,
      );
    }
    return true;
  }

  if (existingMatches()) return;
  const temporary = path.join(
    path.dirname(filePath),
    `.display-${randomUUID()}.tmp`,
  );
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, content);
    } finally {
      fs.closeSync(fd);
    }
    // Publish only the complete file and never replace a concurrent result.
    try {
      fs.linkSync(temporary, filePath);
    } catch (error) {
      if (error.code !== "EEXIST" || !existingMatches()) throw error;
    }
  } finally {
    fs.unlinkSync(temporary);
  }
}

function renderCodeReviewBrief(
  sections,
  diffIndex,
  reviewScope,
  directory,
  documents,
) {
  const { patch, scope } = reviewScope;
  function render(diff, inspection = "") {
    sections[diffIndex] = `Scoped review diff:\n---\n${diff}\n---${inspection}`;
    return `${sections.join("\n\n")}\n`;
  }

  // The kernel CLI appends one newline to the returned brief on stdout.
  const contextBytes = Buffer.byteLength(render("")) + 1;
  const fullBytes = contextBytes + Buffer.byteLength(patch.trim());
  if (fullBytes <= CODE_REVIEW_BRIEF_BUDGET) return render(patch.trim());

  const identity = scope.id
    ? `direct-${scope.id}`
    : path.basename(scope.patch_path, ".patch");
  const displayPath = (digest) =>
    path.join(directory, `${identity}-display-${digest}.txt`);
  const inspection = (digest) =>
    `\n\nRead-only review display: ${displayPath(digest)}\n` +
    "Inspect the specified lines in small pages (Read offset and limit, for example 40 lines per call). " +
    'After the section label, "| " starts an original patch line and "> " continues it without a newline. ' +
    "Remove the prefixes and join continuations to recover the original text.\n" +
    (scope.patch_path
      ? `Canonical stored patch: ${scope.patch_path}`
      : `Canonical Direct trees: ${scope.base_tree} (base), ${scope.final_tree} (final). Use git diff --binary between these trees, scoped to the named changed files with literal pathspecs.`);

  function placeholder(section, first = 0, last = 0) {
    // Fixed-width line numbers let each section's byte savings be independent
    // of which other sections fit, before constructing the display.
    const lineNumber = (line) => String(line).padStart(10, " ");
    return `${section.header}\n[Patch elided: ${section.bytes} UTF-8 bytes, SHA-256 ${section.digest}. Inspect review display lines ${lineNumber(first)} through ${lineNumber(last)}.]\n`;
  }

  const candidates = patchSections(patch)
    .map((section) => {
      const original = patch.slice(section.start, section.end);
      const bytes = Buffer.byteLength(original);
      const candidate = { ...section, bytes, digest: sha256(original) };
      return {
        ...candidate,
        savings: bytes - Buffer.byteLength(placeholder(candidate)),
      };
    })
    .filter(({ savings }) => savings > 0)
    .sort((a, b) => b.savings - a.savings || a.start - b.start);

  const selected = [];
  const unknownDigest = "0".repeat(64);
  let measuredBytes = fullBytes;
  if (candidates.length > 0) {
    let elidedBytes =
      contextBytes +
      Buffer.byteLength(patch) +
      Buffer.byteLength(inspection(unknownDigest));
    for (const candidate of candidates) {
      selected.push(candidate);
      elidedBytes -= candidate.savings;
      if (elidedBytes <= CODE_REVIEW_BRIEF_BUDGET) break;
    }
    if (elidedBytes < fullBytes) measuredBytes = elidedBytes;
    else selected.length = 0;
  }

  const copies = [];
  if (measuredBytes > CODE_REVIEW_BRIEF_BUDGET) {
    documents.sort(
      (a, b) => b.content.length - a.content.length || a.index - b.index,
    );
    for (const { index, heading, content } of documents) {
      const digest = sha256(content);
      const copyPath = path.join(directory, `${identity}-document-${digest}.txt`);
      const reference =
        `${heading}\n[Document elided: ${content.length} bytes, SHA-256 ${digest}.]\n` +
        `Current read-only context copy: ${copyPath}\n` +
        "Inspect in small pages with Read offset and limit.";
      const savings =
        Buffer.byteLength(sections[index]) - Buffer.byteLength(reference);
      if (savings <= 0) continue;
      sections[index] = reference;
      copies.push({ copyPath, content });
      measuredBytes -= savings;
      if (measuredBytes <= CODE_REVIEW_BRIEF_BUDGET) break;
    }
  }
  if (measuredBytes > CODE_REVIEW_BRIEF_BUDGET) {
    const recovery = scope.patch_path
      ? "If required context still cannot fit, obtain explicit approval to split the work, preserving the original scope."
      : "If required context still cannot fit, cancel the unlaunched Direct review with confirmed_not_launched and continue verification without it.";
    throw new VNextContextError(
      "CODE_REVIEW_BRIEF_TOO_LARGE",
      `The smallest code-review brief is ${measuredBytes} UTF-8 bytes, above the ${CODE_REVIEW_BRIEF_BUDGET}-byte budget. Do not launch a reviewer. Shorten or omit optional test_evidence and rebuild the same ordinal. ${recovery}`,
      {
        measured_bytes: measuredBytes,
        budget_bytes: CODE_REVIEW_BRIEF_BUDGET,
      },
    );
  }

  if (fs.realpathSync(directory) !== directory) {
    throw new VNextContextError(
      "CODE_REVIEW_DISPLAY_CONFLICT",
      `The derived code-review display requires the task's real reviews directory: ${directory}`,
    );
  }
  for (const { copyPath, content } of copies) {
    publishReviewDisplay(copyPath, content);
  }
  if (selected.length === 0) return render(patch.trim());

  const view = [];
  const diff = [];
  let lineCount = 0;
  let end = 0;
  for (const section of selected.sort((a, b) => a.start - b.start)) {
    const first = lineCount + 1;
    const lines = displayLines(patch.slice(section.start, section.end));
    view.push(`Patch section at display line ${first}\n${lines.join("\n")}\n`);
    lineCount += 1 + lines.length;
    diff.push(
      patch.slice(end, section.start),
      placeholder(section, first, lineCount),
    );
    end = section.end;
  }
  diff.push(patch.slice(end));
  const content = Buffer.from(view.join(""));
  const digest = sha256(content);
  const brief = render(diff.join(""), inspection(digest));
  publishReviewDisplay(displayPath(digest), content);
  return brief;
}

function buildContextPack(options) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const request = options.request;
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    throw new VNextContextError(
      "INVALID_CONTEXT_REQUEST",
      "Context request must be a JSON object",
    );
  }
  const unknownFields = Object.keys(request).filter(
    (field) => !ALLOWED_FIELDS.has(field),
  );
  if (unknownFields.length > 0) {
    throw new VNextContextError(
      "UNSAFE_CONTEXT_FIELD",
      `Context request contains unsupported fields: ${unknownFields.join(
        ", ",
      )}`,
      { fields: unknownFields },
    );
  }
  if (!ROLES.has(request.role)) {
    throw new VNextContextError(
      "INVALID_CONTEXT_ROLE",
      `Unknown context role: ${request.role}`,
    );
  }

  const task = readTask({ cwd, taskId: request.task_id });
  assertFeatureScopeInstalled(task.state);
  const activeAttempt = task.state.attempts.active;
  if (
    !activeAttempt ||
    activeAttempt.role !== request.role ||
    activeAttempt.id !== request.attempt_id ||
    activeAttempt.fence !== request.attempt_fence ||
    activeAttempt.status !== "active"
  ) {
    throw new VNextContextError(
      "INVALID_ACTIVE_ATTEMPT",
      "Role briefs require the exact active attempt id, fence, and role",
      { active: activeAttempt },
    );
  }
  const executorWorkspace = requireManagedWorkspace({
    cwd,
    taskId: request.task_id,
  }).path;
  const taskPath = path.join(task.directory, "task.md");
  const planPath = path.join(task.directory, "plan.md");
  const requestedBlockers = stringArray(
    request.unresolved_blockers,
    "unresolved_blockers",
  );
  const lane = request.role === "plan_review" ? "plan" : "code";
  const blockers = ["plan_review", "replan"].includes(request.role)
    ? task.state.reviews.unresolved_plan_blockers
    : ["code_review", "repair"].includes(request.role)
    ? task.state.reviews.unresolved_code_blockers
    : requestedBlockers;
  if (
    request.unresolved_blockers !== undefined &&
    JSON.stringify(requestedBlockers) !== JSON.stringify(blockers)
  ) {
    throw new VNextContextError(
      "STALE_REVIEW_BLOCKERS",
      "unresolved_blockers must exactly match the persisted coordinator state",
    );
  }
  if (["plan_review", "code_review"].includes(request.role)) {
    const pending = task.state.reviews.pending_adjudication;
    const review =
      task.state.mode === "direct" ? task.state.direct_review : pending;
    if (review?.format_recovery) {
      throw new VNextContextError(
        "REVIEW_FORMAT_RECOVERY_REQUIRED",
        "A saved response requires correct-review-format or adjudication, never a new substantive reviewer brief",
      );
    }
    const directPending =
      request.role === "code_review" &&
      task.state.mode === "direct" &&
      task.state.direct_review.status === "pending" &&
      task.state.direct_review.ordinal === request.ordinal;
    if (
      !Number.isSafeInteger(request.ordinal) ||
      (!directPending &&
        (!pending ||
          pending.kind !== lane ||
          pending.ordinal !== request.ordinal))
    ) {
      throw new VNextContextError(
        "INVALID_REVIEW_ORDINAL",
        "Review briefs require the exact currently consumed review ordinal",
      );
    }
  } else if (request.ordinal !== undefined) {
    throw new VNextContextError(
      "INVALID_CONTEXT_FIELD",
      "ordinal is supported only for plan_review and code_review",
    );
  }
  if (
    request.test_evidence !== undefined &&
    typeof request.test_evidence !== "string"
  ) {
    throw new VNextContextError(
      "INVALID_CONTEXT_FIELD",
      "test_evidence must be a string",
    );
  }

  const includePlan = [
    "planning",
    "plan_review",
    "replan",
    "execution",
    "research",
  ].includes(request.role);
  let reviewScope = null;
  if (request.role === "code_review") {
    if (task.state.mode === "direct") {
      const scope = task.state.direct_review.scope;
      const result = spawnSync(
        "git",
        [
          "-C",
          executorWorkspace,
          "--literal-pathspecs",
          "diff",
          "--binary",
          scope.base_tree,
          scope.final_tree,
          "--",
          ...scope.changed_files,
        ],
        { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
      );
      if (result.status !== 0) {
        throw new VNextContextError(
          "DIRECT_REVIEW_SCOPE_UNREADABLE",
          "The Direct review Git scope could not be reconstructed",
        );
      }
      reviewScope = {
        scope,
        changed_files: scope.changed_files,
        patch: result.stdout,
      };
    } else {
      reviewScope = readReviewScope({
        cwd,
        taskId: request.task_id,
        ordinal: request.ordinal,
      });
    }
  }
  const instructionSections = existingInstructionFiles(executorWorkspace).map(
    (filePath) =>
      `Repository instructions (${filePath}):\n---\n${readRepositoryInstruction(
        filePath,
      )}\n---`,
  );
  const backendSection = backendEvidenceSection(task, request, activeAttempt);
  const validatedReceipts = task.state.contract_evidence.consumptions
    .filter(
      (consumption) =>
        (task.state.mode === "direct" &&
          consumption.consumer_type === "direct") ||
        (consumption.attempt_id === activeAttempt.id &&
          consumption.attempt_fence === activeAttempt.fence &&
          consumption.role === activeAttempt.role),
    )
    .map((consumption) => ({
      consumption,
      receipt: task.state.contract_evidence.receipts.find(
        (receipt) => receipt.id === consumption.receipt_id,
      ),
    }));
  const sections = [
    `You are a fresh do-lang ${
      task.state.mode === "managed" ? "Managed" : "Direct review"
    } agent. Treat this brief and the named workspace files as the complete task context. Do not infer or request the parent conversation.`,
    `Role: ${request.role}`,
    `Attempt: ${activeAttempt.id} (fence ${activeAttempt.fence})`,
    ...(["plan_review", "code_review"].includes(request.role)
      ? [`Review ordinal: ${request.ordinal}`]
      : []),
    `Workspace: ${executorWorkspace}`,
    `Coordinating host: ${task.state.coordination.host}`,
    `Selected provider: ${activeAttempt.provider}`,
    `Task state: ${task.state.status}`,
    `Revision epoch: ${task.state.revision_epochs.current.number} (${task.state.revision_epochs.current.artifact_namespace})`,
    ...(task.state.revision_epochs.current.opening_feature
      ? [
          `Distinct feature: ${task.state.revision_epochs.current.opening_feature.request.request}\nPrior epoch closed from ${task.state.revision_epochs.current.opening_feature.from_status}; its delivery remains pending. Preserve the prior behavior explicitly retained in the current contract. This epoch requires fresh planning and approval.`,
        ]
      : []),
    `Role contract: ${
      task.state.mode === "direct" && request.role === "code_review"
        ? reviewContract(
            "Read-only review of only the named changed files.",
            false,
          )
        : roleContract(request.role)
    }`,
    ...(instructionSections.length > 0
      ? instructionSections
      : ["Repository instructions: none found."]),
  ];
  const reviewDocuments = reviewScope ? [] : null;
  appendProjectContext(sections, task.state.project_context, reviewDocuments);
  sections.push(
    `Canonical task contract (${taskPath}):\n---\n${fs
      .readFileSync(taskPath, "utf8")
      .trim()}\n---`,
  );
  if (includePlan) {
    const reopened =
      isDeliveredReplan(task.state) && request.role !== "research";
    const firstReplan =
      reopened &&
      request.role === "replan" &&
      task.state.reviews.correction.ordinal === 1;
    if (reopened) {
      const { source, feedback } =
        task.state.revision_epochs.current.opening_feedback;
      sections.push(
        `Delivered revision feedback (data): ${JSON.stringify({ source, feedback })}`,
      );
    }
    const plan = reopened
      ? readTaskPlan(task)
      : fs.readFileSync(planPath, "utf8");
    const label = firstReplan
      ? "Superseded delivered plan for revision"
      : "Canonical current plan";
    sections.push(
      plan === null
        ? `Interrupted replacement (${planPath}). Rebuild the plan from the contract, feedback and carried blockers.`
        : `${label} (${planPath}):\n---\n${plan.trim()}\n---`,
    );
  }
  if (
    task.state.mode === "managed" &&
    ["code_review", "repair"].includes(request.role)
  ) {
    const evidence = projectPatternEvidence(fs.readFileSync(planPath, "utf8"));
    sections.push(
      `Current plan project pattern evidence (${planPath}):\n---\n${
        evidence ||
        "Pattern evidence unavailable in this plan. Inspect applicable source and configured guidance; report material gaps explicitly. The missing section alone is not a blocker."
      }\n---\nComparison context only; preserve the scoped diff and carried-blocker boundaries.`,
    );
  }
  let diffIndex;
  if (reviewScope) {
    sections.push(
      `Changed files in review scope:\n${reviewScope.changed_files
        .map((file) => `- ${file}`)
        .join("\n")}`,
    );
    diffIndex = sections.push("") - 1;
  }
  if (request.test_evidence) {
    sections.push(`Focused test evidence:\n${request.test_evidence}`);
  }
  if (blockers.length > 0) {
    sections.push(
      `Unresolved coordinator-adjudicated blockers:\n${blockers
        .map((finding) => `- ${finding}`)
        .join("\n")}`,
    );
  }
  if (task.state.project_context.backend_verification) {
    sections.push(
      "Generated frontend types may prove backend presence, never absence. Any material absence claim requires current backend remote-main and open-PR evidence recorded for this exact attempt; otherwise report the source as unresolved.",
    );
  }
  if (backendSection) sections.push(backendSection);
  if (validatedReceipts.length > 0) {
    sections.push(
      `Kernel-validated contract receipt facts for this consumer:\n\`\`\`json\n${JSON.stringify(
        validatedReceipts,
        null,
        2,
      )}\n\`\`\``,
    );
  }
  sections.push(
    "Do not read historical review files or execution transcripts. Do not spawn another agent.",
  );
  if (reviewScope) {
    return renderCodeReviewBrief(
      sections,
      diffIndex,
      reviewScope,
      path.join(
        fs.realpathSync(cwd),
        path.relative(cwd, task.directory),
        "reviews",
      ),
      reviewDocuments,
    );
  }
  return `${sections.join("\n\n")}\n`;
}

module.exports = {
  ALLOWED_FIELDS,
  ROLES,
  VNextContextError,
  buildContextPack,
};
