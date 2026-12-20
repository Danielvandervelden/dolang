"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");
const { install, main } = require("../../../bin/install.cjs");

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
const AGENTS = ["code-reviewer", "executioner", "plan-reviewer", "planner"];
const WRAPPERS = ["do", "do-backlog", "do-continue", "do-project", "do-task"];
const DEPENDENCIES = [
  "gray-matter",
  "js-yaml",
  "argparse",
  "sprintf-js",
  "esprima",
  "kind-of",
  "section-matter",
  "extend-shallow",
  "is-extendable",
  "strip-bom-string",
];

function temporaryRoot(t, prefix = "do-installer-test-") {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function createContext(t, prefix) {
  const root = temporaryRoot(t, prefix);
  const home = path.join(root, "home");
  fs.mkdirSync(home);
  return { root, home };
}

const options = { lockTimeoutMs: 1000 };

function hashesBelow(root) {
  const result = {};
  if (!fs.existsSync(root)) return result;
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(absolute);
      else if (entry.isFile()) {
        result[path.relative(root, absolute).split(path.sep).join("/")] = crypto
          .createHash("sha256")
          .update(fs.readFileSync(absolute))
          .digest("hex");
      } else result[path.relative(root, absolute)] = entry.isSymbolicLink() ? "symlink" : "other";
    }
  };
  walk(root);
  return result;
}

function transactionSlotsBelow(root) {
  return Object.keys(hashesBelow(root)).filter((relative) => relative.includes(".do-install-"));
}

const EXCLUSIVE_IDENTITY_ROOTS = [".claude/commands/do", ".codex/skills/do"];

function installedIdentity(home) {
  const manifestPath = path.join(home, ".do/install-manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const paths = [
    manifestPath,
    ...EXCLUSIVE_IDENTITY_ROOTS,
    ...manifest.installed_files.map((entry) => entry.path),
  ];
  return Object.fromEntries(
    paths.map((relativeOrAbsolute) => {
      const absolute = path.isAbsolute(relativeOrAbsolute)
        ? relativeOrAbsolute
        : path.join(home, relativeOrAbsolute);
      const stat = fs.lstatSync(absolute, { bigint: true });
      return [
        path.relative(home, absolute),
        { dev: stat.dev.toString(), ino: stat.ino.toString() },
      ];
    }),
  );
}

function assertExactVnextInventory(home) {
  assert.deepEqual(
    fs.readdirSync(path.join(home, ".claude/commands/do"), { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .map((entry) => entry.name)
      .sort(),
    SKILLS,
  );
  assert.deepEqual(
    fs.readdirSync(path.join(home, ".codex/skills/do"), { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md") && entry.name !== "SKILL.md")
      .map((entry) => entry.name)
      .sort(),
    SKILLS,
  );
  for (const runtime of [".claude/commands/do", ".codex/skills/do"]) {
    assert.deepEqual(fs.readdirSync(path.join(home, runtime, "scripts")).filter((name) => name.endsWith(".cjs")).sort(), MODULES);
  }
  assert.deepEqual(
    fs.readdirSync(path.join(home, ".claude/agents")).filter((name) => name.startsWith("do-")).sort(),
    AGENTS.map((name) => `do-${name}.md`).sort(),
  );
  assert.deepEqual(
    fs.readdirSync(path.join(home, ".codex/agents")).filter((name) => name.startsWith("codex-")).sort(),
    AGENTS.map((name) => `codex-${name}.toml`).sort(),
  );
  assert.match(
    fs.readFileSync(path.join(home, ".codex/agents/codex-code-reviewer.toml"), "utf8"),
    /sandbox_mode = "read-only"/,
  );
  assert.match(
    fs.readFileSync(path.join(home, ".codex/agents/codex-executioner.toml"), "utf8"),
    /sandbox_mode = "workspace-write"/,
  );
  assert.deepEqual(
    fs.readdirSync(path.join(home, ".codex/skills"))
      .filter((name) => fs.existsSync(path.join(home, ".codex/skills", name, "SKILL.md")))
      .filter((name) => name.startsWith("do"))
      .sort(),
    WRAPPERS,
  );
  const dependencyFiles = Object.keys(hashesBelow(path.join(home, ".codex/skills/do/scripts/node_modules")));
  assert.equal(dependencyFiles.some((file) => /\.(md|markdown)$/i.test(file)), false);
  const manifest = JSON.parse(fs.readFileSync(path.join(home, ".do/install-manifest.json"), "utf8"));
  assert.equal(manifest.generation, "vnext");
  assert.equal(manifest.owned_shared_paths.length, 12);
}

test("help and invalid arguments are complete and side-effect-free", () => {
  for (const flag of ["--help", "-h"]) {
    const writes = { stdout: "", stderr: "" };
    const io = {
      stdout: { write: (value) => (writes.stdout += value) },
      stderr: { write: (value) => (writes.stderr += value) },
    };
    assert.equal(main([flag], io), 0);
    assert.match(writes.stdout, /--lock-timeout-ms <1\.\.30000>/);
  }
  const writes = { stdout: "", stderr: "" };
  assert.equal(
    main(["--unknown"], {
      stdout: { write: (value) => (writes.stdout += value) },
      stderr: { write: (value) => (writes.stderr += value) },
    }),
    2,
  );
  assert.match(writes.stderr, /Unknown option/);
});

test("fresh install has one exact generation and loads without repository fallback", (t) => {
  const context = createContext(t, "do-installer-fresh-");
  fs.mkdirSync(path.join(context.home, ".claude/agents"), { recursive: true });
  fs.writeFileSync(path.join(context.home, ".claude/agents/unrelated.md"), "keep\n");
  const result = install(options, { homeDir: context.home });
  assert.equal(result.installation, "empty");
  assert.equal(fs.readFileSync(path.join(context.home, ".claude/agents/unrelated.md"), "utf8"), "keep\n");
  assertExactVnextInventory(context.home);

  const scripts = path.join(context.home, ".codex/skills/do/scripts");
  const load = spawnSync(
    process.execPath,
    ["-e", `require("gray-matter"); for (const file of ${JSON.stringify(MODULES)}) require("./" + file);`],
    { cwd: scripts, encoding: "utf8", env: { HOME: context.home, PATH: process.env.PATH } },
  );
  assert.equal(load.status, 0, load.stderr);
});

test("a valid vNext manifest supports an idempotent reinstall", (t) => {
  const context = createContext(t, "do-installer-idempotent-");
  install(options, { homeDir: context.home });
  const before = hashesBelow(context.home);
  const result = install(options, { homeDir: context.home });
  assert.equal(result.installation, "vnext");
  assert.deepEqual(hashesBelow(context.home), before);
});

test("unknown, modified, and symlinked managed content is refused without replacement", async (t) => {
  for (const relative of [".codex/agents/codex-planner.toml", ".claude/commands/do/notes.md"]) {
    await t.test(`unknown desired path ${relative}`, (t) => {
      const context = createContext(t, "do-installer-unknown-");
      const target = path.join(context.home, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, "user content\n");
      const before = hashesBelow(context.home);
      assert.throws(
        () => install(options, { homeDir: context.home }),
        (error) => error.code === "UNOWNED_CONTENT" &&
          error.message.includes(relative) && error.details.path === target,
      );
      assert.deepEqual(hashesBelow(context.home), before);
      assert.equal(fs.existsSync(path.join(context.home, ".do/install-manifest.json")), false);
      assert.deepEqual(transactionSlotsBelow(context.home), []);
    });
  }

  await t.test("modified owned path", (t) => {
    const context = createContext(t, "do-installer-modified-");
    install(options, { homeDir: context.home });
    const target = path.join(context.home, ".claude/agents/do-planner.md");
    fs.appendFileSync(target, "modified\n");
    const before = hashesBelow(context.home);
    assert.throws(() => install(options, { homeDir: context.home }), /modified/i);
    assert.deepEqual(hashesBelow(context.home), before);
    assert.deepEqual(transactionSlotsBelow(context.home), []);
  });

  await t.test("symlinked managed path", (t) => {
    const context = createContext(t, "do-installer-symlink-");
    const outside = path.join(context.root, "outside.txt");
    const target = path.join(context.home, ".codex/agents/codex-planner.toml");
    fs.writeFileSync(outside, "outside\n");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.symlinkSync(outside, target);
    const before = hashesBelow(context.home);
    assert.throws(() => install(options, { homeDir: context.home }), /symlink/i);
    assert.deepEqual(hashesBelow(context.home), before);
    assert.equal(fs.readFileSync(outside, "utf8"), "outside\n");
    assert.equal(fs.existsSync(path.join(context.home, ".do/install-manifest.json")), false);
    assert.deepEqual(transactionSlotsBelow(context.home), []);
  });
});

test("stale source and destination snapshots abort before transaction", async (t) => {
  await t.test("source", (t) => {
    const context = createContext(t, "do-installer-stale-source-");
    const packageRoot = path.join(context.root, "package");
    fs.mkdirSync(packageRoot);
    fs.copyFileSync(path.join(ROOT, "package.json"), path.join(packageRoot, "package.json"));
    for (const relative of require(path.join(ROOT, "package.json")).files) {
      const target = path.join(packageRoot, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const source = path.join(ROOT, relative);
      if (fs.statSync(source).isDirectory()) fs.cpSync(source, target, { recursive: true });
      else fs.copyFileSync(source, target);
    }
    const source = path.join(packageRoot, "skills/do.md");
    assert.throws(
      () =>
        install(options, {
          homeDir: context.home,
          packageRoot,
          hooks: { beforeRevalidate: () => fs.appendFileSync(source, "changed\n") },
        }),
      /Package source changed/,
    );
  });

  await t.test("destination", (t) => {
    const context = createContext(t, "do-installer-stale-destination-");
    const injected = path.join(context.home, ".claude/commands/do/user.md");
    assert.throws(
      () =>
        install(options, {
          homeDir: context.home,
          hooks: {
            beforeRevalidate: () => {
              fs.mkdirSync(path.dirname(injected));
              fs.writeFileSync(injected, "concurrent\n");
            },
          },
        }),
      /Destination changed/,
    );
    assert.equal(fs.readFileSync(injected, "utf8"), "concurrent\n");
  });

  await t.test("destination changed while validating the staged image", (t) => {
    const context = createContext(t, "do-installer-staged-destination-race-");
    const injected = path.join(context.home, ".claude/commands/do/concurrent.md");
    assert.throws(
      () =>
        install(options, {
          homeDir: context.home,
          hooks: {
            afterStagedValidation: (count) => {
              if (count !== 1) return;
              fs.mkdirSync(path.dirname(injected), { recursive: true });
              fs.writeFileSync(injected, "concurrent\n");
            },
          },
        }),
      /Destination changed/,
    );
    assert.equal(fs.readFileSync(injected, "utf8"), "concurrent\n");
  });
});

test("final mutation barriers reject replaced locks and raced slots", async (t) => {
  await t.test("replaced installer lock", (t) => {
    const context = createContext(t, "do-installer-lock-race-");
    const lockPath = path.join(context.home, ".do/install.lock");
    assert.throws(
      () =>
        install(options, {
          homeDir: context.home,
          hooks: {
            beforeRevalidate: () => {
              fs.unlinkSync(lockPath);
              fs.writeFileSync(lockPath, '{"token":"foreign"}\n');
            },
          },
        }),
      /Installer lock ownership changed/,
    );
    assert.equal(fs.readFileSync(lockPath, "utf8"), '{"token":"foreign"}\n');
    assert.equal(fs.existsSync(path.join(context.home, ".do/install-manifest.json")), false);
  });

  await t.test("backup slot becomes a symlink between renames", (t) => {
    const context = createContext(t, "do-installer-backup-slot-race-");
    install(options, { homeDir: context.home });
    const before = installedIdentity(context.home);
    const outside = path.join(context.root, "outside.txt");
    fs.writeFileSync(outside, "outside\n");
    let racedBackup;
    assert.throws(
      () =>
        install(options, {
          homeDir: context.home,
          hooks: {
            beforeRevalidate: ({ staged }) => {
              racedBackup = staged.roots.get(".codex/skills/do").backup;
            },
            afterRename: (count) => {
              if (count === 2) fs.symlinkSync(outside, racedBackup);
            },
          },
        }),
      /Transaction slot already exists/,
    );
    assert.deepEqual(installedIdentity(context.home), before);
    assert.equal(fs.readFileSync(outside, "utf8"), "outside\n");
    assert.equal(fs.lstatSync(racedBackup).isSymbolicLink(), true);
  });

  for (const kind of ["file", "symlink", "directory"]) {
    await t.test(`forward rename refuses a concurrently created ${kind}`, (t) => {
      const context = createContext(t, `do-installer-forward-${kind}-race-`);
      const target = path.join(context.home, ".claude/agents/do-code-reviewer.md");
      const outside = path.join(context.root, "outside.txt");
      fs.writeFileSync(outside, "outside\n");
      let injected = false;
      assert.throws(
        () =>
          install(options, {
            homeDir: context.home,
            hooks: {
              beforeRenameOperation: (operation) => {
                if (operation.phase !== "forward") return;
                if (injected || operation.to !== target) return;
                injected = true;
                if (kind === "file") fs.writeFileSync(target, "concurrent\n");
                else if (kind === "symlink") fs.symlinkSync(outside, target);
                else {
                  fs.mkdirSync(target);
                  fs.writeFileSync(path.join(target, "foreign.txt"), "concurrent directory\n");
                }
              },
            },
          }),
        /Transaction slot already exists/,
      );
      assert.equal(injected, true);
      if (kind === "file") assert.equal(fs.readFileSync(target, "utf8"), "concurrent\n");
      else if (kind === "symlink") {
        assert.equal(fs.lstatSync(target).isSymbolicLink(), true);
        assert.equal(fs.readFileSync(target, "utf8"), "outside\n");
      } else assert.equal(fs.readFileSync(path.join(target, "foreign.txt"), "utf8"), "concurrent directory\n");
      assert.equal(fs.existsSync(path.join(context.home, ".do/install-manifest.json")), false);
    });
  }

  await t.test("forward rename rejects a substituted source identity", (t) => {
    const context = createContext(t, "do-installer-forward-source-race-");
    const target = path.join(context.home, ".claude/agents/do-code-reviewer.md");
    let foreignSource;
    let preservedSource;
    assert.throws(
      () =>
        install(options, {
          homeDir: context.home,
          hooks: {
            beforeRenameOperation: (operation) => {
              if (foreignSource || operation.phase !== "forward" || operation.to !== target) return;
              foreignSource = operation.from;
              preservedSource = `${operation.from}.preserved`;
              fs.renameSync(operation.from, preservedSource);
              fs.writeFileSync(operation.from, "foreign source\n");
            },
          },
        }),
      /changed at the rename boundary/,
    );
    assert.equal(fs.readFileSync(foreignSource, "utf8"), "foreign source\n");
    assert.equal(fs.existsSync(preservedSource), true);
    assert.equal(fs.existsSync(target), false);
  });
});

test("partial staging and fallible finalization preserve the previous generation", async (t) => {
  await t.test("partial stage journal is cleaned", (t) => {
    const context = createContext(t, "do-installer-partial-stage-");
    assert.throws(
      () =>
        install(options, {
          homeDir: context.home,
          hooks: {
            afterStageCreated: (count) => {
              if (count === 3) throw new Error("injected staging failure");
            },
          },
        }),
      /injected staging failure/,
    );
    assert.deepEqual(transactionSlotsBelow(context.home), []);
    assert.equal(fs.existsSync(path.join(context.home, ".do/install-manifest.json")), false);
  });

  await t.test("backup cleanup failure rolls back", (t) => {
    const context = createContext(t, "do-installer-backup-cleanup-");
    install(options, { homeDir: context.home });
    const before = installedIdentity(context.home);
    assert.throws(
      () =>
        install(options, {
          homeDir: context.home,
          hooks: {
            afterRename: (_count, operation) => {
              if (operation.to.includes(".do-install-discard-")) {
                throw new Error("injected backup cleanup failure");
              }
            },
          },
        }),
      /injected backup cleanup failure/,
    );
    assert.deepEqual(installedIdentity(context.home), before);
    assert.deepEqual(transactionSlotsBelow(context.home), []);
  });

  await t.test("discard cleanup never removes a substituted foreign directory", (t) => {
    const context = createContext(t, "do-installer-discard-identity-race-");
    install(options, { homeDir: context.home });
    let foreignDiscard;
    let cleanupPath;
    let preservedDiscard;
    const result = install(options, {
      homeDir: context.home,
      hooks: {
        beforeDiscardRemoval: (discard) => {
          if (foreignDiscard) return;
          foreignDiscard = discard.path;
          cleanupPath = discard.cleanupPath;
          preservedDiscard = `${cleanupPath}.preserved`;
          fs.renameSync(cleanupPath, preservedDiscard);
          fs.mkdirSync(cleanupPath);
          fs.writeFileSync(path.join(cleanupPath, "foreign.txt"), "foreign\n");
        },
      },
    });
    assert.equal(fs.readFileSync(path.join(cleanupPath, "foreign.txt"), "utf8"), "foreign\n");
    assert.equal(fs.existsSync(foreignDiscard), false);
    assert.equal(fs.existsSync(preservedDiscard), true);
    assert.equal(result.warnings.some((warning) => warning.code === "STALE_TRANSACTION_SLOT"), true);
  });

  await t.test("installer lock release failure rolls back", (t) => {
    const context = createContext(t, "do-installer-release-failure-");
    install(options, { homeDir: context.home });
    const before = installedIdentity(context.home);
    const lockPath = path.join(context.home, ".do/install.lock");
    assert.throws(
      () =>
        install(options, {
          homeDir: context.home,
          hooks: {
            beforeLockRelease: () => {
              fs.unlinkSync(lockPath);
              fs.writeFileSync(lockPath, '{"token":"foreign"}\n');
            },
          },
        }),
      /Installer lock release was unsafe/,
    );
    assert.deepEqual(installedIdentity(context.home), before);
    assert.equal(fs.readFileSync(lockPath, "utf8"), '{"token":"foreign"}\n');
  });

  await t.test("installer lock cleanup refuses a substituted foreign lock", (t) => {
    const context = createContext(t, "do-installer-release-boundary-race-");
    install(options, { homeDir: context.home });
    const before = installedIdentity(context.home);
    let cleanupPath;
    let preservedLock;
    assert.throws(
      () =>
        install(options, {
          homeDir: context.home,
          hooks: {
            beforeRemoveOperation: (operation) => {
              if (cleanupPath || operation.phase !== "installer-lock") return;
              cleanupPath = operation.path;
              preservedLock = `${cleanupPath}.preserved`;
              fs.renameSync(cleanupPath, preservedLock);
              fs.writeFileSync(cleanupPath, "foreign lock\n");
            },
          },
        }),
      /validated cleanup path|removal boundary/,
    );
    assert.deepEqual(installedIdentity(context.home), before);
    assert.equal(fs.readFileSync(cleanupPath, "utf8"), "foreign lock\n");
    assert.equal(fs.existsSync(preservedLock), true);
  });

  await t.test("partial-stage cleanup refuses a substituted foreign directory", (t) => {
    const context = createContext(t, "do-installer-stage-cleanup-boundary-race-");
    let cleanupPath;
    let preservedStage;
    assert.throws(
      () =>
        install(options, {
          homeDir: context.home,
          hooks: {
            afterStageCreated: (count) => {
              if (count === 3) throw new Error("injected staging failure");
            },
            beforeRemoveOperation: (operation) => {
              if (cleanupPath || operation.phase !== "partial-stage") return;
              cleanupPath = operation.path;
              preservedStage = `${cleanupPath}.preserved`;
              fs.renameSync(cleanupPath, preservedStage);
              fs.mkdirSync(cleanupPath);
              fs.writeFileSync(path.join(cleanupPath, "foreign.txt"), "foreign stage\n");
            },
          },
        }),
      /injected staging failure/,
    );
    assert.equal(fs.readFileSync(path.join(cleanupPath, "foreign.txt"), "utf8"), "foreign stage\n");
    assert.equal(fs.existsSync(preservedStage), true);
  });

  await t.test("rollback rename refuses a concurrently occupied destination", (t) => {
    const context = createContext(t, "do-installer-rollback-boundary-race-");
    install(options, { homeDir: context.home });
    let foreignDestination;
    assert.throws(
      () =>
        install(options, {
          homeDir: context.home,
          hooks: {
            afterRename: (count) => {
              if (count === 5) throw new Error("injected transaction failure");
            },
            beforeRenameOperation: (operation) => {
              if (foreignDestination || operation.phase !== "rollback") return;
              foreignDestination = operation.to;
              fs.writeFileSync(foreignDestination, "foreign rollback destination\n");
            },
          },
        }),
      /rollback was incomplete/,
    );
    assert.equal(fs.readFileSync(foreignDestination, "utf8"), "foreign rollback destination\n");
  });

  await t.test("rollback rename rejects a substituted source identity", (t) => {
    const context = createContext(t, "do-installer-rollback-source-race-");
    install(options, { homeDir: context.home });
    let foreignSource;
    let preservedSource;
    assert.throws(
      () =>
        install(options, {
          homeDir: context.home,
          hooks: {
            afterRename: (count) => {
              if (count === 5) throw new Error("injected transaction failure");
            },
            beforeRenameOperation: (operation) => {
              if (foreignSource || operation.phase !== "rollback") return;
              foreignSource = operation.from;
              preservedSource = `${foreignSource}.preserved`;
              fs.renameSync(foreignSource, preservedSource);
              fs.writeFileSync(foreignSource, "foreign rollback source\n");
            },
          },
        }),
      /rollback was incomplete/,
    );
    assert.equal(fs.readFileSync(foreignSource, "utf8"), "foreign rollback source\n");
    assert.equal(fs.existsSync(preservedSource), true);
  });

  await t.test("post-commit discard recovery errors are reported as success warnings", (t) => {
    const context = createContext(t, "do-installer-post-commit-discard-error-");
    install(options, { homeDir: context.home });
    const result = install(options, {
      homeDir: context.home,
      hooks: {
        beforeDiscardCleanup: () => {
          throw new Error("injected post-commit discard recovery error");
        },
      },
    });
    assert.equal(result.ok, true);
    assert.equal(
      result.warnings.some((warning) => /discard recovery error/.test(warning.message)),
      true,
    );
    assertExactVnextInventory(context.home);
  });
});

test("a mid-transaction failure restores every previous installed byte", (t) => {
  const context = createContext(t, "do-installer-rollback-");
  install(options, { homeDir: context.home });
  const before = hashesBelow(context.home);
  assert.throws(
    () =>
      install(options, {
        homeDir: context.home,
        hooks: {
          afterRename: (count) => {
            if (count === 5) throw new Error("injected transaction failure");
          },
        },
      }),
    /injected transaction failure/,
  );
  assert.deepEqual(hashesBelow(context.home), before);
  assert.deepEqual(transactionSlotsBelow(context.home), []);
});
