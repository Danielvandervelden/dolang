"use strict";

const { spawn, spawnSync } = require("node:child_process");
const crypto = require("crypto");
const path = require("path");
const {
  persistTaskState,
  readTask,
  VNextTaskStateError,
} = require("./task-state.cjs");
const { verifyBoundWorkspace } = require("./workspace.cjs");

function fail(code, message, details = {}) {
  throw new VNextTaskStateError(code, message, details);
}

function wait(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function processIdentity(pid, spawnProcess = spawnSync, requireProof = false) {
  const result = spawnProcess(
    "ps",
    ["-p", String(pid), "-o", "lstart=", "-o", "command="],
    {
      encoding: "utf8",
      env: process.env,
    },
  );
  const line = String(result.stdout || "").trim();
  if (
    requireProof &&
    (result.error || ![0, 1].includes(result.status) || result.stderr?.trim())
  ) {
    fail(
      "UAT_PROCESS_INSPECTION_UNPROVEN",
      `Could not inspect owned process ${pid}; cleanup remains required`,
    );
  }
  if (result.status === 1 && !line) return null;
  const match = line.match(/^(.{24})\s+([\s\S]+)$/);
  if (requireProof && (result.status !== 0 || !match)) {
    fail(
      "UAT_PROCESS_INSPECTION_UNPROVEN",
      `Could not prove process ${pid} identity or exit; cleanup remains required`,
    );
  }
  if (result.status !== 0) return null;
  if (!match) return null;
  return { pid, birth: match[1].trim(), observed_command: match[2].trim() };
}

function isDefunct(identity) {
  return Boolean(identity?.observed_command?.includes("<defunct>"));
}

function listenerPids(port, spawnProcess = spawnSync) {
  const result = spawnProcess(
    "lsof",
    ["-nP", "-t", `-iTCP:${port}`, "-sTCP:LISTEN"],
    { encoding: "utf8", env: process.env },
  );
  if (result.status !== 0 && ![0, 1].includes(result.status)) {
    fail("UAT_PORT_UNPROVEN", `Could not inspect TCP port ${port}`);
  }
  return String(result.stdout || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(Number)
    .filter(Number.isSafeInteger);
}

function isDescendant(pid, rootPid, spawnProcess = spawnSync) {
  let current = pid;
  const seen = new Set();
  while (current > 1 && !seen.has(current)) {
    if (current === rootPid) return true;
    seen.add(current);
    const result = spawnProcess("ps", ["-p", String(current), "-o", "ppid="], {
      encoding: "utf8",
    });
    if (result.status !== 0) return false;
    current = Number(result.stdout.trim());
  }
  return false;
}

function validateCommand(command) {
  if (
    !Array.isArray(command) ||
    command.length === 0 ||
    command.length > 64 ||
    command.some(
      (value) => typeof value !== "string" || !value || value.includes("\0"),
    )
  ) {
    fail(
      "INVALID_UAT_COMMAND",
      "UAT command must be a shell-free argument array",
    );
  }
}

function persistServer(task, server, now) {
  return persistTaskState(task, {
    ...task.state,
    uat_server: server,
    updated_at: now,
  });
}

function validIdentity(identity) {
  return (
    Number.isSafeInteger(identity?.pid) &&
    identity.pid > 1 &&
    typeof identity.birth === "string" &&
    identity.birth.trim().length > 0 &&
    typeof identity.observed_command === "string" &&
    identity.observed_command.trim().length > 0
  );
}

function npmTitle(command) {
  if (
    !Array.isArray(command) ||
    command.some((arg) => typeof arg !== "string" || !arg || arg.includes("\0"))
  )
    return null;
  const [executable, action, script, ...args] = command;
  if (
    executable === "npx" ||
    (path.isAbsolute(executable) && path.basename(executable) === "npx")
  ) {
    if (!action || action.startsWith("-")) return null;
    return ["npm", "exec", ...command.slice(1)].join(" ");
  }
  if (!(
    executable === "npm" ||
    (path.isAbsolute(executable) && path.basename(executable) === "npm")
  ))
    return null;
  if (action === "start") {
    if (script !== undefined && script !== "--") return null;
    return ["npm", action, ...args].join(" ").trim();
  }
  if (
    action !== "run" ||
    !script ||
    script.startsWith("-") ||
    (args.length && args[0] !== "--")
  )
    return null;
  return ["npm", action, script, ...args.slice(1)].join(" ").trim();
}

function processGroup(pid, spawnProcess = spawnSync) {
  const result = spawnProcess("ps", ["-p", String(pid), "-o", "pgid="], {
    encoding: "utf8",
  });
  const group = Number(result.stdout?.trim());
  return result.status === 0 && Number.isSafeInteger(group) && group > 1
    ? group
    : null;
}

function ownedProcessStopped(identity, spawnProcess) {
  if (!validIdentity(identity)) return false;
  const current = processIdentity(identity.pid, spawnProcess, true);
  return !current || current.birth !== identity.birth || isDefunct(current);
}

function ownedListenerStopped(server, spawnProcess) {
  return (
    (["starting", "unresolved_child"].includes(server.status) &&
      server.listener === null) ||
    ownedProcessStopped(server.listener, spawnProcess)
  );
}

function proveNpmTitleOwnership(task, server, current, options) {
  if (npmTitle(server.command) !== current.observed_command) {
    fail(
      "UAT_ROOT_IDENTITY_UNPROVEN",
      "The root command changed without a proven npm title transition; cleanup remains required",
    );
  }
  const binding = verifyBoundWorkspace(
    options.cwd || process.cwd(),
    task.state.workspace,
  );
  if (binding.path !== server.workspace) {
    fail(
      "UAT_ROOT_IDENTITY_UNPROVEN",
      "The recorded server workspace does not match the bound workspace",
    );
  }
  const listener = server.listener;
  if (!validIdentity(listener)) {
    fail(
      "UAT_LISTENER_UNPROVEN",
      "No complete recorded listener identity is available; cleanup remains required",
    );
  }
  const observed = processIdentity(listener.pid, options.spawnSync, true);
  const pids = listenerPids(server.port, options.spawnSync);
  if (
    !observed ||
    observed.birth !== listener.birth ||
    observed.observed_command !== listener.observed_command ||
    pids.length !== 1 ||
    pids[0] !== listener.pid ||
    !isDescendant(listener.pid, server.root.pid, options.spawnSync) ||
    processGroup(server.root.pid, options.spawnSync) !== server.root.pid ||
    processGroup(listener.pid, options.spawnSync) !== server.root.pid
  ) {
    fail(
      "UAT_LISTENER_UNPROVEN",
      "The recorded listener, port, ancestry or process group no longer proves owned cleanup",
    );
  }
}

function startUatServer(options) {
  let task = readTask(options);
  validateCommand(options.command);
  if (task.state.status !== "ready") {
    fail(
      "UAT_SERVER_NOT_READY",
      "A UAT server can start only while the task is ready",
    );
  }
  if (
    !Number.isSafeInteger(options.port) ||
    options.port < 1 ||
    options.port > 65535
  ) {
    fail("INVALID_UAT_PORT", "port must be an integer from 1 through 65535");
  }
  if (task.state.uat_server.cleanup_required) {
    fail(
      "UAT_SERVER_CLEANUP_REQUIRED",
      "Stop the previously owned UAT server first",
    );
  }
  const cwd = options.cwd || process.cwd();
  const binding = verifyBoundWorkspace(cwd, task.state.workspace);
  if (listenerPids(options.port, options.spawnSync).length > 0) {
    fail(
      "UAT_PORT_OCCUPIED",
      `TCP port ${options.port} already has a listener`,
    );
  }
  const now = (options.now || (() => new Date().toISOString()))();
  const token = crypto.randomUUID();
  const starting = {
    status: "starting",
    ownership_token: token,
    command: [...options.command],
    port: options.port,
    workspace: binding.path,
    root: null,
    listener: null,
    cleanup_required: true,
    started_at: now,
    stopped_at: null,
    reason: null,
  };
  persistServer(task, starting, now);
  task = readTask(options);
  let child;
  try {
    child = (options.spawn || spawn)(
      options.command[0],
      options.command.slice(1),
      {
        cwd: binding.path,
        detached: true,
        stdio: "ignore",
        env: process.env,
      },
    );
  } catch (error) {
    task = readTask(options);
    persistServer(
      task,
      {
        ...task.state.uat_server,
        status: "released",
        cleanup_required: false,
        stopped_at: new Date().toISOString(),
        reason: "launch_failed",
      },
      new Date().toISOString(),
    );
    fail("UAT_SERVER_LAUNCH_FAILED", "The UAT server could not be launched", {
      cause: error.message,
    });
  }
  child.unref?.();
  if (!Number.isSafeInteger(child.pid) || child.pid < 1) {
    task = readTask(options);
    persistServer(
      task,
      {
        ...task.state.uat_server,
        status: "released",
        cleanup_required: false,
        stopped_at: new Date().toISOString(),
        reason: "launch_failed",
      },
      new Date().toISOString(),
    );
    fail("UAT_SERVER_LAUNCH_FAILED", "The UAT server process did not start");
  }
  let root = null;
  for (let index = 0; index < 20 && !root; index += 1) {
    root = processIdentity(child.pid, options.spawnSync);
    if (!root) wait(25);
  }
  if (!root) {
    let stopped = false;
    try {
      stopped = child.kill("SIGTERM") === true;
    } catch (error) {
      stopped = error.code === "ESRCH";
    }
    task = readTask(options);
    persistServer(
      task,
      {
        ...task.state.uat_server,
        status: stopped ? "released" : "unresolved_child",
        root: { pid: child.pid, birth: null, observed_command: null },
        cleanup_required: !stopped,
        stopped_at: stopped ? new Date().toISOString() : null,
        reason: "root_identity_unproven",
      },
      new Date().toISOString(),
    );
    fail(
      stopped ? "UAT_CHILD_IDENTITY_UNPROVEN" : "UAT_CHILD_CLEANUP_UNRESOLVED",
      stopped
        ? "The started child identity could not be proved and the child was stopped"
        : "The started child identity could not be proved and cleanup remains required",
      { ownership_token: token },
    );
  }
  persistServer(task, { ...starting, root }, now);
  task = readTask(options);
  let listener = null;
  for (let index = 0; index < 100 && !listener; index += 1) {
    const pids = listenerPids(options.port, options.spawnSync);
    const owned = pids.find((pid) =>
      isDescendant(pid, root.pid, options.spawnSync),
    );
    if (owned) listener = processIdentity(owned, options.spawnSync);
    if (!listener) wait(50);
  }
  if (!listener) {
    let cleanupProved = false;
    const current = processIdentity(root.pid, options.spawnSync);
    if (
      current?.birth === root.birth &&
      current.observed_command === root.observed_command
    ) {
      try {
        process.kill(-root.pid, "SIGTERM");
        for (let index = 0; index < 40; index += 1) {
          if (!processIdentity(root.pid, options.spawnSync)) {
            cleanupProved = true;
            break;
          }
          wait(50);
        }
      } catch (error) {
        if (error.code === "ESRCH") cleanupProved = true;
      }
    } else if (!current) {
      cleanupProved = true;
    }
    task = readTask(options);
    const failed = {
      ...task.state.uat_server,
      status: cleanupProved ? "released" : "unresolved_child",
      cleanup_required: !cleanupProved,
      stopped_at: cleanupProved ? new Date().toISOString() : null,
      reason: "listener_ownership_unproven",
    };
    persistServer(task, failed, new Date().toISOString());
    fail(
      cleanupProved ? "UAT_LISTENER_UNPROVEN" : "UAT_CHILD_CLEANUP_UNRESOLVED",
      cleanupProved
        ? "The child never proved an owned listener and was reaped"
        : "The child never proved an owned listener and cleanup remains required",
      { ownership_token: token },
    );
  }
  task = readTask(options);
  const server = { ...task.state.uat_server, status: "active", listener };
  const state = persistServer(task, server, new Date().toISOString());
  return { directory: task.directory, ownership_token: token, server, state };
}

function stopUatServer(options) {
  const task = readTask(options);
  const server = task.state.uat_server;
  if (
    !server.cleanup_required ||
    server.ownership_token !== options.ownershipToken
  ) {
    fail(
      "UAT_SERVER_OWNERSHIP_MISMATCH",
      "Stop requires the exact cleanup-required ownership token",
    );
  }
  const root = server.root;
  if (!validIdentity(root)) {
    fail(
      "UAT_ROOT_IDENTITY_UNPROVEN",
      "No authoritative root identity is available; cleanup remains required",
    );
  }
  const current = processIdentity(root.pid, options.spawnSync, true);
  const now = (options.now || (() => new Date().toISOString()))();
  if (!current || current.birth !== root.birth || isDefunct(current)) {
    if (!ownedListenerStopped(server, options.spawnSync)) {
      fail(
        "UAT_SERVER_CLEANUP_UNPROVEN",
        "The root has exited but the recorded listener has not proved termination; cleanup remains required",
      );
    }
    const released = {
      ...server,
      status: "released",
      cleanup_required: false,
      stopped_at: now,
      reason:
        current && current.birth !== root.birth
          ? "pid_reused"
          : "already_exited",
    };
    const state = persistServer(task, released, now);
    return {
      directory: task.directory,
      signalled: false,
      server: released,
      state,
    };
  }
  if (current.observed_command !== root.observed_command) {
    proveNpmTitleOwnership(task, server, current, options);
  }
  const beforeSignal = processIdentity(root.pid, options.spawnSync, true);
  if (
    !beforeSignal ||
    beforeSignal.birth !== root.birth ||
    beforeSignal.observed_command !== current.observed_command
  ) {
    fail(
      "UAT_ROOT_IDENTITY_UNPROVEN",
      "The root identity changed before signalling; cleanup remains required",
    );
  }
  try {
    process.kill(-root.pid, "SIGTERM");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
  for (let index = 0; index < 100; index += 1) {
    if (
      ownedProcessStopped(root, options.spawnSync) &&
      ownedListenerStopped(server, options.spawnSync)
    )
      break;
    wait(50);
  }
  if (
    !ownedProcessStopped(root, options.spawnSync) ||
    !ownedListenerStopped(server, options.spawnSync)
  ) {
    fail(
      "UAT_SERVER_CLEANUP_UNPROVEN",
      "The verified owned process tree did not stop; cleanup remains required",
    );
  }
  const released = {
    ...server,
    status: "released",
    cleanup_required: false,
    stopped_at: now,
    reason: "stopped",
  };
  const state = persistServer(task, released, now);
  return {
    directory: task.directory,
    signalled: true,
    server: released,
    state,
  };
}

module.exports = { processIdentity, startUatServer, stopUatServer };
