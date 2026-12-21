"use strict";

const BLOCKING_KINDS = new Set([
  "acceptance",
  "wrong_product",
  "security",
  "data_loss",
  "runtime_contract",
  "unexecutable",
]);
const REQUIRED_EVIDENCE_FIELDS = [
  "evidence",
  "reachable_state",
  "observable_outcome",
  "correction",
];
const FAILURE_KINDS = new Set([...BLOCKING_KINDS, "advisory"]);
const REVIEW_VERDICTS = Object.freeze({
  plan: new Set(["pass", "findings"]),
  code: new Set(["approved", "findings"]),
});
const COMMON_FINDING_FIELDS = Object.freeze([
  "proposed_severity",
  "failure_kind",
  "acceptance_criterion",
  "evidence",
  "reachable_state",
  "observable_outcome",
  "correction",
]);

class VNextReviewError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "VNextReviewError";
    this.code = code;
    this.details = details;
  }
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function classifyReviewFindings(findings) {
  if (!Array.isArray(findings)) {
    throw new VNextReviewError(
      "INVALID_FINDINGS",
      "Review findings must be an array",
    );
  }

  const candidateBlockers = [];
  const advisory = [];
  findings.forEach((finding, index) => {
    if (!finding || typeof finding !== "object" || Array.isArray(finding)) {
      throw new VNextReviewError(
        "INVALID_FINDING",
        `Finding ${index} must be an object`,
      );
    }
    const missing = REQUIRED_EVIDENCE_FIELDS.filter(
      (field) => !nonEmptyString(finding[field]),
    );
    const eligible =
      BLOCKING_KINDS.has(finding.failure_kind) && missing.length === 0;
    const classified = {
      index,
      finding,
      eligible_for_blocking: eligible,
      reason: eligible
        ? "complete concrete-failure contract; coordinator verification required"
        : !BLOCKING_KINDS.has(finding.failure_kind)
          ? "failure kind is not blocking"
          : `missing concrete evidence: ${missing.join(", ")}`,
    };
    if (eligible) candidateBlockers.push(classified);
    else advisory.push(classified);
  });

  return {
    candidate_blockers: candidateBlockers,
    advisory,
    note: "Reviewer severity labels are ignored; the coordinator must verify candidate evidence before blocking.",
  };
}

function isolateReviewEnvelope(response) {
  const fenced = response.trim().match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/);
  if (fenced) response = fenced[1];
  else if (response.trimStart().startsWith("```")) return null;
  const objects = [];
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = 0; index < response.length; index += 1) {
    const character = response[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      continue;
    }
    if (character === "{") {
      if (depth === 0) start = index;
      depth += 1;
      continue;
    }
    if (character === "}") {
      if (depth === 0) return null;
      depth -= 1;
      if (depth === 0) {
        objects.push({ start, end: index + 1 });
        start = -1;
      }
    }
  }

  if (inString || depth !== 0 || objects.length !== 1) return null;
  const [object] = objects;
  if (response.slice(object.end).trim().length !== 0) return null;
  return response.slice(object.start, object.end);
}

// Parse JSON ourselves only to detect duplicate keys (JSON.parse silently loses
// them). The recovery grammar additionally permits trailing commas, never
// missing values, fields, or competing documents.
function parseUniqueJson(text, allowTrailingComma = false) {
  let position = 0;
  const whitespace = () => {
    while (/[ \t\r\n]/.test(text[position] || "") && position < text.length)
      position++;
  };
  function value() {
    whitespace();
    const start = position;
    if (text[position] === '"') {
      position++;
      while (position < text.length) {
        if (text[position++] === "\\") position++;
        else if (text[position - 1] === '"')
          return JSON.parse(text.slice(start, position));
      }
      throw new Error("Unterminated string");
    }
    if (text[position] === "{" || text[position] === "[") {
      const object = text[position++] === "{";
      const end = object ? "}" : "]";
      const result = object ? Object.create(null) : [];
      whitespace();
      if (text[position] === end) {
        position++;
        return result;
      }
      while (position < text.length) {
        if (object) {
          whitespace();
          if (text[position] !== '"') throw new Error("Expected key");
          const key = value();
          if (Object.hasOwn(result, key)) throw new Error("Duplicate JSON key");
          whitespace();
          if (text[position++] !== ":") throw new Error("Expected colon");
          result[key] = value();
        } else result.push(value());
        whitespace();
        if (text[position] === end) {
          position++;
          return result;
        }
        if (text[position++] !== ",") throw new Error("Expected comma");
        whitespace();
        if (allowTrailingComma && text[position] === end) {
          position++;
          return result;
        }
      }
      throw new Error("Incomplete JSON");
    }
    const token = text
      .slice(position)
      .match(
        /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/,
      );
    if (!token) throw new Error("Expected JSON value");
    position += token[0].length;
    return JSON.parse(token[0]);
  }
  const result = value();
  whitespace();
  if (position !== text.length) throw new Error("Trailing JSON content");
  return result;
}

function reviewOutputSchema(kind) {
  if (!REVIEW_VERDICTS[kind])
    throw new VNextReviewError(
      "INVALID_REVIEW_KIND",
      "Review kind must be plan or code",
    );
  const fields =
    kind === "code"
      ? ["location", ...COMMON_FINDING_FIELDS]
      : COMMON_FINDING_FIELDS;
  const properties = Object.fromEntries(
    fields.map((field) => [
      field,
      field === "proposed_severity"
        ? { type: "string", enum: ["blocking", "advisory"] }
        : field === "failure_kind"
          ? { type: "string", enum: [...FAILURE_KINDS] }
          : field === "acceptance_criterion"
            ? { type: ["string", "null"] }
            : { type: "string", minLength: 1 },
    ]),
  );
  return {
    type: "object",
    additionalProperties: false,
    required: ["verdict", "findings"],
    properties: {
      verdict: {
        type: "string",
        enum: [...REVIEW_VERDICTS[kind]],
        description:
          "Use findings for every nonempty list, including advisory-only lists. Approval requires an empty list.",
      },
      findings: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: fields,
          properties,
        },
      },
    },
  };
}

function extractReviewTransport(response, transport = "text") {
  if (transport === "text" || transport === "codex") return response;
  if (transport !== "claude")
    throw new VNextReviewError(
      "INVALID_REVIEW_OUTPUT",
      "Unknown review transport",
    );
  let envelope;
  try {
    envelope = parseUniqueJson(response);
  } catch {
    throw new VNextReviewError(
      "INVALID_REVIEW_OUTPUT",
      "Claude review transport is not unique valid JSON",
    );
  }
  if (
    !envelope ||
    envelope.is_error === true ||
    (envelope.subtype && envelope.subtype !== "success") ||
    !envelope.structured_output ||
    typeof envelope.structured_output !== "object" ||
    Array.isArray(envelope.structured_output)
  ) {
    throw new VNextReviewError(
      "INVALID_REVIEW_OUTPUT",
      "Claude review requires successful structured_output",
    );
  }
  return JSON.stringify(envelope.structured_output);
}

function recoverReviewSubstance(kind, original, transport = "text") {
  try {
    const envelope = isolateReviewEnvelope(
      extractReviewTransport(original, transport),
    );
    if (envelope === null) return null;
    return parseReviewProviderResponse(
      kind,
      JSON.stringify(parseUniqueJson(envelope, true)),
    );
  } catch {
    return null;
  }
}

function validateFormatCorrection(
  kind,
  original,
  correction,
  transport = "text",
) {
  const originalResult = recoverReviewSubstance(kind, original, transport);
  if (originalResult === null) {
    throw new VNextReviewError(
      "REVIEW_FORMAT_FIDELITY_FAILED",
      "Original review substance cannot be recovered losslessly; a format correction cannot invent it",
    );
  }
  const corrected = parseReviewProviderResponse(kind, correction);
  if (JSON.stringify(originalResult) !== JSON.stringify(corrected)) {
    throw new VNextReviewError(
      "REVIEW_FORMAT_FIDELITY_FAILED",
      "Format correction changed the verdict meaning or finding count, order, or values",
    );
  }
  return corrected;
}

function parseReviewProviderResponse(kind, response) {
  if (!REVIEW_VERDICTS[kind]) {
    throw new VNextReviewError(
      "INVALID_REVIEW_KIND",
      "Review kind must be plan or code",
    );
  }
  if (typeof response !== "string" || response.trim().length === 0) {
    throw new VNextReviewError(
      "INVALID_REVIEW_OUTPUT",
      "Reviewer response must be non-empty JSON text",
    );
  }
  let value;
  try {
    const envelope = isolateReviewEnvelope(response);
    if (envelope === null) throw new Error("ambiguous review envelope");
    value = parseUniqueJson(envelope);
  } catch {
    throw new VNextReviewError(
      "INVALID_REVIEW_OUTPUT",
      "Reviewer response must contain exactly one valid JSON object after optional leading prose and no trailing content",
    );
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new VNextReviewError(
      "INVALID_REVIEW_OUTPUT",
      "Reviewer response must be a JSON object",
    );
  }
  const rootFields = Object.keys(value);
  if (
    rootFields.length !== 2 ||
    !rootFields.includes("verdict") ||
    !rootFields.includes("findings") ||
    !REVIEW_VERDICTS[kind].has(value.verdict) ||
    !Array.isArray(value.findings)
  ) {
    throw new VNextReviewError(
      "INVALID_REVIEW_OUTPUT",
      `Reviewer JSON must contain only the ${kind} verdict and findings array`,
    );
  }
  if (value.verdict === "findings" && value.findings.length === 0) {
    throw new VNextReviewError(
      "INVALID_REVIEW_OUTPUT",
      "Reviewer verdict contradicts the findings array",
    );
  }
  const expectedFields =
    kind === "code"
      ? ["location", ...COMMON_FINDING_FIELDS]
      : [...COMMON_FINDING_FIELDS];
  const findings = value.findings.map((finding, index) => {
    if (!finding || typeof finding !== "object" || Array.isArray(finding)) {
      throw new VNextReviewError(
        "INVALID_REVIEW_OUTPUT",
        `Finding ${index} must be an object`,
      );
    }
    const fields = Object.keys(finding);
    const unsupported = fields.filter(
      (field) => !expectedFields.includes(field),
    );
    const missing = expectedFields.filter((field) => !fields.includes(field));
    if (
      unsupported.length > 0 ||
      missing.length > 0 ||
      expectedFields.some(
        (field) =>
          !(field === "acceptance_criterion" && finding[field] === null) &&
          !nonEmptyString(finding[field]),
      ) ||
      !["blocking", "advisory"].includes(finding.proposed_severity) ||
      !FAILURE_KINDS.has(finding.failure_kind)
    ) {
      throw new VNextReviewError(
        "INVALID_REVIEW_OUTPUT",
        `Finding ${index} does not match the exact ${kind} finding contract`,
        { index, unsupported, missing },
      );
    }
    return Object.fromEntries(
      expectedFields.map((field) => [field, finding[field]]),
    );
  });
  return {
    outcome: "completed",
    verdict: findings.length ? "findings" : value.verdict,
    findings,
  };
}

module.exports = {
  BLOCKING_KINDS,
  COMMON_FINDING_FIELDS,
  FAILURE_KINDS,
  REQUIRED_EVIDENCE_FIELDS,
  VNextReviewError,
  classifyReviewFindings,
  parseReviewProviderResponse,
  reviewOutputSchema,
  extractReviewTransport,
  recoverReviewSubstance,
  validateFormatCorrection,
};
