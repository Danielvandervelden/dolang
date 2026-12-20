"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

class VNextResultError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "VNextResultError";
    this.code = code;
    this.details = details;
  }
}

function escapeMarkdown(value) {
  return value.replace(/[\\`*_[\]<>]/g, "\\$&");
}

function writeTextAtomic(filePath, content) {
  const tempPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomUUID()}.tmp`,
  );
  fs.writeFileSync(tempPath, content, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  fs.renameSync(tempPath, filePath);
}

function replaceSection(document, name, body) {
  const start = `<!-- do:${name}:start -->`;
  const end = `<!-- do:${name}:end -->`;
  const replacement = `${start}\n${body.trim()}\n${end}`;
  const startIndex = document.indexOf(start);
  const endIndex = document.indexOf(end);
  if (startIndex === -1 && endIndex === -1) {
    return `${document.trimEnd()}\n\n${replacement}\n`;
  }
  if (startIndex === -1 || endIndex < startIndex) {
    throw new VNextResultError(
      "INVALID_RESULT_DOCUMENT",
      `result.md contains an incomplete ${name} section`,
    );
  }
  const afterEnd = endIndex + end.length;
  return `${document.slice(0, startIndex)}${replacement}${document.slice(afterEnd)}`;
}

function isResultSummaryComplete(document) {
  if (typeof document !== "string") return false;
  const heading = /^# Result[\t ]*\r?$/m.exec(document);
  if (!heading) return false;
  const summaryStart = heading.index + heading[0].length;
  const managedSection = /<!-- do:[a-z0-9-]+:start -->/.exec(
    document.slice(summaryStart),
  );
  const managedSectionStart = managedSection
    ? summaryStart + managedSection.index
    : document.length;
  const summary = document.slice(summaryStart, managedSectionStart).trim();
  return summary.length > 0 && summary !== "Pending.";
}

function renderUat(uat) {
  const lines = ["## UAT", "", `- Status: \`${uat.status}\``];
  if (uat.evidence !== null) {
    lines.push(`- Evidence: ${escapeMarkdown(uat.evidence)}`);
  }
  if (uat.recorded_at !== null) {
    lines.push(`- Recorded: ${uat.recorded_at}`);
  }
  return lines.join("\n");
}

function renderHandoff(handoff) {
  const lines = ["## Handoff", "", `- Status: \`${handoff.status}\``];
  if (handoff.authorization !== null) {
    lines.push(`- Authority: \`${handoff.authorization}\``);
  }
  if (handoff.summary !== null) {
    lines.push(`- Summary: ${escapeMarkdown(handoff.summary)}`);
  }
  if (handoff.recorded_at !== null) {
    lines.push(`- Recorded: ${handoff.recorded_at}`);
  }
  return lines.join("\n");
}

function renderDelivery(delivery) {
  const lines = ["## Delivery", "", `- Status: \`${delivery.status}\``];
  if (delivery.authority) {
    lines.push("- Authority: `explicit_user`");
    lines.push(
      `- Applicable external actions: ${
        delivery.authority.applicable_actions.length > 0
          ? delivery.authority.applicable_actions
              .map((action) => `\`${action}\``)
              .join(", ")
          : "none (local-only)"
      }`,
    );
  }
  if (delivery.receipt) {
    lines.push(`- Receipt: \`${delivery.receipt.kind}\``);
    lines.push(
      `- Completed external actions: ${
        delivery.receipt.completed_actions.length > 0
          ? delivery.receipt.completed_actions
              .map((action) => `\`${action}\``)
              .join(", ")
          : "none"
      }`,
    );
    lines.push(
      `- Evidence: \`${escapeMarkdown(JSON.stringify(delivery.receipt.evidence))}\``,
    );
    lines.push(`- Recorded: ${delivery.receipt.recorded_at}`);
  }
  if (delivery.previous_receipts.length > 0) {
    lines.push(
      `- Superseded receipts retained: ${delivery.previous_receipts.length}`,
    );
  }
  return lines.join("\n");
}

function renderRevision(request, epochs) {
  const receiptCount = epochs.history.filter(
    (epoch) => epoch.delivery.status === "recorded",
  ).length;
  const lines = [
    "## Revision",
    "",
    `- Current epoch: ${epochs.current.number}`,
    `- Closed epochs: ${epochs.history.length}`,
    `- Historical receipts: ${receiptCount}`,
  ];
  const feature = epochs.current.opening_feature;
  if (feature) {
    lines.push(`- Feature: ${escapeMarkdown(feature.request.request)}`);
    lines.push(
      `- Prior epoch closed from: \`${feature.from_status}\` (delivery pending)`,
    );
    lines.push(`- Feature scope installation: \`${feature.installation}\``);
  }
  if (request === null) {
    lines.push("- Status: `none`");
  } else {
    lines.push("- Status: `pending`");
    lines.push(`- Source: \`${request.source}\``);
    lines.push(`- Feedback: ${escapeMarkdown(request.feedback)}`);
    lines.push(`- Reopened from: \`${request.from_status}\``);
    lines.push(`- Opened: ${request.opened_at}`);
  }
  return lines.join("\n");
}

function renderAbandonment(abandonment) {
  const lines = ["## Abandonment", ""];
  if (abandonment === null) {
    lines.push("- Status: `not_abandoned`");
  } else {
    lines.push(`- Status: \`${abandonment.status}\``);
    if (abandonment.authorization !== null) {
      lines.push(`- Authority: \`${abandonment.authorization}\``);
    }
    if (abandonment.reason !== null) {
      lines.push(`- Reason: ${escapeMarkdown(abandonment.reason)}`);
    }
    if (abandonment.recorded_at !== null) {
      lines.push(`- Recorded: ${abandonment.recorded_at}`);
    }
  }
  return lines.join("\n");
}

function renderVerification(verification) {
  const current = verification.current;
  const lines = ["## Verification", ""];
  if (!current) {
    lines.push("- Status: `not_current`");
    if (verification.invalidated_reason) {
      lines.push(
        `- Invalidated: ${escapeMarkdown(verification.invalidated_reason)}`,
      );
    }
    return lines.join("\n");
  }
  lines.push(`- Status: \`${current.status}\``);
  lines.push(`- Epoch: ${current.number}`);
  lines.push(`- Source tree: \`${current.source_tree}\``);
  for (const check of current.checks) {
    const outcome = current.outcomes[check.id];
    lines.push(
      `- \`${check.id}\`: \`${outcome?.status || "unaccounted"}\` — ${escapeMarkdown(check.protects)}`,
    );
  }
  return lines.join("\n");
}

function renderUatServer(server) {
  const lines = [
    "## UAT server",
    "",
    `- Status: \`${server.status}\``,
    `- Cleanup required: \`${server.cleanup_required}\``,
  ];
  if (server.ownership_token)
    lines.push(`- Ownership token: \`${server.ownership_token}\``);
  if (server.port) lines.push(`- Port: ${server.port}`);
  if (server.reason)
    lines.push(`- Reason: \`${escapeMarkdown(server.reason)}\``);
  return lines.join("\n");
}

function renderCompletionResult(directory, state) {
  const resultPath = path.join(directory, "result.md");
  const current = fs.readFileSync(resultPath, "utf8");
  if (!/^# Result\s*$/m.test(current)) {
    throw new VNextResultError(
      "INVALID_RESULT_DOCUMENT",
      "result.md must contain a # Result heading",
    );
  }
  const withUat = replaceSection(current, "uat", renderUat(state.uat));
  const withVerification = replaceSection(
    withUat,
    "verification",
    renderVerification(state.verification),
  );
  const withUatServer = replaceSection(
    withVerification,
    "uat-server",
    renderUatServer(state.uat_server),
  );
  const withHandoff = replaceSection(
    withUatServer,
    "handoff",
    renderHandoff(state.handoff),
  );
  const withDelivery = replaceSection(
    withHandoff,
    "delivery",
    renderDelivery(state.delivery),
  );
  const withRevision = replaceSection(
    withDelivery,
    "revision",
    renderRevision(state.revision_request, state.revision_epochs),
  );
  return replaceSection(
    withRevision,
    "abandonment",
    renderAbandonment(state.abandonment),
  );
}

function updateResult(directory, state) {
  const resultPath = path.join(directory, "result.md");
  writeTextAtomic(resultPath, renderCompletionResult(directory, state));
  return resultPath;
}

module.exports = {
  VNextResultError,
  isResultSummaryComplete,
  renderCompletionResult,
  replaceSection,
  updateResult,
};
