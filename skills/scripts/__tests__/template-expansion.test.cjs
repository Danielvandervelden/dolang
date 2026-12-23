"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawnSync } = require("node:child_process");
const { describe, test } = require("node:test");
const { expandTemplate } = require("../../../bin/expand-templates.cjs");

const ROOT = path.join(__dirname, "..", "..", "..");
const TEMPLATES = [
  ...["do", "backlog", "task", "continue", "project"].map((name) =>
    path.join(ROOT, "skills", `${name}.md`),
  ),
  ...["planner", "plan-reviewer", "executioner", "code-reviewer"].map((name) =>
    path.join(ROOT, "agents", `${name}.md`),
  ),
];

function bashBlockContaining(markdown, command) {
  const matches = [...markdown.matchAll(/```bash\n([\s\S]*?)```/g)]
    .map((match) => match[1])
    .filter((block) => block.includes(command));
  assert.equal(matches.length, 1, `expected one bash block for ${command}`);
  return matches[0];
}

function assertTaskRootBinding(markdown, command, resultName, failureMessage) {
  const block = bashBlockContaining(markdown, command);
  const resultIndex = block.indexOf(`${resultName}="$(`);
  const commandIndex = block.indexOf(command);
  const taskRootIndex = block.indexOf('DO_TASK_ROOT="$(', commandIndex);
  const helperIndex = block.indexOf(
    'do_task() { node "$DO_KERNEL" "$@" --cwd "$DO_TASK_ROOT"; }',
    taskRootIndex,
  );

  assert.ok(resultIndex >= 0 && resultIndex < commandIndex);
  assert.ok(commandIndex < taskRootIndex);
  assert.ok(
    block.includes(`printf '%s' "$${resultName}" | node -e`, taskRootIndex),
  );
  assert.ok(
    block.includes(
      'if (typeof result.task_root !== "string" || !result.task_root) process.exit(1);',
      taskRootIndex,
    ),
  );
  assert.ok(block.includes(failureMessage, taskRootIndex));
  assert.ok(taskRootIndex < helperIndex);
  return { block, helperIndex };
}

describe("canonical template expansion", () => {
  test("both hosts explain brief elision and render fenced preflight cancellation", () => {
    for (const platform of ["claude", "codex"]) {
      const task = expandTemplate(
        fs.readFileSync(path.join(ROOT, "skills/task.md"), "utf8"),
        platform,
      );
      const preflight = task
        .split("### Code-review brief preflight")[1]
        .split("On `CODE_REVIEW_BRIEF_TOO_LARGE`")[0]
        .replace(/\s+/g, " ");
      assert.match(
        preflight,
        /first replaces large patch sections.*Only if .*configured project documents, largest first/,
      );
      assert.match(preflight, /named document copies with paged `Read`/);
      const block = bashBlockContaining(task, "<<'DO_BRIEF_CANCEL'");
      const result = spawnSync(
        "bash",
        [
          "-c",
          `
        DO_TASK_ID=pending-review
        do_task() { node -e 'process.stdout.write(JSON.stringify({args: process.argv.slice(1), input: require("fs").readFileSync(0, "utf8")}))' "$@"; }
        ${block.replace("<active-attempt-fence>", "7")}
      `,
        ],
        { encoding: "utf8" },
      );
      assert.equal(result.status, 0, result.stderr);
      const captured = JSON.parse(result.stdout);
      assert.deepEqual(captured.args, [
        "cancel-attempt",
        "--id",
        "pending-review",
        "--request-json",
        "-",
      ]);
      assert.deepEqual(JSON.parse(captured.input), {
        attempt_id: "<active-attempt-id>",
        attempt_fence: 7,
        reason: "CODE_REVIEW_BRIEF_TOO_LARGE",
        confirmed_not_launched: true,
      });
    }
  });

  test("both hosts render executable approval-gate plan change requests", () => {
    for (const platform of ["claude", "codex"]) {
      for (const skill of ["task", "continue"]) {
        const rendered = expandTemplate(
          fs.readFileSync(path.join(ROOT, "skills", `${skill}.md`), "utf8"),
          platform,
        );
        const block = [...rendered.matchAll(/```bash\n([\s\S]*?)```/g)]
          .map((match) => match[1])
          .find((example) => example.includes("<<'DO_PLAN_CHANGE'"));
        assert.ok(block);
        const result = spawnSync(
          "bash",
          [
            "-c",
            `DO_TASK_ID=plan-change-example\ndo_task() { node -e 'process.stdout.write(JSON.stringify({args: process.argv.slice(1), input: require("fs").readFileSync(0, "utf8")}))' "$@"; }\n${block}`,
          ],
          { encoding: "utf8", input: "" },
        );
        assert.equal(result.status, 0, result.stderr);
        const captured = JSON.parse(result.stdout);
        assert.deepEqual(captured.args, [
          "record-correction-failure",
          "--id",
          "plan-change-example",
          "--request-json",
          "-",
        ]);
        assert.deepEqual(JSON.parse(captured.input), {
          source: "user",
          kind: "replan",
          feedback: "<explicit user plan-change decision>",
        });
      }
    }
  });

  test("both hosts include an explicit base in task and project init requests", () => {
    for (const platform of ["claude", "codex"]) {
      for (const skill of ["task", "project"]) {
        const rendered = expandTemplate(
          fs.readFileSync(path.join(ROOT, "skills", `${skill}.md`), "utf8"),
          platform,
        );
        const block = bashBlockContaining(
          rendered,
          'node "$DO_KERNEL" init --request-json',
        );
        const input = block
          .split("<<'DO_TASK_REQUEST'\n")[1]
          .split("\nDO_TASK_REQUEST")[0];
        const request = JSON.parse(
          input.replace("<routing-facts-object>", "{}"),
        );
        assert.equal(
          request.base_ref,
          "<explicit-selected-local-ref-or-commit>",
        );
        if (skill === "project") assert.equal(request.mode, "managed");
      }
    }
  });

  test("both hosts render executable verification recovery requests", () => {
    for (const platform of ["claude", "codex"]) {
      const task = expandTemplate(
        fs.readFileSync(path.join(ROOT, "skills/task.md"), "utf8"),
        platform,
      );
      const section = task
        .split("## Verification failure recovery")[1]
        .split("\n## ")[0];
      const blocks = [...section.matchAll(/```bash\n([\s\S]*?)```/g)].map(
        (match) => match[1],
      );
      assert.equal(blocks.length, 3);
      for (const [index, block] of blocks.entries()) {
        const result = spawnSync(
          "bash",
          [
            "-c",
            `DO_TASK_ID=recovery-example\ndo_task() { node -e 'process.stdout.write(JSON.stringify({args: process.argv.slice(1), input: require("fs").readFileSync(0, "utf8")}))' "$@"; }\n${block}`,
          ],
          { encoding: "utf8", input: "" },
        );
        assert.equal(result.status, 0, result.stderr);
        const captured = JSON.parse(result.stdout);
        assert.deepEqual(captured.args, [
          index === 2 ? "restart-verification" : "record-correction-failure",
          "--id",
          "recovery-example",
          "--request-json",
          "-",
        ]);
        const request = JSON.parse(captured.input);
        assert.deepEqual(
          request,
          [
            {
              source: "verification",
              feedback: "<verified acceptance failure>",
              verification_epoch_id: "<current-epoch-uuid>",
              failed_check_ids: ["<failed-check-id>"],
            },
            {
              source: "user",
              feedback: "<explicit user correction decision>",
            },
            {
              reason: "<explicit user decision on the failed and pending checks and carried corrections>",
              superseded_correction_digests: [],
              current_verification: {
                verification_epoch_id: "<current-epoch-uuid>",
                failed_check_ids: ["<failed-check-id>"],
                pending_check_ids: [],
              },
              checks: [
                {
                  id: "<stable-id>",
                  command: ["<program>", "<arg>"],
                  protects: "<distinct behavior or risk>",
                },
              ],
            },
          ][index],
        );
      }
    }
  });

  test("both hosts render executable ordinary and fenced timeout recovery examples", () => {
    for (const platform of ["claude", "codex"]) {
      const task = expandTemplate(
        fs.readFileSync(path.join(ROOT, "skills/task.md"), "utf8"),
        platform,
      );
      const continuation = expandTemplate(
        fs.readFileSync(path.join(ROOT, "skills/continue.md"), "utf8"),
        platform,
      );
      const heading = "## Required-provider retry";
      const section = task.split(heading)[1].split("\n## ")[0];
      const blocks = [...section.matchAll(/```bash\n([\s\S]*?)```/g)].map(
        (match) => match[1],
      );
      assert.equal(blocks.length, 2);
      const invoke = (block) => {
        const script = `DO_TASK_ID=retry-example\ndo_task() { node -e 'process.stdout.write(JSON.stringify({args: process.argv.slice(1), input: require("fs").readFileSync(0, "utf8")}))' "$@"; }\n${block}`;
        const result = spawnSync(
          "bash",
          [
            "-c",
            script
              .replaceAll("<active-attempt-id>", "retained-writer")
              .replaceAll("<active-attempt-fence>", "7"),
          ],
          { encoding: "utf8", input: "" },
        );
        assert.equal(result.status, 0, result.stderr);
        return JSON.parse(result.stdout);
      };
      const ordinary = invoke(blocks[0]);
      assert.deepEqual(ordinary, {
        args: ["recover-provider", "--id", "retry-example"],
        input: "",
      });
      const timeout = invoke(blocks[1]);
      assert.deepEqual(timeout.args, [
        "recover-provider",
        "--id",
        "retry-example",
        "--request-json",
        "-",
      ]);
      assert.deepEqual(JSON.parse(timeout.input), {
        attempt_id: "retained-writer",
        attempt_fence: 7,
        confirmed_stopped: true,
      });
      assert.ok(continuation.includes("**Required-provider retry**"));
      for (const rendered of [task, continuation]) {
        assert.doesNotMatch(rendered, /<<DO:/);
        assert.ok(
          rendered.includes(
            platform === "claude"
              ? ".claude/commands/do/scripts/kernel.cjs"
              : ".codex/skills/do/scripts/kernel.cjs",
          ),
        );
      }
    }
  });

  test("both hosts distinguish fresh Managed retries from format-only recovery", () => {
    for (const platform of ["claude", "codex"]) {
      const task = expandTemplate(
        fs.readFileSync(path.join(ROOT, "skills/task.md"), "utf8"),
        platform,
      );
      const continuation = expandTemplate(
        fs.readFileSync(path.join(ROOT, "skills/continue.md"), "utf8"),
        platform,
      );
      const block = bashBlockContaining(task, "correct-review-format");
      assert.match(block, /"kind":"<plan\|code\|direct_code>","ordinal":<N>/);
      assert.doesNotMatch(block, /attempt_id|response|source|diff/);
      assert.match(task, /review_kind/);
      for (const skill of [task, continuation]) {
        const guidance = skill.replace(/\s+/g, " ");
        assert.match(
          guidance,
          /unrecoverable Managed code review .*?missing `location`.*?`invoke_consumed_review` for a fresh read-only .*?same ordinal and captured scope/,
        );
        assert.match(
          guidance,
          /A recoverable Managed code review .*?trailing comma.*?`correct_review_format`/,
        );
      }
    }
  });
  test("rendered feedback commands load in both isolated runtimes with honest installed version", (t) => {
    const home = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "do-feedback-template-")),
    );
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const preload = path.join(home, "home.cjs");
    fs.writeFileSync(
      preload,
      'require("node:os").homedir = () => process.env.DO_TEST_HOME;',
    );
    for (const platform of ["claude", "codex"]) {
      const rendered = expandTemplate(
        fs.readFileSync(path.join(ROOT, "skills/backlog.md"), "utf8"),
        platform,
      );
      const relative = rendered.match(
        /DO_FEEDBACK=~\/(.+admin-feedback\.cjs)/,
      )[1];
      const script = path.join(home, relative);
      fs.cpSync(path.join(ROOT, "skills/scripts"), path.dirname(script), {
        recursive: true,
        filter: (entry) => !entry.includes("__tests__"),
      });
      fs.cpSync(
        path.join(ROOT, "vendor/runtime-dependencies"),
        path.join(path.dirname(script), "node_modules"),
        { recursive: true },
      );
      const run = (args, input) =>
        spawnSync(process.execPath, ["--require", preload, script, ...args], {
          encoding: "utf8",
          input,
          env: { ...process.env, DO_TEST_HOME: home },
          cwd: home,
        });
      for (const args of [
        ["--help"],
        ["-h"],
        ...["status", "propose", "save"].flatMap((command) => [
          [command, "--help"],
          [command, "-h"],
        ]),
      ]) {
        const result = run(args);
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /presented_digest/);
        assert.equal(fs.existsSync(path.join(home, ".do")), false);
      }
      assert.equal(JSON.parse(run(["status"]).stdout).status, "disabled");
      assert.equal(
        JSON.parse(run(["propose", "--request-json", "-"], "{}").stdout).status,
        "disabled",
      );
      const requestFile = path.join(home, "approval.json");
      fs.writeFileSync(requestFile, "{}");
      assert.equal(
        JSON.parse(run(["save", "--request-json", requestFile]).stdout).status,
        "disabled",
      );
      const manifestPath = path.join(home, ".do/install-manifest.json");
      fs.mkdirSync(path.dirname(manifestPath));
      fs.writeFileSync(
        manifestPath,
        JSON.stringify({
          schema: "do.install-manifest.v1",
          generation: "vnext",
          package_version: "3.0.0-test",
          installed_files: [
            {
              path: relative,
              sha256: require("node:crypto")
                .createHash("sha256")
                .update(fs.readFileSync(script))
                .digest("hex"),
            },
          ],
          owned_shared_paths: [],
        }),
      );
      const installed = require(script);
      assert.equal(installed.installedVersion({ homeDir: home }), "3.0.0-test");
      fs.appendFileSync(script, "\n// modified runtime\n");
      assert.equal(
        installed.installedVersion({ homeDir: home }),
        "unavailable",
      );
      fs.unlinkSync(manifestPath);
      fs.rmdirSync(path.dirname(manifestPath));
    }
  });
  test("expands the retained templates for both platforms", () => {
    for (const platform of ["claude", "codex"]) {
      for (const template of TEMPLATES) {
        const expanded = expandTemplate(
          fs.readFileSync(template, "utf8"),
          platform,
        );
        assert.doesNotMatch(
          expanded,
          /<<DO:/,
          `${template} left a marker for ${platform}`,
        );
        if (path.dirname(template) === path.join(ROOT, "agents")) {
          assert.match(expanded, /Default to no/);
          assert.match(expanded, /smallest sufficient/);
        }
        if (["executioner.md", "task.md"].includes(path.basename(template))) {
          assert.match(expanded, /observed defects.*changed runtime contracts/);
          assert.match(
            expanded,
            /reuse\s+existing coverage[\s\S]*otherwise add a small distinct\s+regression check/,
          );
        }
      }
    }
  });

  test("renders canonical commands, agents, and runtime paths", () => {
    const task = fs.readFileSync(path.join(ROOT, "skills", "task.md"), "utf8");
    const project = fs.readFileSync(
      path.join(ROOT, "skills", "project.md"),
      "utf8",
    );
    const resume = fs.readFileSync(
      path.join(ROOT, "skills", "continue.md"),
      "utf8",
    );
    const planner = fs.readFileSync(
      path.join(ROOT, "agents", "planner.md"),
      "utf8",
    );
    const claudeTask = expandTemplate(task, "claude");
    const codexTask = expandTemplate(task, "codex");

    assert.match(claudeTask, /# \/do:task/);
    assert.match(codexTask, /# \$do-task/);
    assert.match(claudeTask, /\.claude\/commands\/do\/scripts\/kernel\.cjs/);
    assert.match(codexTask, /\.codex\/skills\/do\/scripts\/kernel\.cjs/);
    for (const platform of ["claude", "codex"]) {
      const expandedTask = expandTemplate(task, platform);
      assert.match(expandedTask, /unknown likelihood is not proof of rarity/);
      assert.match(
        expandTemplate(resume, platform),
        /Inherit its \*\*Proportional implementation and review\*\* policy/,
      );
      assertTaskRootBinding(
        expandedTask,
        'node "$DO_KERNEL" resume --id',
        "DO_RESUME_RESULT",
        "resume did not return a task_root",
      );
      assertTaskRootBinding(
        expandedTask,
        'node "$DO_KERNEL" init --request-json',
        "DO_INIT_RESULT",
        "init did not return a task_root",
      );
      const reopenBinding = assertTaskRootBinding(
        expandedTask,
        "do_task reopen-managed --id",
        "DO_REOPEN_RESULT",
        "reopen-managed did not return a task_root",
      );
      assert.ok(
        reopenBinding.helperIndex <
          reopenBinding.block.indexOf("do_task resume --id"),
      );
      for (const rendered of [expandedTask, expandTemplate(resume, platform)]) {
        const request = [...rendered.matchAll(/```json\n([\s\S]*?)```/g)]
          .map((match) => match[1])
          .find((json) => json.includes('"kind":"replan"'));
        const { source, kind, feedback, ...extra } = JSON.parse(request);
        assert.ok(["user", "pull_request"].includes(source));
        assert.equal(kind, "replan");
        assert.ok(feedback.trim());
        assert.deepEqual(extra, {});
      }
      const lifecycle = [task, project, resume]
        .map((template) => expandTemplate(template, platform))
        .join("\n");
      assert.match(lifecycle, /"integration_root":"<exact-/);
      assert.match(lifecycle, /<integration-root>\/\.do\/worktrees\/<task-id>/);
      assert.match(lifecycle, /cleanup-worktree --id/);
      assert.match(lifecycle, /resolver-returned task root/);
      assert.match(lifecycle, /DO_TASK_ROOT=/);
      assert.match(lifecycle, /do_task\(\).*--cwd "\$DO_TASK_ROOT"/);
    }
    assert.doesNotMatch(`${claudeTask}\n${codexTask}`, /scripts\/vnext/);
    assert.match(expandTemplate(planner, "claude"), /name: do-planner/);
    assert.match(expandTemplate(planner, "codex"), /name: codex-planner/);
  });
});
