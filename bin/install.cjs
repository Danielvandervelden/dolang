#!/usr/bin/env node
"use strict";

const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const INSTALL_MANIFEST_SCHEMA = "do.install-manifest.v1";
const DEFAULT_LOCK_TIMEOUT_MS = 1000;
const ATOMIC_REMOVE_SCRIPT = String.raw`
"use strict";
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const target = process.argv[1];
const expected = JSON.parse(fs.readFileSync(0, "utf8"));
const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const stable = (value) => {
  if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + stable(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
};
const snapshot = (filePath) => {
  let stat;
  try { stat = fs.lstatSync(filePath, { bigint: true }); }
  catch (error) { if (error && error.code === "ENOENT") return null; throw error; }
  if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) return { unsafe: true };
  if (stat.isFile()) {
    const bytes = fs.readFileSync(filePath);
    return { type: "file", identity: {
      dev: stat.dev.toString(), ino: stat.ino.toString(), size: stat.size.toString(),
      mtime_ns: stat.mtimeNs.toString(), sha256: sha256(bytes),
    } };
  }
  const files = {};
  const directories = [];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) throw new Error("unsafe_cleanup_entry");
      if (entry.isDirectory()) { directories.push(path.relative(filePath, absolute).split(path.sep).join("/")); walk(absolute); }
      else files[path.relative(filePath, absolute).split(path.sep).join("/")] = sha256(fs.readFileSync(absolute));
    }
  };
  walk(filePath);
  directories.sort();
  return { type: "directory", identity: { dev: stat.dev.toString(), ino: stat.ino.toString() }, files, directories };
};
try {
  if (stable(snapshot(target)) !== stable(expected)) process.exit(3);
  fs.rmSync(target, { recursive: true, force: false });
} catch (error) {
  process.stderr.write(String(error && (error.code || error.message) || error));
  process.exit(4);
}
`;
const PACKAGE_FILES = Object.freeze([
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
]);
const SOURCE_FILES = Object.freeze(PACKAGE_FILES.filter((relative) => relative !== "vendor/runtime-dependencies"));
const SKILL_FILES = Object.freeze(["backlog.md", "continue.md", "do.md", "project.md", "task.md"]);
const AGENT_FILES = Object.freeze([
  "code-reviewer.md",
  "executioner.md",
  "plan-reviewer.md",
  "planner.md",
]);
const MODULE_FILES = Object.freeze([
  "backlog-store.cjs",
  "backlog.cjs",
  "admin-feedback.cjs",
  "base-refresh.cjs",
  "clean-consumer.cjs",
  "completion.cjs",
  "config.cjs",
  "contract-evidence.cjs",
  "context-pack.cjs",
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
]);
const RUNTIME_DEPENDENCY_VERSIONS = Object.freeze({
  argparse: "1.0.10",
  esprima: "4.0.1",
  "extend-shallow": "2.0.1",
  "gray-matter": "4.0.3",
  "is-extendable": "0.1.1",
  "js-yaml": "3.15.2",
  "kind-of": "6.0.3",
  "section-matter": "1.0.0",
  "sprintf-js": "1.0.3",
  "strip-bom-string": "1.0.0",
});
const EXCLUSIVE_ROOTS = Object.freeze([".claude/commands/do", ".codex/skills/do"]);
const WRAPPERS = Object.freeze([
  {
    name: "do",
    workflow: "do.md",
    description:
      "Token-efficient task execution for Codex. Routes to the installed do workflow.",
  },
  {
    name: "do-backlog",
    workflow: "backlog.md",
    description:
      "Manage the shared worktree-safe do-lang backlog and item lifecycle.",
  },
  {
    name: "do-continue",
    workflow: "continue.md",
    description:
      "Resume active do-lang work in Codex. Routes to the installed continue workflow.",
  },
  {
    name: "do-project",
    workflow: "project.md",
    description:
      "Multi-phase project orchestration for Codex. Routes to the installed project workflow.",
  },
  {
    name: "do-task",
    workflow: "task.md",
    description:
      "Full task workflow for Codex. Routes to the installed task workflow.",
  },
]);

const HELP = `Usage: do-lang-install [options]

Install the packaged vNext runtime for both Claude Code and Codex. Installation
is explicit and noninteractive; npm install and yalc add never deploy runtimes.

Options:
  --lock-timeout-ms <1..30000>  Installer lock wait (default: 1000)
  -h, --help                    Show this help without reading or writing files

The installer accepts only an empty managed installation or a hash-valid install
manifest. It stages a complete image, revalidates source and destination snapshots, then
uses reversible same-filesystem renames. Unknown, modified, unreadable, or
symlinked managed content aborts before mutation. On transaction failure every
applied rename is rolled back. The resulting ownership record is written last to
~/.do/install-manifest.json.
`;

class InstallError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "InstallError";
    this.code = code;
    this.details = details;
  }
}

function hasOwn(value, key) {
  return Boolean(value && Object.prototype.hasOwnProperty.call(value, key));
}

function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function posixPath(value) {
  return value.split(path.sep).join("/");
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function parseBoundedInteger(raw, name, minimum, maximum) {
  if (!/^[0-9]+$/.test(raw || "")) {
    throw new InstallError("USAGE", `${name} must be an integer`, { option: name });
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new InstallError(
      "USAGE",
      `${name} must be between ${minimum} and ${maximum}`,
      { option: name, minimum, maximum },
    );
  }
  return value;
}

function parseArgs(argv) {
  if (argv.length === 1 && ["--help", "-h"].includes(argv[0])) return { help: true };
  const options = {
    lockTimeoutMs: DEFAULT_LOCK_TIMEOUT_MS,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (["--help", "-h"].includes(argument)) {
      throw new InstallError("USAGE", `${argument} must be used alone`);
    }
    if (argument !== "--lock-timeout-ms") {
      throw new InstallError("USAGE", `Unknown option: ${argument}`);
    }
    const value = argv[index + 1];
    if (!value || value.startsWith("--") || value === "-h") {
      throw new InstallError("USAGE", `Missing value for ${argument}`);
    }
    index += 1;
    options.lockTimeoutMs = parseBoundedInteger(value, argument, 1, 30000);
  }
  return options;
}

function lstatOrNull(filePath) {
  try {
    return fs.lstatSync(filePath, { bigint: true });
  } catch (error) {
    if (error && error.code === "ENOENT") return null;
    throw new InstallError(
      "UNREADABLE_PATH",
      `Cannot inspect ${filePath}: ${error.code || error.message}`,
      { path: filePath, cause: error.code || error.message },
    );
  }
}

function assertInside(root, candidate, label) {
  const relative = path.relative(root, candidate);
  if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) return;
  throw new InstallError("UNSAFE_PATH", `${label} escapes ${root}: ${candidate}`, {
    path: candidate,
    root,
  });
}

function assertSafePath(home, candidate, label) {
  assertInside(home, candidate, label);
  const relative = path.relative(home, candidate);
  let current = home;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const stat = lstatOrNull(current);
    if (!stat) return;
    if (stat.isSymbolicLink()) {
      throw new InstallError("SYMLINKED_PATH", `${label} must not use a symlink: ${current}`, {
        path: current,
      });
    }
    if (current !== candidate && !stat.isDirectory()) {
      throw new InstallError("UNSAFE_PATH", `${label} has a non-directory ancestor: ${current}`, {
        path: current,
      });
    }
  }
}

function ensureDirectories(home, directory, createdDirectories) {
  assertInside(home, directory, "installation directory");
  const relative = path.relative(home, directory);
  let current = home;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const stat = lstatOrNull(current);
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new InstallError(
          "SYMLINKED_PATH",
          `Installation directory is not a safe directory: ${current}`,
          { path: current },
        );
      }
      continue;
    }
    fs.mkdirSync(current);
    createdDirectories.push(current);
  }
}

function readRegularFile(filePath, label) {
  const before = lstatOrNull(filePath);
  if (!before || before.isSymbolicLink() || !before.isFile()) {
    throw new InstallError("INVALID_SOURCE", `${label} must be a regular non-symlinked file`, {
      path: filePath,
    });
  }
  let descriptor;
  try {
    descriptor = fs.openSync(filePath, "r");
    const stat = fs.fstatSync(descriptor, { bigint: true });
    const bytes = fs.readFileSync(descriptor);
    if (!stat.isFile()) throw new Error("not_regular");
    return {
      bytes,
      mode: Number(stat.mode & 0o777n),
      identity: {
        dev: stat.dev.toString(),
        ino: stat.ino.toString(),
        size: stat.size.toString(),
        mtime_ns: stat.mtimeNs.toString(),
        sha256: sha256(bytes),
      },
    };
  } catch (error) {
    throw new InstallError(
      "UNREADABLE_PATH",
      `Cannot read ${filePath}: ${error.code || error.message}`,
      { path: filePath, cause: error.code || error.message },
    );
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

function parseJson(bytes, filePath) {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new InstallError("INVALID_JSON", `Invalid JSON: ${filePath}`, { path: filePath });
  }
}

function addSourceFile(sources, filePath, label) {
  if (!sources.has(filePath)) sources.set(filePath, readRegularFile(filePath, label));
  return sources.get(filePath);
}

function walkDependencyPackage(packageDirectory, sources) {
  const files = [];
  const walk = (directory) => {
    const stat = lstatOrNull(directory);
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new InstallError("INVALID_DEPENDENCY", `Unsafe dependency directory: ${directory}`, {
        path: directory,
      });
    }
    let entries;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
    } catch (error) {
      throw new InstallError("UNREADABLE_DEPENDENCY", `Cannot read dependency: ${directory}`, {
        path: directory,
        cause: error.code || error.message,
      });
    }
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw new InstallError("SYMLINKED_DEPENDENCY", `Dependency contains a symlink: ${absolute}`, {
          path: absolute,
        });
      }
      if (entry.isDirectory()) walk(absolute);
      else if (entry.isFile()) {
        if (!/\.(md|markdown)$/i.test(entry.name)) {
          addSourceFile(sources, absolute, "dependency file");
          files.push({ absolute, relative: posixPath(path.relative(packageDirectory, absolute)) });
        }
      } else {
        throw new InstallError("INVALID_DEPENDENCY", `Dependency contains a special file: ${absolute}`, {
          path: absolute,
        });
      }
    }
  };
  walk(packageDirectory);
  return files;
}

function collectDependencies(packageRoot, rootManifest, sources) {
  if (
    !isPlainObject(rootManifest.devDependencies) ||
    rootManifest.devDependencies["gray-matter"] !== "4.0.3" ||
    hasOwn(rootManifest, "dependencies") ||
    hasOwn(rootManifest, "bundledDependencies") ||
    hasOwn(rootManifest, "bundleDependencies")
  ) {
    throw new InstallError(
      "INVALID_PACKAGE",
      "gray-matter must be the exact development source for the curated runtime closure",
    );
  }
  const dependencyRoot = path.join(packageRoot, "vendor/runtime-dependencies");
  const dependencyRootStat = lstatOrNull(dependencyRoot);
  if (!dependencyRootStat || dependencyRootStat.isSymbolicLink() || !dependencyRootStat.isDirectory()) {
    throw new InstallError("MISSING_DEPENDENCY", "Curated runtime dependencies are missing", {
      path: dependencyRoot,
    });
  }
  const pending = ["gray-matter"];
  const byName = new Map();
  while (pending.length > 0) {
    const name = pending.shift();
    if (byName.has(name)) continue;
    const packageDirectory = path.join(dependencyRoot, name);
    const manifestPath = path.join(packageDirectory, "package.json");
    if (!lstatOrNull(manifestPath)) {
      throw new InstallError("MISSING_DEPENDENCY", `Required dependency is missing: ${name}`, {
        dependency: name,
      });
    }
    const realDirectory = fs.realpathSync.native(packageDirectory);
    assertInside(dependencyRoot, realDirectory, `dependency ${name}`);
    if (realDirectory !== packageDirectory) {
      throw new InstallError("SYMLINKED_DEPENDENCY", `Dependency resolves through a symlink: ${name}`, {
        path: packageDirectory,
        resolved_path: realDirectory,
      });
    }
    const manifestSource = addSourceFile(sources, manifestPath, `dependency manifest ${name}`);
    const manifest = parseJson(manifestSource.bytes, manifestPath);
    if (manifest.name !== name) {
      throw new InstallError("INVALID_DEPENDENCY", `Dependency name mismatch for ${name}`, {
        path: manifestPath,
      });
    }
    if (manifest.version !== RUNTIME_DEPENDENCY_VERSIONS[name]) {
      throw new InstallError("INVALID_DEPENDENCY", `Dependency version mismatch for ${name}`, {
        expected: RUNTIME_DEPENDENCY_VERSIONS[name],
        actual: manifest.version,
        path: manifestPath,
      });
    }
    const files = walkDependencyPackage(packageDirectory, sources);
    byName.set(name, { name, files });
    for (const child of Object.keys(manifest.dependencies || {}).sort()) pending.push(child);
  }
  const present = fs
    .readdirSync(dependencyRoot, { withFileTypes: true })
    .map((entry) => {
      if (entry.isSymbolicLink() || !entry.isDirectory()) {
        throw new InstallError("INVALID_DEPENDENCY", `Unexpected curated dependency entry: ${entry.name}`);
      }
      return entry.name;
    })
    .sort();
  const expected = Object.keys(RUNTIME_DEPENDENCY_VERSIONS).sort();
  if (stableJson(present) !== stableJson(expected)) {
    throw new InstallError("INVALID_DEPENDENCY", "Curated dependency closure is not exact", {
      expected,
      present,
    });
  }
  return [...byName.values()].sort((left, right) => left.name.localeCompare(right.name));
}

function collectPackage(packageRoot) {
  const canonicalRoot = fs.realpathSync.native(packageRoot);
  if (canonicalRoot !== packageRoot) {
    throw new InstallError("SYMLINKED_PACKAGE", `Package root must be physical: ${packageRoot}`);
  }
  const sources = new Map();
  const packageJsonPath = path.join(packageRoot, "package.json");
  const packageJsonSource = addSourceFile(sources, packageJsonPath, "package manifest");
  const manifest = parseJson(packageJsonSource.bytes, packageJsonPath);
  if (stableJson(manifest.files) !== stableJson(PACKAGE_FILES)) {
    throw new InstallError("INVALID_PACKAGE_ALLOWLIST", "package.json files allowlist is not exact");
  }
  if (isPlainObject(manifest.scripts) && hasOwn(manifest.scripts, "postinstall")) {
    throw new InstallError("INVALID_PACKAGE", "postinstall deployment is forbidden");
  }
  for (const relative of SOURCE_FILES) {
    const absolute = path.resolve(packageRoot, relative);
    assertInside(packageRoot, absolute, "package source");
    assertSafePath(packageRoot, absolute, `package source ${relative}`);
    addSourceFile(sources, absolute, `package source ${relative}`);
  }
  const dependencies = collectDependencies(packageRoot, manifest, sources);
  return { manifest, dependencies, sources };
}

function revalidateSources(sources) {
  for (const [filePath, expected] of sources) {
    const actual = readRegularFile(filePath, "package source");
    if (stableJson(actual.identity) !== stableJson(expected.identity)) {
      throw new InstallError("STALE_SOURCE_SNAPSHOT", `Package source changed: ${filePath}`, {
        path: filePath,
      });
    }
  }
}

function writeImageFile(root, relative, source) {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, source.bytes, { mode: source.mode });
}

function parseAgentFrontmatter(content, expectedName) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) throw new InstallError("INVALID_AGENT", `Agent has no frontmatter: ${expectedName}`);
  const read = (key) => {
    const found = match[1].match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
    if (!found) throw new InstallError("INVALID_AGENT", `Agent is missing ${key}: ${expectedName}`);
    const raw = found[1].trim();
    if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
      return raw.slice(1, -1);
    }
    return raw;
  };
  const name = read("name");
  if (name !== expectedName) {
    throw new InstallError("INVALID_AGENT", `Agent name mismatch: ${name} != ${expectedName}`);
  }
  return {
    name,
    description: read("description"),
    permissionMode: read("permissionMode"),
    body: match[2],
  };
}

function renderCodexAgent(content, role) {
  const agent = parseAgentFrontmatter(content, `codex-${role}`);
  if (!["plan", "acceptEdits"].includes(agent.permissionMode)) {
    throw new InstallError("INVALID_AGENT", `Unsupported permissionMode: ${agent.permissionMode}`);
  }
  if (agent.body.includes("'''")) {
    throw new InstallError("INVALID_AGENT", `Agent body cannot be represented safely: ${agent.name}`);
  }
  const sandbox = agent.permissionMode === "plan" ? "read-only" : "workspace-write";
  return Buffer.from(
    [
      `name = ${JSON.stringify(agent.name)}`,
      `description = ${JSON.stringify(agent.description)}`,
      `sandbox_mode = ${JSON.stringify(sandbox)}`,
      "developer_instructions = '''",
      agent.body.replace(/\s+$/, ""),
      "'''",
      "",
    ].join("\n"),
  );
}

function renderWrapper(wrapper) {
  return Buffer.from(
    [
      "---",
      `name: ${wrapper.name}`,
      `description: ${wrapper.description}`,
      "---",
      "",
      `# $${wrapper.name}`,
      "",
      `Load and follow the workflow file at \`~/.codex/skills/do/${wrapper.workflow}\`.`,
      "",
      "This wrapper registers the do-lang entry point while the workflow remains in the canonical shared runtime tree.",
      "",
    ].join("\n"),
  );
}

function stagePath(parent, basename, kind, token) {
  return path.join(parent, `.${basename}.do-install-${kind}-${token}`);
}

function basicIdentity(stat) {
  return { dev: stat.dev.toString(), ino: stat.ino.toString() };
}

function assertSlotAbsent(filePath) {
  if (lstatOrNull(filePath)) {
    throw new InstallError("STALE_TRANSACTION_SLOT", `Transaction slot already exists: ${filePath}`, {
      path: filePath,
    });
  }
}

function createStageFile(filePath, bytes, mode, stages) {
  let descriptor;
  try {
    descriptor = fs.openSync(filePath, "wx", mode);
    const identity = basicIdentity(fs.fstatSync(descriptor, { bigint: true }));
    stages.push({ path: filePath, identity });
    fs.writeFileSync(descriptor, bytes);
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

function treeFileHashes(root) {
  const result = {};
  const walk = (directory) => {
    const entries = fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw new InstallError("SYMLINKED_PATH", `Managed tree contains a symlink: ${absolute}`);
      }
      if (entry.isDirectory()) walk(absolute);
      else if (entry.isFile()) {
        result[posixPath(path.relative(root, absolute))] = sha256(fs.readFileSync(absolute));
      } else {
        throw new InstallError("UNSAFE_PATH", `Managed tree contains a special file: ${absolute}`);
      }
    }
  };
  const stat = lstatOrNull(root);
  if (!stat) return result;
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new InstallError("SYMLINKED_PATH", `Managed root is not a safe directory: ${root}`);
  }
  walk(root);
  return result;
}

function treeDirectories(root) {
  const result = [];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw new InstallError("SYMLINKED_PATH", `Managed tree contains a symlink: ${absolute}`);
      }
      if (entry.isDirectory()) {
        result.push(posixPath(path.relative(root, absolute)));
        walk(absolute);
      } else if (!entry.isFile()) {
        throw new InstallError("UNSAFE_PATH", `Managed tree contains a special file: ${absolute}`);
      }
    }
  };
  const stat = lstatOrNull(root);
  if (!stat) return result;
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new InstallError("SYMLINKED_PATH", `Managed root is not a safe directory: ${root}`);
  }
  walk(root);
  return result.sort();
}

function expectedDirectories(files) {
  const directories = new Set();
  for (const relative of Object.keys(files)) {
    let parent = path.posix.dirname(relative);
    while (parent !== ".") {
      directories.add(parent);
      parent = path.posix.dirname(parent);
    }
  }
  return [...directories].sort();
}

function stageImage(home, packageRoot, packageData, token, createdDirectories, staged, hooks) {
  const { expandTemplate } = require(path.join(packageRoot, "bin/expand-templates.cjs"));
  const { roots } = staged;
  const shared = new Map();
  const { stages } = staged;
  let stageCount = 0;
  const recordStage = (stage, kind, identity) => {
    stages.push({ path: stage, identity });
    stageCount += 1;
    if (hooks && typeof hooks.afterStageCreated === "function") {
      hooks.afterStageCreated(stageCount, { path: stage, kind });
    }
  };
  for (const relativeRoot of EXCLUSIVE_ROOTS) {
    const live = path.join(home, relativeRoot);
    ensureDirectories(home, path.dirname(live), createdDirectories);
    const stage = stagePath(path.dirname(live), path.basename(live), "stage", token);
    const backup = stagePath(path.dirname(live), path.basename(live), "backup", token);
    assertSlotAbsent(stage);
    assertSlotAbsent(backup);
    fs.mkdirSync(stage);
    recordStage(stage, "root", basicIdentity(lstatOrNull(stage)));
    roots.set(relativeRoot, { live, stage, backup, files: new Map() });
  }

  const claudeRoot = roots.get(".claude/commands/do");
  const codexRoot = roots.get(".codex/skills/do");
  for (const file of SKILL_FILES) {
    const source = packageData.sources.get(path.join(packageRoot, "skills", file));
    const template = source.bytes.toString("utf8");
    const claude = Buffer.from(expandTemplate(template, "claude"));
    const codex = Buffer.from(expandTemplate(template, "codex"));
    writeImageFile(claudeRoot.stage, file, { bytes: claude, mode: source.mode });
    writeImageFile(codexRoot.stage, file, { bytes: codex, mode: source.mode });
  }
  for (const file of MODULE_FILES) {
    const source = packageData.sources.get(path.join(packageRoot, "skills/scripts", file));
    writeImageFile(claudeRoot.stage, path.join("scripts", file), source);
    writeImageFile(codexRoot.stage, path.join("scripts", file), source);
  }
  for (const dependency of packageData.dependencies) {
    for (const file of dependency.files) {
      const source = packageData.sources.get(file.absolute);
      const relative = path.join("scripts/node_modules", dependency.name, file.relative);
      writeImageFile(claudeRoot.stage, relative, source);
      writeImageFile(codexRoot.stage, relative, source);
    }
  }
  writeImageFile(codexRoot.stage, "SKILL.md", {
    bytes: renderWrapper(WRAPPERS[0]),
    mode: 0o644,
  });

  for (const agentFile of AGENT_FILES) {
    const role = path.basename(agentFile, ".md");
    const source = packageData.sources.get(path.join(packageRoot, "agents", agentFile));
    const template = source.bytes.toString("utf8");
    shared.set(
      `.claude/agents/do-${agentFile}`,
      Buffer.from(expandTemplate(template, "claude")),
    );
    shared.set(
      `.codex/agents/codex-${role}.toml`,
      renderCodexAgent(expandTemplate(template, "codex"), role),
    );
  }
  for (const wrapper of WRAPPERS.slice(1)) {
    shared.set(`.codex/skills/${wrapper.name}/SKILL.md`, renderWrapper(wrapper));
  }

  const sharedStages = new Map();
  for (const [relative, bytes] of [...shared].sort(([left], [right]) => left.localeCompare(right))) {
    const live = path.join(home, relative);
    ensureDirectories(home, path.dirname(live), createdDirectories);
    const stage = stagePath(path.dirname(live), path.basename(live), "stage", token);
    const backup = stagePath(path.dirname(live), path.basename(live), "backup", token);
    assertSlotAbsent(stage);
    assertSlotAbsent(backup);
    createStageFile(stage, bytes, 0o644, stages);
    stageCount += 1;
    if (hooks && typeof hooks.afterStageCreated === "function") {
      hooks.afterStageCreated(stageCount, { path: stage, kind: "shared" });
    }
    sharedStages.set(relative, { live, stage, backup, bytes });
  }

  for (const root of roots.values()) {
    root.files = treeFileHashes(root.stage);
    root.snapshot = snapshotPath(root.stage);
  }
  for (const item of sharedStages.values()) item.snapshot = snapshotPath(item.stage);
  staged.shared = sharedStages;
  return staged;
}

function unownedContent(filePath, reason) {
  return new InstallError("UNOWNED_CONTENT", `${reason}: ${filePath}`, { path: filePath });
}

function assertExpectedTree(root, expected, reason) {
  const actual = treeFileHashes(root);
  const actualDirectories = treeDirectories(root);
  const directories = expectedDirectories(expected);
  const mismatch =
    Object.keys(actual).find((file) => actual[file] !== expected[file]) ??
    Object.keys(expected).find((file) => !hasOwn(actual, file)) ??
    actualDirectories.find((dir) => !directories.includes(dir)) ??
    directories.find((dir) => !actualDirectories.includes(dir));
  if (mismatch) throw unownedContent(path.join(root, mismatch), reason);
}

function assertExpectedFile(filePath, digest) {
  const source = readRegularFile(filePath, "managed destination");
  if (source.identity.sha256 !== digest) {
    throw new InstallError("MODIFIED_CONTENT", `Managed file was modified: ${filePath}`, {
      path: filePath,
    });
  }
}

function validateCurrentManifest(value, home, allowedShared) {
  const keys = Object.keys(value || {}).sort();
  const expectedKeys = [
    "generation",
    "installed_files",
    "owned_shared_paths",
    "package_version",
    "schema",
  ].sort();
  if (
    !isPlainObject(value) ||
    stableJson(keys) !== stableJson(expectedKeys) ||
    value.schema !== INSTALL_MANIFEST_SCHEMA ||
    value.generation !== "vnext" ||
    typeof value.package_version !== "string" ||
    value.package_version.length === 0 ||
    !Array.isArray(value.installed_files) ||
    !Array.isArray(value.owned_shared_paths)
  ) {
    throw new InstallError("INVALID_INSTALL_MANIFEST", "Invalid vNext install manifest schema");
  }
  const installed = new Map();
  for (const entry of value.installed_files) {
    if (
      !isPlainObject(entry) ||
      stableJson(Object.keys(entry).sort()) !== stableJson(["path", "sha256"]) ||
      typeof entry.path !== "string" ||
      !/^[a-f0-9]{64}$/.test(entry.sha256) ||
      installed.has(entry.path)
    ) {
      throw new InstallError("INVALID_INSTALL_MANIFEST", "Invalid installed_files entry");
    }
    const absolute = path.resolve(home, entry.path);
    if (posixPath(path.relative(home, absolute)) !== entry.path) {
      throw new InstallError("INVALID_INSTALL_MANIFEST", `Unsafe installed path: ${entry.path}`);
    }
    const exclusive = EXCLUSIVE_ROOTS.some((root) => entry.path.startsWith(`${root}/`));
    if (!exclusive && !allowedShared.has(entry.path)) {
      throw new InstallError("INVALID_INSTALL_MANIFEST", `Unrecognized shared path: ${entry.path}`);
    }
    installed.set(entry.path, entry.sha256);
  }
  const ordered = [...installed.keys()].sort((left, right) => left.localeCompare(right));
  if (stableJson(value.installed_files.map((entry) => entry.path)) !== stableJson(ordered)) {
    throw new InstallError("INVALID_INSTALL_MANIFEST", "installed_files must be sorted");
  }
  const owned = [...value.owned_shared_paths];
  if (
    owned.some((entry) => typeof entry !== "string" || !allowedShared.has(entry)) ||
    stableJson(owned) !== stableJson([...new Set(owned)].sort())
  ) {
    throw new InstallError("INVALID_INSTALL_MANIFEST", "owned_shared_paths is invalid");
  }
  const derivedOwned = ordered.filter(
    (entry) => !EXCLUSIVE_ROOTS.some((root) => entry.startsWith(`${root}/`)),
  );
  if (stableJson(owned) !== stableJson(derivedOwned)) {
    throw new InstallError("INVALID_INSTALL_MANIFEST", "Shared ownership does not match inventory");
  }
  for (const root of EXCLUSIVE_ROOTS) {
    const expected = {};
    for (const [relative, digest] of installed) {
      if (relative.startsWith(`${root}/`)) expected[relative.slice(root.length + 1)] = digest;
    }
    assertExpectedTree(path.join(home, root), expected, "Current tree does not match its ownership manifest");
  }
  for (const relative of owned) assertExpectedFile(path.join(home, relative), installed.get(relative));
  return { installed, ownedShared: new Set(owned) };
}

function classifyInstallation(home, staged) {
  const manifestPath = path.join(home, ".do/install-manifest.json");
  const allowedShared = new Set(staged.shared.keys());
  for (const root of EXCLUSIVE_ROOTS) assertSafePath(home, path.join(home, root), root);
  for (const relative of allowedShared) assertSafePath(home, path.join(home, relative), relative);
  assertSafePath(home, manifestPath, "install manifest");
  const hasManifest = lstatOrNull(manifestPath);
  let priorOwnedShared = new Set();
  const missingManifest = "Managed content exists without an ownership manifest";
  if (hasManifest) {
    const manifestSource = readRegularFile(manifestPath, "install manifest");
    const current = validateCurrentManifest(
      parseJson(manifestSource.bytes, manifestPath),
      home,
      allowedShared,
    );
    priorOwnedShared = current.ownedShared;
  } else {
    for (const root of EXCLUSIVE_ROOTS) {
      assertExpectedTree(path.join(home, root), {}, missingManifest);
    }
  }
  for (const relative of allowedShared) {
    const filePath = path.join(home, relative);
    if (!priorOwnedShared.has(relative) && lstatOrNull(filePath)) {
      throw unownedContent(filePath, hasManifest ? "Unowned managed path exists" : missingManifest);
    }
  }
  return { kind: hasManifest ? "vnext" : "empty", manifestPath, priorOwnedShared };
}

function snapshotPath(filePath) {
  const stat = lstatOrNull(filePath);
  if (!stat) return null;
  if (stat.isSymbolicLink()) {
    throw new InstallError("SYMLINKED_PATH", `Cannot snapshot symlink: ${filePath}`, { path: filePath });
  }
  if (stat.isFile()) {
    return { type: "file", identity: readRegularFile(filePath, "destination").identity };
  }
  if (!stat.isDirectory()) {
    throw new InstallError("UNSAFE_PATH", `Cannot snapshot special file: ${filePath}`, { path: filePath });
  }
  return {
    type: "directory",
    identity: { dev: stat.dev.toString(), ino: stat.ino.toString() },
    files: treeFileHashes(filePath),
    directories: treeDirectories(filePath),
  };
}

function assertSnapshot(filePath, expected, code, label) {
  const actual = snapshotPath(filePath);
  if (stableJson(actual) !== stableJson(expected)) {
    throw new InstallError(code, `${label} changed: ${filePath}`, { path: filePath });
  }
}

function expectedSnapshotMatches(actual, expected) {
  if (!expected || !actual) return actual === expected;
  if (expected.identity_only) {
    return (
      actual.identity?.dev === expected.identity.dev && actual.identity?.ino === expected.identity.ino
    );
  }
  return stableJson(actual) === stableJson(expected);
}

function assertExpectedSnapshot(filePath, expected, code, label) {
  const actual = snapshotPath(filePath);
  if (!expectedSnapshotMatches(actual, expected)) {
    throw new InstallError(code, `${label} changed: ${filePath}`, { path: filePath });
  }
}

function snapshotMatches(filePath, expected) {
  try {
    return expectedSnapshotMatches(snapshotPath(filePath), expected);
  } catch {
    return false;
  }
}

function atomicRenameNoReplace(from, to, expected, label, hooks, phase) {
  assertExpectedSnapshot(from, expected, "STALE_TRANSACTION_SLOT", label);
  assertSlotAbsent(to);
  if (process.platform === "win32") {
    throw new InstallError(
      "UNSUPPORTED_PLATFORM",
      "Identity-safe no-clobber rename is unavailable on Windows",
    );
  }
  const runMove = (source, destination) => {
    const moved = spawnSync("/bin/mv", ["-n", source, destination], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (moved.error || moved.status !== 0) {
      throw new InstallError("RENAME_FAILED", `Could not move ${source} to ${destination}`, {
        from: source,
        to: destination,
        cause: moved.error?.code || moved.stderr?.trim() || `exit_${moved.status}`,
      });
    }
  };
  const holder = fs.mkdtempSync(path.join(path.dirname(to), ".do-install-move-"));
  const pinned = path.join(holder, path.basename(to));
  try {
    runMove(from, pinned);
    if (!snapshotMatches(pinned, expected) || lstatOrNull(from)) {
      if (!lstatOrNull(from) && lstatOrNull(pinned)) runMove(pinned, from);
      throw new InstallError(
        "STALE_TRANSACTION_SLOT",
        `${label} changed while its identity was pinned: ${from}`,
        { path: from },
      );
    }
    if (hooks && typeof hooks.beforeRenameOperation === "function") {
      hooks.beforeRenameOperation({ from: pinned, originalFrom: from, to, label, phase });
    }
    runMove(pinned, path.dirname(to));
    if (snapshotMatches(to, expected) && !lstatOrNull(pinned)) return;

    if (!lstatOrNull(pinned) && lstatOrNull(to)) runMove(to, pinned);
    if (snapshotMatches(pinned, expected) && !lstatOrNull(from)) runMove(pinned, from);
    if (lstatOrNull(to)) {
      throw new InstallError("STALE_TRANSACTION_SLOT", `Transaction slot already exists: ${to}`, {
        path: to,
      });
    }
    throw new InstallError(
      "STALE_TRANSACTION_SLOT",
      `${label} changed at the rename boundary: ${from}`,
      { path: from },
    );
  } finally {
    try {
      fs.rmdirSync(holder);
    } catch {
      // A non-empty holder contains an uncertain object and must be retained.
    }
  }
}

function removeExpectedPath(filePath, expected, hooks, phase, beforeRemove) {
  const cleanupPath = stagePath(
    path.dirname(filePath),
    path.basename(filePath),
    "remove",
    crypto.randomBytes(8).toString("hex"),
  );
  atomicRenameNoReplace(filePath, cleanupPath, expected, "Cleanup source", hooks, `${phase}-detach`);
  const removalSnapshot = snapshotPath(cleanupPath);
  if (beforeRemove) beforeRemove({ path: filePath, cleanupPath });
  if (hooks && typeof hooks.beforeRemoveOperation === "function") {
    hooks.beforeRemoveOperation({ path: cleanupPath, originalPath: filePath, phase });
  }
  const removed = spawnSync(process.execPath, ["-e", ATOMIC_REMOVE_SCRIPT, cleanupPath], {
    input: JSON.stringify(removalSnapshot),
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (!removed.error && removed.status === 0) return;
  if (removed.status === 3) {
    throw new InstallError(
      "STALE_TRANSACTION_SLOT",
      `Cleanup path changed at the removal boundary: ${cleanupPath}`,
      { path: cleanupPath, original_path: filePath },
    );
  }
  throw new InstallError("CLEANUP_FAILED", `Could not remove validated cleanup path: ${cleanupPath}`, {
    path: cleanupPath,
    cause: removed.error?.code || removed.stderr?.trim() || `exit_${removed.status}`,
  });
}

function captureDestinations(home, staged, classification) {
  const paths = new Set([
    ...EXCLUSIVE_ROOTS.map((root) => path.join(home, root)),
    classification.manifestPath,
  ]);
  for (const relative of staged.shared.keys()) {
    paths.add(path.join(home, relative));
  }
  return new Map([...paths].sort().map((filePath) => [filePath, snapshotPath(filePath)]));
}

function revalidateDestinations(home, snapshots) {
  for (const [filePath, expected] of snapshots) {
    assertSafePath(home, filePath, "managed destination");
    assertSnapshot(filePath, expected, "STALE_DESTINATION_SNAPSHOT", "Destination");
  }
}

function buildInstallManifest(packageVersion, staged) {
  const installed = [];
  for (const [rootRelative, root] of staged.roots) {
    for (const [relative, digest] of Object.entries(root.files)) {
      installed.push({ path: `${rootRelative}/${relative}`, sha256: digest });
    }
  }
  for (const [relative, item] of staged.shared) {
    installed.push({ path: relative, sha256: sha256(item.bytes) });
  }
  installed.sort((left, right) => left.path.localeCompare(right.path));
  return {
    schema: INSTALL_MANIFEST_SCHEMA,
    generation: "vnext",
    package_version: packageVersion,
    installed_files: installed,
    owned_shared_paths: [...staged.shared.keys()].sort(),
  };
}

function acquireInstallerLock(home, timeoutMs, createdDirectories) {
  const doDirectory = path.join(home, ".do");
  ensureDirectories(home, doDirectory, createdDirectories);
  const lockPath = path.join(doDirectory, "install.lock");
  const token = crypto.randomBytes(16).toString("hex");
  const deadline = Date.now() + timeoutMs;
  while (true) {
    let descriptor;
    try {
      descriptor = fs.openSync(lockPath, "wx", 0o600);
      fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid, token }));
      const stat = fs.fstatSync(descriptor, { bigint: true });
      fs.closeSync(descriptor);
      return {
        path: lockPath,
        identity: { dev: stat.dev.toString(), ino: stat.ino.toString(), token },
      };
    } catch (error) {
      if (descriptor !== undefined) fs.closeSync(descriptor);
      if (!error || error.code !== "EEXIST") throw error;
      if (Date.now() >= deadline) {
        throw new InstallError("INSTALL_LOCKED", `Installer lock is held: ${lockPath}`, {
          path: lockPath,
        });
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

function installerLockOwned(lock) {
  if (!lock) return false;
  try {
    const current = readRegularFile(lock.path, "installer lock");
    const value = JSON.parse(current.bytes.toString("utf8"));
    return (
      current.identity.dev === lock.identity.dev &&
      current.identity.ino === lock.identity.ino &&
      value.token === lock.identity.token
    );
  } catch {
    return false;
  }
}

function assertInstallerLockOwned(lock) {
  if (!installerLockOwned(lock)) {
    throw new InstallError(
      "INSTALL_LOCK_OWNERSHIP_LOST",
      `Installer lock ownership changed: ${lock.path}`,
      { path: lock.path },
    );
  }
}

function releaseInstallerLock(lock, hooks) {
  if (!lock || !installerLockOwned(lock)) return false;
  const snapshot = snapshotPath(lock.path);
  removeExpectedPath(lock.path, snapshot, hooks, "installer-lock");
  return true;
}

function cleanupStages(stages, hooks) {
  const failures = [];
  for (const stage of stages) {
    const current = lstatOrNull(stage.path);
    if (current && stableJson(basicIdentity(current)) === stableJson(stage.identity)) {
      try {
        removeExpectedPath(
          stage.path,
          { identity_only: true, identity: stage.identity },
          hooks,
          "partial-stage",
        );
      } catch (error) {
        failures.push({ path: stage.path, cause: error.code || error.message });
      }
    }
  }
  if (failures.length > 0) {
    throw new InstallError("CLEANUP_FAILED", "One or more validated stage paths could not be removed", {
      failures,
    });
  }
}

function cleanupEmptyDirectories(directories) {
  for (const directory of [...directories].reverse()) {
    try {
      if (fs.readdirSync(directory).length === 0) fs.rmdirSync(directory);
    } catch {
      // Non-empty or concurrently changed shared parents are intentionally retained.
    }
  }
}

function stageManifest(classification, manifestBytes, token, staged) {
  const live = classification.manifestPath;
  const stage = stagePath(path.dirname(live), path.basename(live), "stage", token);
  const backup = stagePath(path.dirname(live), path.basename(live), "backup", token);
  assertSlotAbsent(stage);
  assertSlotAbsent(backup);
  createStageFile(stage, manifestBytes, 0o600, staged.stages);
  return { live, stage, backup, bytes: manifestBytes, snapshot: snapshotPath(stage) };
}

function preflightBackupSlots(home, staged, classification, manifestItem, token) {
  for (const root of staged.roots.values()) assertSlotAbsent(root.backup);
  for (const item of staged.shared.values()) assertSlotAbsent(item.backup);
  assertSlotAbsent(manifestItem.backup);
  for (const relative of classification.priorOwnedShared) {
    if (staged.shared.has(relative)) continue;
    const live = path.join(home, relative);
    assertSlotAbsent(stagePath(path.dirname(live), path.basename(live), "backup", token));
  }
}

function commitTransaction(
  home,
  staged,
  classification,
  manifestItem,
  token,
  destinationSnapshots,
  beforeMutation,
  hooks,
) {
  const manifestLive = manifestItem.live;

  const applied = [];
  const backups = [];
  const discards = [];
  let rolledBack = false;
  const rename = (from, to, expected, label) => {
    beforeMutation({ from, to, label });
    atomicRenameNoReplace(from, to, expected, label, hooks, "forward");
    applied.push({ from, to, expected });
    if (hooks && typeof hooks.afterRename === "function") {
      hooks.afterRename(applied.length, { from, to });
    }
  };
  const rollback = (originalError) => {
    if (rolledBack) return;
    const rollbackErrors = [];
    for (const operation of [...applied].reverse()) {
      try {
        atomicRenameNoReplace(
          operation.to,
          operation.from,
          operation.expected,
          "Rollback source",
          hooks,
          "rollback",
        );
      } catch (rollbackError) {
        rollbackErrors.push({
          from: operation.to,
          to: operation.from,
          cause: rollbackError.code || rollbackError.message,
        });
      }
    }
    rolledBack = true;
    if (rollbackErrors.length > 0) {
      throw new InstallError("ROLLBACK_FAILED", "Transaction failed and rollback was incomplete", {
        original_error: originalError?.code || originalError?.message || "finalization_failed",
        rollback_errors: rollbackErrors,
      });
    }
  };
  const moveLiveToBackup = (live, backup) => {
    const expected = destinationSnapshots.get(live);
    assertSnapshot(live, expected, "STALE_DESTINATION_SNAPSHOT", "Destination");
    if (expected) {
      rename(live, backup, expected, "Backup source");
      backups.push({
        path: backup,
        snapshot: expected,
        discard: stagePath(path.dirname(live), path.basename(live), "discard", token),
      });
    }
  };
  const installStage = (item) => {
    assertSlotAbsent(item.live);
    rename(item.stage, item.live, item.snapshot, "Staging slot");
  };
  try {
    for (const root of staged.roots.values()) {
      moveLiveToBackup(root.live, root.backup);
      installStage(root);
    }
    const priorShared = new Set([...classification.priorOwnedShared, ...staged.shared.keys()]);
    for (const relative of [...priorShared].sort()) {
      const live = path.join(home, relative);
      const desired = staged.shared.get(relative);
      const backup = desired
        ? desired.backup
        : stagePath(path.dirname(live), path.basename(live), "backup", token);
      moveLiveToBackup(live, backup);
      if (desired) installStage(desired);
    }
    moveLiveToBackup(manifestLive, manifestItem.backup);
    installStage(manifestItem);

    for (const [relativeRoot, root] of staged.roots) {
      assertExpectedTree(root.live, root.files, `Installed ${relativeRoot} does not match its ownership manifest`);
    }
    for (const [relative, item] of staged.shared) {
      assertExpectedFile(path.join(home, relative), sha256(item.bytes));
    }
    for (const relative of classification.priorOwnedShared) {
      if (!staged.shared.has(relative) && lstatOrNull(path.join(home, relative))) {
        throw new InstallError("TRANSACTION_VALIDATION_FAILED", `Retired path remains: ${relative}`);
      }
    }
    if (!fs.readFileSync(manifestLive).equals(manifestItem.bytes)) {
      throw new InstallError("TRANSACTION_VALIDATION_FAILED", "Published manifest differs from stage");
    }
  } catch (error) {
    rollback(error);
    throw error;
  }
  return {
    prepareBackupCleanup() {
      if (hooks && typeof hooks.beforeBackupCleanup === "function") {
        hooks.beforeBackupCleanup({ backups: backups.map((backup) => backup.path) });
      }
      try {
        for (const backup of backups) {
          rename(backup.path, backup.discard, backup.snapshot, "Backup slot");
          discards.push({ path: backup.discard, snapshot: backup.snapshot });
        }
      } catch (error) {
        rollback(error);
        throw error;
      }
    },
    rollback,
    commit() {
      applied.length = 0;
      backups.length = 0;
      rolledBack = true;
    },
    cleanupDiscards() {
      const warnings = [];
      try {
        if (hooks && typeof hooks.beforeDiscardCleanup === "function") {
          hooks.beforeDiscardCleanup({ discards: discards.map((discard) => discard.path) });
        }
        for (const discard of discards) {
          try {
            removeExpectedPath(
              discard.path,
              discard.snapshot,
              hooks,
              "discard",
              hooks && typeof hooks.beforeDiscardRemoval === "function"
                ? (details) => hooks.beforeDiscardRemoval(details)
                : null,
            );
          } catch (error) {
            warnings.push({
              code: error.code || "CLEANUP_FAILED",
              path: discard.path,
              message: error.message,
            });
          }
        }
      } catch (error) {
        warnings.push({
          code: error.code || "CLEANUP_FAILED",
          message: error.message,
        });
      }
      return warnings;
    },
  };
}

function install(options, overrides = {}) {
  const packageRoot = path.resolve(overrides.packageRoot || path.join(__dirname, ".."));
  const requestedHome = path.resolve(overrides.homeDir || os.homedir());
  const homeStat = lstatOrNull(requestedHome);
  if (!homeStat || homeStat.isSymbolicLink() || !homeStat.isDirectory()) {
    throw new InstallError("INVALID_HOME", `Home must be a regular directory: ${requestedHome}`);
  }
  const home = fs.realpathSync.native(requestedHome);
  const createdDirectories = [];
  let installerLock;
  const staged = { roots: new Map(), shared: new Map(), stages: [] };
  let transaction;
  let result;
  let failure;
  const warnings = [];
  try {
    installerLock = acquireInstallerLock(home, options.lockTimeoutMs, createdDirectories);
    const packageData = collectPackage(packageRoot);
    const token = crypto.randomBytes(8).toString("hex");
    stageImage(
      home,
      packageRoot,
      packageData,
      token,
      createdDirectories,
      staged,
      overrides.hooks,
    );
    const destinationSnapshots = captureDestinations(home, staged, {
      manifestPath: path.join(home, ".do/install-manifest.json"),
    });
    const classification = classifyInstallation(home, staged);
    const manifest = buildInstallManifest(packageData.manifest.version, staged);
    const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
    const manifestItem = stageManifest(classification, manifestBytes, token, staged);
    preflightBackupSlots(home, staged, classification, manifestItem, token);

    if (overrides.hooks && typeof overrides.hooks.beforeRevalidate === "function") {
      overrides.hooks.beforeRevalidate({ home, packageRoot, classification, staged });
    }

    let validationCount = 0;
    const validateStage = (item, label) => {
      assertSnapshot(item.stage, item.snapshot, "STALE_TRANSACTION_SLOT", label);
      validationCount += 1;
      if (overrides.hooks && typeof overrides.hooks.afterStagedValidation === "function") {
        overrides.hooks.afterStagedValidation(validationCount, { path: item.stage, label });
      }
    };
    for (const root of staged.roots.values()) validateStage(root, "Staged root");
    for (const item of staged.shared.values()) validateStage(item, "Staged shared file");
    validateStage(manifestItem, "Staged manifest");

    revalidateSources(packageData.sources);
    revalidateDestinations(home, destinationSnapshots);
    preflightBackupSlots(home, staged, classification, manifestItem, token);

    const beforeMutation = (operation) => {
      assertInstallerLockOwned(installerLock);
      if (overrides.hooks && typeof overrides.hooks.beforeMutation === "function") {
        overrides.hooks.beforeMutation(operation);
      }
    };
    transaction = commitTransaction(
      home,
      staged,
      classification,
      manifestItem,
      token,
      destinationSnapshots,
      beforeMutation,
      overrides.hooks,
    );
    transaction.prepareBackupCleanup();
    if (overrides.hooks && typeof overrides.hooks.beforeLockRelease === "function") {
      overrides.hooks.beforeLockRelease({ home, installerLock });
    }

    const activeInstallerLock = installerLock;
    if (!releaseInstallerLock(activeInstallerLock, overrides.hooks)) {
      throw new InstallError("LOCK_RELEASE_FAILED", "Installer lock release was unsafe", {
        path: activeInstallerLock.path,
      });
    }
    installerLock = null;

    transaction.commit();
    const committedTransaction = transaction;
    transaction = null;

    warnings.push(...committedTransaction.cleanupDiscards());
    staged.stages.length = 0;
    result = { ok: true, installation: classification.kind, manifest, home, warnings };
  } catch (error) {
    failure = error;
    if (transaction) {
      try {
        transaction.rollback(error);
      } catch (rollbackError) {
        failure = rollbackError;
      }
    }
  }

  try {
    cleanupStages(staged.stages || [], overrides.hooks);
  } catch (error) {
    failure ||= error;
  }
  if (installerLock) {
    try {
      if (!releaseInstallerLock(installerLock, overrides.hooks) && !failure) {
        failure = new InstallError("LOCK_RELEASE_FAILED", "Installer lock release was unsafe", {
          path: installerLock.path,
        });
      }
    } catch (error) {
      failure ||= error;
    }
  }
  cleanupEmptyDirectories(createdDirectories);
  if (failure) throw failure;
  return result;
}

function writeJson(stream, value) {
  stream.write(`${JSON.stringify(value)}\n`);
}

function main(argv = process.argv.slice(2), io = process, overrides = {}) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    writeJson(io.stderr, {
      ok: false,
      error: error.code || "USAGE",
      message: error.message,
      details: error.details || {},
    });
    return 2;
  }
  if (options.help) {
    io.stdout.write(HELP);
    return 0;
  }
  try {
    const result = install(options, overrides);
    writeJson(io.stdout, {
      ok: true,
      generation: "vnext",
      package_version: result.manifest.package_version,
      previous_installation: result.installation,
      manifest: path.join(result.home, ".do/install-manifest.json"),
      warnings: result.warnings,
    });
    return 0;
  } catch (error) {
    writeJson(io.stderr, {
      ok: false,
      error: error.code || "INSTALL_FAILED",
      message: error.message,
      details: error.details || {},
    });
    return error.code === "USAGE" ? 2 : 1;
  }
}

if (require.main === module) process.exitCode = main();

module.exports = {
  HELP,
  INSTALL_MANIFEST_SCHEMA,
  PACKAGE_FILES,
  SOURCE_FILES,
  InstallError,
  install,
  main,
  parseArgs,
};
