"use strict";

const { spawnSync } = require("node:child_process");
const { readTask, VNextTaskStateError } = require("./task-state.cjs");

class CleanConsumerError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "CleanConsumerError";
    this.code = code;
    this.details = details;
  }
}

function runCleanConsumer(options, dependencies = {}) {
  const task = readTask({ cwd: options.cwd, taskId: options.taskId });
  if (task.state.status !== "verifying") {
    throw new VNextTaskStateError(
      "TASK_STATUS_CONFLICT",
      "Clean-consumer verification can run only while the task is verifying",
      { status: task.state.status },
    );
  }
  const intent = task.state.verification?.clean_consumer || null;
  if (intent === null) {
    return {
      directory: task.directory,
      requested: false,
      executed: false,
    };
  }

  const spawn = dependencies.spawn || spawnSync;
  const [command, ...args] = intent.command;
  const result = spawn(command, args, {
    cwd: intent.workspace,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) {
    throw new CleanConsumerError(
      "CLEAN_CONSUMER_LAUNCH_FAILED",
      `Clean-consumer verification could not start: ${result.error.message}`,
      { command, workspace: intent.workspace },
    );
  }
  if (result.status !== 0) {
    throw new CleanConsumerError(
      "CLEAN_CONSUMER_FAILED",
      `Clean-consumer verification exited with status ${result.status}`,
      {
        command,
        workspace: intent.workspace,
        status: result.status,
        stderr: String(result.stderr || "").slice(-2000),
      },
    );
  }
  return {
    directory: task.directory,
    requested: true,
    executed: true,
    workspace: intent.workspace,
    command: [...intent.command],
    status: result.status,
    stdout: String(result.stdout || "").trim(),
  };
}

module.exports = { CleanConsumerError, runCleanConsumer };
