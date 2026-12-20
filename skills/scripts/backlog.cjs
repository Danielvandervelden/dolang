#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  BacklogError,
  ITEM_SCHEMA,
  PRIORITIES,
  SEVERITIES,
  TYPES,
  assertItemId,
  atomicWriteItem,
  findDuplicates,
  itemById,
  makeObservation,
  moveItem,
  nonEmptyText,
  publicItem,
  renderItem,
  resolveBacklogRoot,
  withLockedStore,
} = require("./backlog-store.cjs");
const { resolveRepositoryTask } = require("./workspace.cjs");

const COMMANDS = Object.freeze([
  "root",
  "list",
  "get",
  "add",
  "record-occurrence",
  "claim",
  "release",
  "complete",
  "archive",
  "cancel",
  "reopen",
  "validate",
]);

const HELP = `Usage: backlog.cjs <command> [options]

Repository-local backlog stored outside checkout trees in the Git common
directory. Authored mutation data is JSON read from stdin or an explicit file.

Commands:
  root                Resolve the shared authority without creating it
  list                List active and archived items
  get                 Read one item by --id
  add                 Preview duplicates or explicitly create/record via JSON
  record-occurrence   Idempotently record concrete evidence via JSON
  claim               Claim an open item for an exact vNext task via JSON
  release             Release the exact recorded task claim via JSON
  complete            Complete after the exact linked task is delivered
  archive             Move a completed active item to archive
  cancel              Archive an open item with a cancellation reason via JSON
  reopen              Move an archived item back to active/open
  validate            Strictly validate the complete active/archive store

Common options:
  --cwd <path>                 Git worktree (default: current directory)
  --lock-timeout-ms <1..30000> Cooperative writer-lock timeout (default: 2000)
  --id <kebab-id>              Item id for get/archive/reopen
  --request-json <path|->      JSON request file or stdin
  -h, --help                   Show top-level or subcommand help without side effects

Writer-lock recovery waits for a 5000ms stale window and positive same-host
dead-process evidence. Retry after that window or after a live holder exits;
remote-host, malformed, identity-mismatched, or liveness-ambiguous metadata
fails closed and requires human inspection.

Run backlog.cjs <command> --help for the exact request shape.
`;

const SUBCOMMAND_HELP = Object.freeze({
  root: `Usage: backlog.cjs root [--cwd <path>]\n\nPrint the worktree, absolute Git common directory, and shared backlog root. Does not create paths.\n`,
  list: `Usage: backlog.cjs list [--cwd <path>] [--lock-timeout-ms <ms>]\n\nReturn every valid active and archived item. occurrence_count is derived from occurrences.\n`,
  get: `Usage: backlog.cjs get --id <kebab-id> [--cwd <path>] [--lock-timeout-ms <ms>]\n\nReturn one active or archived item.\n`,
  add: `Usage: backlog.cjs add --request-json <path|-> [--cwd <path>] [--lock-timeout-ms <ms>]

Request fields: id, title, problem, desired_outcome,
priority (critical|high|medium|low), severity (critical|high|medium|low|none),
type (task|bug|feature|chore), occurrence, optional context, optional
relationships, and optional resolution. relationships is
{"blocked_by":[],"blocks":[],"related":[]}. occurrence is
{"source":{...},"observed_outcome":"...","actual_impact":"...","observed_at":"ISO"};
source contains one or more of project, task, session, url, or detail. Without
resolution, the command returns exact/near duplicate candidates without
mutation. Resolution is {"action":"create_distinct"} or
{"action":"record_occurrence","target_id":"<id>"}.\n`,
  "record-occurrence": `Usage: backlog.cjs record-occurrence --request-json <path|-> [--cwd <path>]

Request: {"id":"<id>","occurrence":{"source":{...},"observed_outcome":"...","actual_impact":"...","observed_at":"ISO"}}.
Source accepts project, task, session, url, and detail keys. Identical concrete
evidence is an unchanged success.\n`,
  claim: `Usage: backlog.cjs claim --request-json <path|-> [--cwd <path>]

Request: {"id":"<id>","task_id":"<exact-kebab-vNext-task-id>"}. Same-task claims are unchanged successes; foreign claims conflict.\n`,
  release: `Usage: backlog.cjs release --request-json <path|-> [--cwd <path>]

Request: {"id":"<id>","task_id":"<exact-recorded-claim>"}. Release compares only the recorded string and does not resolve task state.\n`,
  complete: `Usage: backlog.cjs complete --request-json <path|-> [--cwd <path>]

Request: {"id":"<id>","task_id":"<exact-kebab-vNext-task-id>"}. Completion requires that task's validated state in this worktree to be delivered.\n`,
  archive: `Usage: backlog.cjs archive --id <kebab-id> [--cwd <path>]\n\nMove a completed active item to archive. No item is deleted.\n`,
  cancel: `Usage: backlog.cjs cancel --request-json <path|-> [--cwd <path>] [--lock-timeout-ms <ms>]

Request: {"id":"<kebab-id>","reason":"<non-blank text>"}. Archive an active open
item as cancelled, preserving its history and storing the reason. A claimed
item must be released first using its exact task_claim. Completed or archived
items cannot be cancelled. The reason is trimmed, CRLF is normalized to LF,
and the normalized reason must be at most 20,000 characters.
`,
  reopen: `Usage: backlog.cjs reopen --id <kebab-id> [--cwd <path>]\n\nMove an archived completed or cancelled item to active/open. Retain occurrences and remove any cancellation reason.\n`,
  validate: `Usage: backlog.cjs validate [--cwd <path>] [--lock-timeout-ms <ms>]\n\nValidate schemas, paths, files, status/location rules, and cross-directory id uniqueness.\n`,
});

function usage(message, details = {}) {
  throw new BacklogError("USAGE", message, details);
}

function parseInteger(value, option) {
  if (!/^[0-9]+$/.test(value || "")) usage(`${option} must be an integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 30_000) {
    usage(`${option} must be between 1 and 30000`);
  }
  return parsed;
}

function parseArgs(argv) {
  if (argv.length === 0 || ["--help", "-h"].includes(argv[0]))
    return { help: "top" };
  const command = argv[0];
  if (!COMMANDS.includes(command)) usage(`Unknown command: ${command}`);
  if (argv.slice(1).some((entry) => ["--help", "-h"].includes(entry))) {
    return { help: command };
  }
  const options = {
    command,
    cwd: process.cwd(),
    id: null,
    requestJson: null,
    lockTimeoutMs: 2_000,
  };
  for (let index = 1; index < argv.length; index += 1) {
    const option = argv[index];
    if (
      !["--cwd", "--id", "--request-json", "--lock-timeout-ms"].includes(option)
    ) {
      usage(`Unknown option: ${option}`);
    }
    const value = argv[index + 1];
    if (!value || value.startsWith("--") || value === "-h")
      usage(`Missing value for ${option}`);
    index += 1;
    if (option === "--cwd") options.cwd = path.resolve(value);
    else if (option === "--id") options.id = assertItemId(value);
    else if (option === "--request-json") options.requestJson = value;
    else options.lockTimeoutMs = parseInteger(value, option);
  }
  const idCommands = new Set(["get", "archive", "reopen"]);
  const requestCommands = new Set([
    "add",
    "record-occurrence",
    "claim",
    "release",
    "complete",
    "cancel",
  ]);
  if (idCommands.has(command) !== Boolean(options.id)) {
    usage(
      idCommands.has(command)
        ? `--id is required for ${command}`
        : `--id is not valid for ${command}`,
    );
  }
  if (requestCommands.has(command) !== Boolean(options.requestJson)) {
    usage(
      requestCommands.has(command)
        ? `--request-json is required for ${command}`
        : `--request-json is not valid for ${command}`,
    );
  }
  return options;
}

function readRequest(source, io) {
  let content;
  try {
    content =
      source === "-"
        ? fs.readFileSync(io.stdin?.fd ?? 0, "utf8")
        : fs.readFileSync(path.resolve(source), "utf8");
  } catch (error) {
    throw new BacklogError(
      "REQUEST_READ_FAILED",
      `Cannot read JSON request: ${error.message}`,
    );
  }
  try {
    const value = JSON.parse(content);
    if (!value || typeof value !== "object" || Array.isArray(value))
      usage("JSON request must be an object");
    return value;
  } catch (error) {
    if (error instanceof BacklogError) throw error;
    usage(`Invalid JSON request: ${error.message}`);
  }
}

function assertRequestKeys(request, required, optional = []) {
  const allowed = new Set([...required, ...optional]);
  const unknown = Object.keys(request).filter((key) => !allowed.has(key));
  const missing = required.filter((key) => !Object.hasOwn(request, key));
  if (unknown.length || missing.length) {
    usage("JSON request has unknown or missing fields", { unknown, missing });
  }
}

function now(options) {
  return (options.now || (() => new Date().toISOString()))();
}

function appendOccurrence(item, occurrence, timestamp) {
  if (
    item.occurrences.some((entry) => entry.identity === occurrence.identity)
  ) {
    return { item, changed: false };
  }
  return {
    item: {
      ...item,
      updated_at: timestamp,
      occurrences: [...item.occurrences, occurrence],
    },
    changed: true,
  };
}

function addItem(options, request) {
  assertRequestKeys(
    request,
    [
      "id",
      "title",
      "problem",
      "desired_outcome",
      "priority",
      "severity",
      "type",
      "occurrence",
    ],
    ["context", "relationships", "resolution"],
  );
  const id = assertItemId(request.id);
  if (!PRIORITIES.has(request.priority)) usage("priority is invalid");
  if (!SEVERITIES.has(request.severity)) usage("severity is invalid");
  if (!TYPES.has(request.type)) usage("type is invalid");
  const occurrence = makeObservation(request.occurrence);
  const timestamp = now(options);
  const proposed = {
    schema: ITEM_SCHEMA,
    id,
    title: request.title,
    priority: request.priority,
    severity: request.severity,
    type: request.type,
    status: "open",
    created_at: timestamp,
    updated_at: timestamp,
    task_claim: null,
    relationships: request.relationships || {
      blocked_by: [],
      blocks: [],
      related: [],
    },
    occurrences: [occurrence],
    problem: request.problem,
    desired_outcome: request.desired_outcome,
    context: request.context || null,
  };
  renderItem(proposed);
  return withLockedStore(options, ({ authority, store }) => {
    const prior = options.precondition?.({ authority, store, proposed });
    if (prior) return prior;
    const candidates = findDuplicates(store, proposed);
    const resolution = request.resolution || null;
    if (!resolution) {
      return { mutated: false, decision_required: true, candidates };
    }
    if (
      !resolution ||
      typeof resolution !== "object" ||
      Array.isArray(resolution)
    ) {
      usage("resolution must be an object");
    }
    if (resolution.action === "record_occurrence") {
      if (Object.keys(resolution).sort().join(",") !== "action,target_id") {
        usage(
          "record_occurrence resolution requires only action and target_id",
        );
      }
      const target = itemById(store, resolution.target_id);
      const appended = appendOccurrence(target, occurrence, timestamp);
      if (appended.changed)
        atomicWriteItem(authority, target.location, appended.item);
      return {
        mutated: appended.changed,
        action: appended.changed
          ? "occurrence_recorded"
          : "occurrence_unchanged",
        item: publicItem(appended.item),
        candidates,
      };
    }
    if (
      resolution.action !== "create_distinct" ||
      Object.keys(resolution).length !== 1
    ) {
      usage("resolution action must be create_distinct or record_occurrence");
    }
    if (store.items.some((item) => item.id === id)) {
      throw new BacklogError(
        "ITEM_EXISTS",
        `Backlog item ${id} already exists`,
        { id },
      );
    }
    atomicWriteItem(authority, "active", proposed, {
      create: true,
      beforeRename: options.beforeRename,
    });
    return {
      mutated: true,
      action: "created",
      item: publicItem(proposed),
      candidates,
    };
  });
}

function recordOccurrence(options, request) {
  assertRequestKeys(request, ["id", "occurrence"]);
  const id = assertItemId(request.id);
  const occurrence = makeObservation(request.occurrence);
  return withLockedStore(options, ({ authority, store }) => {
    const prior = options.precondition?.({ authority, store, occurrence });
    if (prior) return prior;
    const item = itemById(store, id);
    const appended = appendOccurrence(item, occurrence, now(options));
    if (appended.changed)
      atomicWriteItem(authority, item.location, appended.item);
    return {
      mutated: appended.changed,
      action: appended.changed ? "occurrence_recorded" : "occurrence_unchanged",
      item: publicItem(appended.item),
    };
  });
}

function claimItem(options, request) {
  assertRequestKeys(request, ["id", "task_id"]);
  const id = assertItemId(request.id);
  const taskId = assertItemId(request.task_id, "task_id");
  return withLockedStore(options, ({ authority, store }) => {
    const item = itemById(store, id);
    if (item.location !== "active" || item.status === "completed") {
      throw new BacklogError(
        "INVALID_LIFECYCLE",
        `Item ${id} is not open for claim`,
      );
    }
    if (item.status === "claimed") {
      if (item.task_claim !== taskId) {
        throw new BacklogError(
          "CLAIM_CONFLICT",
          `Item ${id} is claimed by another task`,
          {
            task_claim: item.task_claim,
          },
        );
      }
      return {
        mutated: false,
        action: "claim_unchanged",
        item: publicItem(item),
      };
    }
    const updated = {
      ...item,
      status: "claimed",
      task_claim: taskId,
      updated_at: now(options),
    };
    atomicWriteItem(authority, "active", updated);
    return { mutated: true, action: "claimed", item: publicItem(updated) };
  });
}

function releaseItem(options, request) {
  assertRequestKeys(request, ["id", "task_id"]);
  const id = assertItemId(request.id);
  if (typeof request.task_id !== "string" || request.task_id.length === 0)
    usage("task_id is required");
  return withLockedStore(options, ({ authority, store }) => {
    const item = itemById(store, id);
    if (item.location !== "active" || item.status !== "claimed") {
      throw new BacklogError("INVALID_LIFECYCLE", `Item ${id} is not claimed`);
    }
    if (item.task_claim !== request.task_id) {
      throw new BacklogError(
        "CLAIM_CONFLICT",
        `Item ${id} is claimed by another task`,
        {
          task_claim: item.task_claim,
        },
      );
    }
    const updated = {
      ...item,
      status: "open",
      task_claim: null,
      updated_at: now(options),
    };
    atomicWriteItem(authority, "active", updated);
    return { mutated: true, action: "released", item: publicItem(updated) };
  });
}

function completeItem(options, request) {
  assertRequestKeys(request, ["id", "task_id"]);
  const id = assertItemId(request.id);
  const taskId = assertItemId(request.task_id, "task_id");
  return withLockedStore(options, ({ authority, store }) => {
    const item = itemById(store, id);
    if (
      item.location !== "active" ||
      item.status !== "claimed" ||
      item.task_claim !== taskId
    ) {
      throw new BacklogError(
        "CLAIM_CONFLICT",
        `Item ${id} is not claimed by ${taskId}`,
        {
          task_claim: item.task_claim,
        },
      );
    }
    let task;
    try {
      task = resolveRepositoryTask({
        cwd: authority.worktree_root,
        taskId,
      });
    } catch (error) {
      throw new BacklogError(
        "TASK_VALIDATION_FAILED",
        `Cannot validate linked task ${taskId}: ${error.message}`,
        {
          task_id: taskId,
          cause: error.code || error.name,
        },
      );
    }
    if (task.state.status !== "delivered") {
      throw new BacklogError(
        "TASK_NOT_DELIVERED",
        `Linked task ${taskId} is not delivered`,
        {
          task_id: taskId,
          status: task.state.status,
        },
      );
    }
    const updated = {
      ...item,
      status: "completed",
      task_claim: null,
      updated_at: now(options),
    };
    atomicWriteItem(authority, "active", updated);
    return { mutated: true, action: "completed", item: publicItem(updated) };
  });
}

function archiveItem(options, id) {
  return withLockedStore(options, ({ authority, store }) => {
    const item = itemById(store, id);
    if (item.location !== "active" || item.status !== "completed") {
      throw new BacklogError(
        "INVALID_LIFECYCLE",
        `Item ${id} is not a completed active item`,
      );
    }
    moveItem(authority, item, "archive");
    return {
      mutated: true,
      action: "archived",
      item: publicItem({ ...item, location: "archive" }),
    };
  });
}

function cancelItem(options, request) {
  assertRequestKeys(request, ["id", "reason"]);
  const id = assertItemId(request.id);
  if (
    typeof request.reason !== "string" ||
    request.reason.trim().length === 0
  ) {
    usage("reason must be a non-empty string");
  }
  const reason = nonEmptyText(request.reason, "reason");
  return withLockedStore(options, ({ authority, store }) => {
    const item = itemById(store, id);
    if (item.status === "claimed") {
      throw new BacklogError(
        "CLAIM_CONFLICT",
        `Item ${id} is claimed; release its exact task_claim before cancelling`,
        { task_claim: item.task_claim },
      );
    }
    if (item.location !== "active" || item.status !== "open") {
      throw new BacklogError(
        "INVALID_LIFECYCLE",
        `Item ${id} is not an active open item`,
      );
    }
    const updated = {
      ...item,
      location: "archive",
      status: "cancelled",
      cancellation_reason: reason,
      updated_at: now(options),
    };
    moveItem(authority, item, "archive", updated);
    return { mutated: true, action: "cancelled", item: publicItem(updated) };
  });
}

function reopenItem(options, id) {
  return withLockedStore(options, ({ authority, store }) => {
    const item = itemById(store, id);
    if (item.location !== "archive") {
      throw new BacklogError(
        "INVALID_LIFECYCLE",
        `Item ${id} is not archived`,
      );
    }
    const updated = {
      ...item,
      location: "active",
      status: "open",
      task_claim: null,
      updated_at: now(options),
    };
    delete updated.cancellation_reason;
    moveItem(authority, item, "active", updated);
    return { mutated: true, action: "reopened", item: publicItem(updated) };
  });
}

function execute(options, request) {
  if (options.command === "root") {
    const authority = resolveBacklogRoot(options.cwd);
    return { authority };
  }
  if (options.command === "add") return addItem(options, request);
  if (options.command === "record-occurrence")
    return recordOccurrence(options, request);
  if (options.command === "claim") return claimItem(options, request);
  if (options.command === "release") return releaseItem(options, request);
  if (options.command === "complete") return completeItem(options, request);
  if (options.command === "archive") return archiveItem(options, options.id);
  if (options.command === "cancel") return cancelItem(options, request);
  if (options.command === "reopen") return reopenItem(options, options.id);
  return withLockedStore(options, ({ authority, store }) => {
    if (options.command === "list")
      return { items: store.items.map(publicItem) };
    if (options.command === "get")
      return { item: publicItem(itemById(store, options.id)) };
    return {
      valid: true,
      root: authority.root,
      active: store.active.length,
      archived: store.archive.length,
      total: store.items.length,
    };
  });
}

function writeJson(stream, value) {
  stream.write(`${JSON.stringify(value, null, 2)}\n`);
}

function main(argv = process.argv.slice(2), io = process) {
  try {
    const options = parseArgs(argv);
    if (options.help) {
      io.stdout.write(
        options.help === "top" ? HELP : SUBCOMMAND_HELP[options.help],
      );
      return 0;
    }
    const request = options.requestJson
      ? readRequest(options.requestJson, io)
      : null;
    writeJson(io.stdout, { ok: true, ...execute(options, request) });
    return 0;
  } catch (error) {
    writeJson(io.stderr, {
      ok: false,
      error: error.code || "BACKLOG_FAILED",
      message: error.message,
      details: error.details || {},
    });
    return error.code === "USAGE" ? 2 : 1;
  }
}

if (require.main === module) process.exitCode = main();

module.exports = {
  COMMANDS,
  HELP,
  SUBCOMMAND_HELP,
  addItem,
  archiveItem,
  cancelItem,
  claimItem,
  completeItem,
  execute,
  main,
  parseArgs,
  recordOccurrence,
  releaseItem,
  reopenItem,
};
