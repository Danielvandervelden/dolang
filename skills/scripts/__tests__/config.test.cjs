"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { afterEach, beforeEach, describe, test } = require("node:test");
const {
  loadConfig,
  resolveAdminFeedbackConfig,
  resolveCleanConsumer,
  resolveProjectContext,
  selectRole,
  VNextConfigError,
} = require("../config.cjs");

describe("vNext configuration", () => {
  let root;
  let project;
  let home;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "do-vnext-config-"));
    project = path.join(root, "project");
    home = path.join(root, "home");
    fs.mkdirSync(path.join(project, ".do"), { recursive: true });
    fs.mkdirSync(path.join(home, ".do"), { recursive: true });
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function writeJson(filePath, value) {
    fs.writeFileSync(filePath, JSON.stringify(value), "utf8");
  }

  test("feedback is global-only and invalid feedback does not affect workflow configuration", () => {
    const feedback = {
      enabled: true,
      repository: project,
      inbox_git_common_dir: path.join(project, ".git"),
    };
    writeJson(path.join(project, ".do/config.json"), {
      admin_feedback: feedback,
    });
    assert.equal(
      resolveAdminFeedbackConfig({
        homeDir: home,
        cwd: project,
        overrides: { admin_feedback: feedback },
      }).status,
      "disabled",
    );
    writeJson(path.join(home, ".do/config.json"), { admin_feedback: feedback });
    assert.deepEqual(resolveAdminFeedbackConfig({ homeDir: home }), {
      status: "enabled",
      repository: project,
      inbox_git_common_dir: feedback.inbox_git_common_dir,
    });
    for (const pin of [undefined, "relative", project + "\0", project + "/."]) {
      writeJson(path.join(home, ".do/config.json"), {
        admin_feedback: { ...feedback, inbox_git_common_dir: pin },
      });
      const result = resolveAdminFeedbackConfig({ homeDir: home });
      assert.equal(result.status, "unavailable");
      assert.match(result.reason, /admin_feedback\.inbox_git_common_dir/);
    }
    writeJson(path.join(home, ".do/config.json"), {
      admin_feedback: { enabled: "yes", repository: "relative" },
    });
    assert.equal(
      resolveAdminFeedbackConfig({ homeDir: home }).status,
      "unavailable",
    );
    const workflow = loadConfig({
      homeDir: home,
      cwd: project,
      overrides: { admin_feedback: "invalid" },
    });
    assert.equal(Object.hasOwn(workflow.config, "admin_feedback"), false);
    assert.equal(workflow.config.providers.codex.enabled, true);
  });

  test("loads an existing workflow.default_mode setting", () => {
    writeJson(path.join(project, ".do/config.json"), {
      workflow: { default_mode: "direct" },
    });
    assert.doesNotThrow(() => loadConfig({ cwd: project, homeDir: home }));
  });

  const context = (document) => ({
    database_index: null,
    project_document: document,
    documents: [],
    backend_verification: null,
  });

  test("resolves built-in, user, project, and command layers in order", () => {
    writeJson(path.join(home, ".do", "config.json"), {
      providers: { codex: { enabled: false } },
      models: { planning: { provider: "claude", model: "global-plan" } },
      project_context: { ...context("global.md"), contract_sources: [] },
      review_limits: { plan_review: 4 },
    });
    writeJson(path.join(project, ".do", "config.json"), {
      providers: { codex: { enabled: true } },
      models: { execution: { provider: "codex", model: "project-exec" } },
      project_context: context("project.md"),
      review_limits: { repair: 5 },
    });

    const result = loadConfig({
      cwd: project,
      homeDir: home,
      overrides: {
        models: { planning: { provider: "codex", model: "command-plan" } },
        review_limits: { code_review: 6 },
      },
    });

    assert.deepEqual(result.config.providers.codex, { enabled: true });
    assert.deepEqual(result.config.models.planning, {
      provider: "codex",
      model: "command-plan",
    });
    assert.deepEqual(result.config.models.execution, {
      provider: "codex",
      model: "project-exec",
    });
    assert.deepEqual(result.config.project_context, context("project.md"));
    assert.deepEqual(result.config.review_limits, {
      plan_review: 4,
      replan: 3,
      code_review: 6,
      repair: 5,
      provider_retry: 3,
    });
    assert.equal(result.config.provider_deadline_ms, 900_000);
    assert.deepEqual(result.config.effort, {
      planning: null,
      plan_review: null,
      execution: null,
      code_review: null,
      research: null,
    });
    assert.equal(result.sources.command, true);
  });

  test("does not require a per-project generation opt-in", () => {
    const result = loadConfig({ cwd: project, homeDir: home });

    assert.equal(result.config.schema, 1);
    assert.equal(result.sources.project, null);
    for (const selection of Object.values(result.config.models)) {
      assert.equal(selection.model, null);
    }
    assert.deepEqual(result.config.review_limits, {
      plan_review: 3,
      replan: 3,
      code_review: 3,
      repair: 3,
      provider_retry: 3,
    });
  });

  test("composes init fields at project precedence with omission, deletion and overrides", () => {
    const consumer = (workspace) => ({
      workspace,
      command: ["node", "--version"],
    });
    writeJson(path.join(home, ".do/config.json"), {
      project_context: context("global.md"),
      clean_consumer: consumer("global"),
    });
    writeJson(path.join(project, ".do/config.json"), {
      project_context: context("stale.md"),
      clean_consumer: consumer("stale"),
      review_limits: { repair: 4 },
    });
    const load = (initProjectConfig, overrides = {}) =>
      loadConfig({ cwd: project, homeDir: home, initProjectConfig, overrides })
        .config;
    const committed = (value) => ({
      source: "BASE:.do/config.json",
      raw: JSON.stringify(value),
    });
    const omitted = load(committed({ review_limits: { repair: 8 } }));
    assert.deepEqual(omitted.project_context, context("global.md"));
    assert.deepEqual(omitted.clean_consumer, consumer("global"));
    assert.equal(omitted.review_limits.repair, 4);
    const deleted = load({ raw: null, integrationTracked: true });
    assert.deepEqual(deleted.project_context, omitted.project_context);
    assert.deepEqual(deleted.clean_consumer, omitted.clean_consumer);
    const base = committed({
      project_context: context(null),
      clean_consumer: null,
    });
    const replaced = load(base);
    assert.deepEqual(replaced.project_context, context(null));
    assert.equal(replaced.clean_consumer, null);
    const overrides = {
      project_context: context("override.md"),
      clean_consumer: consumer("override"),
    };
    const overridden = load(base, overrides);
    assert.deepEqual(overridden.project_context, overrides.project_context);
    assert.deepEqual(overridden.clean_consumer, overrides.clean_consumer);
  });

  test("init validates inherited policy after project and command corrections", () => {
    writeJson(path.join(home, ".do/config.json"), {
      provider_deadline_ms: 0,
    });
    const initProjectConfig = {
      source: "BASE:.do/config.json",
      raw: JSON.stringify({ clean_consumer: null }),
    };
    const load = (overrides = {}) =>
      loadConfig({ cwd: project, homeDir: home, initProjectConfig, overrides });

    writeJson(path.join(project, ".do/config.json"), {
      provider_deadline_ms: 120_000,
    });
    assert.equal(load().config.provider_deadline_ms, 120_000);
    writeJson(path.join(project, ".do/config.json"), {});
    assert.equal(
      load({ provider_deadline_ms: 240_000 }).config.provider_deadline_ms,
      240_000,
    );
    assert.throws(
      () => load(),
      (error) =>
        error.code === "INVALID_PROVIDER_DEADLINE" &&
        error.details.source === undefined &&
        !error.message.includes(initProjectConfig.source),
    );
  });

  test("rejects review-limit lowering and unsafe values", () => {
    for (const value of [2, 0, 3.5, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(
        () =>
          loadConfig({
            cwd: project,
            homeDir: home,
            overrides: { review_limits: { repair: value } },
          }),
        (error) =>
          error instanceof VNextConfigError &&
          error.code === "INVALID_REVIEW_LIMIT",
      );
    }
  });

  test("rejects credential-shaped fields at any configuration layer", () => {
    writeJson(path.join(project, ".do", "config.json"), {
      providers: { claude: { enabled: true, api_key: "must-not-live-here" } },
    });

    assert.throws(
      () => loadConfig({ cwd: project, homeDir: home }),
      (error) =>
        error instanceof VNextConfigError &&
        error.code === "CREDENTIAL_IN_CONFIG" &&
        error.details.path === "providers.claude.api_key",
    );
  });

  test("selects an enabled provider and optional model for a workflow role", () => {
    writeJson(path.join(project, ".do", "config.json"), {
      providers: { claude: { enabled: false } },
      models: { execution: { provider: "codex", model: "executor-model" } },
    });
    const { config } = loadConfig({ cwd: project, homeDir: home });

    assert.deepEqual(selectRole(config, "execution", "codex"), {
      role: "execution",
      host: "codex",
      provider: "codex",
      model: "executor-model",
      effort: null,
      deadline_ms: 900_000,
    });
    assert.deepEqual(selectRole(config, "repair", "codex"), {
      role: "repair",
      host: "codex",
      provider: "codex",
      model: "executor-model",
      effort: null,
      deadline_ms: 900_000,
    });
    assert.throws(
      () => selectRole(config, "code_review", "codex"),
      (error) =>
        error instanceof VNextConfigError && error.code === "PROVIDER_DISABLED",
    );
  });

  test("validates and returns the configured provider deadline", () => {
    const { config } = loadConfig({
      cwd: project,
      homeDir: home,
      overrides: { provider_deadline_ms: 1_250 },
    });
    assert.equal(selectRole(config, "planning", "codex").deadline_ms, 1_250);
    for (const value of [999, 86_400_001, 1.5]) {
      assert.throws(
        () =>
          loadConfig({
            cwd: project,
            homeDir: home,
            overrides: { provider_deadline_ms: value },
          }),
        (error) => error.code === "INVALID_PROVIDER_DEADLINE",
      );
    }
  });

  test("selects the host-opposite reviewer by default and retains explicit overrides", () => {
    const { config } = loadConfig({ cwd: project, homeDir: home });

    assert.deepEqual(selectRole(config, "code_review", "codex"), {
      role: "code_review",
      host: "codex",
      provider: "claude",
      model: null,
      effort: null,
      deadline_ms: 900_000,
    });
    assert.equal(selectRole(config, "plan_review", "claude").provider, "codex");

    const overridden = loadConfig({
      cwd: project,
      homeDir: home,
      overrides: {
        models: { code_review: { provider: "codex", model: null } },
      },
    }).config;
    assert.equal(
      selectRole(overridden, "code_review", "codex").provider,
      "codex",
    );
  });

  test("keeps reasoning effort separate from model identity and rejects unsupported values", () => {
    const { config } = loadConfig({
      cwd: project,
      homeDir: home,
      overrides: { effort: { execution: "high" } },
    });

    assert.equal(config.models.execution.model, null);
    assert.equal(selectRole(config, "execution", "codex").effort, "high");
    assert.throws(
      () =>
        loadConfig({
          cwd: project,
          homeDir: home,
          overrides: { effort: { execution: "extreme" } },
        }),
      (error) => error.code === "INVALID_EFFORT",
    );
  });

  test("resolves clean-consumer intent only when a task requests it", () => {
    const consumer = path.join(root, "consumer");
    fs.mkdirSync(consumer);
    const { config } = loadConfig({
      cwd: project,
      homeDir: home,
      overrides: {
        clean_consumer: {
          workspace: consumer,
          command: ["npm", "test", "--", "--clean"],
        },
      },
    });

    assert.equal(resolveCleanConsumer(config, project, false), null);
    assert.deepEqual(resolveCleanConsumer(config, project, true), {
      workspace: fs.realpathSync(consumer),
      command: ["npm", "test", "--", "--clean"],
    });
    assert.throws(
      () =>
        loadConfig({
          cwd: project,
          homeDir: home,
          overrides: {
            clean_consumer: { workspace: consumer, command: "npm test" },
          },
        }),
      (error) => error.code === "INVALID_CLEAN_CONSUMER",
    );
  });

  test("resolves an explicit readable project-context allowlist without inferring paths", () => {
    const databaseIndex = path.join(root, "database-index.md");
    const projectDocument = path.join(root, "project.md");
    fs.writeFileSync(databaseIndex, "# Index\n");
    fs.writeFileSync(projectDocument, "# Project\n");
    const { config } = loadConfig({
      cwd: project,
      homeDir: home,
      overrides: {
        project_context: {
          database_index: databaseIndex,
          project_document: projectDocument,
          documents: [],
          backend_verification: null,
        },
      },
    });

    assert.deepEqual(resolveProjectContext(config, project), {
      status: "configured",
      database_index: fs.realpathSync(databaseIndex),
      project_document: fs.realpathSync(projectDocument),
      documents: [],
      backend_verification: null,
      contract_sources: [],
    });
    fs.writeFileSync(projectDocument, "");
    assert.throws(
      () => resolveProjectContext(config, project),
      (error) => error.code === "INVALID_PROJECT_CONTEXT_FILE",
    );
  });

  test("maps internal relative context into the task while retaining external and absolute identities", () => {
    const taskRoot = path.join(project, ".do", "worktrees", "mapped-task");
    const external = path.join(root, "project-external");
    const names = ["index.md", "project.md", "document.md", "contract.json"];
    for (const directory of [project, taskRoot, external]) {
      fs.mkdirSync(directory, { recursive: true });
      for (const name of names)
        fs.writeFileSync(path.join(directory, name), `${directory}\n`);
      for (const name of ["backend", "contract-repo", "consumer"])
        fs.mkdirSync(path.join(directory, name));
    }
    const mapping = { integrationRoot: project };
    for (const placement of ["internal", "external", "absolute"]) {
      const input = (name) =>
        placement === "internal"
          ? `./${name}`
          : placement === "external"
            ? `../project-external/${name}`
            : path.join(project, name);
      const expectedRoot =
        placement === "internal"
          ? taskRoot
          : placement === "external"
            ? external
            : project;
      const expected = (name) => fs.realpathSync(path.join(expectedRoot, name));
      const { config } = loadConfig({
        cwd: project,
        homeDir: home,
        overrides: {
          project_context: {
            database_index: input("index.md"),
            project_document: input("project.md"),
            documents: [input("document.md")],
            backend_verification: {
              protocol: "git-fetch+gh-open-prs-v1",
              repository: input("backend"),
              remote: "origin",
              main_branch: "main",
            },
            contract_sources: [
              {
                id: "file-contract",
                protocol: "file-sha256-v1",
                path: input("contract.json"),
              },
              {
                id: "git-contract",
                protocol: "git-fetch+gh-open-prs-v1",
                repository: input("contract-repo"),
                remote: "origin",
                main_branch: "main",
              },
            ],
          },
          clean_consumer: {
            workspace: input("consumer"),
            command: ["node", "--version"],
          },
        },
      });
      const context = resolveProjectContext(config, taskRoot, mapping);
      assert.equal(context.database_index, expected("index.md"));
      assert.equal(context.project_document, expected("project.md"));
      assert.deepEqual(context.documents, [expected("document.md")]);
      assert.equal(
        context.backend_verification.repository,
        expected("backend"),
      );
      assert.equal(context.contract_sources[0].path, expected("contract.json"));
      assert.equal(
        context.contract_sources[1].repository,
        expected("contract-repo"),
      );
      assert.equal(
        resolveCleanConsumer(config, taskRoot, true, mapping).workspace,
        expected("consumer"),
      );
    }
    // Integration files still exist: missing mapped content must never fall back to them.
    for (const field of [
      "database_index",
      "project_document",
      "documents",
      "backend_verification",
      "contract_sources",
      "clean_consumer",
    ]) {
      const overrides = {
        project_context: {
          database_index: null,
          project_document: null,
          documents: [],
          backend_verification: null,
          contract_sources: [],
        },
      };
      if (field === "clean_consumer")
        overrides.clean_consumer = {
          workspace: "missing-consumer",
          command: ["node", "--version"],
        };
      else if (field === "backend_verification")
        overrides.project_context[field] = {
          protocol: "git-fetch+gh-open-prs-v1",
          repository: "missing-backend",
          remote: "origin",
          main_branch: "main",
        };
      else if (field === "contract_sources")
        overrides.project_context[field] = [
          { id: "missing", protocol: "file-sha256-v1", path: "missing.md" },
        ];
      else
        overrides.project_context[field] =
          field === "documents" ? ["missing.md"] : "missing.md";
      fs.writeFileSync(path.join(project, "missing.md"), "only integration\n");
      for (const name of ["missing-consumer", "missing-backend"])
        fs.mkdirSync(path.join(project, name), { recursive: true });
      const { config } = loadConfig({ cwd: project, homeDir: home, overrides });
      assert.throws(
        () =>
          field === "clean_consumer"
            ? resolveCleanConsumer(config, taskRoot, true, mapping)
            : resolveProjectContext(config, taskRoot, mapping),
        (error) => error instanceof VNextConfigError,
      );
    }
  });

  test("accepts only the executable kernel-owned backend verification protocol", () => {
    const backend = path.join(root, "backend");
    fs.mkdirSync(backend);
    const supported = loadConfig({
      cwd: project,
      homeDir: home,
      overrides: {
        project_context: {
          database_index: null,
          project_document: null,
          documents: [],
          backend_verification: {
            protocol: "git-fetch+gh-open-prs-v1",
            repository: backend,
            remote: "origin",
            main_branch: "main",
          },
        },
      },
    }).config;
    assert.equal(
      resolveProjectContext(supported, project).backend_verification.protocol,
      "git-fetch+gh-open-prs-v1",
    );

    assert.throws(
      () =>
        loadConfig({
          cwd: project,
          homeDir: home,
          overrides: {
            project_context: {
              database_index: null,
              project_document: null,
              documents: [],
              backend_verification: {
                protocol: "trust caller timestamps",
                repository: backend,
                remote: "origin",
                main_branch: "main",
              },
            },
          },
        }),
      (error) => error.code === "INVALID_PROJECT_CONTEXT",
    );
  });

  test("resolves only explicit supported contract sources", () => {
    const contract = path.join(project, "contract.json");
    fs.writeFileSync(contract, '{"version":1}\n');
    const resolved = loadConfig({
      cwd: project,
      homeDir: home,
      overrides: {
        project_context: {
          database_index: null,
          project_document: null,
          documents: [],
          backend_verification: null,
          contract_sources: [
            { id: "fixture-contract", protocol: "file-sha256-v1", path: "contract.json" },
          ],
        },
      },
    });
    assert.deepEqual(resolveProjectContext(resolved.config, project).contract_sources, [
      { id: "fixture-contract", protocol: "file-sha256-v1", path: fs.realpathSync(contract) },
    ]);
    assert.throws(
      () =>
        loadConfig({
          cwd: project,
          homeDir: home,
          overrides: {
            project_context: {
              database_index: null,
              project_document: null,
              documents: [],
              backend_verification: null,
              contract_sources: [
                { id: "bad", protocol: "caller-claims-v1", path: "contract.json" },
              ],
            },
          },
        }),
      (error) => error.code === "INVALID_PROJECT_CONTEXT",
    );
  });
});
