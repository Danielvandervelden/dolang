"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { describe, test } = require("node:test");
const { expandTemplate } = require("../../../bin/expand-templates.cjs");

const ROOT = path.join(__dirname, "..", "..", "..");

describe("vNext Managed platform contract", () => {
  test("expands to fresh native agents without tmux transport", () => {
    const source = fs.readFileSync(
      path.join(ROOT, "skills", "task.md"),
      "utf8",
    );
    const claude = expandTemplate(source, "claude");
    const codex = expandTemplate(source, "codex");

    assert.match(claude, /Invoke the Agent tool/);
    assert.doesNotMatch(claude, /fork_turns/);
    assert.match(codex, /fork_turns: "none"/);
    assert.doesNotMatch(`${claude}\n${codex}`, /\btmux\b|flight recorder/i);
    assert.match(claude, /Never assume repository or product facts/);
    assert.match(codex, /A\s+failed search does not prove absence/);
  });

  test("leaves model selection to provider defaults in every vNext role", () => {
    for (const role of [
      "planner",
      "plan-reviewer",
      "executioner",
      "code-reviewer",
    ]) {
      const source = fs.readFileSync(
        path.join(ROOT, "agents", `${role}.md`),
        "utf8",
      );
      assert.doesNotMatch(expandTemplate(source, "claude"), /^model:/m);
      assert.doesNotMatch(expandTemplate(source, "codex"), /^model:/m);
    }
  });

  test("retains bounded author finalization in both platform expansions", () => {
    const planner = fs.readFileSync(
      path.join(ROOT, "agents", "planner.md"),
      "utf8",
    );
    const executioner = fs.readFileSync(
      path.join(ROOT, "agents", "executioner.md"),
      "utf8",
    );

    for (const platform of ["claude", "codex"]) {
      const expandedPlanner = expandTemplate(planner, platform);
      const expandedExecutioner = expandTemplate(executioner, platform);

      assert.match(expandedPlanner, /exactly one bounded final pass/);
      assert.match(
        expandedPlanner,
        /missing or contradictory acceptance coverage/,
      );
      assert.match(
        expandedPlanner,
        /A replan's final pass remains\s+restricted/,
      );
      assert.match(expandedExecutioner, /exactly one bounded final pass/);
      assert.match(expandedExecutioner, /rerun only the checks affected/);
      assert.match(
        expandedExecutioner,
        /A repair's final pass remains\s+restricted/,
      );
      assert.match(
        `${expandedPlanner}\n${expandedExecutioner}`,
        /creates no transcript,\s+checklist, durable marker, review result, ordinal, state, budget, recursive\s+pass, or request for another author invocation/,
      );
    }
  });
});
