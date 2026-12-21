"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("node:child_process");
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

  test("starts non-persistent Claude and Codex processes without a shell", () => {
    const calls = [];
    const spawn = (command, args, options) => {
      calls.push({ command, args, options });
      if (command === "codex") {
        const outputIndex = args.indexOf("--output-last-message") + 1;
        fs.writeFileSync(args[outputIndex], "agent result\n", "utf8");
        return {
          status: 0,
          stdout: "rendered transcript that must be ignored\n",
          stderr: "",
        };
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
    const codex = runProvider(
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
    assert.deepEqual(calls[1].args.slice(0, 6), [
      "exec",
      "--ephemeral",
      "-C",
      root,
      "--approve-for-me",
      "--output-last-message",
    ]);
    assert.equal(path.basename(calls[1].args[6]), "last-message.txt");
    assert.equal(calls[1].args[7], "-");
    assert.equal(fs.existsSync(path.dirname(calls[1].args[6])), false);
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

  test("keeps only the final message or diagnostic tail from large Codex runs", () => {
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
            return spawnSync(
              process.execPath,
              ["-e", child, output, String(status), suffix],
              options,
            );
          },
        },
      );
    }

    const result = runWithExit(0);
    assert.equal(result.outcome, "completed");
    assert.equal(result.response, "final message");
    assert.equal(fs.existsSync(directory), false);
    assert.throws(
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

  test("keeps termination unconfirmed when a signalled Codex launcher leaves a live writer", () => {
    const launcher = `
      const child = require("node:child_process").spawn(
        process.execPath, ["-e", "setTimeout(() => {}, 2000)"], { stdio: "inherit" },
      );
      require("fs").writeFileSync("writer.pid", String(child.pid));
      process.kill(process.pid, "SIGKILL");
    `;
    assert.throws(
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
              spawnSync(process.execPath, ["-e", launcher], options),
          },
        ),
      (error) => {
        const pid = Number(fs.readFileSync(path.join(root, "writer.pid"), "utf8"));
        assert.ok(process.kill(pid, 0));
        assert.equal(error.outcome, "timed_out");
        assert.equal(error.code, "PROVIDER_TERMINATED");
        assert.equal(error.details.signal, "SIGKILL");
        assert.equal(error.details.status, null);
        return true;
      },
    );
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
