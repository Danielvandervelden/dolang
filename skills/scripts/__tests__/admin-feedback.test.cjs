"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");
const { execute } = require("../admin-feedback.cjs");
const { cancelItem } = require("../backlog.cjs");
const {
  atomicWriteItem,
  itemById,
  publicItem,
  resolveBacklogRoot,
  withLockedStore,
} = require("../backlog-store.cjs");

const T0 = "2026-09-08T10:00:00.000Z";
function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}
function fixture(t) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "do-feedback-test-")),
  );
  const home = path.join(root, "home");
  const source = path.join(root, "source");
  const target = path.join(root, "target");
  for (const directory of [home, source, target]) fs.mkdirSync(directory);
  for (const directory of [source, target]) {
    git(directory, ["init", "-b", "main"]);
    git(directory, ["config", "user.name", "Test"]);
    git(directory, ["config", "user.email", "test@example.com"]);
    const manifest = path.join(directory, "package.json");
    if (directory === target)
      fs.copyFileSync(path.join(__dirname, "../../../package.json"), manifest);
    else fs.writeFileSync(manifest, JSON.stringify({ name: "source-app" }));
    git(directory, ["add", "."]);
    git(directory, ["commit", "-m", "fixture"]);
  }
  const sentinel = path.join(source, ".do/tasks/source/state.json");
  fs.mkdirSync(path.dirname(sentinel), { recursive: true });
  fs.writeFileSync(sentinel, '{"status":"executing","sentinel":"preserve"}\n');
  const original = fs.readFileSync(sentinel);
  t.after(() => {
    assert.deepEqual(fs.readFileSync(sentinel), original);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const options = {
    cwd: source,
    homeDir: home,
    lockTimeoutMs: 1,
    now: () => T0,
  };
  const inbox = {
    enabled: true,
    repository: target,
    inbox_git_common_dir: resolveBacklogRoot(target).git_common_dir,
  };
  const config = (value = inbox) => {
    fs.mkdirSync(path.join(home, ".do"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".do/config.json"),
      JSON.stringify({ admin_feedback: value }),
    );
  };
  const invoke = (command, request) =>
    execute({ ...options, command }, request);
  return { root, home, source, target, options, inbox, config, invoke };
}
function incident(overrides = {}) {
  return {
    id: "resume-failure",
    title: "Resume drops task root",
    problem: "do-lang resume returns no task root for a valid task",
    desired_outcome: "Return the existing validated task root",
    type: "bug",
    severity: "medium",
    priority: "high",
    reasoning: {
      type: "Observed incorrect kernel output",
      severity: "Resume is blocked with source retained",
      priority: "Prevents ordinary continuation",
    },
    occurrence: {
      source: {
        project: "source-app",
        task: "source",
        detail: "Observed valid task lookup return an absent root",
      },
      observed_outcome: "Kernel response has no task_root",
      actual_impact: "Could not resume the task",
      observed_at: T0,
    },
    workflow_step: "resume",
    action: { kind: "create_distinct" },
    ...overrides,
  };
}
function approval(result) {
  return {
    proposal: result.proposal,
    approved: true,
    presented_digest: result.digest,
  };
}
function snapshot(target) {
  return withLockedStore({ cwd: target }, ({ store }) =>
    store.items.map((item) => ({
      path: item.path,
      bytes: fs.readFileSync(item.path, "utf8"),
    })),
  );
}

test("personal opt-in and proven target isolate writes from the source repository", (t) => {
  const f = fixture(t);
  fs.writeFileSync(
    path.join(f.source, ".do/config.json"),
    JSON.stringify({ admin_feedback: f.inbox }),
  );
  assert.equal(f.invoke("propose", incident()).status, "disabled");
  assert.equal(fs.existsSync(resolveBacklogRoot(f.target).root), false);
  assert.equal(fs.existsSync(resolveBacklogRoot(f.source).root), false);
  f.config({
    ...f.inbox,
    repository: f.source,
    inbox_git_common_dir: resolveBacklogRoot(f.source).git_common_dir,
  });
  assert.equal(f.invoke("propose", incident()).error, "INVALID_DESTINATION");
  assert.equal(fs.existsSync(resolveBacklogRoot(f.source).root), false);
  git(f.target, [
    "remote",
    "add",
    "origin",
    "git@example.org:private/inbox.git",
  ]);
  f.config();
  const status = f.invoke("status");
  assert.equal(status.status, "enabled");
  assert.equal(status.destination.git_common_dir, f.inbox.inbox_git_common_dir);
  const before = snapshot(f.target);
  const proposed = f.invoke(
    "propose",
    incident({ title: " Resume drops task root " }),
  );
  assert.equal(proposed.status, "proposed");
  assert.deepEqual(snapshot(f.target), before);
  assert.match(
    proposed.proposal.content.occurrence.source.detail,
    /installed do-lang version: unavailable/,
  );
  assert.equal(
    f.invoke("save", { ...approval(proposed), approved: false }).error,
    "APPROVAL_REQUIRED",
  );
  assert.deepEqual(snapshot(f.target), before);
  const saved = f.invoke("save", approval(proposed));
  assert.equal(saved.action, "created", JSON.stringify(saved));
  assert.equal(saved.item.title, "Resume drops task root");
  assert.equal(saved.item.occurrence_count, 1);
  assert.equal(
    f.invoke("save", approval(proposed)).action,
    "creation_unchanged",
  );
  assert.equal(fs.existsSync(resolveBacklogRoot(f.source).root), false);
  const linked = path.join(f.root, "linked");
  git(f.target, ["worktree", "add", "-b", "linked", linked]);
  f.config({ ...f.inbox, repository: linked });
  const shared = f.invoke("status").destination;
  assert.equal(shared.root, status.destination.root);
  assert.equal(shared.git_common_dir, status.destination.git_common_dir);
  assert.equal(
    f.invoke("propose", { ...incident(), action: undefined }).backlog?.length,
    1,
  );
});

test("missing, noncanonical and mismatched pins refuse feedback even with matching metadata", (t) => {
  const f = fixture(t);
  for (const pin of [undefined, f.target + "/./.git", f.source]) {
    f.config({ ...f.inbox, inbox_git_common_dir: pin });
    const result = f.invoke("propose", incident());
    assert.equal(result.status, "unavailable");
    assert.match(result.reason, /admin_feedback\.inbox_git_common_dir/);
    assert.equal(result.mutated, false);
  }
  assert.equal(fs.existsSync(resolveBacklogRoot(f.target).root), false);

  const fork = path.join(f.root, "fork");
  git(f.root, ["clone", f.target, fork]);
  git(fork, [
    "remote",
    "set-url",
    "origin",
    "https://github.com/example/dolang",
  ]);
  f.config({ ...f.inbox, repository: fork });
  const refused = f.invoke("propose", incident());
  assert.equal(refused.status, "unavailable");
  assert.match(refused.reason, /admin_feedback\.inbox_git_common_dir/);
  assert.equal(fs.existsSync(resolveBacklogRoot(fork).root), false);
});

test("a pinned clone refuses public origin URLs and Git rewrites", (t) => {
  const f = fixture(t);
  f.config();
  git(f.target, ["remote", "add", "origin", "https://example.org/inbox"]);
  for (const url of [
    "git@github.com:Danielvandervelden/dolang.git",
    "ssh://git@github.com/Danielvandervelden/dolang",
    "ssh://git@ssh.github.com:443/Danielvandervelden/dolang.git",
    "https://user@GITHUB.COM:443/DANIELVANDERVELDEN/DoLang.git/",
    "git://github.com/Danielvandervelden/dolang",
    "git+https://github.com/Danielvandervelden/dolang.git",
  ]) {
    git(f.target, ["config", "--add", "remote.origin.url", url]);
    const result = f.invoke("propose", incident());
    assert.equal(result.status, "unavailable");
    assert.equal(result.error, "INVALID_DESTINATION");
    assert.equal(result.reason.includes(url), false);
    git(f.target, [
      "config",
      "--fixed-value",
      "--unset",
      "remote.origin.url",
      url,
    ]);
  }
  git(f.target, [
    "config",
    "url.https://github.com/Danielvandervelden/dolang.pushInsteadOf",
    "https://example.org/inbox",
  ]);
  assert.equal(f.invoke("status").status, "unavailable");
  assert.equal(fs.existsSync(resolveBacklogRoot(f.target).root), false);
});

test("adding a public origin push URL after proposal prevents the approved save", (t) => {
  const f = fixture(t);
  f.config();
  git(f.target, ["remote", "add", "origin", "https://example.org/inbox"]);
  git(f.target, [
    "config",
    "remote.origin.pushurl",
    "https://example.org/inbox",
  ]);
  const proposed = f.invoke("propose", incident());
  assert.equal(proposed.status, "proposed");
  git(f.target, [
    "config",
    "--add",
    "remote.origin.pushurl",
    "https://github.com/Danielvandervelden/dolang.git",
  ]);
  const result = f.invoke("save", approval(proposed));
  assert.equal(result.status, "unavailable");
  assert.equal(result.mutated, false);
  assert.deepEqual(snapshot(f.target), []);
});

test("changed content/action/destination and stale selected items refuse approved writes", (t) => {
  const f = fixture(t);
  f.config();
  const proposed = f.invoke("propose", incident());
  for (const mutate of [
    (p) => (p.content.title = "Changed"),
    (p) => (p.action = { kind: "record_occurrence", target_id: "other" }),
  ]) {
    const request = structuredClone(approval(proposed));
    mutate(request.proposal);
    assert.equal(f.invoke("save", request).error, "PROPOSAL_CHANGED");
  }
  const linked = path.join(f.root, "linked");
  git(f.target, ["worktree", "add", "-b", "linked", linked]);
  f.config({ ...f.inbox, repository: linked });
  assert.equal(
    f.invoke("save", approval(proposed)).error,
    "DESTINATION_CHANGED",
  );
  f.config();
  assert.equal(f.invoke("save", approval(proposed)).action, "created");
  const recurrence = f.invoke(
    "propose",
    incident({
      action: { kind: "record_occurrence", target_id: "resume-failure" },
    }),
  );
  withLockedStore({ cwd: f.target }, ({ authority, store }) => {
    const item = itemById(store, "resume-failure");
    atomicWriteItem(authority, item.location, { ...item, priority: "low" });
  });
  const before = snapshot(f.target);
  assert.equal(f.invoke("save", approval(recurrence)).error, "TARGET_CHANGED");
  assert.equal(f.invoke("save", approval(proposed)).error, "ITEM_EXISTS");
  assert.deepEqual(snapshot(f.target), before);
});

test("archived recurrence retains lifecycle/classification and distinct original evidence", (t) => {
  const f = fixture(t);
  f.config();
  const created = f.invoke("save", approval(f.invoke("propose", incident())));
  withLockedStore({ cwd: f.target }, ({ authority }) => {
    atomicWriteItem(authority, "active", {
      ...created.item,
      status: "completed",
    });
  });
  require("../backlog.cjs").archiveItem({ cwd: f.target }, "resume-failure");
  const later = incident({
    occurrence: {
      ...incident().occurrence,
      observed_at: "2026-09-08T11:00:00.000Z",
    },
    action: { kind: "record_occurrence", target_id: "resume-failure" },
    priority: "critical",
  });
  const proposed = f.invoke("propose", later);
  assert.equal(proposed.candidates.exact[0].item.location, "archive");
  assert.equal(proposed.candidates.exact[0].item.occurrence_count, 1);
  const saved = f.invoke("save", approval(proposed));
  assert.equal(saved.action, "occurrence_recorded", JSON.stringify(saved));
  assert.equal(saved.item.occurrence_count, 2);
  assert.equal(saved.item.status, "completed");
  assert.equal(saved.item.location, "archive");
  assert.equal(saved.item.priority, "high");
  assert.equal(saved.item.task_claim, null);
  assert.deepEqual(
    saved.item.occurrences.map((o) => o.observed_at),
    [T0, later.occurrence.observed_at],
  );
  const before = snapshot(f.target);
  assert.equal(
    f.invoke("save", approval(proposed)).action,
    "occurrence_unchanged",
  );
  assert.deepEqual(snapshot(f.target), before);
  const repeated = f.invoke("propose", later);
  assert.equal(
    f.invoke("save", approval(repeated)).action,
    "occurrence_unchanged",
  );
});

test("feedback can find a cancelled duplicate and record evidence without reopening it", (t) => {
  const f = fixture(t);
  f.config();
  f.invoke("save", approval(f.invoke("propose", incident())));
  const reason = "This workflow is being retired.";
  cancelItem({ cwd: f.target, now: () => T0 }, { id: "resume-failure", reason });

  const later = incident({
    occurrence: {
      ...incident().occurrence,
      observed_at: "2026-09-08T11:00:00.000Z",
    },
    action: { kind: "record_occurrence", target_id: "resume-failure" },
  });
  const proposed = f.invoke("propose", later);
  const match = proposed.candidates.exact[0].item;
  assert.equal(match.location, "archive");
  assert.equal(match.status, "cancelled");
  assert.equal(match.cancellation_reason, reason);
  assert.equal(
    f.invoke("save", approval(proposed)).action,
    "occurrence_recorded",
  );
  withLockedStore({ cwd: f.target }, ({ store }) => {
    const saved = itemById(store, match.id);
    assert.equal(saved.occurrences.length, 2);
    assert.equal(saved.location, "archive");
    assert.equal(saved.status, "cancelled");
    assert.equal(saved.cancellation_reason, reason);
  });
});

test("invalid evidence, unavailable destination and a live writer lock remain advisory", (t) => {
  const f = fixture(t);
  f.config({ ...f.inbox, repository: path.join(f.root, "missing") });
  assert.equal(f.invoke("propose", incident()).status, "unavailable");
  f.config();
  assert.equal(
    f.invoke(
      "propose",
      incident({ occurrence: { ...incident().occurrence, actual_impact: "" } }),
    ).status,
    "unavailable",
  );
  assert.equal(
    f.invoke("propose", incident({ type: "feature" })).status,
    "unavailable",
  );
  const proposed = f.invoke("propose", incident());
  withLockedStore({ cwd: f.target }, () => {
    assert.equal(f.invoke("save", approval(proposed)).status, "unavailable");
  });
  assert.deepEqual(snapshot(f.target), []);
});
