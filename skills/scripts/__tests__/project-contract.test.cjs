"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { describe, test } = require("node:test");

const { expandTemplate } = require("../../../bin/expand-templates.cjs");

const ROOT = path.join(__dirname, "..", "..", "..");

describe("vNext project skill contract", () => {
  test("coordinates both platforms through the task kernel", () => {
    const source = fs.readFileSync(
      path.join(ROOT, "skills", "project.md"),
      "utf8",
    );
    const claude = expandTemplate(source, "claude");
    const codex = expandTemplate(source, "codex");

    assert.match(claude, /Route all actual task work through `\/do:task`/);
    assert.match(codex, /Route all actual task work through `\$do-task`/);
    for (const expanded of [claude, codex]) {
      for (const command of [
        "project-init",
        "project-inspect",
        "project-next",
        "project-resume",
        "project-complete",
        "project-abandon",
      ]) {
        assert.match(expanded, new RegExp(`\\b${command}\\b`));
      }
      assert.doesNotMatch(
        expanded,
        /stage-(?:phase|wave|project)|(?:do|codex)-(?:planner|plan-reviewer|executioner|code-reviewer)|\btmux\b/i,
      );
      assert.match(expanded, /receipt-backed delivery/);
      assert.match(expanded, /project\s+never records any decision/);
      assert.match(expanded, /progress_gated/);
      assert.match(expanded, /Existing referenced\s+tasks retain their persisted mode/);
      assert.match(expanded, /verification epochs/);
      assert.match(expanded, /owned\s+server cleanup token/);
      assert.match(expanded, /does not duplicate\s+either state machine/);
    }
  });
});
