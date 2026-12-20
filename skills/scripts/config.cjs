"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const DEEP_MERGE_FIELDS = new Set([
  "effort",
  "models",
  "providers",
  "review_limits",
]);
const REVIEW_LIMIT_KEYS = Object.freeze([
  "plan_review",
  "replan",
  "code_review",
  "repair",
  "provider_retry",
]);
const BUILT_IN_REVIEW_LIMIT = 3;
const MIN_PROVIDER_DEADLINE_MS = 1_000;
const MAX_PROVIDER_DEADLINE_MS = 86_400_000;
const BUILT_IN_PROVIDER_DEADLINE_MS = 900_000;
const SUPPORTED_BACKEND_PROTOCOL = "git-fetch+gh-open-prs-v1";
const SUPPORTED_CONTRACT_PROTOCOLS = Object.freeze([
  "file-sha256-v1",
  SUPPORTED_BACKEND_PROTOCOL,
]);
const SUPPORTED_REASONING_EFFORTS = Object.freeze([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
const CREDENTIAL_KEYS = new Set([
  "apikey",
  "accesstoken",
  "authtoken",
  "authorization",
  "clientsecret",
  "credential",
  "credentials",
  "password",
  "refreshtoken",
  "secret",
]);

const BUILT_IN_CONFIG = Object.freeze({
  schema: 1,
  providers: {
    claude: { enabled: true },
    codex: { enabled: true },
  },
  models: {
    planning: { provider: "codex", model: null },
    plan_review: { provider: "opposite", model: null },
    execution: { provider: "codex", model: null },
    code_review: { provider: "opposite", model: null },
    research: { provider: "codex", model: null },
  },
  effort: {
    planning: null,
    plan_review: null,
    execution: null,
    code_review: null,
    research: null,
  },
  workflow: {
    default_mode: "managed",
  },
  provider_deadline_ms: BUILT_IN_PROVIDER_DEADLINE_MS,
  review_limits: {
    plan_review: BUILT_IN_REVIEW_LIMIT,
    replan: BUILT_IN_REVIEW_LIMIT,
    code_review: BUILT_IN_REVIEW_LIMIT,
    repair: BUILT_IN_REVIEW_LIMIT,
    provider_retry: BUILT_IN_REVIEW_LIMIT,
  },
  project_context: {
    database_index: null,
    project_document: null,
    documents: [],
    backend_verification: null,
    contract_sources: [],
  },
  clean_consumer: null,
});

class VNextConfigError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "VNextConfigError";
    this.code = code;
    this.details = details;
  }
}

function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, clone(child)]),
    );
  }
  return value;
}

function normalizeCredentialKey(key) {
  return String(key)
    .replace(/[^a-z0-9]/gi, "")
    .toLowerCase();
}

function assertNoCredentials(value, source, trail = []) {
  if (Array.isArray(value)) {
    value.forEach((child, index) =>
      assertNoCredentials(child, source, [...trail, String(index)]),
    );
    return;
  }
  if (!isPlainObject(value)) return;

  for (const [key, child] of Object.entries(value)) {
    const nextTrail = [...trail, key];
    if (CREDENTIAL_KEYS.has(normalizeCredentialKey(key))) {
      throw new VNextConfigError(
        "CREDENTIAL_IN_CONFIG",
        `Credential field ${nextTrail.join(".")} is not allowed in ${source}; use provider-owned authentication`,
        { source, path: nextTrail.join(".") },
      );
    }
    assertNoCredentials(child, source, nextTrail);
  }
}

function readConfigFile(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return { exists: false, value: {} };
    throw error;
  }

  return parseConfigText(raw, filePath);
}

function parseConfigText(raw, source) {
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new VNextConfigError(
      "INVALID_CONFIG_JSON",
      `Invalid JSON in ${source}`,
      { source },
    );
  }
  if (!isPlainObject(value)) {
    throw new VNextConfigError(
      "INVALID_CONFIG_OBJECT",
      `Expected a JSON object in ${source}`,
      { source },
    );
  }
  // Feedback is independently validated and never enters workflow config.
  delete value.admin_feedback;
  assertNoCredentials(value, source);
  return { exists: true, value };
}

function mergeObjects(base, override) {
  const merged = clone(base);
  for (const [key, value] of Object.entries(override)) {
    if (isPlainObject(merged[key]) && isPlainObject(value)) {
      merged[key] = mergeObjects(merged[key], value);
    } else {
      merged[key] = clone(value);
    }
  }
  return merged;
}

function applyLayer(base, layer) {
  const merged = clone(base);
  for (const [key, value] of Object.entries(layer)) {
    if (key === "admin_feedback") continue;
    if (
      DEEP_MERGE_FIELDS.has(key) &&
      isPlainObject(merged[key]) &&
      isPlainObject(value)
    ) {
      merged[key] = mergeObjects(merged[key], value);
    } else {
      merged[key] = clone(value);
    }
  }
  return merged;
}

function validateResolvedConfig(config) {
  if (
    !Number.isSafeInteger(config.provider_deadline_ms) ||
    config.provider_deadline_ms < MIN_PROVIDER_DEADLINE_MS ||
    config.provider_deadline_ms > MAX_PROVIDER_DEADLINE_MS
  ) {
    throw new VNextConfigError(
      "INVALID_PROVIDER_DEADLINE",
      `provider_deadline_ms must be a safe integer from ${MIN_PROVIDER_DEADLINE_MS} through ${MAX_PROVIDER_DEADLINE_MS}`,
      {
        value: config.provider_deadline_ms,
        minimum: MIN_PROVIDER_DEADLINE_MS,
        maximum: MAX_PROVIDER_DEADLINE_MS,
      },
    );
  }
  if (!isPlainObject(config.providers)) {
    throw new VNextConfigError(
      "INVALID_PROVIDERS",
      "providers must be an object",
    );
  }
  for (const [name, provider] of Object.entries(config.providers)) {
    if (!isPlainObject(provider) || typeof provider.enabled !== "boolean") {
      throw new VNextConfigError(
        "INVALID_PROVIDER",
        `providers.${name} must be an object with boolean enabled`,
      );
    }
  }

  if (!isPlainObject(config.models)) {
    throw new VNextConfigError("INVALID_MODELS", "models must be an object");
  }
  for (const [role, selection] of Object.entries(config.models)) {
    if (
      !isPlainObject(selection) ||
      typeof selection.provider !== "string" ||
      !(selection.model === null || typeof selection.model === "string")
    ) {
      throw new VNextConfigError(
        "INVALID_MODEL_SELECTION",
        `models.${role} must contain provider and string-or-null model`,
      );
    }
    const oppositeAllowed =
      ["plan_review", "code_review"].includes(role) &&
      selection.provider === "opposite";
    if (
      !oppositeAllowed &&
      !Object.prototype.hasOwnProperty.call(
        config.providers,
        selection.provider,
      )
    ) {
      throw new VNextConfigError(
        "UNKNOWN_PROVIDER",
        `models.${role} selects unknown provider ${selection.provider}`,
      );
    }
  }

  if (!isPlainObject(config.effort)) {
    throw new VNextConfigError("INVALID_EFFORT", "effort must be an object");
  }
  const modelRoles = Object.keys(config.models);
  const unsupportedEffortRoles = Object.keys(config.effort).filter(
    (role) => !modelRoles.includes(role),
  );
  if (
    unsupportedEffortRoles.length > 0 ||
    modelRoles.some((role) => !Object.prototype.hasOwnProperty.call(config.effort, role))
  ) {
    throw new VNextConfigError(
      "INVALID_EFFORT",
      `effort must contain exactly the configured model roles; unsupported fields: ${unsupportedEffortRoles.join(", ") || "none"}`,
    );
  }
  for (const [role, effort] of Object.entries(config.effort)) {
    if (!(effort === null || SUPPORTED_REASONING_EFFORTS.includes(effort))) {
      throw new VNextConfigError(
        "INVALID_EFFORT",
        `effort.${role} must be null or one of ${SUPPORTED_REASONING_EFFORTS.join(", ")}`,
        { role, value: effort, supported: SUPPORTED_REASONING_EFFORTS },
      );
    }
  }

  if (
    !isPlainObject(config.workflow) ||
    !["direct", "managed"].includes(config.workflow.default_mode)
  ) {
    throw new VNextConfigError(
      "INVALID_WORKFLOW_CONFIG",
      "workflow.default_mode must be direct or managed",
    );
  }

  if (!isPlainObject(config.review_limits)) {
    throw new VNextConfigError(
      "INVALID_REVIEW_LIMITS",
      "review_limits must be an object",
    );
  }
  const unsupportedReviewLimits = Object.keys(config.review_limits).filter(
    (key) => !REVIEW_LIMIT_KEYS.includes(key),
  );
  if (unsupportedReviewLimits.length > 0) {
    throw new VNextConfigError(
      "INVALID_REVIEW_LIMITS",
      `review_limits contains unsupported fields: ${unsupportedReviewLimits.join(", ")}`,
    );
  }
  for (const key of REVIEW_LIMIT_KEYS) {
    const value = config.review_limits[key];
    if (!Number.isSafeInteger(value) || value < BUILT_IN_REVIEW_LIMIT) {
      throw new VNextConfigError(
        "INVALID_REVIEW_LIMIT",
        `review_limits.${key} must be a safe integer at least ${BUILT_IN_REVIEW_LIMIT}`,
        { key, value, minimum: BUILT_IN_REVIEW_LIMIT },
      );
    }
  }
  validateProjectContextConfig(config.project_context);
  validateCleanConsumerConfig(config.clean_consumer);
}

function validateCleanConsumerConfig(value) {
  if (value === null) return;
  if (!isPlainObject(value)) {
    throw new VNextConfigError(
      "INVALID_CLEAN_CONSUMER",
      "clean_consumer must be null or an object",
    );
  }
  const allowed = new Set(["workspace", "command"]);
  const unsupported = Object.keys(value).filter((key) => !allowed.has(key));
  if (
    unsupported.length > 0 ||
    typeof value.workspace !== "string" ||
    value.workspace.trim().length === 0 ||
    !Array.isArray(value.command) ||
    value.command.length === 0 ||
    value.command.length > 64 ||
    value.command.some(
      (argument) =>
        typeof argument !== "string" ||
        argument.length === 0 ||
        argument.includes("\0"),
    )
  ) {
    throw new VNextConfigError(
      "INVALID_CLEAN_CONSUMER",
      "clean_consumer requires only a non-empty workspace and a command array of 1..64 non-empty strings",
      { unsupported },
    );
  }
}

function resolveCheckoutPath(value, cwd, mapping = {}) {
  if (path.isAbsolute(value)) return value;
  const integrationRoot = path.resolve(mapping.integrationRoot || cwd);
  const resolved = path.resolve(integrationRoot, value);
  const relative = path.relative(integrationRoot, resolved);
  if (
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  )
    return resolved;
  return path.resolve(cwd, relative);
}

function resolveCleanConsumer(config, cwd, requested, mapping = {}) {
  validateCleanConsumerConfig(config.clean_consumer);
  if (requested !== true) return null;
  if (config.clean_consumer === null) {
    throw new VNextConfigError(
      "CLEAN_CONSUMER_NOT_CONFIGURED",
      "This task requested clean-consumer verification, but clean_consumer is not configured",
    );
  }
  const workspace = resolveCheckoutPath(
    config.clean_consumer.workspace,
    cwd,
    mapping,
  );
  const stat = fs.lstatSync(workspace, { throwIfNoEntry: false });
  if (!stat?.isDirectory() || stat.isSymbolicLink()) {
    throw new VNextConfigError(
      "INVALID_CLEAN_CONSUMER_WORKSPACE",
      `clean_consumer.workspace must be an existing non-symlinked directory: ${workspace}`,
      { workspace },
    );
  }
  return {
    workspace: fs.realpathSync(workspace),
    command: [...config.clean_consumer.command],
  };
}

function validateCoordinatingHost(host) {
  if (!["claude", "codex"].includes(host)) {
    throw new VNextConfigError(
      "INVALID_COORDINATING_HOST",
      "coordinating host must be claude or codex",
      { host: host || null },
    );
  }
  return host;
}

function validateProjectContextConfig(value) {
  if (!isPlainObject(value)) {
    throw new VNextConfigError(
      "INVALID_PROJECT_CONTEXT",
      "project_context must be an object",
    );
  }
  const allowed = new Set([
    "database_index",
    "project_document",
    "documents",
    "backend_verification",
    "contract_sources",
  ]);
  const unsupported = Object.keys(value).filter((key) => !allowed.has(key));
  if (unsupported.length > 0) {
    throw new VNextConfigError(
      "INVALID_PROJECT_CONTEXT",
      `project_context contains unsupported fields: ${unsupported.join(", ")}`,
    );
  }
  for (const field of ["database_index", "project_document"]) {
    if (!(value[field] === null || typeof value[field] === "string")) {
      throw new VNextConfigError(
        "INVALID_PROJECT_CONTEXT",
        `project_context.${field} must be a path string or null`,
      );
    }
  }
  if (
    !Array.isArray(value.documents) ||
    value.documents.some((item) => typeof item !== "string")
  ) {
    throw new VNextConfigError(
      "INVALID_PROJECT_CONTEXT",
      "project_context.documents must be an array of path strings",
    );
  }
  const contractSources = value.contract_sources ?? [];
  if (
    !Array.isArray(contractSources) ||
    contractSources.some((source) => !isPlainObject(source))
  ) {
    throw new VNextConfigError(
      "INVALID_PROJECT_CONTEXT",
      "project_context.contract_sources must be an array of source objects",
    );
  }
  const sourceIds = new Set();
  for (const source of contractSources) {
    const common = ["id", "protocol"];
    const fields =
      source.protocol === "file-sha256-v1"
        ? [...common, "path"]
        : [...common, "repository", "remote", "main_branch"];
    if (
      !SUPPORTED_CONTRACT_PROTOCOLS.includes(source.protocol) ||
      Object.keys(source).some((key) => !fields.includes(key)) ||
      fields.some(
        (field) =>
          typeof source[field] !== "string" || !source[field].trim(),
      ) ||
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(source.id) ||
      sourceIds.has(source.id)
    ) {
      throw new VNextConfigError(
        "INVALID_PROJECT_CONTEXT",
        "Each contract source requires a unique kebab-case id and an exact supported protocol shape",
      );
    }
    sourceIds.add(source.id);
  }
  if (value.backend_verification !== null) {
    const protocol = value.backend_verification;
    const fields = ["protocol", "repository", "remote", "main_branch"];
    if (
      !isPlainObject(protocol) ||
      Object.keys(protocol).some((key) => !fields.includes(key)) ||
      fields.some(
        (field) =>
          typeof protocol[field] !== "string" ||
          protocol[field].trim().length === 0,
      )
    ) {
      throw new VNextConfigError(
        "INVALID_PROJECT_CONTEXT",
        "project_context.backend_verification requires only protocol, repository, remote, and main_branch strings",
      );
    }
    if (protocol.protocol !== SUPPORTED_BACKEND_PROTOCOL) {
      throw new VNextConfigError(
        "INVALID_PROJECT_CONTEXT",
        `project_context.backend_verification.protocol must be ${SUPPORTED_BACKEND_PROTOCOL}`,
      );
    }
  }
}

function validatedContextFile(filePath, cwd, field, mapping) {
  if (filePath === null) return null;
  const resolved = resolveCheckoutPath(filePath, cwd, mapping);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (error) {
    throw new VNextConfigError(
      "INVALID_PROJECT_CONTEXT_FILE",
      `${field} is not readable: ${resolved}`,
      { field, path: resolved, cause: error.message },
    );
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new VNextConfigError(
      "INVALID_PROJECT_CONTEXT_FILE",
      `${field} must be a regular non-symlinked file: ${resolved}`,
      { field, path: resolved },
    );
  }
  let content;
  try {
    content = fs.readFileSync(resolved, "utf8");
  } catch (error) {
    throw new VNextConfigError(
      "INVALID_PROJECT_CONTEXT_FILE",
      `${field} is not readable: ${resolved}`,
      { field, path: resolved, cause: error.message },
    );
  }
  if (!content.trim()) {
    throw new VNextConfigError(
      "INVALID_PROJECT_CONTEXT_FILE",
      `${field} must not be empty: ${resolved}`,
      { field, path: resolved },
    );
  }
  return fs.realpathSync(resolved);
}

function resolveProjectContext(config, cwd, mapping = {}) {
  validateProjectContextConfig(config.project_context);
  const context = config.project_context;
  const databaseIndex = validatedContextFile(
    context.database_index,
    cwd,
    "database_index",
    mapping,
  );
  const projectDocument = validatedContextFile(
    context.project_document,
    cwd,
    "project_document",
    mapping,
  );
  const documents = context.documents.map((document, index) =>
    validatedContextFile(document, cwd, `documents[${index}]`, mapping),
  );
  const allDocuments = [databaseIndex, projectDocument, ...documents].filter(
    Boolean,
  );
  if (new Set(allDocuments).size !== allDocuments.length) {
    throw new VNextConfigError(
      "INVALID_PROJECT_CONTEXT",
      "project_context contains duplicate document paths",
    );
  }
  let backendVerification = null;
  if (context.backend_verification) {
    const repository = resolveCheckoutPath(
      context.backend_verification.repository,
      cwd,
      mapping,
    );
    const stat = fs.lstatSync(repository, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || stat.isSymbolicLink()) {
      throw new VNextConfigError(
        "INVALID_BACKEND_VERIFICATION",
        `backend verification repository must be a regular directory: ${repository}`,
      );
    }
    backendVerification = {
      ...context.backend_verification,
      repository: fs.realpathSync(repository),
    };
  }
  const contractSources = (context.contract_sources ?? []).map((source) => {
    if (source.protocol === "file-sha256-v1") {
      return {
        ...source,
        path: validatedContextFile(
          source.path,
          cwd,
          `contract_sources.${source.id}.path`,
          mapping,
        ),
      };
    }
    const repository = resolveCheckoutPath(source.repository, cwd, mapping);
    const stat = fs.lstatSync(repository, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || stat.isSymbolicLink()) {
      throw new VNextConfigError(
        "INVALID_CONTRACT_SOURCE",
        `contract source repository must be a regular directory: ${repository}`,
      );
    }
    return { ...source, repository: fs.realpathSync(repository) };
  });
  const configured = Boolean(
    databaseIndex ||
    projectDocument ||
    documents.length > 0 ||
    backendVerification ||
    contractSources.length > 0,
  );
  return {
    status: configured ? "configured" : "none_configured",
    database_index: databaseIndex,
    project_document: projectDocument,
    documents,
    backend_verification: backendVerification,
    contract_sources: contractSources,
  };
}

function selectRole(config, role, coordinatingHost) {
  validateResolvedConfig(config);
  const host = validateCoordinatingHost(coordinatingHost);
  const configuredRole =
    role === "replan" ? "planning" : role === "repair" ? "execution" : role;
  if (!Object.prototype.hasOwnProperty.call(config.models, configuredRole)) {
    throw new VNextConfigError(
      "UNKNOWN_ROLE",
      `Unknown workflow role: ${role}`,
      { role },
    );
  }
  const selection = config.models[configuredRole];
  const selectedProvider =
    selection.provider === "opposite"
      ? host === "codex"
        ? "claude"
        : "codex"
      : selection.provider;
  const provider = config.providers[selectedProvider];
  if (!provider.enabled) {
    throw new VNextConfigError(
      "PROVIDER_DISABLED",
      `Role ${role} selects disabled provider ${selectedProvider}`,
      { role, provider: selectedProvider },
    );
  }
  return {
    role,
    host,
    provider: selectedProvider,
    model: selection.model,
    effort: config.effort[configuredRole],
    deadline_ms: config.provider_deadline_ms,
  };
}

function resolveCoordination(config, coordinatingHost) {
  const host = validateCoordinatingHost(coordinatingHost);
  return {
    host,
    review_providers: {
      plan_review: selectRole(config, "plan_review", host),
      code_review: selectRole(config, "code_review", host),
    },
  };
}

/**
 * Resolve vNext configuration in increasing priority: built-ins, user, project,
 * then command overrides. `models`, `providers`, and `review_limits` explicitly
 * deep-merge by key; every other top-level field replaces the lower-priority
 * value.
 */
function loadConfig(options = {}) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const homeDir = path.resolve(options.homeDir || os.homedir());
  const globalPath = path.join(homeDir, ".do", "config.json");
  const projectPath = path.join(cwd, ".do", "config.json");
  const overrides = options.overrides || {};

  if (!isPlainObject(overrides)) {
    throw new VNextConfigError(
      "INVALID_OVERRIDES",
      "Command overrides must be an object",
    );
  }
  const { admin_feedback: ignoredFeedback, ...workflowOverrides } = overrides;
  assertNoCredentials(workflowOverrides, "command overrides");

  const global = readConfigFile(globalPath);
  const project = readConfigFile(projectPath);
  const initProject = options.initProjectConfig;
  if (initProject) {
    if (initProject.raw !== null) {
      const base = parseConfigText(initProject.raw, initProject.source);
      try {
        // Validate base-origin values here; inherited policy is validated only
        // after integration policy and command overrides have been applied.
        validateResolvedConfig(
          applyLayer(BUILT_IN_CONFIG, base.value),
        );
      } catch (error) {
        if (!(error instanceof VNextConfigError)) throw error;
        throw new VNextConfigError(
          error.code,
          `${error.message} in ${initProject.source}`,
          { ...error.details, source: initProject.source },
        );
      }
      for (const key of ["project_context", "clean_consumer"]) {
        delete project.value[key];
        if (Object.prototype.hasOwnProperty.call(base.value, key)) {
          project.value[key] = base.value[key];
        }
      }
    } else if (initProject.integrationTracked) {
      delete project.value.project_context;
      delete project.value.clean_consumer;
    }
  }
  const config = [global.value, project.value, overrides].reduce(
    applyLayer,
    BUILT_IN_CONFIG,
  );
  assertNoCredentials(config, "resolved configuration");
  validateResolvedConfig(config);

  return {
    config,
    sources: {
      built_in: true,
      global: global.exists ? globalPath : null,
      project: project.exists ? projectPath : null,
      command: Object.keys(overrides).length > 0,
    },
  };
}

/** Resolve personal feedback preferences only; failures are advisory. */
function resolveAdminFeedbackConfig(options = {}) {
  const globalPath = path.join(
    options.homeDir || os.homedir(),
    ".do",
    "config.json",
  );
  try {
    if (!fs.existsSync(globalPath)) return { status: "disabled" };
    const config = JSON.parse(fs.readFileSync(globalPath, "utf8"));
    if (!isPlainObject(config))
      throw new Error("Global configuration must be an object");
    const value = config.admin_feedback;
    if (value === undefined || value === false || value?.enabled === false)
      return { status: "disabled" };
    const unavailable = (reason) => ({ status: "unavailable", reason });
    if (!isPlainObject(value) || value.enabled !== true)
      return unavailable("admin_feedback.enabled must be true to opt in");
    if (
      typeof value.repository !== "string" ||
      !path.isAbsolute(value.repository) ||
      value.repository.includes("\0")
    )
      return unavailable("admin_feedback.repository must be an absolute path");
    const pin = value.inbox_git_common_dir;
    if (
      typeof pin !== "string" ||
      pin.includes("\0") ||
      !path.isAbsolute(pin) ||
      pin !== path.resolve(pin)
    )
      return unavailable(
        "admin_feedback.inbox_git_common_dir must be a normalized absolute path",
      );
    if (
      Object.keys(value).some(
        (key) =>
          !["enabled", "repository", "inbox_git_common_dir"].includes(key),
      )
    )
      return unavailable("Unsupported field in admin_feedback configuration");
    return {
      status: "enabled",
      repository: value.repository,
      inbox_git_common_dir: pin,
    };
  } catch {
    return {
      status: "unavailable",
      reason: "Invalid or unreadable global admin_feedback configuration",
    };
  }
}

module.exports = {
  BUILT_IN_CONFIG,
  BUILT_IN_PROVIDER_DEADLINE_MS,
  SUPPORTED_BACKEND_PROTOCOL,
  SUPPORTED_CONTRACT_PROTOCOLS,
  BUILT_IN_REVIEW_LIMIT,
  DEEP_MERGE_FIELDS,
  MAX_PROVIDER_DEADLINE_MS,
  MIN_PROVIDER_DEADLINE_MS,
  REVIEW_LIMIT_KEYS,
  SUPPORTED_REASONING_EFFORTS,
  VNextConfigError,
  applyLayer,
  assertNoCredentials,
  loadConfig,
  resolveAdminFeedbackConfig,
  resolveCleanConsumer,
  resolveCoordination,
  resolveProjectContext,
  selectRole,
  validateCoordinatingHost,
  validateCleanConsumerConfig,
  validateProjectContextConfig,
  validateResolvedConfig,
};
