"use strict";

const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const yaml = require("js-yaml");

const ITEM_SCHEMA = "do.backlog-item.v1";
const ITEM_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PRIORITIES = new Set(["critical", "high", "medium", "low"]);
const SEVERITIES = new Set(["critical", "high", "medium", "low", "none"]);
const TYPES = new Set(["task", "bug", "feature", "chore"]);
const STATUSES = new Set(["open", "claimed", "completed", "cancelled"]);
const RELATIONSHIP_KEYS = Object.freeze(["blocked_by", "blocks", "related"]);
const ITEM_KEYS = Object.freeze([
  "schema",
  "id",
  "title",
  "priority",
  "severity",
  "type",
  "status",
  "created_at",
  "updated_at",
  "task_claim",
  "relationships",
  "occurrences",
]);
const SOURCE_KEYS = Object.freeze([
  "detail",
  "project",
  "session",
  "task",
  "url",
]);
const NEAR_DUPLICATE_THRESHOLD = 0.6;
const DEFAULT_LOCK_TIMEOUT_MS = 2_000;
const DEFAULT_LOCK_STALE_MS = 5_000;
const LOCK_SCHEMA = "do.backlog-writer-lock.v1";
const RECOVERY_SCHEMA = "do.backlog-lock-recovery.v1";
const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const STAGING_FILE_PATTERN =
  /^\.[a-z0-9]+(?:-[a-z0-9]+)*\.[1-9][0-9]*\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/;
const LOCK_TOMBSTONE_PATTERN =
  /^\.writer\.lock\.(?:recovered|released)\.[1-9][0-9]*\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const LOCK_STAGING_PATTERN =
  /^\.writer\.lock\.staging\.([0-9a-f]{16})\.([1-9][0-9]*)\.([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;

class BacklogError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "BacklogError";
    this.code = code;
    this.details = details;
  }
}

function hasOwn(value, key) {
  return Boolean(value && Object.prototype.hasOwnProperty.call(value, key));
}

function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function exactKeys(value, expected, label) {
  if (!isPlainObject(value)) {
    throw new BacklogError("INVALID_ITEM", `${label} must be an object`);
  }
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (stableJson(actual) !== stableJson(wanted)) {
    throw new BacklogError(
      "INVALID_ITEM",
      `${label} has unknown or missing fields`,
      {
        actual,
        expected: wanted,
      },
    );
  }
}

function assertItemId(value, field = "id") {
  if (typeof value !== "string" || !ITEM_ID_PATTERN.test(value)) {
    throw new BacklogError(
      "INVALID_ID",
      `${field} must be lowercase kebab-case`,
      {
        [field]: value,
      },
    );
  }
  return value;
}

function nonEmptyText(value, field, options = {}) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new BacklogError(
      "INVALID_ITEM",
      `${field} must be a non-empty string`,
    );
  }
  const normalized = value.replace(/\r\n/g, "\n").trim();
  if (options.oneLine && /\n/.test(normalized)) {
    throw new BacklogError("INVALID_ITEM", `${field} must be one line`);
  }
  if (normalized.length > (options.maximum || 20_000)) {
    throw new BacklogError("INVALID_ITEM", `${field} is too long`);
  }
  return normalized;
}

function optionalText(value, field) {
  if (value === null || value === undefined || value === "") return null;
  return nonEmptyText(value, field);
}

function isoTimestamp(value, field) {
  if (
    typeof value !== "string" ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  ) {
    throw new BacklogError(
      "INVALID_ITEM",
      `${field} must be a canonical ISO timestamp`,
      {
        [field]: value,
      },
    );
  }
  return value;
}

function normalizeInputTimestamp(value, field) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T/.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    throw new BacklogError(
      "INVALID_ITEM",
      `${field} must be an ISO timestamp`,
      {
        [field]: value,
      },
    );
  }
  return new Date(value).toISOString();
}

function sortedUniqueIds(value, field) {
  if (!Array.isArray(value)) {
    throw new BacklogError("INVALID_ITEM", `${field} must be an array`);
  }
  const normalized = value.map((entry) => assertItemId(entry, field));
  const sorted = [...new Set(normalized)].sort();
  if (stableJson(normalized) !== stableJson(sorted)) {
    throw new BacklogError(
      "INVALID_ITEM",
      `${field} must contain sorted unique ids`,
    );
  }
  return normalized;
}

function validateSource(value, field = "occurrence.source") {
  if (!isPlainObject(value)) {
    throw new BacklogError("INVALID_ITEM", `${field} must be an object`);
  }
  const keys = Object.keys(value).sort();
  if (keys.length === 0 || keys.some((key) => !SOURCE_KEYS.includes(key))) {
    throw new BacklogError(
      "INVALID_ITEM",
      `${field} must contain only project, task, session, url, or detail`,
    );
  }
  const result = {};
  for (const key of keys)
    result[key] = nonEmptyText(value[key], `${field}.${key}`, {
      oneLine: true,
    });
  return result;
}

function validateOccurrence(value, index) {
  const label = `occurrences[${index}]`;
  if (!isPlainObject(value)) {
    throw new BacklogError("INVALID_ITEM", `${label} must be an object`);
  }
  if (value.kind === "observation") {
    exactKeys(
      value,
      [
        "kind",
        "identity",
        "source",
        "observed_outcome",
        "actual_impact",
        "observed_at",
      ],
      label,
    );
    if (!/^[a-f0-9]{64}$/.test(value.identity || "")) {
      throw new BacklogError(
        "INVALID_ITEM",
        `${label}.identity must be a sha256 digest`,
      );
    }
    return {
      kind: "observation",
      identity: value.identity,
      source: validateSource(value.source, `${label}.source`),
      observed_outcome: nonEmptyText(
        value.observed_outcome,
        `${label}.observed_outcome`,
      ),
      actual_impact: nonEmptyText(
        value.actual_impact,
        `${label}.actual_impact`,
      ),
      observed_at: isoTimestamp(value.observed_at, `${label}.observed_at`),
    };
  }
  throw new BacklogError("INVALID_ITEM", `${label}.kind is unsupported`, {
    kind: value.kind || null,
  });
}

function validateItem(value, options = {}) {
  const cancelled = value?.status === "cancelled";
  exactKeys(
    value,
    cancelled ? [...ITEM_KEYS, "cancellation_reason"] : ITEM_KEYS,
    "frontmatter",
  );
  if (value.schema !== ITEM_SCHEMA) {
    throw new BacklogError(
      "UNKNOWN_SCHEMA",
      `Unsupported backlog schema: ${value.schema || "missing"}`,
    );
  }
  const id = assertItemId(value.id);
  if (options.expectedId && id !== options.expectedId) {
    throw new BacklogError(
      "ITEM_ID_MISMATCH",
      `Item ${id} is stored as ${options.expectedId}.md`,
      {
        id,
        expected_id: options.expectedId,
      },
    );
  }
  if (!PRIORITIES.has(value.priority)) {
    throw new BacklogError("INVALID_ITEM", "priority is invalid", {
      priority: value.priority,
    });
  }
  if (!SEVERITIES.has(value.severity)) {
    throw new BacklogError("INVALID_ITEM", "severity is invalid", {
      severity: value.severity,
    });
  }
  if (!TYPES.has(value.type)) {
    throw new BacklogError("INVALID_ITEM", "type is invalid", {
      type: value.type,
    });
  }
  if (!STATUSES.has(value.status)) {
    throw new BacklogError("INVALID_ITEM", "status is invalid", {
      status: value.status,
    });
  }
  const taskClaim =
    value.task_claim === null
      ? null
      : nonEmptyText(value.task_claim, "task_claim", {
          oneLine: true,
          maximum: 1_000,
        });
  if ((value.status === "claimed") !== (taskClaim !== null)) {
    throw new BacklogError(
      "INVALID_ITEM",
      "claimed items require task_claim and all other items require null task_claim",
    );
  }
  if (
    cancelled &&
    (typeof value.cancellation_reason !== "string" ||
      value.cancellation_reason.trim().length === 0)
  ) {
    throw new BacklogError(
      "INVALID_ITEM",
      "cancellation_reason must be a non-empty string",
    );
  }
  exactKeys(value.relationships, RELATIONSHIP_KEYS, "relationships");
  const relationships = {};
  for (const key of RELATIONSHIP_KEYS) {
    relationships[key] = sortedUniqueIds(
      value.relationships[key],
      `relationships.${key}`,
    );
    if (relationships[key].includes(id)) {
      throw new BacklogError(
        "INVALID_ITEM",
        `relationships.${key} cannot reference the item itself`,
      );
    }
  }
  if (!Array.isArray(value.occurrences)) {
    throw new BacklogError("INVALID_ITEM", "occurrences must be an array");
  }
  const occurrences = value.occurrences.map(validateOccurrence);
  const identities = occurrences.map((entry) => entry.identity);
  if (new Set(identities).size !== identities.length) {
    throw new BacklogError(
      "INVALID_ITEM",
      "occurrence identities must be unique",
    );
  }
  const createdAt = isoTimestamp(value.created_at, "created_at");
  const updatedAt = isoTimestamp(value.updated_at, "updated_at");
  if (Date.parse(updatedAt) < Date.parse(createdAt)) {
    throw new BacklogError(
      "INVALID_ITEM",
      "updated_at cannot precede created_at",
    );
  }
  return {
    schema: ITEM_SCHEMA,
    id,
    title: nonEmptyText(value.title, "title", { oneLine: true, maximum: 300 }),
    priority: value.priority,
    severity: value.severity,
    type: value.type,
    status: value.status,
    created_at: createdAt,
    updated_at: updatedAt,
    task_claim: taskClaim,
    relationships,
    occurrences,
    ...(cancelled ? { cancellation_reason: value.cancellation_reason } : {}),
  };
}

function parseNarrative(body) {
  const normalized = body.replace(/\r\n/g, "\n").trim();
  const match = normalized.match(
    /^## Problem\n\n([\s\S]+?)\n\n## Desired outcome\n\n([\s\S]+?)(?:\n\n## Context\n\n([\s\S]+))?$/,
  );
  if (!match) {
    throw new BacklogError(
      "INVALID_ITEM",
      "Item body must contain Problem and Desired outcome, followed by optional Context",
    );
  }
  return {
    problem: nonEmptyText(match[1], "Problem"),
    desired_outcome: nonEmptyText(match[2], "Desired outcome"),
    context: optionalText(match[3], "Context"),
  };
}

function parseItem(content, options = {}) {
  if (typeof content !== "string" || !content.startsWith("---\n")) {
    throw new BacklogError(
      "INVALID_ITEM",
      "Item must start with YAML frontmatter",
    );
  }
  const end = content.indexOf("\n---\n", 4);
  if (end < 0)
    throw new BacklogError(
      "INVALID_ITEM",
      "Item frontmatter is not terminated",
    );
  let data;
  try {
    data = yaml.safeLoad(content.slice(4, end), { schema: yaml.JSON_SCHEMA });
  } catch (error) {
    throw new BacklogError(
      "INVALID_ITEM",
      `Invalid item YAML: ${error.message}`,
    );
  }
  return {
    ...validateItem(data, options),
    ...parseNarrative(content.slice(end + 5)),
  };
}

function renderItem(value) {
  const frontmatterValue = {};
  for (const key of ITEM_KEYS) frontmatterValue[key] = value[key];
  if (hasOwn(value, "cancellation_reason"))
    frontmatterValue.cancellation_reason = value.cancellation_reason;
  const data = validateItem(frontmatterValue);
  const frontmatter = yaml
    .safeDump(data, {
      schema: yaml.JSON_SCHEMA,
      noCompatMode: true,
      noRefs: true,
      lineWidth: 120,
      sortKeys: false,
    })
    .trimEnd();
  const problem = nonEmptyText(value.problem, "Problem");
  const desired = nonEmptyText(value.desired_outcome, "Desired outcome");
  const context = optionalText(value.context, "Context");
  return `---\n${frontmatter}\n---\n\n## Problem\n\n${problem}\n\n## Desired outcome\n\n${desired}${context ? `\n\n## Context\n\n${context}` : ""}\n`;
}

function makeObservation(value) {
  exactKeys(
    value,
    ["source", "observed_outcome", "actual_impact", "observed_at"],
    "observation",
  );
  const canonical = {
    source: validateSource(value.source, "observation.source"),
    observed_outcome: nonEmptyText(
      value.observed_outcome,
      "observation.observed_outcome",
    ),
    actual_impact: nonEmptyText(
      value.actual_impact,
      "observation.actual_impact",
    ),
    observed_at: normalizeInputTimestamp(
      value.observed_at,
      "observation.observed_at",
    ),
  };
  return validateOccurrence(
    {
      kind: "observation",
      identity: sha256(stableJson(canonical)),
      ...canonical,
    },
    0,
  );
}

function command(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.error || result.status !== 0) {
    throw new BacklogError(
      "GIT_CONTEXT_REQUIRED",
      "Backlog requires a registered Git worktree",
      {
        args,
        cause:
          result.error?.code || result.stderr.trim() || `exit_${result.status}`,
      },
    );
  }
  return result.stdout.trim();
}

function assertRealDirectory(directory, label) {
  let real;
  try {
    real = fs.realpathSync(directory);
  } catch (error) {
    throw new BacklogError("UNSAFE_PATH", `${label} is unreadable`, {
      path: directory,
      cause: error.code || error.message,
    });
  }
  if (real !== path.resolve(directory)) {
    throw new BacklogError(
      "SYMLINKED_PATH",
      `${label} must not contain symlinks`,
      {
        path: directory,
        real_path: real,
      },
    );
  }
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new BacklogError(
      "UNSAFE_PATH",
      `${label} must be a non-symlink directory`,
      {
        path: directory,
      },
    );
  }
  return real;
}

function resolveBacklogRoot(cwd = process.cwd()) {
  const requested = path.resolve(cwd);
  const worktreeRoot = path.resolve(
    command(requested, ["rev-parse", "--show-toplevel"]),
  );
  const commonDirectory = path.resolve(
    command(requested, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]),
  );
  assertRealDirectory(worktreeRoot, "Git worktree");
  assertRealDirectory(commonDirectory, "Git common directory");
  const registered = command(requested, ["worktree", "list", "--porcelain"])
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => path.resolve(line.slice("worktree ".length)));
  if (!registered.includes(worktreeRoot)) {
    throw new BacklogError(
      "UNREGISTERED_WORKTREE",
      "Current Git worktree is not registered",
      {
        worktree: worktreeRoot,
      },
    );
  }
  const authority = {
    worktree_root: worktreeRoot,
    git_common_dir: commonDirectory,
    root: path.join(commonDirectory, "do-lang", "backlog", "v1"),
  };
  let current = commonDirectory;
  for (const segment of ["do-lang", "backlog", "v1"]) {
    current = path.join(current, segment);
    const stat = lstatOrNull(current);
    if (!stat) break;
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new BacklogError(
        "UNSAFE_PATH",
        `Backlog authority component ${current} must be a non-symlink directory`,
        { path: current },
      );
    }
  }
  return authority;
}

function lstatOrNull(filePath) {
  try {
    return fs.lstatSync(filePath);
  } catch (error) {
    if (error && error.code === "ENOENT") return null;
    throw new BacklogError("UNREADABLE_PATH", `Cannot inspect ${filePath}`, {
      path: filePath,
      cause: error.code || error.message,
    });
  }
}

function assertDirectory(filePath, label) {
  const stat = lstatOrNull(filePath);
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new BacklogError(
      "UNSAFE_PATH",
      `${label} must be a non-symlink directory`,
      {
        path: filePath,
      },
    );
  }
}

function ensureAuthority(authority) {
  assertDirectory(authority.git_common_dir, "Git common directory");
  let current = authority.git_common_dir;
  for (const segment of ["do-lang", "backlog", "v1"]) {
    current = path.join(current, segment);
    const stat = lstatOrNull(current);
    if (!stat) {
      try {
        fs.mkdirSync(current, { mode: 0o700 });
      } catch (error) {
        if (!error || error.code !== "EEXIST") throw error;
      }
    }
    assertDirectory(current, segment);
  }
  for (const segment of ["active", "archive"]) {
    const directory = path.join(current, segment);
    const stat = lstatOrNull(directory);
    if (!stat) {
      try {
        fs.mkdirSync(directory, { mode: 0o700 });
      } catch (error) {
        if (!error || error.code !== "EEXIST") throw error;
      }
    }
    assertDirectory(directory, segment);
  }
}

function safeItemPath(directory, id) {
  assertItemId(id);
  assertDirectory(directory, "backlog directory");
  return path.join(directory, `${id}.md`);
}

function readDirectory(directory, location) {
  assertDirectory(directory, `${location} backlog directory`);
  const result = [];
  for (const entry of fs
    .readdirSync(directory, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    if (
      !entry.isFile() ||
      entry.isSymbolicLink() ||
      !entry.name.endsWith(".md")
    ) {
      throw new BacklogError(
        "UNSAFE_PATH",
        `${location} contains an unsupported entry`,
        {
          path: path.join(directory, entry.name),
        },
      );
    }
    const id = entry.name.slice(0, -3);
    assertItemId(id, "filename");
    const filePath = safeItemPath(directory, id);
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new BacklogError(
        "UNSAFE_PATH",
        "Backlog items must be regular non-symlink files",
        {
          path: filePath,
        },
      );
    }
    const bytes = fs.readFileSync(filePath);
    result.push({
      ...parseItem(bytes.toString("utf8"), { expectedId: id }),
      location,
      path: filePath,
      sha256: sha256(bytes),
    });
  }
  return result;
}

function loadStore(authority) {
  const rootEntries = fs.readdirSync(authority.root, { withFileTypes: true });
  for (const entry of rootEntries) {
    const allowedDirectory = ["active", "archive"].includes(entry.name);
    const allowedLock = entry.name === "writer.lock";
    const allowedLockStaging = LOCK_STAGING_PATTERN.test(entry.name);
    if (
      (allowedDirectory && entry.isDirectory() && !entry.isSymbolicLink()) ||
      (allowedLock && entry.isDirectory() && !entry.isSymbolicLink()) ||
      (allowedLockStaging && entry.isDirectory() && !entry.isSymbolicLink())
    ) {
      continue;
    }
    throw new BacklogError(
      "UNSAFE_PATH",
      "Backlog authority contains an unsupported entry",
      {
        path: path.join(authority.root, entry.name),
      },
    );
  }
  const active = readDirectory(path.join(authority.root, "active"), "active");
  const archive = readDirectory(
    path.join(authority.root, "archive"),
    "archive",
  );
  const items = [...active, ...archive].sort((left, right) =>
    left.id.localeCompare(right.id),
  );
  const ids = items.map((item) => item.id);
  const duplicate = ids.find((id, index) => ids.indexOf(id) !== index);
  if (duplicate) {
    throw new BacklogError(
      "DUPLICATE_ITEM_ID",
      `Item ${duplicate} exists in active and archive`,
      {
        id: duplicate,
      },
    );
  }
  for (const item of active) {
    if (item.status === "cancelled") {
      throw new BacklogError(
        "INVALID_ITEM",
        `Cancelled item ${item.id} must be archived`,
      );
    }
  }
  for (const item of archive) {
    if (item.status !== "completed" && item.status !== "cancelled") {
      throw new BacklogError(
        "INVALID_ITEM",
        `Archived item ${item.id} must be completed or cancelled`,
      );
    }
  }
  return { active, archive, items };
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    return null;
  }
}

function readLockOwner(lockPath, nowMs) {
  const ownerPath = path.join(lockPath, "owner.json");
  const ownerStat = lstatOrNull(ownerPath);
  if (!ownerStat || ownerStat.isSymbolicLink() || !ownerStat.isFile()) {
    throw new BacklogError(
      "BACKLOG_LOCK_RECOVERY_REQUIRED",
      "Backlog writer lock owner is missing or unsafe; inspect it before recovery",
      { path: lockPath },
    );
  }
  let owner;
  try {
    owner = JSON.parse(fs.readFileSync(ownerPath, "utf8"));
  } catch (error) {
    throw new BacklogError(
      "BACKLOG_LOCK_RECOVERY_REQUIRED",
      "Backlog writer lock owner is unreadable; inspect it before recovery",
      { path: lockPath, cause: error.message },
    );
  }
  const acquiredMs = Date.parse(owner?.acquired_at);
  const keys =
    owner && typeof owner === "object" ? Object.keys(owner).sort() : [];
  if (
    stableJson(keys) !==
      stableJson(["acquired_at", "hostname", "pid", "schema", "token"]) ||
    owner.schema !== LOCK_SCHEMA ||
    !Number.isSafeInteger(owner.pid) ||
    owner.pid < 1 ||
    typeof owner.hostname !== "string" ||
    owner.hostname.length === 0 ||
    typeof owner.token !== "string" ||
    owner.token.length === 0 ||
    !Number.isFinite(acquiredMs) ||
    acquiredMs > nowMs
  ) {
    throw new BacklogError(
      "BACKLOG_LOCK_RECOVERY_REQUIRED",
      "Backlog writer lock ownership is ambiguous; inspect it before recovery",
      { path: lockPath, owner },
    );
  }
  return { owner, acquiredMs };
}

function lockOwned(lock) {
  const stat = lstatOrNull(lock.path);
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return false;
  if (stat.dev !== lock.identity.dev || stat.ino !== lock.identity.ino)
    return false;
  try {
    const value = JSON.parse(
      fs.readFileSync(path.join(lock.path, "owner.json"), "utf8"),
    );
    return value.token === lock.token;
  } catch {
    return false;
  }
}

function sameIdentity(left, right) {
  return Boolean(
    left && right && left.dev === right.dev && left.ino === right.ino,
  );
}

function readRecoveryMarker(lockPath, nowMs) {
  const markerPath = path.join(lockPath, "recovery.json");
  const stat = lstatOrNull(markerPath);
  if (!stat) return null;
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new BacklogError(
      "BACKLOG_LOCK_RECOVERY_REQUIRED",
      "Backlog lock recovery marker is not a regular non-symlink file",
      { path: markerPath },
    );
  }
  let marker;
  try {
    marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
  } catch (error) {
    throw new BacklogError(
      "BACKLOG_LOCK_RECOVERY_REQUIRED",
      "Backlog lock recovery marker is unreadable; inspect it before recovery",
      { path: markerPath, cause: error.message },
    );
  }
  const current = lstatOrNull(markerPath);
  const acquiredMs = Date.parse(marker?.acquired_at);
  const keys =
    marker && typeof marker === "object" ? Object.keys(marker).sort() : [];
  if (
    !sameIdentity(stat, current) ||
    stableJson(keys) !==
      stableJson([
        "acquired_at",
        "expected_lock_token",
        "hostname",
        "pid",
        "schema",
        "token",
      ]) ||
    marker.schema !== RECOVERY_SCHEMA ||
    typeof marker.expected_lock_token !== "string" ||
    marker.expected_lock_token.length === 0 ||
    !Number.isSafeInteger(marker.pid) ||
    marker.pid < 1 ||
    typeof marker.hostname !== "string" ||
    marker.hostname.length === 0 ||
    typeof marker.token !== "string" ||
    !UUID_V4_PATTERN.test(marker.token) ||
    !Number.isFinite(acquiredMs) ||
    acquiredMs > nowMs
  ) {
    throw new BacklogError(
      "BACKLOG_LOCK_RECOVERY_REQUIRED",
      "Backlog lock recovery marker ownership is ambiguous; inspect it before recovery",
      { path: markerPath, marker },
    );
  }
  return {
    path: markerPath,
    marker,
    acquiredMs,
    identity: { dev: stat.dev, ino: stat.ino },
  };
}

function removeExactRecoveryMarker(expected) {
  const stat = lstatOrNull(expected.path);
  if (!stat) return;
  if (
    stat.isSymbolicLink() ||
    !stat.isFile() ||
    !sameIdentity(stat, expected.identity)
  ) {
    throw new BacklogError(
      "LOCK_OWNERSHIP_LOST",
      "Backlog lock recovery marker identity changed during cleanup",
      { path: expected.path },
    );
  }
  let marker;
  try {
    marker = JSON.parse(fs.readFileSync(expected.path, "utf8"));
  } catch (error) {
    throw new BacklogError(
      "LOCK_OWNERSHIP_LOST",
      "Backlog lock recovery marker changed during cleanup",
      { path: expected.path, cause: error.message },
    );
  }
  const current = lstatOrNull(expected.path);
  if (
    !sameIdentity(stat, current) ||
    stableJson(marker) !== stableJson(expected.marker)
  ) {
    throw new BacklogError(
      "LOCK_OWNERSHIP_LOST",
      "Backlog lock recovery marker changed during cleanup",
      { path: expected.path },
    );
  }
  fs.unlinkSync(expected.path);
}

function publishLock(authority, owner) {
  const lockPath = path.join(authority.root, "writer.lock");
  const hostIdentity = sha256(owner.hostname).slice(0, 16);
  const stagingPath = path.join(
    authority.root,
    `.writer.lock.staging.${hostIdentity}.${owner.pid}.${owner.token}`,
  );
  fs.mkdirSync(stagingPath, { mode: 0o700 });
  const stagingStat = fs.lstatSync(stagingPath);
  try {
    fs.writeFileSync(
      path.join(stagingPath, "owner.json"),
      `${JSON.stringify(owner)}\n`,
      { encoding: "utf8", flag: "wx", mode: 0o600 },
    );
    try {
      fs.renameSync(stagingPath, lockPath);
    } catch (error) {
      if (lstatOrNull(lockPath)) return null;
      throw error;
    }
    const publishedStat = fs.lstatSync(lockPath);
    if (
      publishedStat.dev !== stagingStat.dev ||
      publishedStat.ino !== stagingStat.ino
    ) {
      throw new BacklogError(
        "LOCK_OWNERSHIP_LOST",
        "Published backlog writer lock identity changed",
        { path: lockPath },
      );
    }
    return {
      path: lockPath,
      token: owner.token,
      identity: { dev: publishedStat.dev, ino: publishedStat.ino },
    };
  } finally {
    const remaining = lstatOrNull(stagingPath);
    if (remaining) {
      if (
        remaining.isSymbolicLink() ||
        !remaining.isDirectory() ||
        remaining.dev !== stagingStat.dev ||
        remaining.ino !== stagingStat.ino
      ) {
        throw new BacklogError(
          "LOCK_OWNERSHIP_LOST",
          "Backlog lock staging identity changed",
          { path: stagingPath },
        );
      }
      fs.rmSync(stagingPath, { recursive: true });
    }
  }
}

function acquireLock(authority, options = {}) {
  const timeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    throw new BacklogError(
      "INVALID_LOCK_TIMEOUT",
      "lock timeout must be between 1 and 30000ms",
    );
  }
  const staleMs = options.lockStaleMs ?? DEFAULT_LOCK_STALE_MS;
  if (!Number.isSafeInteger(staleMs) || staleMs < 1) {
    throw new BacklogError(
      "INVALID_LOCK_STALE_WINDOW",
      "lock stale window must be a positive safe integer",
    );
  }
  const lockPath = path.join(authority.root, "writer.lock");
  const deadline = Date.now() + timeoutMs;
  const nowMs = options.lockNowMs || (() => Date.now());
  const processAlive = options.processAlive || isProcessAlive;
  const hostname = options.hostname || os.hostname();
  let recovered = false;
  while (true) {
    let stat = lstatOrNull(lockPath);
    if (!stat) {
      const published = publishLock(authority, {
        schema: LOCK_SCHEMA,
        pid: process.pid,
        hostname,
        token: crypto.randomUUID(),
        acquired_at: new Date(nowMs()).toISOString(),
      });
      if (published) return published;
      stat = lstatOrNull(lockPath);
      if (!stat) continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new BacklogError(
        "UNSAFE_PATH",
        "Backlog writer lock is not a non-symlink directory",
        {
          path: lockPath,
        },
      );
    }
    const observedNow = nowMs();
    let lockOwner;
    try {
      lockOwner = readLockOwner(lockPath, observedNow);
    } catch (error) {
      const current = lstatOrNull(lockPath);
      if (!sameIdentity(stat, current)) continue;
      throw error;
    }
    const current = lstatOrNull(lockPath);
    if (!sameIdentity(stat, current)) continue;
    const { owner: existing, acquiredMs } = lockOwner;
    if (existing.hostname !== hostname) {
      throw new BacklogError(
        "BACKLOG_LOCK_RECOVERY_REQUIRED",
        "Backlog writer lock belongs to another host; liveness is ambiguous",
        { path: lockPath, owner: existing },
      );
    }
    const alive = processAlive(existing.pid);
    const stale = observedNow - acquiredMs >= staleMs;
    if (alive === false && stale && !recovered) {
      const recoveryPath = path.join(lockPath, "recovery.json");
      const tombstonePath = path.join(
        authority.root,
        `.writer.lock.recovered.${process.pid}.${crypto.randomUUID()}`,
      );
      const existingRecovery = readRecoveryMarker(lockPath, observedNow);
      if (existingRecovery) {
        if (
          existingRecovery.marker.expected_lock_token !== existing.token ||
          existingRecovery.marker.hostname !== hostname
        ) {
          throw new BacklogError(
            "BACKLOG_LOCK_RECOVERY_REQUIRED",
            "Backlog lock recovery marker does not identify this same-host lock; inspect it before recovery",
            { path: recoveryPath, marker: existingRecovery.marker },
          );
        }
        const recoveryAlive = processAlive(existingRecovery.marker.pid);
        if (recoveryAlive === null) {
          throw new BacklogError(
            "BACKLOG_LOCK_RECOVERY_REQUIRED",
            "Backlog lock recovery marker owner liveness is ambiguous; inspect it before recovery",
            { path: recoveryPath, marker: existingRecovery.marker },
          );
        }
        const recoveryStale =
          observedNow - existingRecovery.acquiredMs >= staleMs;
        if (recoveryAlive === false && recoveryStale) {
          const unchanged = lstatOrNull(lockPath);
          if (!sameIdentity(stat, unchanged)) continue;
          removeExactRecoveryMarker(existingRecovery);
          continue;
        }
        if (Date.now() >= deadline) {
          throw new BacklogError(
            "BACKLOG_LOCKED",
            recoveryAlive
              ? "Another live writer is recovering the stale backlog lock"
              : "A dead recovery claim is recent; retry after the stale window",
            { path: recoveryPath, marker: existingRecovery.marker },
          );
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        continue;
      }
      let ownedRecovery = null;
      try {
        const recovery = {
          schema: RECOVERY_SCHEMA,
          expected_lock_token: existing.token,
          pid: process.pid,
          hostname,
          token: crypto.randomUUID(),
          acquired_at: new Date(observedNow).toISOString(),
        };
        fs.writeFileSync(
          recoveryPath,
          `${JSON.stringify(recovery)}\n`,
          { encoding: "utf8", flag: "wx", mode: 0o600 },
        );
        const recoveryStat = fs.lstatSync(recoveryPath);
        ownedRecovery = {
          path: recoveryPath,
          marker: recovery,
          identity: { dev: recoveryStat.dev, ino: recoveryStat.ino },
        };
        const claimed = readLockOwner(lockPath, nowMs()).owner;
        const claimedStat = fs.lstatSync(lockPath);
        if (
          claimed.token !== existing.token ||
          claimedStat.dev !== stat.dev ||
          claimedStat.ino !== stat.ino
        ) {
          throw new BacklogError(
            "BACKLOG_LOCKED",
            "Backlog writer lock changed while stale recovery was being claimed",
            { path: lockPath, owner: claimed },
          );
        }
        fs.renameSync(lockPath, tombstonePath);
        fs.rmSync(tombstonePath, { recursive: true, force: true });
        recovered = true;
        continue;
      } catch (recoveryError) {
        if (ownedRecovery) {
          try {
            removeExactRecoveryMarker(ownedRecovery);
          } catch (cleanupError) {
            throw new BacklogError(
              "BACKLOG_LOCK_RECOVERY_REQUIRED",
              "Backlog recovery claim could not be removed safely; inspect it before recovery",
              { path: recoveryPath, cause: cleanupError.message },
            );
          }
        }
        if (recoveryError instanceof BacklogError) throw recoveryError;
        if (recoveryError?.code === "EEXIST") {
          if (Date.now() < deadline) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
          }
          continue;
        }
        if (recoveryError?.code === "ENOENT") continue;
        throw new BacklogError(
          "BACKLOG_LOCK_RECOVERY_REQUIRED",
          "Dead-owner backlog lock could not be recovered safely",
          { path: lockPath, cause: recoveryError.message },
        );
      }
    }
    if (alive === null) {
      throw new BacklogError(
        "BACKLOG_LOCK_RECOVERY_REQUIRED",
        "Backlog writer lock owner liveness is ambiguous; inspect it before recovery",
        { path: lockPath, owner: existing },
      );
    }
    if (Date.now() >= deadline) {
      throw new BacklogError(
        "BACKLOG_LOCKED",
        alive
          ? "Backlog writer lock is held by a live owner"
          : "Backlog writer lock has a recent dead owner; retry after the stale window",
        {
          path: lockPath,
          owner: existing,
          stale,
        },
      );
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}

function removeLockTombstone(entryPath) {
  let stat;
  try {
    stat = fs.lstatSync(entryPath);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new BacklogError(
      "UNSAFE_PATH",
      "Backlog lock recovery residue is not a non-symlink directory",
      { path: entryPath },
    );
  }
  let entries;
  try {
    entries = fs.readdirSync(entryPath, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  if (
    entries.some(
      (entry) =>
        !["owner.json", "recovery.json"].includes(entry.name) ||
        !entry.isFile() ||
        entry.isSymbolicLink(),
    )
  ) {
    throw new BacklogError(
      "UNSAFE_PATH",
      "Backlog lock recovery residue contains an unsupported entry",
      { path: entryPath },
    );
  }
  fs.rmSync(entryPath, { recursive: true, force: true });
}

function recoverInterruptedResidue(authority, options) {
  const nowMs = options.lockNowMs || (() => Date.now());
  const processAlive = options.processAlive || isProcessAlive;
  const hostname = options.hostname || os.hostname();
  const staleMs = options.lockStaleMs ?? DEFAULT_LOCK_STALE_MS;
  const hostIdentity = sha256(hostname).slice(0, 16);
  for (const entry of fs.readdirSync(authority.root, { withFileTypes: true })) {
    if (LOCK_TOMBSTONE_PATTERN.test(entry.name)) {
      removeLockTombstone(path.join(authority.root, entry.name));
      continue;
    }
    const stagingMatch = entry.name.match(LOCK_STAGING_PATTERN);
    if (!stagingMatch) continue;
    const entryPath = path.join(authority.root, entry.name);
    let stat;
    try {
      stat = fs.lstatSync(entryPath);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    if (
      entry.isSymbolicLink() ||
      !entry.isDirectory() ||
      stat.isSymbolicLink()
    ) {
      throw new BacklogError(
        "UNSAFE_PATH",
        "Backlog lock staging residue is not a non-symlink directory",
        { path: entryPath },
      );
    }
    let entries;
    try {
      entries = fs.readdirSync(entryPath, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    if (
      entries.some(
        (child) =>
          child.name !== "owner.json" ||
          !child.isFile() ||
          child.isSymbolicLink(),
      )
    ) {
      throw new BacklogError(
        "UNSAFE_PATH",
        "Backlog lock staging residue contains an unsupported entry",
        { path: entryPath },
      );
    }
    if (stagingMatch[1] !== hostIdentity) {
      throw new BacklogError(
        "BACKLOG_LOCK_RECOVERY_REQUIRED",
        "Backlog lock staging residue belongs to another host",
        { path: entryPath },
      );
    }
    const pid = Number(stagingMatch[2]);
    const alive = processAlive(pid);
    if (alive === null) {
      throw new BacklogError(
        "BACKLOG_LOCK_RECOVERY_REQUIRED",
        "Backlog lock staging owner liveness is ambiguous",
        { path: entryPath, pid },
      );
    }
    if (alive) continue;
    const ageMs = nowMs() - stat.mtimeMs;
    if (!Number.isFinite(ageMs) || ageMs < 0) {
      throw new BacklogError(
        "BACKLOG_LOCK_RECOVERY_REQUIRED",
        "Backlog lock staging residue age is ambiguous",
        { path: entryPath },
      );
    }
    if (ageMs >= staleMs) {
      let current;
      try {
        current = fs.lstatSync(entryPath);
      } catch (error) {
        if (error?.code === "ENOENT") continue;
        throw error;
      }
      if (current.dev !== stat.dev || current.ino !== stat.ino) {
        throw new BacklogError(
          "LOCK_OWNERSHIP_LOST",
          "Backlog lock staging identity changed during cleanup",
          { path: entryPath },
        );
      }
      fs.rmSync(entryPath, { recursive: true, force: true });
    }
  }
  for (const location of ["active", "archive"]) {
    const directory = path.join(authority.root, location);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!STAGING_FILE_PATTERN.test(entry.name)) continue;
      const entryPath = path.join(directory, entry.name);
      const stat = fs.lstatSync(entryPath);
      if (entry.isSymbolicLink() || !entry.isFile() || stat.isSymbolicLink()) {
        throw new BacklogError(
          "UNSAFE_PATH",
          "Backlog staging residue is not a regular non-symlink file",
          { path: entryPath },
        );
      }
      fs.unlinkSync(entryPath);
    }
  }
}

function releaseLock(lock) {
  if (!lockOwned(lock)) {
    throw new BacklogError(
      "LOCK_OWNERSHIP_LOST",
      "Backlog writer lock identity changed",
      {
        path: lock.path,
      },
    );
  }
  const tombstonePath = path.join(
    path.dirname(lock.path),
    `.writer.lock.released.${process.pid}.${crypto.randomUUID()}`,
  );
  fs.renameSync(lock.path, tombstonePath);
  const moved = lstatOrNull(tombstonePath);
  if (
    moved &&
    (moved.dev !== lock.identity.dev || moved.ino !== lock.identity.ino)
  ) {
    throw new BacklogError(
      "LOCK_OWNERSHIP_LOST",
      "Backlog writer lock identity changed during release",
      { path: lock.path },
    );
  }
  removeLockTombstone(tombstonePath);
}

function withLockedStore(options, callback) {
  const authority = resolveBacklogRoot(options.cwd);
  ensureAuthority(authority);
  const lock = acquireLock(authority, options);
  try {
    recoverInterruptedResidue(authority, options);
    const store = loadStore(authority);
    return callback({ authority, store, lock });
  } finally {
    releaseLock(lock);
  }
}

function normalizeDuplicateText(title, problem) {
  return `${title} ${problem}`
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function jaccard(left, right) {
  const a = new Set(left.split(" ").filter(Boolean));
  const b = new Set(right.split(" ").filter(Boolean));
  const union = new Set([...a, ...b]);
  if (union.size === 0) return 1;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection += 1;
  return intersection / union.size;
}

function findDuplicates(store, candidate, options = {}) {
  const normalized = normalizeDuplicateText(candidate.title, candidate.problem);
  const excluded = new Set(options.excludeIds || []);
  const exact = [];
  const near = [];
  for (const item of store.items) {
    if (excluded.has(item.id)) continue;
    const itemNormalized = normalizeDuplicateText(item.title, item.problem);
    if (itemNormalized === normalized) {
      exact.push({ id: item.id, location: item.location, score: 1 });
      continue;
    }
    const score = jaccard(normalized, itemNormalized);
    if (score >= NEAR_DUPLICATE_THRESHOLD) {
      near.push({
        id: item.id,
        location: item.location,
        score: Number(score.toFixed(6)),
      });
    }
  }
  const ordering = (left, right) =>
    right.score - left.score || left.id.localeCompare(right.id);
  return { exact: exact.sort(ordering), near: near.sort(ordering) };
}

function publicItem(item) {
  const result = {};
  for (const key of ITEM_KEYS) result[key] = item[key];
  if (item.status === "cancelled")
    result.cancellation_reason = item.cancellation_reason;
  for (const key of ["problem", "desired_outcome", "context", "location"])
    result[key] = item[key];
  result.occurrence_count = item.occurrences.length;
  return result;
}

function itemById(store, id) {
  assertItemId(id);
  const item = store.items.find((candidate) => candidate.id === id);
  if (!item)
    throw new BacklogError(
      "ITEM_NOT_FOUND",
      `No backlog item found for ${id}`,
      { id },
    );
  return item;
}

function atomicWriteItem(authority, location, value, options = {}) {
  if (!["active", "archive"].includes(location)) {
    throw new BacklogError(
      "INVALID_LOCATION",
      "Backlog location must be active or archive",
    );
  }
  const directory = path.join(authority.root, location);
  const target = safeItemPath(directory, value.id);
  const existing = lstatOrNull(target);
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new BacklogError(
      "UNSAFE_PATH",
      "Backlog target is not a regular file",
      { path: target },
    );
  }
  if (options.create && existing) {
    throw new BacklogError(
      "ITEM_EXISTS",
      `Backlog item ${value.id} already exists`,
      { id: value.id },
    );
  }
  if (!options.create && !existing) {
    throw new BacklogError(
      "ITEM_NOT_FOUND",
      `Backlog item ${value.id} does not exist`,
      { id: value.id },
    );
  }
  const tempPath = path.join(
    directory,
    `.${value.id}.${process.pid}.${crypto.randomUUID()}.tmp`,
  );
  try {
    fs.writeFileSync(tempPath, renderItem(value), {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    if (typeof options.beforeRename === "function")
      options.beforeRename({ tempPath, target });
    fs.renameSync(tempPath, target);
  } finally {
    try {
      fs.unlinkSync(tempPath);
    } catch (error) {
      if (!error || error.code !== "ENOENT") throw error;
    }
  }
  return target;
}

function moveItem(authority, item, destination, replacement) {
  if (replacement && replacement.id !== item.id) {
    throw new BacklogError(
      "ITEM_ID_MISMATCH",
      `Backlog move replacement must retain item id ${item.id}`,
    );
  }
  const sourceDirectory = path.join(authority.root, item.location);
  const destinationDirectory = path.join(authority.root, destination);
  const source = safeItemPath(sourceDirectory, item.id);
  const target = safeItemPath(destinationDirectory, item.id);
  const sourceStat = lstatOrNull(source);
  if (!sourceStat || sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
    throw new BacklogError(
      "UNSAFE_PATH",
      "Backlog move source is not a regular file",
      { path: source },
    );
  }
  if (lstatOrNull(target)) {
    throw new BacklogError(
      "ITEM_EXISTS",
      `Backlog destination already contains ${item.id}`,
      {
        path: target,
      },
    );
  }
  const tempPath = path.join(
    destinationDirectory,
    `.${item.id}.${process.pid}.${crypto.randomUUID()}.tmp`,
  );
  let published = false;
  try {
    if (replacement) {
      fs.writeFileSync(tempPath, renderItem(replacement), {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
    } else {
      fs.copyFileSync(source, tempPath, fs.constants.COPYFILE_EXCL);
    }
    fs.renameSync(tempPath, target);
    published = true;
    try {
      fs.unlinkSync(source);
    } catch (error) {
      fs.unlinkSync(target);
      published = false;
      throw error;
    }
  } finally {
    try {
      fs.unlinkSync(tempPath);
    } catch (error) {
      if (!error || error.code !== "ENOENT") throw error;
    }
    if (published && lstatOrNull(source)) {
      throw new BacklogError(
        "MOVE_ROLLBACK_FAILED",
        "Backlog move left both source and destination",
        { source, target },
      );
    }
  }
  return target;
}

function storeDigest(store) {
  return sha256(
    stableJson(
      store.items.map((item) => ({
        id: item.id,
        location: item.location,
        sha256: item.sha256,
      })),
    ),
  );
}

module.exports = {
  DEFAULT_LOCK_STALE_MS,
  DEFAULT_LOCK_TIMEOUT_MS,
  ITEM_ID_PATTERN,
  ITEM_KEYS,
  ITEM_SCHEMA,
  LOCK_SCHEMA,
  RECOVERY_SCHEMA,
  NEAR_DUPLICATE_THRESHOLD,
  PRIORITIES,
  RELATIONSHIP_KEYS,
  SEVERITIES,
  STATUSES,
  TYPES,
  BacklogError,
  assertItemId,
  atomicWriteItem,
  findDuplicates,
  itemById,
  loadStore,
  makeObservation,
  moveItem,
  nonEmptyText,
  normalizeDuplicateText,
  parseItem,
  publicItem,
  renderItem,
  resolveBacklogRoot,
  sha256,
  stableJson,
  storeDigest,
  validateItem,
  withLockedStore,
};
