#!/usr/bin/env node
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("node:child_process");
const {
  reviewOutputSchema,
  extractReviewTransport,
  parseReviewProviderResponse,
} = require("./review.cjs");
const {
  MAX_PROVIDER_DEADLINE_MS,
  MIN_PROVIDER_DEADLINE_MS,
  SUPPORTED_REASONING_EFFORTS,
} = require("./config.cjs");

const STDERR_LIMIT = 2000;

class ProviderRunnerError extends Error {
  constructor(code, message, details = {}, outcome = null) {
    super(message);
    this.name = "ProviderRunnerError";
    this.code = code;
    this.details = details;
    this.outcome = outcome;
  }
}

function usage() {
  return [
    "do-lang fresh-context provider runner",
    "",
    "Usage:",
    "  provider-runner.cjs --help",
    "  provider-runner.cjs run --request-json json|-",
    "  provider-runner.cjs run --provider claude|codex --workspace path --access read|write --deadline-ms milliseconds --prompt-file path|- [--model name] [--effort level]",
    "",
    "Request JSON fields:",
    "  provider   claude|codex",
    "  prompt     self-contained agent prompt",
    "  workspace  existing project directory",
    "  access     read|write",
    "  review_kind optional plan|code; enables native JSON Schema and exact raw_response/transport output",
    "  format_only optional true with review_kind/read; disable tools and allow an empty non-Git workspace",
    "  model      optional provider model name or null",
    `  effort     optional reasoning effort (${SUPPORTED_REASONING_EFFORTS.join("|")}) or null; independent of model`,
    `  deadline_ms required safe integer from ${MIN_PROVIDER_DEADLINE_MS} through ${MAX_PROVIDER_DEADLINE_MS}`,
    "",
    "Provider outcomes:",
    "  completed, timed_out, launch_failed, or failed",
    "  completed uses Claude stdout or the Codex runner-owned final-message file.",
    "  Codex stdout is discarded and temporary files are removed after the run.",
    "  timed_out/PROVIDER_TIMEOUT: provider deadline exceeded.",
    "  timed_out/PROVIDER_TERMINATED: Codex launcher ended by signal. The writer may still be running.",
    "  launch_failed/PROVIDER_LAUNCH_FAILED: provider process did not start.",
    "  failed/PROVIDER_OUTPUT_TOO_LARGE: captured output exceeded the buffer limit (ENOBUFS).",
    "  failed/PROVIDER_FAILED: process error, nonzero exit or Claude signal after launch.",
    `  Process failures include up to the last ${STDERR_LIMIT} characters of stderr.`,
    "  failed/PROVIDER_OUTPUT_FAILED: missing or empty Codex final message.",
    "  failed/INVALID_REVIEW_OUTPUT: invalid review response.",
    "",
    "A new non-persistent provider process receives the prompt on stdin.",
    "Provider authentication remains owned by the provider CLI.",
    "All commands also accept --help or -h without side effects.",
  ].join("\n");
}

function parseArguments(argv) {
  if (
    argv.length === 0 ||
    argv.includes("--help") ||
    argv.includes("-h") ||
    argv[0] === "help"
  ) {
    return { command: "help", options: {} };
  }
  const [command, ...rest] = argv;
  const options = {};
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (!flag || !flag.startsWith("--") || value === undefined) {
      throw new ProviderRunnerError(
        "INVALID_ARGUMENTS",
        `Expected --name value, received ${flag || "end of input"}`,
      );
    }
    options[flag.slice(2).replace(/-/g, "_")] = value;
  }
  return { command, options };
}

function parseRequest(value) {
  let request;
  try {
    request = JSON.parse(value);
  } catch {
    throw new ProviderRunnerError(
      "INVALID_REQUEST_JSON",
      "--request-json must contain valid JSON",
    );
  }
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    throw new ProviderRunnerError(
      "INVALID_REQUEST",
      "Provider request must be a JSON object",
    );
  }
  return request;
}

async function readStream(stream) {
  stream.setEncoding("utf8");
  let input = "";
  for await (const chunk of stream) input += chunk;
  return input;
}

function requestFromOptions(options) {
  if (options.request_json === "-" || options.prompt_file === "-") {
    throw new ProviderRunnerError(
      "ASYNC_STDIN_REQUIRED",
      "stdin requests must be read through the CLI entry point",
    );
  }
  if (options.request_json !== undefined)
    return parseRequest(options.request_json);
  if (options.prompt_file === undefined) {
    throw new ProviderRunnerError(
      "INVALID_ARGUMENTS",
      "run requires --request-json or --prompt-file",
    );
  }
  let prompt;
  try {
    prompt = fs.readFileSync(options.prompt_file, "utf8");
  } catch (error) {
    throw new ProviderRunnerError(
      "PROMPT_READ_FAILED",
      `Unable to read prompt: ${error.message}`,
    );
  }
  return {
    provider: options.provider,
    workspace: options.workspace,
    access: options.access,
    model: options.model,
    effort: options.effort,
    deadline_ms:
      options.deadline_ms === undefined
        ? undefined
        : Number(options.deadline_ms),
    prompt,
  };
}

async function requestFromCliOptions(options, stdin = process.stdin) {
  if (options.request_json === "-") {
    return parseRequest(await readStream(stdin));
  }
  if (options.prompt_file === "-") {
    return {
      provider: options.provider,
      workspace: options.workspace,
      access: options.access,
      model: options.model,
      effort: options.effort,
      deadline_ms:
        options.deadline_ms === undefined
          ? undefined
          : Number(options.deadline_ms),
      prompt: await readStream(stdin),
    };
  }
  return requestFromOptions(options);
}

function validateRequest(request) {
  if (
    request.review_kind !== undefined &&
    (!["plan", "code"].includes(request.review_kind) ||
      request.access !== "read")
  ) {
    throw new ProviderRunnerError(
      "INVALID_REVIEW_REQUEST",
      "review_kind must be plan|code with read access",
    );
  }
  if (
    request.format_only !== undefined &&
    (request.format_only !== true ||
      !request.review_kind ||
      request.access !== "read")
  ) {
    throw new ProviderRunnerError(
      "INVALID_REVIEW_REQUEST",
      "format_only requires a read-only review request",
    );
  }
  if (!["claude", "codex"].includes(request.provider)) {
    throw new ProviderRunnerError(
      "INVALID_PROVIDER",
      "provider must be claude or codex",
    );
  }
  if (typeof request.prompt !== "string" || request.prompt.trim() === "") {
    throw new ProviderRunnerError("INVALID_PROMPT", "prompt is required");
  }
  if (!["read", "write"].includes(request.access)) {
    throw new ProviderRunnerError(
      "INVALID_ACCESS",
      "access must be read or write",
    );
  }
  if (
    !(
      request.model === undefined ||
      request.model === null ||
      typeof request.model === "string"
    )
  ) {
    throw new ProviderRunnerError(
      "INVALID_MODEL",
      "model must be a string or null",
    );
  }
  if (
    !(
      request.effort === undefined ||
      request.effort === null ||
      SUPPORTED_REASONING_EFFORTS.includes(request.effort)
    )
  ) {
    throw new ProviderRunnerError(
      "INVALID_EFFORT",
      `effort must be null or one of ${SUPPORTED_REASONING_EFFORTS.join(", ")}`,
      { value: request.effort, supported: SUPPORTED_REASONING_EFFORTS },
    );
  }
  if (
    !Number.isSafeInteger(request.deadline_ms) ||
    request.deadline_ms < MIN_PROVIDER_DEADLINE_MS ||
    request.deadline_ms > MAX_PROVIDER_DEADLINE_MS
  ) {
    throw new ProviderRunnerError(
      "INVALID_DEADLINE",
      `deadline_ms must be a safe integer from ${MIN_PROVIDER_DEADLINE_MS} through ${MAX_PROVIDER_DEADLINE_MS}`,
      {
        value: request.deadline_ms,
        minimum: MIN_PROVIDER_DEADLINE_MS,
        maximum: MAX_PROVIDER_DEADLINE_MS,
      },
    );
  }
  const workspace = path.resolve(request.workspace || "");
  if (
    !request.workspace ||
    !fs.statSync(workspace, { throwIfNoEntry: false })?.isDirectory()
  ) {
    throw new ProviderRunnerError(
      "INVALID_WORKSPACE",
      "workspace must be an existing directory",
      { workspace },
    );
  }
  return { ...request, workspace };
}

function providerCommand(request, options = {}) {
  if (request.provider === "claude") {
    const args = [
      "-p",
      "--no-session-persistence",
      "--output-format",
      request.review_kind ? "json" : "text",
      "--permission-mode",
      request.access === "read" ? "plan" : "acceptEdits",
      "--allowedTools",
      request.access === "read"
        ? "Read,Grep,Glob"
        : "Read,Write,Edit,Grep,Glob,Bash",
    ];
    if (request.review_kind)
      args.push(
        "--json-schema",
        JSON.stringify(reviewOutputSchema(request.review_kind)),
      );
    if (request.format_only) args.push("--tools", "");
    if (request.model) args.push("--model", request.model);
    if (request.effort) args.push("--effort", request.effort);
    return { command: "claude", args };
  }

  if (
    typeof options.lastMessagePath !== "string" ||
    options.lastMessagePath.length === 0
  ) {
    throw new ProviderRunnerError(
      "CODEX_OUTPUT_PATH_REQUIRED",
      "Codex runs require a runner-owned final-message path",
    );
  }
  const args = ["exec", "--ephemeral", "-C", request.workspace];
  if (request.access === "read") args.push("--sandbox", "read-only");
  else args.push("--approve-for-me");
  if (request.model) args.push("--model", request.model);
  if (request.effort) {
    args.push(
      "--config",
      `model_reasoning_effort=${JSON.stringify(request.effort)}`,
    );
  }
  args.push("--output-last-message", options.lastMessagePath);
  if (request.review_kind) args.push("--output-schema", options.schemaPath);
  if (request.format_only) args.push("--skip-git-repo-check");
  args.push("-");
  return { command: "codex", args };
}

function readStderrTail(stderrPath) {
  const fd = fs.openSync(stderrPath, "r");
  try {
    const { size } = fs.fstatSync(fd);
    // Allow up to four UTF-8 bytes per character before trimming the text.
    const tail = Buffer.alloc(Math.min(size, STDERR_LIMIT * 4));
    let offset = 0;
    while (offset < tail.length) {
      const read = fs.readSync(
        fd,
        tail,
        offset,
        tail.length - offset,
        size - tail.length + offset,
      );
      if (read === 0) break;
      offset += read;
    }
    return tail.toString("utf8", 0, offset).slice(-STDERR_LIMIT);
  } finally {
    fs.closeSync(fd);
  }
}

function runProvider(rawRequest, dependencies = {}) {
  const request = validateRequest(rawRequest);
  const spawn = dependencies.spawn || spawnSync;
  let temporaryDirectory = null;
  try {
    if (request.provider === "codex") {
      temporaryDirectory = fs.mkdtempSync(
        path.join(os.tmpdir(), "do-vnext-provider-"),
      );
    }
    const lastMessagePath = temporaryDirectory
      ? path.join(temporaryDirectory, "last-message.txt")
      : null;
    const schemaPath =
      temporaryDirectory && request.review_kind
        ? path.join(temporaryDirectory, "review-schema.json")
        : null;
    if (schemaPath)
      fs.writeFileSync(
        schemaPath,
        JSON.stringify(reviewOutputSchema(request.review_kind)),
      );
    const invocation = providerCommand(request, {
      lastMessagePath,
      schemaPath,
    });
    const stderrPath = temporaryDirectory
      ? path.join(temporaryDirectory, "stderr.txt")
      : null;
    const options = {
      cwd: request.workspace,
      input: request.prompt,
      encoding: "utf8",
      timeout: request.deadline_ms,
      killSignal: "SIGKILL",
    };
    const stderrFd = stderrPath ? fs.openSync(stderrPath, "wx", 0o600) : null;
    let result;
    try {
      if (stderrFd !== null) options.stdio = ["pipe", "ignore", stderrFd];
      else options.maxBuffer = 16 * 1024 * 1024;
      result = spawn(invocation.command, invocation.args, options);
    } finally {
      if (stderrFd !== null) fs.closeSync(stderrFd);
    }
    const processDetails = {
      provider: request.provider,
      signal: result.signal ?? null,
      status: result.status ?? null,
    };
    if (result.error?.code === "ETIMEDOUT") {
      throw new ProviderRunnerError(
        "PROVIDER_TIMEOUT",
        `${request.provider} exceeded its ${request.deadline_ms}ms deadline`,
        {
          ...processDetails,
          access: request.access,
          deadline_ms: request.deadline_ms,
        },
        "timed_out",
      );
    }
    if (request.provider === "codex" && result.signal) {
      // The launcher can die while its child still holds the workspace.
      throw new ProviderRunnerError(
        "PROVIDER_TERMINATED",
        `Codex launcher terminated by ${result.signal}. The writer may still be running.`,
        { ...processDetails, stderr: readStderrTail(stderrPath) },
        "timed_out",
      );
    }
    if (result.error?.code === "ENOBUFS") {
      throw new ProviderRunnerError(
        "PROVIDER_OUTPUT_TOO_LARGE",
        `${request.provider} exceeded the captured output buffer limit`,
        processDetails,
        "failed",
      );
    }
    const started =
      result.pid > 0 || Number.isInteger(result.status) || result.signal;
    if (result.error && !started) {
      throw new ProviderRunnerError(
        "PROVIDER_LAUNCH_FAILED",
        result.error.message,
        processDetails,
        "launch_failed",
      );
    }
    if (result.error || result.status !== 0 || result.signal) {
      throw new ProviderRunnerError(
        "PROVIDER_FAILED",
        result.error?.message ||
          (result.signal
            ? `${request.provider} terminated by ${result.signal}`
            : `${request.provider} exited with status ${result.status}`),
        {
          ...processDetails,
          stderr: stderrPath
            ? readStderrTail(stderrPath)
            : String(result.stderr || "").slice(-STDERR_LIMIT),
        },
        "failed",
      );
    }
    let response;
    if (lastMessagePath) {
      try {
        response = fs.readFileSync(lastMessagePath, "utf8");
      } catch (error) {
        throw new ProviderRunnerError(
          "PROVIDER_OUTPUT_FAILED",
          `Codex did not write its final message: ${error.message}`,
          { provider: request.provider },
          "failed",
        );
      }
      if (response.trim().length === 0) {
        throw new ProviderRunnerError(
          "PROVIDER_OUTPUT_FAILED",
          "Codex wrote an empty final message",
          { provider: request.provider },
          "failed",
        );
      }
    } else response = String(result.stdout || "");
    const rawResponse = response;
    if (request.review_kind) {
      try {
        response = extractReviewTransport(rawResponse, request.provider);
        parseReviewProviderResponse(request.review_kind, response);
      } catch (error) {
        throw new ProviderRunnerError(
          "INVALID_REVIEW_OUTPUT",
          error.message,
          {
            provider: request.provider,
            raw_response: rawResponse,
            transport: request.provider,
          },
          "failed",
        );
      }
    } else response = response.trim();
    return {
      outcome: "completed",
      provider: request.provider,
      model: request.model || null,
      effort: request.effort || null,
      access: request.access,
      deadline_ms: request.deadline_ms,
      response,
      ...(request.review_kind
        ? { raw_response: rawResponse, transport: request.provider }
        : {}),
    };
  } finally {
    if (temporaryDirectory) {
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  }
}

async function run(argv = process.argv.slice(2), stdin = process.stdin) {
  const { command, options } = parseArguments(argv);
  if (command === "help") return usage();
  if (command !== "run") {
    throw new ProviderRunnerError("INVALID_ARGUMENTS", usage());
  }
  return runProvider(await requestFromCliOptions(options, stdin));
}

if (require.main === module) {
  run()
    .then((result) => {
      console.log(
        typeof result === "string" ? result : JSON.stringify(result, null, 2),
      );
    })
    .catch((error) => {
      console.error(
        JSON.stringify(
          {
            ...(error.outcome ? { outcome: error.outcome } : {}),
            error: error.code || "PROVIDER_RUNNER_ERROR",
            message: error.message,
            ...(error.details ? { details: error.details } : {}),
          },
          null,
          2,
        ),
      );
      process.exitCode = 1;
    });
}

module.exports = {
  ProviderRunnerError,
  parseArguments,
  providerCommand,
  requestFromCliOptions,
  requestFromOptions,
  run,
  runProvider,
  usage,
  validateRequest,
};
