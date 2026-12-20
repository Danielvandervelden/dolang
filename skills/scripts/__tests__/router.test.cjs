"use strict";

const assert = require("node:assert/strict");
const { describe, test } = require("node:test");
const { decideMode } = require("../router.cjs");

describe("vNext Direct/Managed routing", () => {
  test("selects Direct only when every low-risk condition is proven", () => {
    assert.deepEqual(
      decideMode({ clear: true, localized: true, low_risk: true }),
      {
        mode: "direct",
        direct_path: "ordinary",
        routing: { contract_action: "none", contract_source_id: null },
        reasons: ["clear, localized, and low-risk"],
      },
    );
  });

  test("fails safe to Managed for uncertainty or material impact", () => {
    const uncertain = decideMode({ localized: true, low_risk: true });
    assert.equal(uncertain.mode, "managed");
    assert.deepEqual(uncertain.reasons, ["clear is not proven"]);

    const risky = decideMode({
      clear: true,
      localized: true,
      low_risk: true,
      shared_contracts: true,
    });
    assert.equal(risky.mode, "managed");
    assert.deepEqual(risky.reasons, ["shared_contracts impact"]);
  });

  test("honors an explicit request for Managed", () => {
    assert.deepEqual(
      decideMode({
        clear: true,
        localized: true,
        low_risk: true,
        user_requested_mode: "managed",
      }),
      {
        mode: "managed",
        direct_path: null,
        routing: { contract_action: "none", contract_source_id: null },
        reasons: ["user requested Managed"],
      },
    );
  });
});
