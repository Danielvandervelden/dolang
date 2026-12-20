"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { test } = require("node:test");

const ROOT = path.join(__dirname, "..", "..", "..");
const names = (directory, suffix) =>
  fs
    .readdirSync(path.join(ROOT, directory), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
    .map((entry) => entry.name)
    .sort();
const filesBelow = (directory) => {
  const absolute = path.join(ROOT, directory);
  if (!fs.existsSync(absolute)) return [];
  return fs.readdirSync(absolute, { withFileTypes: true }).flatMap((entry) => {
    const relative = path.join(directory, entry.name);
    return entry.isDirectory() ? filesBelow(relative) : [relative];
  });
};

const SKILLS = ["backlog.md", "continue.md", "do.md", "project.md", "task.md"];
const AGENTS = [
  "code-reviewer.md",
  "executioner.md",
  "plan-reviewer.md",
  "planner.md",
];
const MODULES = [
  "admin-feedback.cjs",
  "backlog-store.cjs",
  "backlog.cjs",
  "base-refresh.cjs",
  "clean-consumer.cjs",
  "completion.cjs",
  "config.cjs",
  "context-pack.cjs",
  "contract-evidence.cjs",
  "direct-review.cjs",
  "kernel.cjs",
  "pilot-summary.cjs",
  "project-state.cjs",
  "provider-runner.cjs",
  "result-state.cjs",
  "resume.cjs",
  "review.cjs",
  "router.cjs",
  "task-state.cjs",
  "uat-server.cjs",
  "verification.cjs",
  "workspace.cjs",
];
const TESTS = [
  "admin-feedback.test.cjs",
  "backlog.test.cjs",
  "benchmark-adjustments.test.cjs",
  "completion-workspace.test.cjs",
  "config.test.cjs",
  "context-pack.test.cjs",
  "installer.test.cjs",
  "kernel.test.cjs",
  "managed-contract.test.cjs",
  "package-boundary.test.cjs",
  "package-installation.test.cjs",
  "pilot-readiness.test.cjs",
  "project-contract.test.cjs",
  "project-state.test.cjs",
  "provider-runner.test.cjs",
  "resume-contract.test.cjs",
  "resume.test.cjs",
  "review.test.cjs",
  "router.test.cjs",
  "source-surface.test.cjs",
  "task-state.test.cjs",
  "template-expansion.test.cjs",
  "workspace.test.cjs",
];

test("ships one exact source and test generation", () => {
  assert.deepEqual(names("skills", ".md"), SKILLS);
  assert.deepEqual(names("agents", ".md"), AGENTS);
  assert.deepEqual(names("skills/scripts", ".cjs"), MODULES);
  assert.deepEqual(names("skills/scripts/__tests__", ".test.cjs"), TESTS);

  for (const removedTree of [
    "skills/references",
    "skills/scripts/vnext",
    "skills/scripts/lib",
    "test-fixtures",
  ]) {
    assert.deepEqual(filesBelow(removedTree), [], removedTree);
  }
  for (const removedFile of [
    "skills/debug.md",
    "agents/debugger.md",
    "skills/scripts/agent-invoke.cjs",
  ]) {
    assert.equal(fs.existsSync(path.join(ROOT, removedFile)), false, removedFile);
  }
});
