"use strict";

const assert = require("node:assert/strict");
const { describe, test } = require("node:test");
const {
  classifyReviewFindings,
  parseReviewProviderResponse,
  validateFormatCorrection,
} = require("../review.cjs");

describe("vNext review finding candidates", () => {
  const advisory = {
    location: "src/save.cjs:1",
    proposed_severity: "advisory",
    failure_kind: "advisory",
    acceptance_criterion: null,
    evidence: " Keep this exact text. ",
    reachable_state: "A saved review.",
    observable_outcome: "Optional note.",
    correction: "Optional improvement.",
  };

  test("retains both advisory findings in an approval-labelled fenced response without hiding blockers", () => {
    const findings = [
      advisory,
      { ...advisory, evidence: "Example: ```js const x = 1; ```" },
    ];
    const json = JSON.stringify({ verdict: "approved", findings });
    for (const response of [
      json,
      "```json\n" + json + "\n```",
      "```\n" + json + "\n```\n",
    ]) {
      const result = parseReviewProviderResponse("code", response);
      assert.equal(result.verdict, "findings");
      assert.deepEqual(result.findings, findings);
    }
    const result = parseReviewProviderResponse(
      "code",
      JSON.stringify({
        verdict: "approved",
        findings: [{ ...advisory, failure_kind: "data_loss" }],
      }),
    );
    assert.equal(
      classifyReviewFindings(result.findings).candidate_blockers.length,
      1,
    );
  });

  test("format fidelity permits syntax repair but never changed substance or invented approval", () => {
    const json = JSON.stringify({ verdict: "approved", findings: [advisory] });
    const malformed = json.slice(0, -1) + ",}";
    assert.equal(
      validateFormatCorrection("code", malformed, json).verdict,
      "findings",
    );
    for (const findings of [
      [],
      [{ ...advisory, evidence: "Changed" }],
      [advisory, advisory],
    ]) {
      assert.throws(
        () =>
          validateFormatCorrection(
            "code",
            malformed,
            JSON.stringify({ verdict: "approved", findings }),
          ),
        { code: "REVIEW_FORMAT_FIDELITY_FAILED" },
      );
    }
    for (const [kind, approval] of [
      ["plan", "pass"],
      ["code", "approved"],
    ]) {
      const empty = JSON.stringify({ verdict: approval, findings: [] });
      assert.equal(parseReviewProviderResponse(kind, empty).verdict, approval);
      assert.throws(
        () =>
          parseReviewProviderResponse(
            kind,
            '{"verdict":"findings","findings":[]}',
          ),
        { code: "INVALID_REVIEW_OUTPUT" },
      );
      assert.throws(
        () =>
          validateFormatCorrection(
            kind,
            '{"verdict":"findings","findings":[]}',
            empty,
          ),
        { code: "REVIEW_FORMAT_FIDELITY_FAILED" },
      );
    }
  });
  test("ignores reviewer severity and requires a concrete failure contract", () => {
    const result = classifyReviewFindings([
      {
        proposed_severity: "blocking",
        failure_kind: "test_coverage",
        evidence: "No test for every permutation",
        reachable_state: "hypothetical input",
        observable_outcome: "coverage is below 100%",
        correction: "add exhaustive tests",
      },
      {
        proposed_severity: "advisory",
        failure_kind: "data_loss",
        evidence: "src/save.cjs:41 overwrites before validation",
        reachable_state: "invalid replacement payload",
        observable_outcome: "the existing file is lost",
        correction: "validate before replacing the file",
      },
    ]);

    assert.deepEqual(
      result.candidate_blockers.map((item) => item.index),
      [1],
    );
    assert.deepEqual(
      result.advisory.map((item) => item.index),
      [0],
    );
    assert.match(result.note, /severity labels are ignored/);
  });

  test("classifies an explicit reuse constraint as acceptance while keeping style advisory", () => {
    const parsed = parseReviewProviderResponse(
      "code",
      JSON.stringify({
        verdict: "findings",
        findings: [
          {
            proposed_severity: "advisory",
            failure_kind: "acceptance",
            location: "src/options.cjs:12",
            acceptance_criterion:
              "Project guidance requires the shared subscription lifecycle.",
            evidence:
              "project.md:8 requires the shared subscription lifecycle; src/existing.cjs:4 and its caller src/screen.cjs:9 use it; options.cjs:12 creates a separate subscription.",
            reachable_state: "The new options caller mounts.",
            observable_outcome:
              "The implementation owns subscription state contrary to the explicit project constraint, with no authorized exception.",
            correction:
              "Use the existing subscription lifecycle in this caller.",
          },
          { ...advisory, proposed_severity: "blocking" },
        ],
      }),
    );
    const result = classifyReviewFindings(parsed.findings);
    assert.deepEqual(
      result.candidate_blockers.map((item) => item.index),
      [0],
    );
    assert.deepEqual(
      result.advisory.map((item) => item.index),
      [1],
    );
  });

  test("parses the exact lane verdict and finding contract", () => {
    const parsed = parseReviewProviderResponse(
      "code",
      JSON.stringify({
        verdict: "findings",
        findings: [
          {
            location: "src/save.cjs:41",
            proposed_severity: "blocking",
            failure_kind: "data_loss",
            acceptance_criterion: null,
            evidence: "The replacement is written before validation.",
            reachable_state: "Invalid replacement payload.",
            observable_outcome: "Existing data is lost.",
            correction: "Validate before replacing.",
          },
        ],
      }),
    );
    assert.equal(parsed.outcome, "completed");
    assert.equal(parsed.verdict, "findings");
    assert.equal(parsed.findings[0].failure_kind, "data_loss");
    assert.equal(parsed.findings[0].acceptance_criterion, null);

    assert.throws(
      () =>
        parseReviewProviderResponse(
          "plan",
          '{"verdict":"approved","findings":[]}',
        ),
      (error) => error.code === "INVALID_REVIEW_OUTPUT",
    );
    assert.throws(
      () =>
        parseReviewProviderResponse(
          "code",
          JSON.stringify({
            verdict: "findings",
            findings: [
              { ...parsed.findings[0], proposed_severity: "critical" },
            ],
          }),
        ),
      (error) => error.code === "INVALID_REVIEW_OUTPUT",
    );
  });

  test("isolates one lane-valid envelope after leading prose", () => {
    for (const [kind, verdict] of [
      ["plan", "pass"],
      ["code", "approved"],
    ]) {
      const response = [
        `I reviewed the ${kind} lane and found no blocking issues.`,
        'The quoted marker "{not an envelope}" is explanatory text.',
        JSON.stringify({ verdict, findings: [] }),
        "",
      ].join("\n");
      assert.deepEqual(parseReviewProviderResponse(kind, response), {
        outcome: "completed",
        verdict,
        findings: [],
      });
    }
  });

  test("rejects ambiguous, trailing, malformed, and schema-invalid output", () => {
    const valid = JSON.stringify({ verdict: "pass", findings: [] });
    for (const response of [
      `${valid}\n${valid}`,
      `${valid}\nReview complete.`,
      `Review result:\n${valid.slice(0, -1)}`,
      `Context {not a verdict}\n${valid}`,
      'Review result:\n{"verdict":"approved","findings":[]}',
      '{"verdict":"findings","verdict":"pass","findings":[]}',
      '{"verdict":\v"pass","findings":[]}',
      "```json\n" + valid + "\n```\nExtra content",
    ]) {
      assert.throws(
        () => parseReviewProviderResponse("plan", response),
        (error) => error.code === "INVALID_REVIEW_OUTPUT",
      );
    }
  });
});
