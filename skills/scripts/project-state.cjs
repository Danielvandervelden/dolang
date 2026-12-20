"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const matter = require("gray-matter");

const { GENERATION } = require("./task-state.cjs");
const {
  inventoryRepositoryTasks,
  resolveRepositoryTask,
} = require("./workspace.cjs");

const PROJECT_DOCUMENT_SCHEMA = "do.project.vnext.v1";
const PROJECT_STATE_SCHEMA = "do.project-state.vnext.v1";
const PROJECT_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PROJECT_STATUSES = new Set(["active", "completed", "abandoned"]);
const TERMINAL_TASK_STATUSES = new Set(["delivered", "abandoned"]);

class VNextProjectStateError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "VNextProjectStateError";
    this.code = code;
    this.details = details;
  }
}

function assertProjectId(projectId) {
  if (typeof projectId !== "string" || !PROJECT_ID_PATTERN.test(projectId)) {
    throw new VNextProjectStateError(
      "INVALID_PROJECT_ID",
      "Project id must be lowercase kebab-case",
      { project_id: projectId },
    );
  }
}

function projectDirectory(cwd, projectId) {
  assertProjectId(projectId);
  return path.join(path.resolve(cwd), ".do", "projects", projectId);
}

function oneLine(value, field) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new VNextProjectStateError(
      "INVALID_PROJECT_INPUT",
      `${field} is required`,
    );
  }
  return value.replace(/\s+/g, " ").trim();
}

function writeFileAtomic(filePath, content) {
  const tempPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomUUID()}.tmp`,
  );
  fs.writeFileSync(tempPath, content, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  fs.renameSync(tempPath, filePath);
}

function writeJsonAtomic(filePath, value) {
  writeFileAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function normalizeDefinition(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new VNextProjectStateError(
      "INVALID_PROJECT_INPUT",
      "Project definition must be an object",
    );
  }

  const projectId = input.project_id || input.id;
  assertProjectId(projectId);
  const title = oneLine(input.title, "title");
  const goal = oneLine(input.goal, "goal");
  if (!Array.isArray(input.phases) || input.phases.length === 0) {
    throw new VNextProjectStateError(
      "INVALID_PROJECT_PHASES",
      "Project phases must be a non-empty array",
    );
  }

  const phaseIds = new Set();
  const taskIds = new Set();
  const orderedTaskIds = [];
  const phases = input.phases.map((phase, index) => {
    if (!phase || typeof phase !== "object" || Array.isArray(phase)) {
      throw new VNextProjectStateError(
        "INVALID_PROJECT_PHASES",
        `Phase ${index + 1} must be an object`,
      );
    }
    const id = phase.id;
    assertProjectId(id);
    if (phaseIds.has(id)) {
      throw new VNextProjectStateError(
        "DUPLICATE_PHASE_ID",
        `Phase id is repeated: ${id}`,
      );
    }
    phaseIds.add(id);
    const outcome = oneLine(phase.outcome, `phases[${index}].outcome`);
    if (!Array.isArray(phase.tasks) || phase.tasks.length === 0) {
      throw new VNextProjectStateError(
        "INVALID_PROJECT_PHASES",
        `Phase ${id} must contain at least one task id`,
      );
    }
    const tasks = phase.tasks.map((taskId) => {
      assertProjectId(taskId);
      if (taskIds.has(taskId)) {
        throw new VNextProjectStateError(
          "DUPLICATE_PROJECT_TASK",
          `Task is referenced more than once: ${taskId}`,
        );
      }
      taskIds.add(taskId);
      orderedTaskIds.push(taskId);
      return taskId;
    });
    return { id, outcome, tasks };
  });

  const rawDependencies = input.dependencies || {};
  if (
    !rawDependencies ||
    typeof rawDependencies !== "object" ||
    Array.isArray(rawDependencies)
  ) {
    throw new VNextProjectStateError(
      "INVALID_PROJECT_DEPENDENCIES",
      "dependencies must be an object keyed by task id",
    );
  }

  for (const taskId of Object.keys(rawDependencies)) {
    if (!taskIds.has(taskId)) {
      throw new VNextProjectStateError(
        "UNKNOWN_DEPENDENCY_TASK",
        `Dependencies are defined for unreferenced task ${taskId}`,
      );
    }
  }

  const taskOrder = new Map(
    orderedTaskIds.map((taskId, index) => [taskId, index]),
  );
  const dependencies = {};
  for (const taskId of orderedTaskIds) {
    const values = rawDependencies[taskId] || [];
    if (!Array.isArray(values)) {
      throw new VNextProjectStateError(
        "INVALID_PROJECT_DEPENDENCIES",
        `dependencies.${taskId} must be an array`,
      );
    }
    const seen = new Set();
    dependencies[taskId] = values.map((dependencyId) => {
      assertProjectId(dependencyId);
      if (!taskIds.has(dependencyId)) {
        throw new VNextProjectStateError(
          "UNKNOWN_DEPENDENCY",
          `Task ${taskId} depends on unreferenced task ${dependencyId}`,
        );
      }
      if (seen.has(dependencyId)) {
        throw new VNextProjectStateError(
          "DUPLICATE_DEPENDENCY",
          `Task ${taskId} repeats dependency ${dependencyId}`,
        );
      }
      seen.add(dependencyId);
      if (taskOrder.get(dependencyId) >= taskOrder.get(taskId)) {
        throw new VNextProjectStateError(
          "INVALID_DEPENDENCY_ORDER",
          `Task ${taskId} must depend only on an earlier ordered task`,
          { task_id: taskId, dependency_id: dependencyId },
        );
      }
      return dependencyId;
    });
  }

  return {
    schema: PROJECT_DOCUMENT_SCHEMA,
    generation: GENERATION,
    project_id: projectId,
    title,
    goal,
    phases,
    dependencies,
  };
}

function renderProjectDocument(definition) {
  const phaseSections = definition.phases
    .map((phase, phaseIndex) => {
      const tasks = phase.tasks
        .map((taskId, taskIndex) => {
          const dependencies = definition.dependencies[taskId];
          const suffix = dependencies.length
            ? ` (after ${dependencies.map((id) => `\`${id}\``).join(", ")})`
            : "";
          return `${taskIndex + 1}. \`${taskId}\`${suffix}`;
        })
        .join("\n");
      return `### ${phaseIndex + 1}. ${phase.id}\n\nOutcome: ${phase.outcome}\n\n${tasks}`;
    })
    .join("\n\n");

  return matter.stringify(
    `# ${definition.title}\n\n## Goal\n\n${definition.goal}\n\n## Phases\n\n${phaseSections}\n`,
    definition,
  );
}

function invalidProjectArtifact(projectId, error) {
  return new VNextProjectStateError(
    "INVALID_PROJECT_STATE",
    `Invalid project artifact for ${projectId}: ${error.message}`,
  );
}

function parseProjectState(content, projectId) {
  let state;
  try {
    state = JSON.parse(content);
  } catch (error) {
    throw invalidProjectArtifact(projectId, error);
  }
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    throw new VNextProjectStateError(
      "INVALID_PROJECT_STATE",
      "Project state must be a JSON object",
    );
  }
  if (
    state.schema !== PROJECT_STATE_SCHEMA ||
    state.generation !== GENERATION
  ) {
    throw new VNextProjectStateError(
      "LEGACY_PROJECT_REFUSED",
      "vNext refuses project state created by another workflow generation",
      { schema: state.schema || null, generation: state.generation || null },
    );
  }
  return state;
}

function validateState(state, expectedProjectId) {
  if (state.project_id !== expectedProjectId) {
    throw new VNextProjectStateError(
      "PROJECT_ID_MISMATCH",
      `Project state belongs to ${state.project_id}, not ${expectedProjectId}`,
    );
  }
  if (!PROJECT_STATUSES.has(state.status)) {
    throw new VNextProjectStateError(
      "INVALID_PROJECT_STATUS",
      `Unknown project status: ${state.status}`,
    );
  }
  return state;
}

function readDefinitionTasks(cwd, definition, inventory) {
  const taskInventory = inventory || inventoryRepositoryTasks({ cwd });
  const tasks = {};
  for (const phase of definition.phases) {
    for (const taskId of phase.tasks) {
      try {
        tasks[taskId] = resolveRepositoryTask({
          cwd,
          taskId,
          inventory: taskInventory,
        }).state;
      } catch (error) {
        if (error && error.code) {
          throw new VNextProjectStateError(
            "INVALID_PROJECT_TASK_STATE",
            `Cannot verify project task ${taskId}: ${error.message}`,
            {
              task_id: taskId,
              cause: error.code,
              artifact: error.details?.artifacts?.[0] || null,
              diagnostics: error.details?.diagnostics || [],
            },
          );
        }
        throw error;
      }
    }
  }
  return tasks;
}

function createProject(options) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const definition = normalizeDefinition(options.definition);
  readDefinitionTasks(cwd, definition, options.inventory);
  const projectsRoot = path.join(cwd, ".do", "projects");
  const finalDirectory = projectDirectory(cwd, definition.project_id);
  const stagingDirectory = path.join(
    projectsRoot,
    `.${definition.project_id}.${process.pid}.${crypto.randomUUID()}.tmp`,
  );
  fs.mkdirSync(projectsRoot, { recursive: true });
  if (fs.existsSync(finalDirectory)) {
    throw new VNextProjectStateError(
      "PROJECT_EXISTS",
      `Project already exists: ${finalDirectory}`,
    );
  }

  const now = (options.now || (() => new Date().toISOString()))();
  const state = {
    schema: PROJECT_STATE_SCHEMA,
    generation: GENERATION,
    project_id: definition.project_id,
    status: "active",
    created_at: now,
    updated_at: now,
  };

  try {
    fs.mkdirSync(stagingDirectory, { recursive: true });
    fs.writeFileSync(
      path.join(stagingDirectory, "project.md"),
      renderProjectDocument(definition),
      "utf8",
    );
    writeJsonAtomic(path.join(stagingDirectory, "state.json"), state);
    fs.renameSync(stagingDirectory, finalDirectory);
  } catch (error) {
    fs.rmSync(stagingDirectory, { recursive: true, force: true });
    throw error;
  }

  return { directory: finalDirectory, definition, state };
}

function readProject(options) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const projectId = options.projectId;
  const directory = projectDirectory(cwd, projectId);
  let parsedDocument;
  let state;
  try {
    state = parseProjectState(
      fs.readFileSync(path.join(directory, "state.json"), "utf8"),
      projectId,
    );
    parsedDocument = matter(
      fs.readFileSync(path.join(directory, "project.md"), "utf8"),
    );
  } catch (error) {
    if (error && error.code === "ENOENT") {
      throw new VNextProjectStateError(
        "PROJECT_NOT_FOUND",
        `No complete vNext project found for ${projectId}`,
      );
    }
    if (error instanceof SyntaxError) {
      throw invalidProjectArtifact(projectId, error);
    }
    if (error && error.name === "YAMLException") {
      throw new VNextProjectStateError(
        "INVALID_PROJECT_DOCUMENT",
        `Invalid project document for ${projectId}: ${error.message}`,
      );
    }
    throw error;
  }

  const validatedState = validateState(state, projectId);
  if (
    parsedDocument.data.schema !== PROJECT_DOCUMENT_SCHEMA ||
    parsedDocument.data.generation !== GENERATION
  ) {
    throw new VNextProjectStateError(
      "INVALID_PROJECT_DOCUMENT",
      `Invalid project document for ${projectId}: expected schema ${PROJECT_DOCUMENT_SCHEMA} and generation ${GENERATION}`,
    );
  }
  const definition = normalizeDefinition(parsedDocument.data);
  if (definition.project_id !== projectId) {
    throw new VNextProjectStateError(
      "PROJECT_ID_MISMATCH",
      `Project document belongs to ${definition.project_id}, not ${projectId}`,
    );
  }

  return {
    cwd,
    directory,
    definition,
    state: validatedState,
  };
}

function readProjectTasks(project, inventory) {
  return readDefinitionTasks(project.cwd, project.definition, inventory);
}

function deriveProject(options) {
  const project = readProject(options);
  const tasks = readProjectTasks(project, options.inventory);
  const phases = project.definition.phases.map((phase) => {
    const taskStates = phase.tasks.map((taskId) => {
      const dependencies = project.definition.dependencies[taskId];
      const unsatisfiedDependencies = dependencies
        .filter((dependencyId) => tasks[dependencyId].status !== "delivered")
        .map((dependencyId) => ({
          task_id: dependencyId,
          status: tasks[dependencyId].status,
        }));
      return {
        task_id: taskId,
        status: tasks[taskId].status,
        mode: tasks[taskId].mode,
        dependencies,
        progress_gated: unsatisfiedDependencies.length > 0,
        unsatisfied_dependencies: unsatisfiedDependencies,
      };
    });
    const complete = taskStates.every((task) =>
      TERMINAL_TASK_STATUSES.has(task.status),
    );
    return {
      id: phase.id,
      outcome: phase.outcome,
      complete,
      tasks: taskStates,
    };
  });
  const counts = Object.values(tasks).reduce(
    (result, task) => {
      result.total += 1;
      result[task.status] = (result[task.status] || 0) + 1;
      return result;
    },
    { total: 0 },
  );
  const allTerminal = Object.values(tasks).every((task) =>
    TERMINAL_TASK_STATUSES.has(task.status),
  );
  const unsatisfiedDeliveredDependencies = phases.flatMap((phase) =>
    phase.tasks
      .filter(
        (task) =>
          task.status === "delivered" &&
          task.unsatisfied_dependencies.length > 0,
      )
      .map((task) => ({
        task_id: task.task_id,
        unsatisfied: task.unsatisfied_dependencies,
      })),
  );
  if (project.state.status === "completed" && !allTerminal) {
    throw new VNextProjectStateError(
      "PROJECT_STATUS_CONTRADICTION",
      "Completed project contains a task that is not delivered or abandoned",
    );
  }

  return {
    directory: project.directory,
    definition: project.definition,
    state: project.state,
    phases,
    counts,
    all_terminal: allTerminal,
    unsatisfied_delivered_dependencies: unsatisfiedDeliveredDependencies,
  };
}

function selectNextFromDerived(project) {
  if (project.state.status !== "active") {
    throw new VNextProjectStateError(
      "PROJECT_NOT_ACTIVE",
      `Cannot select work from a ${project.state.status} project`,
    );
  }

  const taskStates = Object.fromEntries(
    project.phases.flatMap((phase) =>
      phase.tasks.map((task) => [task.task_id, task]),
    ),
  );
  for (const phase of project.phases) {
    for (const task of phase.tasks) {
      if (TERMINAL_TASK_STATUSES.has(task.status)) continue;
      const unsatisfied = task.dependencies.filter(
        (dependencyId) => taskStates[dependencyId].status !== "delivered",
      );
      if (unsatisfied.length > 0) {
        throw new VNextProjectStateError(
          "UNSATISFIED_PROJECT_DEPENDENCY",
          `Task ${task.task_id} cannot proceed until every dependency is delivered`,
          {
            task_id: task.task_id,
            unsatisfied: unsatisfied.map((taskId) => ({
              task_id: taskId,
              status: taskStates[taskId].status,
            })),
          },
        );
      }
      return {
        project_id: project.definition.project_id,
        phase_id: phase.id,
        task_id: task.task_id,
        task_status: task.status,
        action:
          task.status === "handed_off"
            ? "delivery"
            : task.status === "ready"
              ? "handoff"
              : "resume",
        delegation: { workflow: "do:task", task_id: task.task_id },
      };
    }
  }

  return {
    project_id: project.definition.project_id,
    action: "complete_project",
    task_id: null,
  };
}

function selectNextTask(options) {
  const inventory =
    options.inventory || inventoryRepositoryTasks({ cwd: options.cwd });
  const selected = selectNextFromDerived(
    deriveProject({ ...options, inventory }),
  );
  if (!selected.task_id) return selected;
  const task = resolveRepositoryTask({
    cwd: options.cwd,
    taskId: selected.task_id,
    inventory,
  });
  return { ...selected, task_root: task.root };
}

function resumeProject(options) {
  const project = deriveProject(options);
  return {
    ...project,
    next:
      project.state.status === "active" ? selectNextFromDerived(project) : null,
  };
}

function transitionProject(options, nextStatus) {
  const project =
    nextStatus === "completed" ? deriveProject(options) : readProject(options);
  if (project.state.status !== "active") {
    throw new VNextProjectStateError(
      "PROJECT_NOT_ACTIVE",
      `Cannot ${nextStatus === "completed" ? "complete" : "abandon"} a ${project.state.status} project`,
    );
  }
  if (nextStatus === "completed" && !project.all_terminal) {
    const pending = project.phases.flatMap((phase) =>
      phase.tasks
        .filter((task) => !TERMINAL_TASK_STATUSES.has(task.status))
        .map((task) => ({ task_id: task.task_id, status: task.status })),
    );
    throw new VNextProjectStateError(
      "PROJECT_COMPLETION_BLOCKED",
      "Every project task must be delivered or explicitly abandoned before completion",
      { pending },
    );
  }
  if (
    nextStatus === "completed" &&
    project.unsatisfied_delivered_dependencies.length > 0
  ) {
    throw new VNextProjectStateError(
      "PROJECT_COMPLETION_BLOCKED",
      "A delivered project task cannot satisfy completion while one of its " +
        "dependencies is not delivered",
      {
        unsatisfied_dependencies: project.unsatisfied_delivered_dependencies,
      },
    );
  }

  const now = (options.now || (() => new Date().toISOString()))();
  const state = { ...project.state, status: nextStatus, updated_at: now };
  writeJsonAtomic(path.join(project.directory, "state.json"), state);
  return { directory: project.directory, state };
}

function completeProject(options) {
  return transitionProject(options, "completed");
}

function abandonProject(options) {
  return transitionProject(options, "abandoned");
}

module.exports = {
  PROJECT_DOCUMENT_SCHEMA,
  PROJECT_STATE_SCHEMA,
  VNextProjectStateError,
  abandonProject,
  completeProject,
  createProject,
  deriveProject,
  normalizeDefinition,
  parseProjectState,
  projectDirectory,
  readProject,
  resumeProject,
  selectNextTask,
};
