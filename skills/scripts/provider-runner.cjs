#!/usr/bin/env node
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("node:child_process");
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
const WRITER_IDLE_MS = 15 * 60_000;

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
    "  provider-runner.cjs run --request-json json|- [--activity stderr]",
    "  provider-runner.cjs run --provider claude|codex --workspace path --access read|write --deadline-ms milliseconds --prompt-file path|- [--model name] [--effort level] [--activity stderr]",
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
    "  Codex transcripts are discarded and temporary files are removed after the run.",
    "  timed_out/PROVIDER_TIMEOUT: provider deadline exceeded.",
    "  timed_out/PROVIDER_IDLE: 15 minutes of observed Codex writer silence with no tool open.",
    "  timed_out/PROVIDER_TERMINATED: Codex launcher ended by signal. The writer may still be running.",
    "  launch_failed/PROVIDER_LAUNCH_FAILED: provider process did not start.",
    "  failed/PROVIDER_OUTPUT_TOO_LARGE: captured output exceeded the buffer limit (ENOBUFS).",
    "  failed/PROVIDER_FAILED: process error, nonzero exit or Claude signal after launch.",
    `  Process failures include up to the last ${STDERR_LIMIT} characters of stderr.`,
    `  Failed Codex writes also include the last JSON fatal message in details.fatal_message (last ${STDERR_LIMIT} characters) when available.`,
    "  failed/PROVIDER_OUTPUT_FAILED: missing or empty Codex final message.",
    "  failed/INVALID_REVIEW_OUTPUT: invalid review response.",
    "",
    "Codex writes only: --activity stderr prints a launch line and minute updates",
    "with safe activity labels, elapsed and quiet times, tool count and idle state.",
    "These lines precede any final stderr error JSON. Result stdout is unchanged.",
    "Missing, dropped or unreliable events leave only the deadline. Sleep resets silence.",
    "All timed_out writers retain ownership. Block with the exact attempt ID and",
    "fence. Recover only after retry approval and confirmation the writer stopped.",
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
  else args.push("--approve-for-me", "--json");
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

const TOOL_ITEMS = new Set([
  "command_execution",
  "file_change",
  "mcp_tool_call",
  "collab_tool_call",
  "web_search",
]);

// Only allowlisted labels can appear in activity reports. An uncertain lifecycle
// makes the deadline the sole stop condition for the rest of this run.
function observeEvent(event, tools) {
  const { type, item } = event;
  if (
    [
      "thread.started",
      "turn.started",
      "turn.completed",
      "turn.failed",
      "error",
    ].includes(type)
  )
    return type;
  if (!["item.started", "item.updated", "item.completed"].includes(type))
    return null;
  const { id, type: kind, status } = item;
  if (typeof id !== "string" || !id || id.length > 256) return null;
  const active = tools?.get(id);
  if (active && active !== kind) return null;
  const isTool = TOOL_ITEMS.has(kind);
  if (
    !isTool &&
    !["agent_message", "reasoning", "todo_list", "error"].includes(kind)
  )
    return null;
  if (tools && isTool) {
    if (type === "item.completed") {
      // File changes can also arrive as a single completed item.
      if (!active && kind !== "file_change") return null;
      if (
        status !== undefined &&
        !["completed", "failed", "declined"].includes(status)
      )
        return null;
      tools.delete(id);
    } else {
      if (status !== undefined && status !== "in_progress") return null;
      if (type === "item.started") {
        if (active || tools.size >= 256) return null;
        tools.set(id, kind);
      } else if (!active) return null;
    }
  }
  return `${kind}.${type.slice(5)}`;
}

function writerEvents() {
  let tools = new Map();
  const line = Buffer.allocUnsafe(1024 * 1024);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let length = 0;
  let skipping = false;
  let last = "launch";
  let fatalMessage;

  function disable() {
    // Keep reading labels, but never trust tool lifecycles again.
    tools = null;
  }

  function consume(chunk) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      if (skipping || length + end - start > line.length) {
        disable();
        last = "unknown";
        length = 0;
        skipping = newline < 0;
        if (skipping) return;
        start = end + 1;
        continue;
      }
      length += chunk.copy(line, length, start, end);
      if (newline < 0) return;
      let label;
      try {
        const event = JSON.parse(decoder.decode(line.subarray(0, length)));
        label = observeEvent(event, tools);
        if (label === "error" || label === "turn.failed") {
          const message = label === "error" ? event.message : event.error?.message;
          if (typeof message === "string" && message.trim())
            fatalMessage = message.slice(-STDERR_LIMIT);
        } else if (
          label === "error.completed" &&
          /^in-process app-server event stream lagged; dropped \d+ events$/.test(
            event.item.message,
          )
        ) {
          // A dropped tool start makes even an empty tool map unreliable.
          disable();
        }
      } catch {
        label = null;
      }
      if (!label) disable();
      last = label ?? "unknown";
      length = 0;
      start = end + 1;
    }
  }

  return {
    consume,
    disable,
    get fatalMessage() {
      return fatalMessage;
    },
    get last() {
      return last;
    },
    get count() {
      return tools?.size ?? "unknown";
    },
    get state() {
      if (!tools) return "deadline-only";
      if (length) return "partial";
      if (last === "launch") return "unavailable";
      return tools.size ? "tool-open" : "armed";
    },
  };
}

function runWriter(request, invocation, stderrFd, dependencies) {
  const {
    spawn: launch = spawn,
    idleMs = WRITER_IDLE_MS,
    tickMs = 1000,
    heartbeatMs = 60_000,
    wallNow = Date.now,
    activity,
  } = dependencies;
  const events = writerEvents();
  const started = performance.now();
  const due = started + request.deadline_ms;
  let child;
  try {
    child = launch(invocation.command, invocation.args, {
      cwd: request.workspace,
      stdio: ["pipe", "pipe", stderrFd],
    });
  } catch (error) {
    return Promise.resolve({ error });
  }

  return new Promise((resolve) => {
    let stopped;
    let settled = false;
    let processError;
    let previous = started;
    let wall = wallNow();
    let quietSince = started;
    let reported = started;
    let recheck;
    const deadline = setTimeout(
      () => stop("timeout"),
      Math.ceil(due - performance.now()),
    );
    const timer = setInterval(check, tickMs);

    function finish(status, signal) {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearInterval(timer);
      clearImmediate(recheck);
      // Descendants may inherit stdout indefinitely. Only wait for the launcher.
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.unref();
      resolve({
        pid: child.pid,
        status,
        signal,
        error: processError,
        stopped,
        fatalMessage: events.fatalMessage,
      });
    }

    function stop(reason, quietMs) {
      if (settled || stopped) return;
      stopped = { reason, quietMs, last: events.last };
      try {
        if (!child.kill("SIGKILL")) finish();
      } catch {
        // A failed signal still leaves the writer's termination unconfirmed.
        finish();
      }
    }

    function report(now) {
      reported = now;
      activity?.(
        `Codex writer elapsed=${Math.floor(now - started)}ms quiet=${Math.floor(now - quietSince)}ms last=${events.last} tools=${events.count} idle=${events.state}\n`,
      );
    }

    function check(confirm = false) {
      if (settled || stopped) return;
      const now = performance.now();
      if (now >= due) return stop("timeout");
      const currentWall = wallNow();
      const gap = now - previous;
      // Monotonic clocks can pause or advance through suspension, depending
      // on the OS. Count only uninterrupted samples from an awake event loop.
      if (gap > tickMs + 250 || Math.abs(currentWall - wall - gap) > 250)
        quietSince = now;
      previous = now;
      wall = currentWall;
      if (now - reported >= heartbeatMs) report(now);
      const quietMs = Math.floor(now - quietSince);
      if (events.state !== "armed" || quietMs < idleMs) return;
      // Let pending stdout and exit events run before committing to an idle stop.
      if (!confirm) recheck = setImmediate(check, true);
      else stop("idle", quietMs);
    }

    child.once("spawn", () => report(performance.now()));
    child.on("error", (error) => {
      processError = error;
      if (!child.pid || stopped) finish();
    });
    child.once("exit", finish);
    child.stdout?.on("data", (chunk) => {
      quietSince = performance.now();
      events.consume(chunk);
    });
    child.stdout?.on("error", events.disable);
    child.stdout?.on("end", events.disable);
    child.stdout?.on("close", events.disable);
    child.stdin?.on("error", (error) => {
      // A broken prompt pipe does not establish that the launcher exited.
      processError = error;
    });
    child.stdin?.end(request.prompt);
  });
}

function runProvider(rawRequest, dependencies = {}) {
  const request = validateRequest(rawRequest);
  const temporaryDirectory =
    request.provider === "codex"
      ? fs.mkdtempSync(path.join(os.tmpdir(), "do-vnext-provider-"))
      : null;
  let stderrFd;
  let pending;
  function cleanup() {
    if (stderrFd !== undefined) fs.closeSync(stderrFd);
    if (temporaryDirectory)
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
  try {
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
    if (stderrPath) stderrFd = fs.openSync(stderrPath, "wx", 0o600);
    const finish = (result) =>
      providerResult(request, result, lastMessagePath, stderrPath);
    // Format correction and all other read-only calls stay synchronous.
    if (request.provider === "codex" && request.access === "write") {
      pending = runWriter(request, invocation, stderrFd, dependencies);
      return pending.then(finish).finally(cleanup);
    }
    const launch = dependencies.spawn || spawnSync;
    const result = launch(invocation.command, invocation.args, {
      cwd: request.workspace,
      input: request.prompt,
      encoding: "utf8",
      timeout: request.deadline_ms,
      killSignal: "SIGKILL",
      ...(stderrPath
        ? { stdio: ["pipe", "ignore", stderrFd] }
        : { maxBuffer: 16 * 1024 * 1024 }),
    });
    return finish(result);
  } finally {
    if (!pending) cleanup();
  }
}

function providerResult(request, result, lastMessagePath, stderrPath) {
  const processDetails = {
    provider: request.provider,
    signal: result.signal ?? null,
    status: result.status ?? null,
  };
  if (result.stopped?.reason === "idle") {
    const { quietMs, last } = result.stopped;
    throw new ProviderRunnerError(
      "PROVIDER_IDLE",
      `Codex was silent for ${quietMs}ms after ${last}. The writer may still be running.`,
      { ...processDetails, quiet_ms: quietMs, last_activity: last },
      "timed_out",
    );
  }
  if (
    result.stopped?.reason === "timeout" ||
    result.error?.code === "ETIMEDOUT"
  ) {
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
        ...(result.fatalMessage ? { fatal_message: result.fatalMessage } : {}),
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
}

async function run(argv = process.argv.slice(2), stdin = process.stdin) {
  const { command, options } = parseArguments(argv);
  if (command === "help") return usage();
  if (command !== "run") {
    throw new ProviderRunnerError("INVALID_ARGUMENTS", usage());
  }
  if (options.activity !== undefined && options.activity !== "stderr") {
    throw new ProviderRunnerError(
      "INVALID_ARGUMENTS",
      "--activity must be stderr",
    );
  }
  const request = await requestFromCliOptions(options, stdin);
  if (!options.activity) return runProvider(request);
  // Losing the progress reader must not interrupt supervision of a live writer.
  const stderr = process.stderr;
  let available = true;
  function disableProgress() {
    available = false;
  }
  stderr.on("error", disableProgress);
  try {
    return await runProvider(request, {
      activity(line) {
        if (available && !stderr.destroyed && !stderr.writableNeedDrain)
          stderr.write(line);
      },
    });
  } finally {
    stderr.off("error", disableProgress);
  }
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
