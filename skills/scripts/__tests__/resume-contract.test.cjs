"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { describe, test } = require("node:test");

const { expandTemplate } = require("../../../bin/expand-templates.cjs");

const ROOT = path.join(__dirname, "..", "..", "..");

function expandedSkill(name, platform) {
  return expandTemplate(
    fs.readFileSync(path.join(ROOT, "skills", `${name}.md`), "utf8"),
    platform,
  );
}

describe("vNext resume skill contract", () => {
  test("task resumes from the shared directive with explicit provider recovery", () => {
    for (const platform of ["claude", "codex"]) {
      const task = expandedSkill("task", platform);
      assert.match(task, /node "\$DO_KERNEL" resume --id/);
      assert.match(task, /recover-provider --id/);
      assert.match(task, /resume_direct_execution/);
      assert.match(task, /leaving the task\s+blocked/);
      assert.match(task, /block --id/);
      assert.match(task, /"role":"<planning\|replan\|execution\|repair>"/);
      assert.match(task, /"error_code":"<one-line error code>"/);
      assert.match(task, /"message":"<one-line failure message>"/);
      assert.match(task, /"attempt_id":"<active-attempt-id>"/);
      assert.match(task, /"attempt_fence":<active-attempt-fence>/);
      assert.doesNotMatch(task, /blocker\.cause/);
      assert.match(task, /await_approval/);
      assert.match(
        task,
        /same reserved ordinal after a\s+transport failure with no saved review content/,
      );
      assert.match(task, /capture-review-scope --id/);
      assert.match(task, /capture-repair-anchor --id/);
      assert.match(task, /record-backend-evidence --id/);
      assert.match(task, /begin-contract-evidence --id/);
      assert.match(task, /begin-direct-review --id/);
      assert.match(task, /begin-verification --id/);
      assert.match(task, /`complete_result` edits the returned `result\.md`/);
      assert.match(task, /finish-verification --id/);
      assert.match(task, /resolve_direct_verification_failure/);
      assert.match(task, /record_verified_failure_or_obtain_user_decision/);
      assert.match(task, /record-correction-failure --id/);
      const managedCycle = task.match(
        /## Managed execution and code cycle([\s\S]*?)## Exhaustion/,
      )?.[1];
      assert.ok(managedCycle);
      assert.match(managedCycle, /begin-verification --id/);
      assert.match(managedCycle, /run-verification-check --id/);
      assert.match(managedCycle, /finish-verification --id/);
      assert.doesNotMatch(managedCycle, /transition[^\n]*--to ready/);
      assert.doesNotMatch(managedCycle, /verify-clean-consumer --id/);
      assert.match(task, /stop-uat-server/);
      assert.match(task, /await_uat/);
      assert.match(task, /record-uat --id/);
      assert.match(task, /handoff --id/);
      assert.match(task, /deliver --id/);
      assert.match(task, /abandon-task --id/);
      assert.match(task, /inspect-workspace --id/);
      assert.match(task, /transition ready delivered.*invalid/i);
      assert.match(
        task,
        /A delivered\s+Managed correction opens the next revision epoch/,
      );
      assert.match(
        task,
        /restores the four logical plan\/replan\/code\/repair limits/,
      );
      assert.match(task, /Provider failures stay on the reserved ordinal/);
      assert.doesNotMatch(task, /task-finalizer\.cjs|worktree-manager\.cjs/);
      assert.doesNotMatch(task, /\bnext_action\b/);
    }
  });

  test("continue is a thin canonical discovery entry point on both platforms", () => {
    for (const platform of ["claude", "codex"]) {
      const continued = expandedSkill("continue", platform);
      assert.match(continued, /discover --id/);
      assert.match(continued, /selection` exactly/);
      assert.match(continued, /Existing task resume/);
      assert.doesNotMatch(
        continued,
        /agent-invoke\.cjs|active-tasks\.cjs|task-finalizer\.cjs/i,
      );
      assert.match(continued, /explicit UAT outcome/);
      assert.match(continued, /handed-off\/delivery pending/);
      assert.match(continued, /verification epoch\/invalidation reason/);
      assert.match(continued, /stop_owned_uat_server/);
      assert.match(continued, /delivered work opens the next\s+revision epoch/);
      assert.match(continued, /closed-epoch count/);
      assert.match(continued, /resolve_direct_verification_failure/);
      assert.match(
        continued,
        /record_verified_failure_or_obtain_user_decision/,
      );
      assert.match(continued, /record-correction-failure/);
    }
  });
});
