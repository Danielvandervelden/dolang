"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const greeting = require("./consumer.cjs");
const contract = require("./contract.json");

test("consumer follows the authoritative greeting contract", () => {
  assert.equal(greeting(), contract.greeting);
});
