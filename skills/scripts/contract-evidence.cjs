"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("node:child_process");
const {
  CONTRACT_EVIDENCE_SCHEMA,
  persistTaskState,
  readTask,
  VNextTaskStateError,
} = require("./task-state.cjs");

function fail(code, message, details = {}) {
  throw new VNextTaskStateError(code, message, details);
}

function sourceFor(task) {
  const id = task.state.routing.contract_source_id;
  const source = task.state.project_context?.contract_sources?.find(
    (candidate) => candidate.id === id,
  );
  if (!source) {
    fail(
      "CONTRACT_SOURCE_NOT_CONFIGURED",
      `The task-snapshotted contract source ${id || "(none)"} is unavailable`,
    );
  }
  return source;
}

function sha256(content) {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function readFileSource(source) {
  const stat = fs.lstatSync(source.path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.isSymbolicLink() || fs.realpathSync(source.path) !== source.path) {
    fail("CONTRACT_SOURCE_UNPROVEN", "The configured contract file must remain a regular non-symlinked file");
  }
  const content = fs.readFileSync(source.path);
  let facts;
  try {
    facts = JSON.parse(content.toString("utf8"));
  } catch {
    facts = { byte_length: content.length };
  }
  return {
    identity: { path: source.path, sha256: sha256(content), byte_length: content.length },
    facts,
  };
}

function run(command, args, options = {}) {
  const result = (options.spawn || spawnSync)(command, args, {
    cwd: options.cwd,
    encoding: "utf8",
    env: options.env || process.env,
    input: "",
    maxBuffer: 16 * 1024 * 1024,
    timeout: options.timeout || 30_000,
  });
  if (result.error || result.status !== 0) {
    fail(options.code || "CONTRACT_SOURCE_UNPROVEN", options.message || "Contract source verification failed", {
      cause: String(result.error?.message || result.stderr || result.stdout || "command failed").trim(),
    });
  }
  return result.stdout;
}

function queryOpenPrs(source, options) {
  const output = run(
    "gh",
    ["api", "--paginate", "--slurp", "repos/{owner}/{repo}/pulls?state=open&per_page=100"],
    {
      cwd: source.repository,
      spawn: options.spawnGh,
      code: "CONTRACT_OPEN_PRS_UNPROVEN",
      message: "The complete current open-PR list could not be proved",
      env: { ...process.env, GH_PAGER: "", GH_PROMPT_DISABLED: "1", NO_COLOR: "", PAGER: "" },
    },
  );
  let pages;
  try {
    pages = JSON.parse(output);
  } catch {
    fail("CONTRACT_OPEN_PRS_UNPROVEN", "The open-PR query returned invalid JSON");
  }
  if (!Array.isArray(pages) || pages.some((page) => !Array.isArray(page))) {
    fail("CONTRACT_OPEN_PRS_UNPROVEN", "The open-PR query was not completely paginated");
  }
  return pages.flat().map((pullRequest) => {
    if (
      !Number.isSafeInteger(pullRequest?.number) ||
      typeof pullRequest.html_url !== "string" ||
      typeof pullRequest.base?.ref !== "string" ||
      typeof pullRequest.head?.ref !== "string" ||
      typeof pullRequest.head?.sha !== "string"
    ) {
      fail("CONTRACT_OPEN_PRS_UNPROVEN", "An open-PR record was incomplete");
    }
    return {
      number: pullRequest.number,
      url: pullRequest.html_url,
      base_ref: pullRequest.base.ref,
      head_ref: pullRequest.head.ref,
      head_commit: pullRequest.head.sha,
    };
  });
}

function readGitSource(source, options = {}) {
  const ref = `refs/remotes/${source.remote}/${source.main_branch}`;
  run(
    "git",
    [
      "-C",
      source.repository,
      "-c",
      "credential.interactive=never",
      "fetch",
      "--no-tags",
      "--no-recurse-submodules",
      source.remote,
      `+refs/heads/${source.main_branch}:${ref}`,
    ],
    {
      spawn: options.spawnGit,
      code: "CONTRACT_REMOTE_MAIN_UNPROVEN",
      message: "The authoritative remote main could not be fetched",
      env: {
        ...process.env,
        GIT_ASKPASS: "",
        GIT_TERMINAL_PROMPT: "0",
        GCM_INTERACTIVE: "Never",
        SSH_ASKPASS: "",
        SSH_ASKPASS_REQUIRE: "never",
      },
    },
  );
  const commit = run("git", ["-C", source.repository, "rev-parse", "--verify", `${ref}^{commit}`], {
    spawn: options.spawnGit,
    code: "CONTRACT_REMOTE_MAIN_UNPROVEN",
  }).trim();
  if (!/^[0-9a-f]{40,64}$/.test(commit)) {
    fail("CONTRACT_REMOTE_MAIN_UNPROVEN", "The fetched remote main did not resolve to a full commit id");
  }
  const openPrs = queryOpenPrs(source, options);
  return {
    identity: { repository: source.repository, main_ref: ref, main_commit: commit, open_prs: openPrs },
    facts: { main_commit: commit, open_pull_requests: openPrs },
  };
}

function observeSource(source, options = {}) {
  return source.protocol === "file-sha256-v1"
    ? readFileSource(source)
    : readGitSource(source, options);
}

function beginContractEvidence(options) {
  const task = readTask(options);
  if (
    task.state.mode !== "direct" ||
    task.state.routing.direct_path !== "contract_aware" ||
    !["scoped", "executing"].includes(task.state.status)
  ) {
    fail("CONTRACT_EVIDENCE_NOT_APPLICABLE", "Only a contract-aware Direct task can mint evidence");
  }
  if (task.state.evidence_attempts.active) {
    fail("CONTRACT_EVIDENCE_ATTEMPT_ACTIVE", "A contract evidence producer is already active");
  }
  const source = sourceFor(task);
  const now = (options.now || (() => new Date().toISOString()))();
  const fence = task.state.evidence_attempts.fence + 1;
  const producer = {
    id: crypto.randomUUID(),
    fence,
    source_id: source.id,
    protocol: source.protocol,
    started_at: now,
  };
  const state = persistTaskState(task, {
    ...task.state,
    evidence_attempts: { fence, active: producer },
    updated_at: now,
  });
  return { directory: task.directory, producer_attempt: producer, state };
}

function recordContractEvidence(options) {
  const task = readTask(options);
  const producer = task.state.evidence_attempts.active;
  if (
    !producer ||
    producer.id !== options.producerAttemptId ||
    producer.fence !== options.producerAttemptFence
  ) {
    fail("CONTRACT_EVIDENCE_ATTEMPT_MISMATCH", "Recording requires the exact active evidence producer");
  }
  const source = sourceFor(task);
  if (source.id !== producer.source_id || source.protocol !== producer.protocol) {
    fail("CONTRACT_EVIDENCE_SOURCE_MISMATCH", "The active producer no longer matches its task source");
  }
  const observed = observeSource(source, options);
  const now = (options.now || (() => new Date().toISOString()))();
  const receipt = {
    schema: CONTRACT_EVIDENCE_SCHEMA,
    id: crypto.randomUUID(),
    task_id: task.state.task_id,
    source_id: source.id,
    protocol: source.protocol,
    producer_attempt_id: producer.id,
    producer_attempt_fence: producer.fence,
    identity: observed.identity,
    facts: observed.facts,
    recorded_at: now,
  };
  const state = persistTaskState(task, {
    ...task.state,
    evidence_attempts: { ...task.state.evidence_attempts, active: null },
    contract_evidence: {
      ...task.state.contract_evidence,
      receipts: [...task.state.contract_evidence.receipts, receipt],
    },
    updated_at: now,
  });
  return { directory: task.directory, receipt, state };
}

function consumeContractEvidence(options) {
  const task = readTask(options);
  const receipt = task.state.contract_evidence.receipts.find((item) => item.id === options.receiptId);
  if (!receipt) fail("CONTRACT_EVIDENCE_UNKNOWN", "The named contract receipt does not exist for this task");
  const source = sourceFor(task);
  if (receipt.source_id !== source.id || receipt.protocol !== source.protocol) {
    fail("CONTRACT_EVIDENCE_SOURCE_MISMATCH", "The receipt belongs to another source or protocol");
  }
  let consumer;
  if (options.attemptId === undefined && options.attemptFence === undefined && options.role === undefined) {
    if (task.state.mode !== "direct" || task.state.routing.direct_path !== "contract_aware") {
      fail("CONTRACT_EVIDENCE_CONSUMER_MISMATCH", "An identity-free consumer is only the Direct pre-edit consumer");
    }
    consumer = { consumer_type: "direct" };
  } else {
    const active = task.state.attempts.active;
    if (
      !active ||
      active.id !== options.attemptId ||
      active.fence !== options.attemptFence ||
      active.role !== options.role
    ) {
      fail("CONTRACT_EVIDENCE_CONSUMER_MISMATCH", "Managed consumption requires the exact active role attempt");
    }
    consumer = {
      consumer_type: "managed",
      attempt_id: active.id,
      attempt_fence: active.fence,
      role: active.role,
    };
  }
  const observed = observeSource(source, options);
  if (JSON.stringify(observed.identity) !== JSON.stringify(receipt.identity)) {
    fail("CONTRACT_EVIDENCE_STALE", "The authoritative source or volatile open-PR evidence changed; mint a new receipt");
  }
  const now = (options.now || (() => new Date().toISOString()))();
  const consumption = {
    receipt_id: receipt.id,
    ...consumer,
    identity: observed.identity,
    validated_at: now,
  };
  const state = persistTaskState(task, {
    ...task.state,
    contract_evidence: {
      ...task.state.contract_evidence,
      consumptions: [...task.state.contract_evidence.consumptions, consumption],
    },
    updated_at: now,
  });
  return { directory: task.directory, receipt, consumption, state };
}

module.exports = {
  beginContractEvidence,
  consumeContractEvidence,
  observeSource,
  recordContractEvidence,
};
