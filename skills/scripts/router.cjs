"use strict";

const MANAGED_IMPACTS = [
  "architecture",
  "shared_contracts",
  "security",
  "persistence",
  "cross_project",
];
const CONTRACT_ACTIONS = new Set(["none", "consume", "change"]);

class VNextRoutingError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "VNextRoutingError";
    this.code = code;
  }
}

function decideMode(facts) {
  if (!facts || typeof facts !== "object" || Array.isArray(facts)) {
    throw new VNextRoutingError(
      "INVALID_ROUTING_FACTS",
      "Routing facts must be an object",
    );
  }

  const contractAction = facts.contract_action ?? "none";
  if (!CONTRACT_ACTIONS.has(contractAction)) {
    throw new VNextRoutingError(
      "INVALID_CONTRACT_ACTION",
      "contract_action must be none, consume, or change",
    );
  }
  const contractSourceId = facts.contract_source_id ?? null;
  if (
    (contractAction === "none" && contractSourceId !== null) ||
    (contractAction !== "none" &&
      (typeof contractSourceId !== "string" ||
        !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(contractSourceId)))
  ) {
    throw new VNextRoutingError(
      "INVALID_CONTRACT_SOURCE",
      "contract_source_id must be a lowercase kebab-case id for consume/change and absent for none",
    );
  }

  const routing = {
    contract_action: contractAction,
    contract_source_id: contractSourceId,
  };

  if (facts.user_requested_mode === "managed") {
    return {
      mode: "managed",
      direct_path: null,
      routing,
      reasons: ["user requested Managed"],
    };
  }
  if (
    facts.user_requested_mode !== undefined &&
    !["direct", "managed"].includes(facts.user_requested_mode)
  ) {
    throw new VNextRoutingError(
      "INVALID_REQUESTED_MODE",
      "user_requested_mode must be direct or managed",
    );
  }

  const reasons = [];
  if (contractAction === "change") {
    reasons.push("material contract change");
  }
  for (const field of ["clear", "localized", "low_risk"]) {
    if (facts[field] !== true) reasons.push(`${field} is not proven`);
  }
  for (const impact of MANAGED_IMPACTS) {
    if (facts[impact] === true) reasons.push(`${impact} impact`);
  }

  if (reasons.length > 0) {
    return { mode: "managed", direct_path: null, routing, reasons };
  }
  return {
    mode: "direct",
    direct_path: contractAction === "consume" ? "contract_aware" : "ordinary",
    routing,
    reasons: [
      contractAction === "consume"
        ? "clear, localized, low-risk existing-contract consumption"
        : "clear, localized, and low-risk",
    ],
  };
}

module.exports = {
  CONTRACT_ACTIONS,
  MANAGED_IMPACTS,
  VNextRoutingError,
  decideMode,
};
