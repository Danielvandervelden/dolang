"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn: spawnChild, spawnSync } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const { Readable } = require("node:stream");
const { afterEach, beforeEach, describe, test } = require("node:test");
const {
  providerCommand,
  requestFromCliOptions,
  requestFromOptions,
  runProvider,
} = require("../provider-runner.cjs");

const RUNNER = path.join(__dirname, "..", "provider-runner.cjs");

describe("vNext fresh-context provider runner", () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "do-vnext-provider-"));
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function writer(script, dependencies = {}, request = {}) {
    const program = `
      const fs = require("fs");
      const emit = (event) => console.log(JSON.stringify(event));
      const item = (phase, type, id, fields) =>
        emit({ type: "item." + phase, item: { type, id, ...fields } });
      const done = () => fs.writeFileSync(process.argv[1], "final message");
      ${script}
    `;
    return runProvider(
      {
        provider: "codex",
        workspace: root,
        access: "write",
        prompt: "private-prompt",
        deadline_ms: 3000,
        ...request,
      },
      {
        idleMs: 160,
        tickMs: 10,
        heartbeatMs: 20,
        spawn(command, args, options) {
          const output = args[args.indexOf("--output-last-message") + 1];
          return spawnChild(process.execPath, ["-e", program, output], options);
        },
        ...dependencies,
      },
    );
  }

  test("stops a silent writer early with only safe activity and uncertain ownership", async () => {
    const lines = [];
    await assert.rejects(
      writer(
        `
        console.error("private-stderr");
        item("started", "todo_list", "private-id", { items: [] });
        item("completed", "agent_message", "private-id2", { text: "private-text" });
        setInterval(() => {}, 1000);
      `,
        { activity: (line) => lines.push(line) },
      ),
      (error) => {
        assert.equal(error.code, "PROVIDER_IDLE");
        assert.equal(error.outcome, "timed_out");
        assert.ok(error.details.quiet_ms >= 160);
        assert.match(
          error.message,
          /silent for \d+ms after agent_message.completed/,
        );
        assert.match(error.message, /may still be running/);
        assert.doesNotMatch(
          error.message + JSON.stringify(error.details),
          /private-|\n/,
        );
        return true;
      },
    );
    assert.match(lines[0], /last=launch .*idle=unavailable/);
    assert.match(
      lines.join(""),
      /last=agent_message.completed tools=0 idle=armed/,
    );
    assert.doesNotMatch(lines.join(""), /private-/);
  });

  test("steady events survive multiple idle windows but never extend the deadline", async () => {
    const steady = `
      item("started", "todo_list", "plan", { items: [] });
      const timer = setInterval(() => item("updated", "todo_list", "plan", { items: [] }), 40);
    `;
    const result = await writer(
      steady +
        `
      setTimeout(() => { clearInterval(timer); done(); }, 420);
    `,
    );
    assert.equal(result.response, "final message");
    const busy =
      steady +
      'item("started", "command_execution", "cmd", { status: "in_progress" });';
    await assert.rejects(writer(busy, {}, { deadline_ms: 1000 }), {
      code: "PROVIDER_TIMEOUT",
      outcome: "timed_out",
    });
  });

  test("waits for all overlapping tools and starts a fresh window after completion", async () => {
    const lines = [];
    await assert.rejects(
      writer(
        `
        item("started", "command_execution", "private-command-id", { command: "private-command" });
        item("started", "mcp_tool_call", "private-tool-id", { arguments: "private-args" });
        item("updated", "command_execution", "private-command-id");
        item("completed", "mcp_tool_call", "private-tool-id");
        item("completed", "agent_message", "other", { text: "private-message" });
        setTimeout(() => item("completed", "command_execution", "private-command-id"), 350);
        setInterval(() => {}, 1000);
      `,
        { activity: (line) => lines.push(line) },
      ),
      (error) => {
        assert.equal(error.code, "PROVIDER_IDLE");
        assert.equal(
          error.details.last_activity,
          "command_execution.completed",
        );
        assert.ok(error.details.quiet_ms >= 160);
        return true;
      },
    );
    assert.match(lines.join(""), /tools=1 idle=tool-open/);
    assert.doesNotMatch(lines.join(""), /private-/);
  });

  test("missing, partial, lost or unreliable streams leave the deadline in force", async () => {
    for (const output of [
      "",
      'process.stdout.write("{");',
      'console.log("not JSON");',
      'emit({ type: "unrecognized" });',
      'item("started", "unknown_tool", "id");',
      "process.stdout.end();",
    ]) {
      const result = await writer(`
        ${output && 'emit({ type: "turn.started" });'}
        ${output}
        setTimeout(done, 300);
      `);
      assert.equal(result.response, "final message");
    }
  });

  test("dropped Codex events leave tool ownership unknown for the rest of the run", async () => {
    const lines = [];
    const result = await writer(
      `
      emit({ type: "turn.started" });
      item("completed", "error", "warning", {
        message: "in-process app-server event stream lagged; dropped 12 events"
      });
      item("completed", "agent_message", "later", { text: "working" });
      setTimeout(done, 300);
    `,
      { activity: (line) => lines.push(line) },
    );
    assert.equal(result.response, "final message");
    assert.match(
      lines.join(""),
      /last=agent_message\.completed tools=unknown idle=deadline-only/,
    );
  });

  test("reports later safe activity without rearming idle after a malformed line", async () => {
    const lines = [];
    const result = await writer(
      `
      item("started", "command_execution", "private-id");
      console.log("private-malformed");
      item("completed", "command_execution", "private-id", { aggregated_output: "private-output" });
      setTimeout(done, 300);
    `,
      { activity: (line) => lines.push(line) },
    );
    assert.equal(result.response, "final message");
    assert.match(
      lines.join(""),
      /last=command_execution\.completed tools=unknown idle=deadline-only/,
    );
    assert.doesNotMatch(lines.join(""), /private-/);
  });

  test("resets silence when wall time jumps near expiry", async () => {
    let offset = 0;
    const result = await writer(
      `
      emit({ type: "turn.started" });
      setTimeout(done, 365);
    `,
      {
        idleMs: 300,
        wallNow: () => Date.now() + offset,
        activity(line) {
          if (
            line.includes("idle=armed") &&
            Number(line.match(/quiet=(\d+)/)[1]) >= 190
          )
            offset = 3_600_000;
        },
      },
    );
    assert.equal(offset, 3_600_000);
    assert.equal(result.response, "final message");
  });

  test("a failed launcher signal preserves the idle outcome without waiting for exit", async () => {
    let child;
    try {
      await assert.rejects(
        writer("", {
          spawn(command, args, options) {
            child = spawnChild(
              process.execPath,
              [
                "-e",
                `
            console.log('{"type":"turn.started"}');
            setInterval(() => {}, 1000);
          `,
              ],
              options,
            );
            child.kill = () => {
              child.emit("error", new Error("signal refused"));
              return false;
            };
            return child;
          },
        }),
        { code: "PROVIDER_IDLE", outcome: "timed_out" },
      );
      assert.ok(process.kill(child.pid, 0));
    } finally {
      if (child?.pid) process.kill(child.pid, "SIGKILL");
    }
  });

  test("distinguishes writer launch failure from a broken prompt pipe after launch", async () => {
    assert.throws(() => writer("", {}, { deadline_ms: 999 }), {
      code: "INVALID_DEADLINE",
    });
    await assert.rejects(
      writer("", {
        spawn: (command, args, options) =>
          spawnChild(path.join(root, "missing"), args, options),
      }),
      { code: "PROVIDER_LAUNCH_FAILED", outcome: "launch_failed" },
    );
    await assert.rejects(
      writer(
        "fs.closeSync(0); setTimeout(() => process.exit(1), 50);",
        {},
        {
          prompt: "x".repeat(4 * 1024 * 1024),
        },
      ),
      { code: "PROVIDER_FAILED", outcome: "failed" },
    );
  });

  test("failed Codex writes retain the last bounded JSON fatal message separately from stderr", async () => {
    const lines = [];
    await assert.rejects(
      writer(
        `
        console.error("stderr diagnostic");
        emit({ type: "error", message: "private-first" });
        emit({ type: "turn.failed", error: { message: "x".repeat(2200) + "private-unsupported-model" } });
        item("completed", "error", "warning", { message: "private-warning" });
        process.exitCode = 1;
        setTimeout(() => {}, 80);
      `,
        { activity: (line) => lines.push(line) },
      ),
      (error) => {
        assert.equal(error.code, "PROVIDER_FAILED");
        assert.equal(error.details.stderr, "stderr diagnostic\n");
        assert.equal(
          error.details.fatal_message,
          ("x".repeat(2200) + "private-unsupported-model").slice(-2000),
        );
        return true;
      },
    );
    assert.match(lines.join(""), /last=error\.completed tools=0 idle=armed/);
    assert.doesNotMatch(lines.join(""), /private-/);
  });

  test("provides side-effect-free top-level and subcommand help", () => {
    for (const args of [["--help"], ["run", "--help"], ["-h"]]) {
      const result = spawnSync(process.execPath, [RUNNER, ...args], {
        cwd: root,
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /fresh-context provider runner/);
      assert.match(result.stdout, /provider\s+claude\|codex/);
      assert.match(result.stdout, /timed_out, launch_failed, or failed/);
      assert.match(result.stdout, /runner-owned final-message file/);
      assert.match(result.stdout, /PROVIDER_OUTPUT_FAILED/);
      assert.match(result.stdout, /failed\/PROVIDER_OUTPUT_TOO_LARGE/);
      assert.match(result.stdout, /timed_out\/PROVIDER_TERMINATED/);
    }
    assert.deepEqual(fs.readdirSync(root), []);
  });

  test("both CLI forms opt into safe stderr progress separately from the result", () => {
    fs.writeFileSync(
      path.join(root, "codex"),
      `#!/usr/bin/env node
      console.error("private-stderr");
      console.log("private-transcript");
      require("fs").writeFileSync(process.argv[process.argv.indexOf("--output-last-message") + 1], "result");
    `,
      { mode: 0o700 },
    );
    const request = {
      provider: "codex",
      workspace: root,
      access: "write",
      prompt: "private-prompt",
      deadline_ms: 5000,
    };
    const json = ["--request-json", "-"];
    const flags = [
      "--provider",
      "codex",
      "--workspace",
      root,
      "--prompt-file",
      "-",
      "--access",
      "write",
      "--deadline-ms",
      "5000",
    ];
    for (const [args, progress] of [
      [json, false],
      [json, true],
      [flags, true],
    ]) {
      const result = spawnSync(
        process.execPath,
        [RUNNER, "run", ...args, ...(progress ? ["--activity", "stderr"] : [])],
        {
          env: {
            ...process.env,
            PATH: root + path.delimiter + process.env.PATH,
          },
          input: args === json ? JSON.stringify(request) : request.prompt,
          encoding: "utf8",
        },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).response, "result");
      if (progress) assert.match(result.stderr, /last=launch/);
      else assert.equal(result.stderr, "");
      assert.doesNotMatch(result.stdout + result.stderr, /private-/);
    }
  });

  test("starts non-persistent Claude and Codex processes without a shell", async () => {
    const calls = [];
    const spawn = (command, args, options) => {
      calls.push({ command, args, options });
      if (command === "codex") {
        const outputIndex = args.indexOf("--output-last-message") + 1;
        return spawnChild(
          process.execPath,
          [
            "-e",
            `const fs = require("fs");
           if (fs.readFileSync(0, "utf8") !== "Implement the approved plan.") process.exit(1);
           fs.writeFileSync(process.argv[1], "agent result\\n");`,
            args[outputIndex],
          ],
          options,
        );
      }
      return { status: 0, stdout: "agent result\n", stderr: "" };
    };

    const claude = runProvider(
      {
        provider: "claude",
        model: "explicit-model",
        effort: "high",
        prompt: "Review only the current diff.",
        workspace: root,
        access: "read",
        deadline_ms: 5_000,
      },
      { spawn },
    );
    const codex = await runProvider(
      {
        provider: "codex",
        model: null,
        prompt: "Implement the approved plan.",
        workspace: root,
        access: "write",
        deadline_ms: 5_000,
      },
      { spawn },
    );

    assert.deepEqual(claude, {
      outcome: "completed",
      provider: "claude",
      model: "explicit-model",
      effort: "high",
      access: "read",
      deadline_ms: 5_000,
      response: "agent result",
    });
    assert.deepEqual(codex, {
      outcome: "completed",
      provider: "codex",
      model: null,
      effort: null,
      access: "write",
      deadline_ms: 5_000,
      response: "agent result",
    });
    assert.deepEqual(
      providerCommand({
        provider: "claude",
        access: "read",
        model: "explicit-model",
        effort: "high",
      }),
      {
        command: "claude",
        args: [
          "-p",
          "--no-session-persistence",
          "--output-format",
          "text",
          "--permission-mode",
          "plan",
          "--allowedTools",
          "Read,Grep,Glob",
          "--model",
          "explicit-model",
          "--effort",
          "high",
        ],
      },
    );
    assert.equal(calls[0].options.input, "Review only the current diff.");
    assert.equal(calls[0].options.cwd, root);
    assert.equal(calls[0].options.timeout, 5_000);
    assert.equal(calls[0].options.killSignal, "SIGKILL");
    assert.equal(calls[1].command, "codex");
    assert.deepEqual(calls[1].args.slice(0, 7), [
      "exec",
      "--ephemeral",
      "-C",
      root,
      "--approve-for-me",
      "--json",
      "--output-last-message",
    ]);
    assert.equal(path.basename(calls[1].args[7]), "last-message.txt");
    assert.equal(calls[1].args[8], "-");
    assert.equal(fs.existsSync(path.dirname(calls[1].args[7])), false);
    assert.equal(calls[1].options.shell, undefined);
    assert.equal(calls[1].options.timeout, undefined);
    assert.equal(calls[1].options.killSignal, undefined);
    assert.equal(Object.hasOwn(calls[0].options, "shell"), false);
    assert.doesNotMatch(
      providerCommand({
        provider: "claude",
        access: "read",
        deadline_ms: 5_000,
        model: null,
      }).args.join(" "),
      /--model/,
    );
  });

  test("enforces review schemas and retains exact provider transport with isolated final-file cleanup", () => {
    const review = { verdict: "approved", findings: [] };
    for (const provider of ["claude", "codex"]) {
      let temporaryDirectory;
      const raw =
        provider === "claude"
          ? " \n" +
            JSON.stringify({
              subtype: "success",
              result: "Ignore this prose",
              structured_output: review,
            }) +
            "\n\n"
          : " \n" + JSON.stringify(review) + "\n\n";
      const result = runProvider(
        {
          provider,
          workspace: root,
          access: "read",
          prompt: "Contract",
          deadline_ms: 5000,
          review_kind: "code",
          format_only: true,
        },
        {
          spawn(command, args) {
            assert.equal(command, provider);
            if (provider === "claude") {
              assert.equal(args[args.indexOf("--output-format") + 1], "json");
              assert.equal(args[args.indexOf("--tools") + 1], "");
              const schema = JSON.parse(
                args[args.indexOf("--json-schema") + 1],
              );
              assert.equal(
                schema.properties.findings.items.additionalProperties,
                false,
              );
              return { status: 0, stdout: raw };
            }
            assert.ok(args.includes("--skip-git-repo-check"));
            assert.equal(args[args.indexOf("--sandbox") + 1], "read-only");
            const schemaPath = args[args.indexOf("--output-schema") + 1];
            temporaryDirectory = path.dirname(schemaPath);
            assert.deepEqual(
              JSON.parse(fs.readFileSync(schemaPath)).properties.verdict.enum,
              ["approved", "findings"],
            );
            fs.writeFileSync(
              args[args.indexOf("--output-last-message") + 1],
              raw,
            );
            return { status: 0, stdout: "Unrelated transcript" };
          },
        },
      );
      assert.equal(result.raw_response, raw);
      assert.equal(result.transport, provider);
      assert.deepEqual(JSON.parse(result.response), review);
      if (temporaryDirectory)
        assert.equal(fs.existsSync(temporaryDirectory), false);
    }
  });

  test("does not substitute Claude prose or lose rejected structured output", () => {
    for (const envelope of [
      { result: '{"verdict":"pass","findings":[]}' },
      { is_error: true, structured_output: { verdict: "pass", findings: [] } },
      {
        subtype: "success",
        structured_output: { verdict: "findings", findings: [] },
      },
    ]) {
      const raw = JSON.stringify(envelope) + "\n";
      assert.throws(
        () =>
          runProvider(
            {
              provider: "claude",
              workspace: root,
              access: "read",
              prompt: "Contract",
              deadline_ms: 5000,
              review_kind: "plan",
            },
            { spawn: () => ({ status: 0, stdout: raw }) },
          ),
        (error) => {
          assert.equal(error.code, "INVALID_REVIEW_OUTPUT");
          assert.equal(error.details.raw_response, raw);
          return true;
        },
      );
    }
    let directory;
    assert.throws(
      () =>
        runProvider(
          {
            provider: "codex",
            workspace: root,
            access: "read",
            prompt: "Contract",
            deadline_ms: 5000,
            review_kind: "plan",
          },
          {
            spawn(command, args) {
              const output = args[args.indexOf("--output-last-message") + 1];
              directory = path.dirname(output);
              fs.writeFileSync(output, "{malformed}\n");
              return { status: 0, stdout: "ignored" };
            },
          },
        ),
      { code: "INVALID_REVIEW_OUTPUT" },
    );
    assert.equal(fs.existsSync(directory), false);
  });

  test("passes supported effort separately for Codex and rejects unsupported values", () => {
    const command = providerCommand(
      {
        provider: "codex",
        access: "read",
        model: null,
        effort: "xhigh",
        workspace: root,
      },
      { lastMessagePath: path.join(root, "last-message.txt") },
    );
    assert.deepEqual(command.args.slice(-5), [
      "--config",
      'model_reasoning_effort="xhigh"',
      "--output-last-message",
      path.join(root, "last-message.txt"),
      "-",
    ]);
    assert.throws(
      () =>
        runProvider({
          provider: "claude",
          effort: "extreme",
          prompt: "Review.",
          workspace: root,
          access: "read",
          deadline_ms: 1_000,
        }),
      (error) => error.code === "INVALID_EFFORT",
    );
  });

  test("accepts a prompt file without putting prompt text in process arguments", () => {
    const promptPath = path.join(root, "brief.md");
    fs.writeFileSync(promptPath, "Self-contained reviewer brief.\n", "utf8");

    assert.deepEqual(
      requestFromOptions({
        provider: "claude",
        workspace: root,
        access: "read",
        deadline_ms: "5000",
        prompt_file: promptPath,
      }),
      {
        provider: "claude",
        workspace: root,
        access: "read",
        model: undefined,
        effort: undefined,
        deadline_ms: 5_000,
        prompt: "Self-contained reviewer brief.\n",
      },
    );
  });

  test("reads a streamed stdin prompt before invoking the provider", async () => {
    const request = await requestFromCliOptions(
      {
        provider: "claude",
        workspace: root,
        access: "read",
        deadline_ms: "5000",
        prompt_file: "-",
      },
      Readable.from(["Self-contained ", "reviewer brief.\n"]),
    );

    assert.deepEqual(request, {
      provider: "claude",
      workspace: root,
      access: "read",
      model: undefined,
      effort: undefined,
      deadline_ms: 5_000,
      prompt: "Self-contained reviewer brief.\n",
    });
  });

  test("keeps only the final message or diagnostic tail from large Codex runs", async () => {
    const child = `
      const fs = require("fs");
      const chunk = Buffer.alloc(64 * 1024, "x");
      for (let i = 0; i < (40 * 1024 * 1024) / chunk.length; i++) {
        fs.writeSync(1, chunk);
        fs.writeSync(2, chunk);
      }
      fs.writeSync(2, process.argv[3]);
      fs.writeFileSync(process.argv[1], "final message\\n");
      process.exitCode = Number(process.argv[2]);
    `;
    const suffix = "終".repeat(2000) + " diagnostic end\n";
    let directory;
    function runWithExit(status) {
      return runProvider(
        {
          provider: "codex",
          prompt: "Implement.",
          workspace: root,
          access: "write",
          deadline_ms: 30_000,
        },
        {
          spawn(command, args, options) {
            const output = args[args.indexOf("--output-last-message") + 1];
            directory = path.dirname(output);
            return spawnChild(
              process.execPath,
              ["-e", child, output, String(status), suffix],
              options,
            );
          },
        },
      );
    }

    const result = await runWithExit(0);
    assert.equal(result.outcome, "completed");
    assert.equal(result.response, "final message");
    assert.equal(fs.existsSync(directory), false);
    await assert.rejects(
      () => runWithExit(1),
      (error) => {
        assert.equal(error.outcome, "failed");
        assert.equal(error.code, "PROVIDER_FAILED");
        assert.equal(error.details.stderr, suffix.slice(-2000));
        return true;
      },
    );
    assert.equal(fs.existsSync(directory), false);
  });

  test("keeps termination unconfirmed when a surviving writer loses its stdout reader", async () => {
    const writer = `
      const fs = require("fs");
      const timer = setInterval(() => {
        if (!fs.existsSync("reader-gone")) return;
        try {
          fs.writeSync(1, "late event");
        } catch (error) {
          fs.writeFileSync("error-code", error.code);
          fs.renameSync("error-code", "still-writing");
          clearInterval(timer);
        }
      }, 20);
      setTimeout(() => clearInterval(timer), 3000).unref();
    `;
    const launcher = `
      const child = require("node:child_process").spawn(
        process.execPath, ["-e", ${JSON.stringify(writer)}], { stdio: "inherit" },
      );
      require("fs").writeFileSync("writer.pid", String(child.pid));
      process.kill(process.pid, "SIGKILL");
    `;
    await assert.rejects(
      () =>
        runProvider(
          {
            provider: "codex",
            prompt: "Implement.",
            workspace: root,
            access: "write",
            deadline_ms: 5_000,
          },
          {
            spawn: (command, args, options) =>
              spawnChild(process.execPath, ["-e", launcher], options),
          },
        ),
      (error) => {
        const pid = Number(
          fs.readFileSync(path.join(root, "writer.pid"), "utf8"),
        );
        assert.ok(process.kill(pid, 0));
        assert.equal(error.outcome, "timed_out");
        assert.equal(error.code, "PROVIDER_TERMINATED");
        assert.equal(error.details.signal, "SIGKILL");
        assert.equal(error.details.status, null);
        return true;
      },
    );
    fs.writeFileSync(path.join(root, "reader-gone"), "");
    const evidence = path.join(root, "still-writing");
    for (let i = 0; i < 100 && !fs.existsSync(evidence); i++) await delay(20);
    assert.match(fs.readFileSync(evidence, "utf8"), /^(EPIPE|ECONNRESET)$/);
  });

  test("distinguishes launch failures, capture overflow and errors after launch", () => {
    const request = {
      provider: "claude",
      prompt: "Review.",
      workspace: root,
      access: "read",
      deadline_ms: 5_000,
    };
    assert.throws(
      () =>
        runProvider(request, {
          spawn: (command, args, options) =>
            spawnSync(path.join(root, "missing"), args, options),
        }),
      { outcome: "launch_failed", code: "PROVIDER_LAUNCH_FAILED" },
    );
    assert.throws(
      () =>
        runProvider(request, {
          spawn: () => ({ error: { code: "ENOBUFS" } }),
        }),
      { outcome: "failed", code: "PROVIDER_OUTPUT_TOO_LARGE" },
    );
    assert.throws(
      () =>
        runProvider(request, {
          spawn: () => ({
            pid: 123,
            status: 1,
            signal: null,
            error: Object.assign(new Error("pipe closed"), { code: "EPIPE" }),
            stderr: "x".repeat(3000) + "end",
          }),
        }),
      {
        outcome: "failed",
        code: "PROVIDER_FAILED",
        details: {
          provider: "claude",
          status: 1,
          signal: null,
          stderr: "x".repeat(1997) + "end",
        },
      },
    );
  });

  test("returns a typed timeout and removes the Codex temporary directory", () => {
    let directory;
    function spawn(command, args) {
      if (command === "codex") {
        const output = args[args.indexOf("--output-last-message") + 1];
        directory = path.dirname(output);
      }
      return {
        status: null,
        signal: "SIGTERM",
        error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }),
      };
    }
    for (const provider of ["claude", "codex"]) {
      const request = {
        provider,
        prompt: "Review.",
        workspace: root,
        access: "read",
        deadline_ms: 1_000,
      };
      assert.throws(() => runProvider(request, { spawn }), {
        code: "PROVIDER_TIMEOUT",
        outcome: "timed_out",
        details: {
          provider,
          deadline_ms: 1_000,
          access: "read",
          status: null,
          signal: "SIGTERM",
        },
      });
    }
    assert.equal(fs.existsSync(directory), false);
  });

  test("fails when Codex does not produce a final message", () => {
    assert.throws(
      () =>
        runProvider(
          {
            provider: "codex",
            prompt: "Review.",
            workspace: root,
            access: "read",
            deadline_ms: 1_000,
          },
          {
            spawn: () => ({
              status: 0,
              stdout: "rendered transcript only",
              stderr: "",
            }),
          },
        ),
      (error) =>
        error.code === "PROVIDER_OUTPUT_FAILED" && error.outcome === "failed",
    );
  });
});
