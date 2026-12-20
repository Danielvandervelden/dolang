"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");

const ROOT = path.join(__dirname, "..", "..", "..");
const MODULES = [
  "admin-feedback.cjs",
  "backlog-store.cjs",
  "backlog.cjs",
  "base-refresh.cjs",
  "clean-consumer.cjs",
  "completion.cjs",
  "config.cjs",
  "context-pack.cjs",
  "contract-evidence.cjs",
  "direct-review.cjs",
  "kernel.cjs",
  "pilot-summary.cjs",
  "project-state.cjs",
  "provider-runner.cjs",
  "result-state.cjs",
  "resume.cjs",
  "review.cjs",
  "router.cjs",
  "task-state.cjs",
  "uat-server.cjs",
  "verification.cjs",
  "workspace.cjs",
];
const SKILLS = ["backlog.md", "continue.md", "do.md", "project.md", "task.md"];
const ROLES = ["code-reviewer", "executioner", "plan-reviewer", "planner"];
const WRAPPERS = ["do", "do-backlog", "do-continue", "do-project", "do-task"];

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function snapshot(root) {
  if (!fs.existsSync(root)) return {};
  const entries = {};
  const walk = (directory) => {
    for (const entry of fs
      .readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name))) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(root, absolute).split(path.sep).join("/");
      if (entry.isDirectory()) {
        entries[relative] = { type: "directory" };
        walk(absolute);
      } else if (entry.isFile()) {
        entries[relative] = {
          type: "file",
          sha256: sha256(fs.readFileSync(absolute)),
        };
      } else if (entry.isSymbolicLink()) {
        entries[relative] = {
          type: "symlink",
          target: fs.readlinkSync(absolute),
        };
      } else {
        entries[relative] = { type: "other" };
      }
    }
  };
  walk(root);
  return entries;
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function npmEnvironment(root, home, cache) {
  const temporaryDirectory = path.join(root, "tmp");
  fs.mkdirSync(temporaryDirectory, { recursive: true });
  return {
    ...process.env,
    HOME: home,
    TMPDIR: temporaryDirectory,
    npm_config_prefix: path.join(root, "prefix"),
    npm_config_cache: cache,
  };
}

function seedSentinels(home) {
  const sentinels = {
    ".claude/agents/unrelated.md": "unrelated claude agent\n",
    ".codex/agents/unrelated.toml": "unrelated codex agent\n",
    ".codex/skills/unrelated/SKILL.md": "unrelated codex skill\n",
  };
  for (const [relative, content] of Object.entries(sentinels)) {
    const target = path.join(home, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return sentinels;
}

function runInstaller(binary, home, root) {
  const result = spawnSync(binary, [], {
    cwd: path.dirname(path.dirname(binary)),
    encoding: "utf8",
    env: {
      HOME: home,
      PATH: process.env.PATH,
      TMPDIR: path.join(root, "tmp"),
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function hashesBelow(root) {
  return Object.fromEntries(
    Object.entries(snapshot(root))
      .filter(([, value]) => value.type === "file")
      .map(([relative, value]) => [relative, value.sha256]),
  );
}

function assertInstalledImage(home, sentinels, packageDirectory) {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(home, ".do/install-manifest.json"), "utf8"),
  );
  assert.equal(manifest.schema, "do.install-manifest.v1");
  assert.equal(manifest.generation, "vnext");
  assert.equal(manifest.package_version, "1.0.0");

  const expectedInstalled = Object.fromEntries(
    manifest.installed_files.map((entry) => [entry.path, entry.sha256]),
  );
  const managed = {};
  for (const root of [".claude/commands/do", ".codex/skills/do"]) {
    for (const [relative, digest] of Object.entries(
      hashesBelow(path.join(home, root)),
    )) {
      managed[`${root}/${relative}`] = digest;
    }
  }
  for (const relative of manifest.owned_shared_paths) {
    managed[relative] = sha256(fs.readFileSync(path.join(home, relative)));
  }
  assert.deepEqual(managed, expectedInstalled);

  for (const runtime of [".claude/commands/do", ".codex/skills/do"]) {
    assert.deepEqual(
      snapshot(path.join(home, runtime, "scripts/node_modules/js-yaml")),
      snapshot(
        path.join(packageDirectory, "vendor/runtime-dependencies/js-yaml"),
      ),
    );
    assert.deepEqual(
      fs
        .readdirSync(path.join(home, runtime))
        .filter((name) => name.endsWith(".md") && name !== "SKILL.md")
        .sort(),
      SKILLS,
    );
    assert.deepEqual(
      fs
        .readdirSync(path.join(home, runtime, "scripts"))
        .filter((name) => name.endsWith(".cjs"))
        .sort(),
      MODULES,
    );
  }
  assert.deepEqual(
    fs
      .readdirSync(path.join(home, ".claude/agents"))
      .filter((name) => name.startsWith("do-"))
      .sort(),
    ROLES.map((role) => `do-${role}.md`).sort(),
  );
  assert.deepEqual(
    fs
      .readdirSync(path.join(home, ".codex/agents"))
      .filter((name) => name.startsWith("codex-"))
      .sort(),
    ROLES.map((role) => `codex-${role}.toml`).sort(),
  );
  assert.deepEqual(
    fs
      .readdirSync(path.join(home, ".codex/skills"))
      .filter(
        (name) =>
          name.startsWith("do") &&
          fs.existsSync(path.join(home, ".codex/skills", name, "SKILL.md")),
      )
      .sort(),
    WRAPPERS,
  );

  for (const role of ROLES) {
    const claude = fs.readFileSync(
      path.join(home, `.claude/agents/do-${role}.md`),
      "utf8",
    );
    assert.match(
      claude,
      new RegExp(`^---\\nname: do-${role}\\ndescription: .+`, "s"),
    );
    const codex = fs.readFileSync(
      path.join(home, `.codex/agents/codex-${role}.toml`),
      "utf8",
    );
    assert.match(
      codex,
      new RegExp(`^name = "codex-${role}"\\ndescription = ".+"`),
    );
    assert.match(codex, /sandbox_mode = "(?:read-only|workspace-write)"/);
  }
  for (const [relative, content] of Object.entries(sentinels)) {
    assert.equal(fs.readFileSync(path.join(home, relative), "utf8"), content);
  }

  for (const runtime of [".claude/commands/do", ".codex/skills/do"]) {
    const scripts = path.join(home, runtime, "scripts");
    const load = spawnSync(
      process.execPath,
      [
        "-e",
        `require("gray-matter"); for (const file of ${JSON.stringify(
          MODULES,
        )}) require("./" + file);`,
      ],
      {
        cwd: scripts,
        encoding: "utf8",
        env: { HOME: home, PATH: process.env.PATH, NODE_PATH: "" },
      },
    );
    assert.equal(load.status, 0, load.stderr);
  }
}

test("a real tarball is inert as a dependency and installs a fresh home", (t) => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "do-package-install-")),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const packHome = path.join(root, "pack-home");
  const packCache = path.join(root, "pack-cache");
  const packOutput = path.join(root, "pack-output");
  fs.mkdirSync(packHome);
  fs.mkdirSync(packOutput);
  const packed = spawnSync(
    "npm",
    [
      "pack",
      "--json",
      "--ignore-scripts",
      "--pack-destination",
      packOutput,
      "--cache",
      packCache,
    ],
    {
      cwd: ROOT,
      encoding: "utf8",
      env: npmEnvironment(root, packHome, packCache),
    },
  );
  assert.equal(packed.status, 0, packed.stderr);
  const packMetadata = JSON.parse(packed.stdout)[0];
  const tarball = path.join(packOutput, packMetadata.filename);
  const archive = spawnSync("tar", ["-tzf", tarball], { encoding: "utf8" });
  assert.equal(archive.status, 0, archive.stderr);
  const archiveFiles = archive.stdout
    .trim()
    .split("\n")
    .filter((entry) => entry && !entry.endsWith("/"))
    .map((entry) => entry.replace(/^package\//, ""))
    .sort();
  const metadataFiles = packMetadata.files.map((entry) => entry.path).sort();
  assert.deepEqual(archiveFiles, metadataFiles);
  assert.equal(archiveFiles.length, 125);
  assert.equal(
    sha256(Buffer.from(`${archiveFiles.join("\n")}\n`)),
    "d6c228363d52276b0bfb0b12d6f95cc06f6939bd0f03537e7f1f49f6c402c6e3",
  );

  const consumer = path.join(root, "consumer");
  const dependencyHome = path.join(root, "dependency-home");
  const installCache = path.join(root, "install-cache");
  fs.mkdirSync(consumer);
  fs.mkdirSync(dependencyHome);
  seedSentinels(dependencyHome);
  const beforeDependencySelection = snapshot(dependencyHome);
  writeJson(path.join(consumer, "package.json"), {
    name: "do-package-consumer",
    private: true,
  });
  const selected = spawnSync(
    "npm",
    [
      "install",
      tarball,
      "--save-exact",
      "--no-audit",
      "--no-fund",
      "--cache",
      installCache,
    ],
    {
      cwd: consumer,
      encoding: "utf8",
      env: npmEnvironment(root, dependencyHome, installCache),
    },
  );
  assert.equal(selected.status, 0, selected.stderr);
  assert.deepEqual(snapshot(dependencyHome), beforeDependencySelection);

  const binary = path.join(consumer, "node_modules/.bin/do-lang-install");
  const packageDirectory = path.join(consumer, "node_modules/do-lang");
  assert.equal(fs.lstatSync(binary).isSymbolicLink(), true);
  assert.equal(
    fs.existsSync(path.join(packageDirectory, "node_modules")),
    false,
  );
  assert.deepEqual(
    Object.keys(hashesBelow(packageDirectory)).sort(),
    archiveFiles,
  );
  for (const relative of archiveFiles) {
    assert.deepEqual(
      fs.readFileSync(path.join(packageDirectory, relative)),
      fs.readFileSync(path.join(ROOT, relative)),
      relative,
    );
  }

  const freshHome = path.join(root, "fresh-home");
  fs.mkdirSync(freshHome);
  const freshSentinels = seedSentinels(freshHome);
  const freshResult = runInstaller(binary, freshHome, root);
  assert.equal(freshResult.previous_installation, "empty");
  assertInstalledImage(freshHome, freshSentinels, packageDirectory);
});
