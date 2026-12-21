"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { describe, test } = require("node:test");
const { main: installMain } = require("../../../bin/install.cjs");

const ROOT = path.join(__dirname, "..", "..", "..");
const PACKAGE_FILES = [
  "skills/do.md",
  "skills/backlog.md",
  "skills/task.md",
  "skills/continue.md",
  "skills/project.md",
  "agents/planner.md",
  "agents/plan-reviewer.md",
  "agents/executioner.md",
  "agents/code-reviewer.md",
  "skills/scripts/admin-feedback.cjs",
  "skills/scripts/backlog-store.cjs",
  "skills/scripts/backlog.cjs",
  "skills/scripts/base-refresh.cjs",
  "skills/scripts/clean-consumer.cjs",
  "skills/scripts/completion.cjs",
  "skills/scripts/config.cjs",
  "skills/scripts/contract-evidence.cjs",
  "skills/scripts/context-pack.cjs",
  "skills/scripts/direct-review.cjs",
  "skills/scripts/kernel.cjs",
  "skills/scripts/pilot-summary.cjs",
  "skills/scripts/project-state.cjs",
  "skills/scripts/provider-runner.cjs",
  "skills/scripts/result-state.cjs",
  "skills/scripts/resume.cjs",
  "skills/scripts/review.cjs",
  "skills/scripts/router.cjs",
  "skills/scripts/task-state.cjs",
  "skills/scripts/uat-server.cjs",
  "skills/scripts/verification.cjs",
  "skills/scripts/workspace.cjs",
  "bin/expand-templates.cjs",
  "bin/install.cjs",
  "vendor/runtime-dependencies",
];
const CURATED_DEPENDENCY_FILES = [
  "vendor/runtime-dependencies/argparse/LICENSE",
  "vendor/runtime-dependencies/argparse/index.js",
  "vendor/runtime-dependencies/argparse/lib/action.js",
  "vendor/runtime-dependencies/argparse/lib/action/append.js",
  "vendor/runtime-dependencies/argparse/lib/action/append/constant.js",
  "vendor/runtime-dependencies/argparse/lib/action/count.js",
  "vendor/runtime-dependencies/argparse/lib/action/help.js",
  "vendor/runtime-dependencies/argparse/lib/action/store.js",
  "vendor/runtime-dependencies/argparse/lib/action/store/constant.js",
  "vendor/runtime-dependencies/argparse/lib/action/store/false.js",
  "vendor/runtime-dependencies/argparse/lib/action/store/true.js",
  "vendor/runtime-dependencies/argparse/lib/action/subparsers.js",
  "vendor/runtime-dependencies/argparse/lib/action/version.js",
  "vendor/runtime-dependencies/argparse/lib/action_container.js",
  "vendor/runtime-dependencies/argparse/lib/argparse.js",
  "vendor/runtime-dependencies/argparse/lib/argument/error.js",
  "vendor/runtime-dependencies/argparse/lib/argument/exclusive.js",
  "vendor/runtime-dependencies/argparse/lib/argument/group.js",
  "vendor/runtime-dependencies/argparse/lib/argument_parser.js",
  "vendor/runtime-dependencies/argparse/lib/const.js",
  "vendor/runtime-dependencies/argparse/lib/help/added_formatters.js",
  "vendor/runtime-dependencies/argparse/lib/help/formatter.js",
  "vendor/runtime-dependencies/argparse/lib/namespace.js",
  "vendor/runtime-dependencies/argparse/lib/utils.js",
  "vendor/runtime-dependencies/argparse/package.json",
  "vendor/runtime-dependencies/esprima/LICENSE.BSD",
  "vendor/runtime-dependencies/esprima/dist/esprima.js",
  "vendor/runtime-dependencies/esprima/package.json",
  "vendor/runtime-dependencies/extend-shallow/LICENSE",
  "vendor/runtime-dependencies/extend-shallow/index.js",
  "vendor/runtime-dependencies/extend-shallow/package.json",
  "vendor/runtime-dependencies/gray-matter/LICENSE",
  "vendor/runtime-dependencies/gray-matter/index.js",
  "vendor/runtime-dependencies/gray-matter/lib/defaults.js",
  "vendor/runtime-dependencies/gray-matter/lib/engine.js",
  "vendor/runtime-dependencies/gray-matter/lib/engines.js",
  "vendor/runtime-dependencies/gray-matter/lib/excerpt.js",
  "vendor/runtime-dependencies/gray-matter/lib/parse.js",
  "vendor/runtime-dependencies/gray-matter/lib/stringify.js",
  "vendor/runtime-dependencies/gray-matter/lib/to-file.js",
  "vendor/runtime-dependencies/gray-matter/lib/utils.js",
  "vendor/runtime-dependencies/gray-matter/package.json",
  "vendor/runtime-dependencies/is-extendable/LICENSE",
  "vendor/runtime-dependencies/is-extendable/index.js",
  "vendor/runtime-dependencies/is-extendable/package.json",
  "vendor/runtime-dependencies/js-yaml/LICENSE",
  "vendor/runtime-dependencies/js-yaml/index.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml/common.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml/dumper.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml/exception.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml/loader.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml/mark.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml/schema.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml/schema/core.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml/schema/default_full.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml/schema/default_safe.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml/schema/failsafe.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml/schema/json.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml/type.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml/type/binary.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml/type/bool.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml/type/float.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml/type/int.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml/type/js/function.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml/type/js/regexp.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml/type/js/undefined.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml/type/map.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml/type/merge.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml/type/null.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml/type/omap.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml/type/pairs.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml/type/seq.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml/type/set.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml/type/str.js",
  "vendor/runtime-dependencies/js-yaml/lib/js-yaml/type/timestamp.js",
  "vendor/runtime-dependencies/js-yaml/package.json",
  "vendor/runtime-dependencies/kind-of/LICENSE",
  "vendor/runtime-dependencies/kind-of/index.js",
  "vendor/runtime-dependencies/kind-of/package.json",
  "vendor/runtime-dependencies/section-matter/LICENSE",
  "vendor/runtime-dependencies/section-matter/index.js",
  "vendor/runtime-dependencies/section-matter/package.json",
  "vendor/runtime-dependencies/sprintf-js/LICENSE",
  "vendor/runtime-dependencies/sprintf-js/package.json",
  "vendor/runtime-dependencies/sprintf-js/src/sprintf.js",
  "vendor/runtime-dependencies/strip-bom-string/LICENSE",
  "vendor/runtime-dependencies/strip-bom-string/index.js",
  "vendor/runtime-dependencies/strip-bom-string/package.json",
];
const EXACT_PACKED_FILES = [
  "LICENSE",
  "README.md",
  "package.json",
  ...PACKAGE_FILES.filter(
    (relative) => relative !== "vendor/runtime-dependencies",
  ),
  ...CURATED_DEPENDENCY_FILES,
].sort();
const PACKED_LIST_SHA256 =
  "d6c228363d52276b0bfb0b12d6f95cc06f6939bd0f03537e7f1f49f6c402c6e3";
const DEPENDENCY_LICENSES = {
  argparse: "MIT",
  esprima: "BSD-2-Clause",
  "extend-shallow": "MIT",
  "gray-matter": "MIT",
  "is-extendable": "MIT",
  "js-yaml": "MIT",
  "kind-of": "MIT",
  "section-matter": "MIT",
  "sprintf-js": "BSD-3-Clause",
  "strip-bom-string": "MIT",
};

function packDryRun() {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "do-pack-proof-")),
  );
  const home = path.join(root, "home");
  const cache = path.join(root, "cache");
  fs.mkdirSync(home);
  try {
    const result = spawnSync(
      "npm",
      ["pack", "--dry-run", "--json", "--ignore-scripts", "--cache", cache],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: home,
          TMPDIR: root,
          npm_config_prefix: path.join(root, "prefix"),
          npm_config_cache: cache,
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout)[0]
      .files.map((file) => file.path)
      .sort();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe("package and explicit installation boundary", () => {
  test("bounds empty YAML merge sources in development and shipped parsers", () => {
    for (const yaml of [
      require("js-yaml"),
      require("../../../vendor/runtime-dependencies/js-yaml"),
    ]) {
      assert.deepEqual(
        yaml.safeLoad(
          "defaults: &defaults {enabled: true}\nitem: {<<: *defaults, name: example}\n",
        ),
        {
          defaults: { enabled: true },
          item: { enabled: true, name: "example" },
        },
      );
      assert.deepEqual(
        yaml.safeLoad("empty: &empty {}\nitem: {<<: [*empty, *empty]}\n", {
          maxTotalMergeKeys: 2,
        }),
        { empty: {}, item: {} },
      );
      assert.throws(
        () =>
          yaml.safeLoad(
            "empty: &empty {}\nitem: {<<: [*empty, *empty, *empty]}\n",
            { maxTotalMergeKeys: 2 },
          ),
        (error) =>
          error instanceof yaml.YAMLException &&
          /maxTotalMergeKeys \(2\)/.test(error.message),
      );
    }
  });

  test("uses an exact payload allowlist without lifecycle deployment", () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(ROOT, "package.json"), "utf8"),
    );
    const lock = JSON.parse(
      fs.readFileSync(path.join(ROOT, "package-lock.json"), "utf8"),
    );
    assert.equal(manifest.name, "do-lang");
    assert.equal(manifest.version, "1.1.0");
    assert.equal(lock.name, manifest.name);
    assert.equal(lock.packages[""].name, manifest.name);
    assert.equal(lock.version, manifest.version);
    assert.equal(lock.packages[""].version, manifest.version);
    assert.deepEqual(manifest.files, PACKAGE_FILES);
    assert.equal(Object.hasOwn(manifest.scripts, "prepack"), false);
    assert.equal(Object.hasOwn(manifest.scripts, "postinstall"), false);
    assert.equal(Object.hasOwn(manifest, "dependencies"), false);
    assert.equal(Object.hasOwn(manifest, "bundledDependencies"), false);
    assert.deepEqual(manifest.devDependencies, { "gray-matter": "4.0.3" });
    assert.equal(manifest.bin["do-lang-install"], "bin/install.cjs");
  });

  test("help and invalid options are side-effect-free", () => {
    const writes = { stdout: "", stderr: "" };
    const io = {
      stdout: { write: (value) => (writes.stdout += value) },
      stderr: { write: (value) => (writes.stderr += value) },
    };

    assert.equal(installMain(["--help"], io), 0);
    assert.match(writes.stdout, /--lock-timeout-ms/);
    assert.equal(installMain(["--unknown"], io), 2);
    assert.match(writes.stderr, /Unknown option/);
  });

  test("dry-run payload equals the reviewed one-generation inventory", () => {
    const packed = packDryRun();
    assert.deepEqual(packed, EXACT_PACKED_FILES);
    assert.equal(packed.length, 125);
    assert.equal(
      crypto
        .createHash("sha256")
        .update(`${packed.join("\n")}\n`)
        .digest("hex"),
      PACKED_LIST_SHA256,
    );
    for (const forbidden of [
      /(?:^|\/)(?:__tests__|test|tests|evals?|examples?|demos?|fixtures?)(?:\/|$)/i,
      /^skills\/references\//,
      /^test-fixtures\//,
      /(?:^|\/)scripts\/vnext\//,
      /^\.do\//,
      /(?:^|\/)\.yalc(?:\/|$)/,
      /(?:^|\/)yalc\.lock$/,
      /\.do-install-(?:stage|backup|discard)-/,
      /(?:^|\/)(?:build-inputs?|stable-generation)(?:\/|$)/,
    ]) {
      assert.equal(
        packed.some((file) => forbidden.test(file)),
        false,
        forbidden,
      );
    }
  });

  test("ships a manifest and license for every curated dependency", () => {
    const lock = JSON.parse(
      fs.readFileSync(path.join(ROOT, "package-lock.json"), "utf8"),
    );
    assert.deepEqual(
      Object.keys(lock.packages)
        .filter((entry) => entry.startsWith("node_modules/"))
        .map((entry) => entry.slice("node_modules/".length))
        .sort(),
      Object.keys(DEPENDENCY_LICENSES).sort(),
    );
    for (const [name, license] of Object.entries(DEPENDENCY_LICENSES)) {
      const base = path.join(ROOT, "vendor/runtime-dependencies", name);
      const manifest = JSON.parse(
        fs.readFileSync(path.join(base, "package.json"), "utf8"),
      );
      const locked = lock.packages[`node_modules/${name}`];
      assert.equal(manifest.name, name);
      assert.equal(manifest.version, locked.version);
      assert.equal(manifest.license, license);
      assert.equal(locked.dev, true);
      assert.match(locked.integrity, /^sha512-/);
      const licenseFiles = fs
        .readdirSync(base)
        .filter((entry) => /^licen[cs]e(?:\.|$)/i.test(entry));
      assert.equal(licenseFiles.length, 1, name);
      assert.ok(
        fs.readFileSync(path.join(base, licenseFiles[0])).length > 0,
        name,
      );
    }
  });
});
