"use strict";

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const {
  addItem,
  archiveItem,
  cancelItem,
  claimItem,
  completeItem,
  main,
  recordOccurrence,
  releaseItem,
  reopenItem,
  SUBCOMMAND_HELP,
} = require("../backlog.cjs");
const {
  ITEM_SCHEMA,
  LOCK_SCHEMA,
  RECOVERY_SCHEMA,
  atomicWriteItem,
  itemById,
  moveItem,
  parseItem,
  renderItem,
  resolveBacklogRoot,
  withLockedStore,
} = require("../backlog-store.cjs");
const { createTask, transitionTask } = require("../task-state.cjs");
const {
  authorizeHandoff,
  deliverTask,
  recordUat,
} = require("../completion.cjs");

const SCRIPT = path.join(__dirname, "..", "backlog.cjs");
const T0 = "2026-09-04T10:00:00.000Z";
const T1 = "2026-09-04T10:01:00.000Z";

function run(cwd, command, args) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
}

function repository(t) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "do-backlog-test-")),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  run(root, "git", ["init", "-b", "feat/test"]);
  run(root, "git", ["config", "user.email", "test@example.com"]);
  run(root, "git", ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(root, "README.md"), "fixture\n");
  run(root, "git", ["add", "."]);
  run(root, "git", ["commit", "-m", "test: fixture"]);
  return root;
}

function observation(index = 0) {
  return {
    source: { project: "fixture", session: `session-${index}` },
    observed_outcome: `Observed failure ${index}`,
    actual_impact: `Impact ${index}`,
    observed_at: `2026-09-04T10:0${index}:00.000Z`,
  };
}

function request(id, overrides = {}) {
  return {
    id,
    title: `Broken ${id}`,
    problem: `The ${id} workflow drops a required value during save`,
    desired_outcome: `The ${id} workflow retains the required value`,
    priority: "high",
    severity: "medium",
    type: "bug",
    occurrence: observation(0),
    resolution: { action: "create_distinct" },
    ...overrides,
  };
}

function options(cwd, timestamp = T0) {
  return { cwd, lockTimeoutMs: 2_000, now: () => timestamp };
}

function writeWriterLock(authority, owner) {
  const lockPath = path.join(authority.root, "writer.lock");
  fs.mkdirSync(lockPath);
  fs.writeFileSync(
    path.join(lockPath, "owner.json"),
    `${JSON.stringify({
      schema: LOCK_SCHEMA,
      hostname: os.hostname(),
      ...owner,
    })}\n`,
  );
  return lockPath;
}

function add(cwd, id, overrides = {}) {
  return addItem(options(cwd), request(id, overrides));
}

function cli(cwd, args, { input, status = 0 } = {}) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd,
    encoding: "utf8",
    input: input === undefined ? undefined : JSON.stringify(input),
  });
  assert.equal(result.status, status, result.stderr || result.stdout);
  return JSON.parse(status === 0 ? result.stdout : result.stderr);
}

function storeSnapshot(root) {
  return ["active", "archive"].map((location) => {
    const directory = path.join(root, location);
    return fs
      .readdirSync(directory)
      .sort()
      .map((file) => [file, fs.readFileSync(path.join(directory, file))]);
  });
}

function deliverFixture(cwd, taskId) {
  const task = { cwd, taskId };
  fs.writeFileSync(
    path.join(cwd, ".do", "tasks", taskId, "result.md"),
    "# Result\n\nVerified the fixture.\n",
  );
  for (const [expectedStatus, nextStatus] of [
    ["scoped", "executing"],
    ["executing", "verifying"],
    ["verifying", "ready"],
  ]) {
    transitionTask({ ...task, expectedStatus, nextStatus });
  }
  recordUat({ ...task, outcome: "not_applicable", evidence: "CLI fixture" });
  authorizeHandoff({ ...task, authorized: true, summary: "Fixture ready." });
  deliverTask({ ...task, authorized: true, applicableActions: [] });
}

test("strict item schema round-trips without serializing the derived count", () => {
  const value = {
    schema: ITEM_SCHEMA,
    id: "round-trip",
    title: "Round trip",
    priority: "medium",
    severity: "none",
    type: "task",
    status: "open",
    created_at: T0,
    updated_at: T0,
    task_claim: null,
    relationships: { blocked_by: [], blocks: ["next-item"], related: [] },
    occurrences: [],
    problem: "Preserve strict item data.",
    desired_outcome: "Read exactly what was written.",
    context: "Human-readable context.",
  };
  const rendered = renderItem(value);
  assert.doesNotMatch(rendered, /occurrence_count/);
  assert.deepEqual(parseItem(rendered), value);
  assert.throws(
    () => parseItem(rendered.replace("schema:", "unknown: true\nschema:")),
    /unknown or missing/i,
  );
});

test("help is complete and side-effect-free for every command", (t) => {
  const cwd = repository(t);
  const authority = resolveBacklogRoot(cwd);
  for (const command of [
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
  ]) {
    for (const flag of ["--help", "-h"]) {
      const output = { stdout: "", stderr: "" };
      assert.equal(
        main([command, flag, "--cwd", cwd], {
          stdout: { write: (value) => (output.stdout += value) },
          stderr: { write: (value) => (output.stderr += value) },
        }),
        0,
      );
      assert.match(
        output.stdout,
        new RegExp(`Usage: backlog\\.cjs ${command}`),
      );
    }
  }
  assert.match(SUBCOMMAND_HELP.add, /observed_outcome/);
  assert.match(SUBCOMMAND_HELP.add, /actual_impact/);
  assert.match(SUBCOMMAND_HELP.add, /observed_at/);
  assert.match(SUBCOMMAND_HELP.add, /blocked_by/);
  assert.match(SUBCOMMAND_HELP.cancel, /"reason":"<non-blank text>"/);
  const topLevel = { stdout: "", stderr: "" };
  assert.equal(
    main(["--help"], {
      stdout: { write: (value) => (topLevel.stdout += value) },
      stderr: { write: (value) => (topLevel.stderr += value) },
    }),
    0,
  );
  assert.match(topLevel.stdout, /5000ms/);
  assert.match(topLevel.stdout, /^  cancel\s/m);
  assert.equal(fs.existsSync(authority.root), false);
});

test("dead stale writer locks recover and clean interrupted item staging", (t) => {
  const cwd = repository(t);
  add(cwd, "stale-lock-item");
  const authority = resolveBacklogRoot(cwd);
  const stagingPath = path.join(
    authority.root,
    "active",
    ".stale-lock-item.111.123e4567-e89b-42d3-a456-426614174000.tmp",
  );
  fs.writeFileSync(stagingPath, "interrupted staging content\n");
  const lockPath = writeWriterLock(authority, {
    pid: 111,
    token: "dead-owner",
    acquired_at: "2026-09-04T09:00:00.000Z",
  });

  withLockedStore(
    {
      ...options(cwd),
      lockNowMs: () => Date.parse("2026-09-04T10:00:00.000Z"),
      processAlive: () => false,
    },
    ({ store }) =>
      assert.equal(itemById(store, "stale-lock-item").id, "stale-lock-item"),
  );

  assert.equal(fs.existsSync(stagingPath), false);
  assert.equal(fs.existsSync(lockPath), false);
});

test("writer-lock recovery fails closed for ambiguous ownership", (t) => {
  const cwd = repository(t);
  add(cwd, "ambiguous-lock-item");
  const authority = resolveBacklogRoot(cwd);
  const lockPath = writeWriterLock(authority, {
    pid: 111,
    token: "remote-owner",
    hostname: "another-host.invalid",
    acquired_at: "2026-09-04T09:00:00.000Z",
  });

  assert.throws(
    () =>
      withLockedStore(
        {
          ...options(cwd),
          lockNowMs: () => Date.parse("2026-09-04T10:00:00.000Z"),
          processAlive: () => false,
        },
        () => null,
      ),
    (error) => error.code === "BACKLOG_LOCK_RECOVERY_REQUIRED",
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(lockPath, "owner.json"), "utf8"))
      .token,
    "remote-owner",
  );
});

test("a losing stale-lock reclaimer removes only its marker from a replacement live lock", (t) => {
  const cwd = repository(t);
  add(cwd, "replacement-lock-item");
  const authority = resolveBacklogRoot(cwd);
  const lockPath = writeWriterLock(authority, {
    pid: 111,
    token: "dead-owner",
    acquired_at: "2026-09-04T09:00:00.000Z",
  });
  const recoveryPath = path.join(lockPath, "recovery.json");
  const originalWriteFileSync = fs.writeFileSync;
  let replaced = false;
  fs.writeFileSync = (target, ...args) => {
    if (target === recoveryPath && !replaced) {
      replaced = true;
      const displaced = path.join(authority.root, ".displaced-writer-lock");
      fs.renameSync(lockPath, displaced);
      fs.rmSync(displaced, { recursive: true });
      writeWriterLock(authority, {
        pid: 222,
        token: "replacement-owner",
        acquired_at: "2026-09-04T10:00:00.000Z",
      });
    }
    return originalWriteFileSync(target, ...args);
  };
  try {
    assert.throws(
      () =>
        withLockedStore(
          {
            ...options(cwd),
            lockTimeoutMs: 1,
            lockNowMs: () => Date.parse("2026-09-04T10:00:00.000Z"),
            processAlive: (pid) => pid === 222,
          },
          () => null,
        ),
      (error) => error.code === "BACKLOG_LOCKED",
    );
  } finally {
    fs.writeFileSync = originalWriteFileSync;
  }
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(lockPath, "owner.json"), "utf8"))
      .token,
    "replacement-owner",
  );
  assert.equal(fs.existsSync(recoveryPath), false);
});

test("a dead stale owner with an orphaned dead recovery claim recovers", (t) => {
  const cwd = repository(t);
  add(cwd, "orphaned-recovery-item");
  const authority = resolveBacklogRoot(cwd);
  const lockPath = writeWriterLock(authority, {
    pid: 111,
    token: "dead-owner",
    acquired_at: "2026-09-04T09:00:00.000Z",
  });
  fs.writeFileSync(
    path.join(lockPath, "recovery.json"),
    `${JSON.stringify({
      schema: RECOVERY_SCHEMA,
      expected_lock_token: "dead-owner",
      pid: 222,
      hostname: os.hostname(),
      token: "123e4567-e89b-42d3-a456-426614174000",
      acquired_at: "2026-09-04T09:30:00.000Z",
    })}\n`,
  );

  withLockedStore(
    {
      ...options(cwd),
      lockNowMs: () => Date.parse("2026-09-04T10:00:00.000Z"),
      processAlive: () => false,
    },
    ({ store }) =>
      assert.equal(
        itemById(store, "orphaned-recovery-item").id,
        "orphaned-recovery-item",
      ),
  );

  assert.equal(fs.existsSync(lockPath), false);
});

test("duplicate decisions are deterministic across active and archive", (t) => {
  const cwd = repository(t);
  add(cwd, "first-item", { title: "Unicode ＡPI failure" });
  const exact = addItem(
    options(cwd),
    request("second-item", {
      title: "unicode api failure",
      problem: "The first-item workflow drops a required value during save",
      desired_outcome: "The first-item workflow retains the required value",
      resolution: undefined,
    }),
  );
  assert.deepEqual(
    exact.candidates.exact.map((entry) => entry.id),
    ["first-item"],
  );
  assert.equal(exact.mutated, false);

  const near = addItem(
    options(cwd),
    request("near-item", {
      title: "API save failure",
      problem: "The first-item workflow drops required value during save",
      resolution: undefined,
    }),
  );
  assert.deepEqual(
    near.candidates.near.map((entry) => entry.id),
    ["first-item"],
  );

  withLockedStore(options(cwd), ({ authority, store }) => {
    const item = itemById(store, "first-item");
    const completed = { ...item, status: "completed", updated_at: T1 };
    atomicWriteItem(authority, "active", completed);
    moveItem(authority, completed, "archive");
  });
  const archived = addItem(
    options(cwd),
    request("third-item", {
      title: "unicode api failure",
      problem: "The first-item workflow drops a required value during save",
      desired_outcome: "The first-item workflow retains the required value",
      resolution: undefined,
    }),
  );
  assert.equal(archived.candidates.exact[0].location, "archive");
});

test("concrete occurrences are required and retries are idempotent", (t) => {
  const cwd = repository(t);
  add(cwd, "occurrences");
  const first = recordOccurrence(options(cwd, T1), {
    id: "occurrences",
    occurrence: observation(1),
  });
  const retry = recordOccurrence(options(cwd, T1), {
    id: "occurrences",
    occurrence: observation(1),
  });
  assert.equal(first.item.occurrence_count, 2);
  assert.equal(retry.mutated, false);
  assert.equal(retry.item.occurrence_count, 2);
  const offset = recordOccurrence(options(cwd, "2026-09-04T10:03:00.000Z"), {
    id: "occurrences",
    occurrence: {
      ...observation(2),
      observed_at: "2026-09-04T12:02:00.000+02:00",
    },
  });
  assert.equal(
    offset.item.occurrences.at(-1).observed_at,
    "2026-09-04T10:02:00.000Z",
  );
  assert.throws(
    () =>
      recordOccurrence(options(cwd), {
        id: "occurrences",
        occurrence: { source: {} },
      }),
    /unknown or missing|must contain/i,
  );
});

test("claim, delivered completion, archive, and reopen retain history", (t) => {
  const cwd = repository(t);
  add(cwd, "cancelled-neighbor");
  cancelItem(options(cwd, T1), {
    id: "cancelled-neighbor",
    reason: "Won't do",
  });
  add(cwd, "lifecycle");
  const authority = resolveBacklogRoot(cwd);
  const before = storeSnapshot(authority.root);
  const archivedClaim = { id: "cancelled-neighbor", task_id: "deliver-item" };
  assert.throws(() => claimItem(options(cwd), archivedClaim), {
    code: "INVALID_LIFECYCLE",
  });
  assert.throws(() => completeItem(options(cwd), archivedClaim), {
    code: "CLAIM_CONFLICT",
  });
  assert.deepEqual(storeSnapshot(authority.root), before);
  claimItem(options(cwd), { id: "lifecycle", task_id: "deliver-item" });
  assert.equal(
    claimItem(options(cwd), { id: "lifecycle", task_id: "deliver-item" })
      .mutated,
    false,
  );
  assert.throws(
    () => claimItem(options(cwd), { id: "lifecycle", task_id: "foreign-task" }),
    /another task/,
  );
  createTask({
    cwd,
    taskId: "deliver-item",
    title: "Deliver",
    goal: "Deliver.",
    mode: "direct",
  });
  assert.throws(
    () =>
      completeItem(options(cwd), { id: "lifecycle", task_id: "deliver-item" }),
    /not delivered/,
  );
  deliverFixture(cwd, "deliver-item");
  const completed = completeItem(options(cwd, T1), {
    id: "lifecycle",
    task_id: "deliver-item",
  });
  assert.equal(completed.item.status, "completed");
  const beforeCancel = storeSnapshot(authority.root);
  assert.equal(
    cli(cwd, ["cancel", "--request-json", "-"], {
      input: { id: "lifecycle", reason: "Won't do" },
      status: 1,
    }).error,
    "INVALID_LIFECYCLE",
  );
  assert.deepEqual(storeSnapshot(authority.root), beforeCancel);
  archiveItem(options(cwd), "lifecycle");
  const reopened = reopenItem(
    options(cwd, "2026-09-04T10:02:00.000Z"),
    "lifecycle",
  );
  assert.equal(reopened.item.status, "open");
  assert.equal(reopened.item.location, "active");
  assert.equal(reopened.item.occurrence_count, 1);
});

test("cancel archives an open item with its normalized reason and reopen retains history", (t) => {
  const cwd = repository(t);
  const id = "obsolete-work";
  add(cwd, id, {
    context: "The original product decision.",
    relationships: {
      blocked_by: ["dependency"],
      blocks: [],
      related: ["new-work"],
    },
  });
  const original = recordOccurrence(options(cwd, T1), {
    id,
    occurrence: observation(1),
  }).item;
  const authority = resolveBacklogRoot(cwd);
  const active = path.join(authority.root, "active", `${id}.md`);
  const archived = path.join(authority.root, "archive", `${id}.md`);
  const reason =
    "  We won't ship `$old` or $(legacy).  \r\nThe need is gone. \t\r\n";
  const cancelled = cli(cwd, ["cancel", "--request-json", "-"], {
    input: { id, reason },
  });
  assert.equal(cancelled.action, "cancelled");
  assert.equal(cancelled.mutated, true);
  const updated = {
    ...original,
    status: "cancelled",
    location: "archive",
    cancellation_reason:
      "We won't ship `$old` or $(legacy).  \nThe need is gone.",
    updated_at: cancelled.item.updated_at,
  };
  assert.ok(updated.updated_at > original.updated_at);
  assert.deepEqual(cancelled.item, updated);
  assert.equal(fs.existsSync(active), false);
  assert.equal(fs.existsSync(archived), true);
  assert.deepEqual(cli(cwd, ["get", "--id", id]).item, updated);
  assert.deepEqual(cli(cwd, ["list"]).items, [updated]);
  const validation = cli(cwd, ["validate"]);
  assert.equal(validation.active, 0);
  assert.equal(validation.archived, 1);

  const before = storeSnapshot(authority.root);
  assert.equal(
    cli(cwd, ["cancel", "--request-json", "-"], {
      input: { id, reason },
      status: 1,
    }).error,
    "INVALID_LIFECYCLE",
  );
  assert.deepEqual(storeSnapshot(authority.root), before);

  const reopened = cli(cwd, ["reopen", "--id", id]);
  assert.equal(reopened.action, "reopened");
  assert.deepEqual(cli(cwd, ["get", "--id", id]).item, {
    ...original,
    updated_at: reopened.item.updated_at,
  });
  assert.equal(fs.existsSync(active), true);
  assert.equal(fs.existsSync(archived), false);
  assert.equal(cli(cwd, ["validate"]).valid, true);
  assert.equal(fs.existsSync(path.join(cwd, ".do", "tasks")), false);
});

test("cancel refuses invalid input and a claimed item, then accepts it after release", (t) => {
  const cwd = repository(t);
  const id = "not-needed";
  const claim = { id, task_id: "current-owner" };
  const reason = "Superseded by current work.";
  add(cwd, id);
  claimItem(options(cwd), claim);
  const authority = resolveBacklogRoot(cwd);
  const before = storeSnapshot(authority.root);
  for (const [input, status, code] of [
    [{ id }, 2, "USAGE"],
    [{ id, reason: " \t\n" }, 2, "USAGE"],
    [{ id: "unknown-item", reason }, 1, "ITEM_NOT_FOUND"],
    [{ id, reason }, 1, "CLAIM_CONFLICT"],
  ]) {
    const refusal = cli(cwd, ["cancel", "--request-json", "-"], {
      input,
      status,
    });
    assert.equal(refusal.error, code);
    if (code === "CLAIM_CONFLICT") {
      assert.equal(refusal.details.task_claim, claim.task_id);
      assert.match(refusal.message, /release/i);
    }
    assert.deepEqual(storeSnapshot(authority.root), before);
  }
  releaseItem(options(cwd, T1), claim);
  const released = storeSnapshot(authority.root);
  const oversized = cli(cwd, ["cancel", "--request-json", "-"], {
    input: { id, reason: "x".repeat(20_001) },
    status: 1,
  });
  assert.equal(oversized.error, "INVALID_ITEM");
  assert.deepEqual(storeSnapshot(authority.root), released);
  const requestFile = path.join(cwd, "cancel.json");
  fs.writeFileSync(requestFile, JSON.stringify({ id, reason }));
  const cancelled = cli(cwd, ["cancel", "--request-json", requestFile]);
  assert.equal(cancelled.action, "cancelled");
  assert.equal(cancelled.item.task_claim, null);
  assert.equal(
    cli(cwd, ["get", "--id", id]).item.cancellation_reason,
    reason,
  );
});

test("validation rejects cancellation data outside its exact status and location", (t) => {
  const cwd = repository(t);
  const id = "invalid-cancellation";
  add(cwd, id);
  cancelItem(options(cwd, T1), { id, reason: "Superseded" });
  const authority = resolveBacklogRoot(cwd);
  const active = path.join(authority.root, "active", `${id}.md`);
  const archived = path.join(authority.root, "archive", `${id}.md`);
  const original = fs.readFileSync(archived, "utf8");

  fs.renameSync(archived, active);
  assert.match(
    cli(cwd, ["validate"], { status: 1 }).message,
    /must be archived/,
  );
  fs.renameSync(active, archived);

  for (const [malformed, message] of [
    [original.replace(/^cancellation_reason:.*\n/m, ""), /unknown or missing/],
    [
      original.replace(/^cancellation_reason:.*$/m, "cancellation_reason: '  '"),
      /non-empty string/,
    ],
    [
      original.replace("task_claim: null", "task_claim: owner"),
      /require null task_claim/,
    ],
    [
      original
        .replace("status: cancelled", "status: completed")
        .replace(/^cancellation_reason:.*$/m, "cancellation_reason: null"),
      /unknown or missing/,
    ],
  ]) {
    fs.writeFileSync(archived, malformed);
    const result = cli(cwd, ["validate"], { status: 1 });
    assert.equal(result.error, "INVALID_ITEM");
    assert.match(result.message, message);
  }
});

test("release compares the exact claim string without task resolution", (t) => {
  const cwd = repository(t);
  add(cwd, "legacy-release");
  withLockedStore(options(cwd), ({ authority, store }) => {
    const item = itemById(store, "legacy-release");
    atomicWriteItem(authority, "active", {
      ...item,
      status: "claimed",
      task_claim: ".do/tasks/260101-legacy.md",
    });
  });
  assert.throws(
    () => releaseItem(options(cwd), { id: "legacy-release", task_id: "wrong" }),
    /another task/,
  );
  const released = releaseItem(options(cwd), {
    id: "legacy-release",
    task_id: ".do/tasks/260101-legacy.md",
  });
  assert.equal(released.item.status, "open");
});

test("malformed, duplicate, and symlinked store entries fail closed", async (t) => {
  await t.test("unknown field", (t) => {
    const cwd = repository(t);
    add(cwd, "unsafe-item");
    const authority = resolveBacklogRoot(cwd);
    const file = path.join(authority.root, "active", "unsafe-item.md");
    fs.writeFileSync(
      file,
      fs
        .readFileSync(file, "utf8")
        .replace("schema:", "surprise: true\nschema:"),
    );
    assert.throws(
      () => withLockedStore(options(cwd), () => null),
      /unknown or missing/i,
    );
  });

  await t.test("duplicate across locations", (t) => {
    const cwd = repository(t);
    add(cwd, "duplicate-item");
    const authority = resolveBacklogRoot(cwd);
    fs.copyFileSync(
      path.join(authority.root, "active", "duplicate-item.md"),
      path.join(authority.root, "archive", "duplicate-item.md"),
    );
    assert.throws(
      () => withLockedStore(options(cwd), () => null),
      /Archived item|exists in active and archive/,
    );
  });

  await t.test("symlinked item", (t) => {
    const cwd = repository(t);
    add(cwd, "symlink-item");
    const authority = resolveBacklogRoot(cwd);
    const item = path.join(authority.root, "active", "symlink-item.md");
    const outside = path.join(cwd, "outside.md");
    fs.writeFileSync(outside, "outside\n");
    fs.unlinkSync(item);
    fs.symlinkSync(outside, item);
    assert.throws(
      () => withLockedStore(options(cwd), () => null),
      /unsupported entry|symlink/i,
    );
  });
});

test("atomic write failure leaves no item or temp file", (t) => {
  const cwd = repository(t);
  assert.throws(
    () =>
      addItem(
        {
          ...options(cwd),
          beforeRename: () => {
            throw new Error("injected rename boundary");
          },
        },
        request("rollback-item"),
      ),
    /injected rename boundary/,
  );
  withLockedStore(options(cwd), ({ authority, store }) => {
    assert.equal(store.items.length, 0);
    assert.deepEqual(fs.readdirSync(path.join(authority.root, "active")), []);
  });
});

test("concurrent writers serialize without losing occurrences", async (t) => {
  const cwd = repository(t);
  add(cwd, "concurrent-item");
  const invoke = (index) =>
    new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [SCRIPT, "record-occurrence", "--cwd", cwd, "--request-json", "-"],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("error", reject);
      child.on("close", (code) =>
        code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)),
      );
      child.stdin.end(
        JSON.stringify({
          id: "concurrent-item",
          occurrence: observation(index),
        }),
      );
    });
  await Promise.all(Array.from({ length: 8 }, (_, index) => invoke(index + 1)));
  withLockedStore(options(cwd), ({ store }) => {
    assert.equal(itemById(store, "concurrent-item").occurrences.length, 9);
    assert.deepEqual(
      fs
        .readdirSync(resolveBacklogRoot(cwd).root)
        .filter((entry) => entry.startsWith(".writer.lock.staging.")),
      [],
    );
  });
});

test("linked worktrees resolve one authority without dirtying the integration checkout", (t) => {
  const cwd = repository(t);
  const sibling = path.join(path.dirname(cwd), `${path.basename(cwd)}-linked`);
  t.after(() => fs.rmSync(sibling, { recursive: true, force: true }));
  run(cwd, "git", ["worktree", "add", "-b", "feat/linked", sibling]);
  const before = run(cwd, "git", ["status", "--short"]);
  add(sibling, "shared-item");
  assert.equal(resolveBacklogRoot(cwd).root, resolveBacklogRoot(sibling).root);
  withLockedStore(options(cwd), ({ store }) =>
    assert.equal(itemById(store, "shared-item").id, "shared-item"),
  );
  assert.equal(run(cwd, "git", ["status", "--short"]), before);
});
